import { isDeepStrictEqual } from "node:util";
import {
  agreedOnEdges,
  agreedPosition,
  agreeSentEdges,
  laterThan,
  vendorConnections,
  withConnections,
  withEdgeMarks,
  withoutSentEdges,
  withPosition,
  withSentEdges,
  type Agreement,
  type Conflicts,
  type EdgeWrite,
  type Newer,
  type NewerTarget,
  type Refusals,
} from "./agreement.js";
import type {
  Connected,
  ConnectionDefinition,
  Entry,
  Item,
  Target,
} from "./define.js";
import { causeOf, Refusal, type Edge, type Marfa } from "./marfa.js";
import {
  connectKey,
  forRow,
  suspended,
  Stopped,
  type Hooks,
  type Rows,
  type Spec,
} from "./rows.js";
import type { JournaledCarried } from "./outbound.js";
import { takesPosition, wireOf } from "./shipped.js";
import {
  capBytes,
  fits,
  fitsWhole,
  reasonBytes,
  restoreBytes,
  type Store,
} from "./store.js";
import { isAfter, type EdgeSeen, type Updated } from "./watch.js";

export const connectionsKey = "@connections";

function keyOf(target: Target): string {
  return `${target.type} ${target.id}`;
}

function targetOf(key: string): Target {
  const at = key.indexOf(" ");
  return { type: key.slice(0, at), id: key.slice(at + 1) };
}

const placeOf = (target: NewerTarget): { at: string; position?: number } =>
  typeof target === "string"
    ? { at: target }
    : { at: target[0], position: target[1] };

// What the vendor names of a type and Marfa does not hold: each target by its
// key, with the vendor's position of it, or of one drawn, not yet written.
interface Waits {
  readonly pending: readonly string[];
  readonly at: Readonly<Record<string, number>>;
  readonly refusals: Refusals | undefined;
}

// Among what is pending, that it is all the vendor named.
const allKey = "@all";

const wishes = (agreement: Agreement, type: string): string[] => [
  ...(agreement.pending?.[type] ?? []).filter((key) => key !== allKey),
  ...(agreement.refusals?.[type]?.targets ?? []),
];

// What the vendor names of a type, or last named where the run could not read
// all of it.
function saidOf(
  agreement: Agreement,
  type: string,
  stated: readonly Target[] | undefined,
): readonly Target[] | undefined {
  if (stated !== undefined) return stated;
  if (agreement.pending?.[type]?.includes(allKey) !== true) return undefined;
  return wishes(agreement, type).map((key) => {
    const position = agreement.pendingAt?.[type]?.[key];
    return { ...targetOf(key), ...(position !== undefined && { position }) };
  });
}

function withWaits(
  agreement: Agreement,
  type: string,
  { pending, at, refusals }: Waits,
): Agreement {
  const next: Agreement = { ...agreement };
  const values = {
    pending: pending.length === 0 ? undefined : [...pending].sort(),
    pendingAt: Object.keys(at).length === 0 ? undefined : at,
    refusals,
  };
  let waits = false;
  for (const key of ["pending", "pendingAt", "refusals"] as const) {
    const held: Record<string, unknown> = { ...agreement[key] };
    if (values[key] === undefined) Reflect.deleteProperty(held, type);
    else held[type] = values[key];
    if (Object.keys(held).length === 0) Reflect.deleteProperty(next, key);
    else {
      Object.assign(next, { [key]: held });
      waits = true;
    }
  }
  const waiting = { ...agreement.waiting };
  if (waits) waiting[connectKey] ??= new Date().toISOString();
  else Reflect.deleteProperty(waiting, connectKey);
  if (Object.keys(waiting).length === 0)
    Reflect.deleteProperty(next, "waiting");
  else next.waiting = waiting;
  return next;
}

function carriedKey(type: string, target: string): string {
  return `${type} ${target}`;
}

export function positionOn(edge: Edge): number | null {
  const position = edge.properties["position"];
  return typeof position === "number" && Number.isFinite(position)
    ? position
    : null;
}

const sharedWithPeople: ReadonlySet<string> = new Set([
  "references",
  "excerpt-of",
  "about",
  "derived-from",
  "attached-to",
]);

// The targets whose connection may not be as agreed. One another drew to a row
// of theirs is told apart only once that row is read.
export function differingIn(
  agreement: Agreement,
  edges: readonly Edge[],
): string[] {
  return Object.entries(agreement.connections ?? {}).flatMap(
    ([type, agreed]) => {
      const now = edges.filter((edge) => edge.edge_type === type);
      const differs = (edge: Edge): boolean => {
        if (!agreed.includes(edge.to_id)) return !sharedWithPeople.has(type);
        const was = agreedPosition(agreement, type, edge.to_id);
        return was !== undefined && was.marfa !== positionOn(edge);
      };
      return [
        ...agreed.filter((id) => !now.some((edge) => edge.to_id === id)),
        ...now.filter(differs).map((edge) => edge.to_id),
      ];
    },
  );
}

const inboundReads = 8;

// Of one connection type, beside the targets Marfa does not hold yet.
const refusedKept = 100;

// Where each takes a request of its own, how many of a type are refused again
// before a run leaves the rest to the next.
const refusedAgain = 50;

// Past this many of a type, what Marfa refused shares one condition.
const refusedNamed = 5;

const listedFrom = 8;

interface Inbound {
  readonly kind: ConnectionDefinition;
  readonly item: Item;
  readonly edges: Edge[];
}

function turnedAbout(edge: Edge, kind: ConnectionDefinition): Edge {
  return {
    ...edge,
    edge_type: kind.id,
    from_id: edge.to_id,
    to_id: edge.from_id,
  };
}

// By edge type, its edges by the row each reaches, where a read listed them all.
export type EdgeListings = Map<string, ReadonlyMap<string, readonly Edge[]>>;

// A listing of the edge type costs a request for every 500 edges of that type
// in the instance, the ones the key may not read included, and so serves many
// rows; one request for each row serves few. It is given up when it takes more
// pages than the rows would take requests, so a small run never costs more than
// twice the rows. Only the edges that point at a row asked about are kept.
async function readInbound(
  marfa: Marfa,
  reads: readonly Inbound[],
  listings: EdgeListings,
): Promise<void> {
  const byEdge = new Map<string, Inbound[]>();
  for (const read of reads) {
    const edgeType = wireOf(read.kind.id).edge;
    const group = byEdge.get(edgeType);
    if (group === undefined) byEdge.set(edgeType, [read]);
    else group.push(read);
  }
  for (const [edgeType, group] of byEdge) {
    const listed =
      listings.has(edgeType) || group.length < listedFrom
        ? undefined
        : await marfa.edgesOfType(edgeType, group.length);
    if (listed !== undefined) {
      const into = new Map<string, Edge[]>();
      for (const edge of listed) {
        into.set(edge.to_id, [...(into.get(edge.to_id) ?? []), edge]);
      }
      listings.set(edgeType, into);
    }
    const into = listings.get(edgeType);
    if (into !== undefined) {
      for (const { kind, item, edges } of group) {
        for (const edge of into.get(item.id) ?? []) {
          edges.push(turnedAbout(edge, kind));
        }
      }
      continue;
    }
    for (let at = 0; at < group.length; at += inboundReads) {
      const batch = group.slice(at, at + inboundReads);
      // Every read of the batch is answered before one's failure is raised,
      // so none is left running.
      const answers = await Promise.allSettled(
        batch.map(({ item }) => marfa.edgesInto(item.id, edgeType)),
      );
      for (const [index, answer] of answers.entries()) {
        if (answer.status === "rejected") throw answer.reason;
        const read = batch[index];
        if (read === undefined) continue;
        for (const edge of answer.value) {
          read.edges.push(turnedAbout(edge, read.kind));
        }
      }
    }
  }
}

// Every edge is read from the row's side as the declaration is: an edge the row
// is the target of, for a connection that is the reverse name of a shipped
// type, comes back turned about.
export async function readEdges(
  marfa: Marfa,
  type: string,
  ids: readonly string[],
  kinds: Iterable<ConnectionDefinition>,
  listings: EdgeListings = new Map(),
): Promise<Map<string, { item: Item; edges: Edge[] }>> {
  const declared = [...kinds];
  const found = await marfa.edgesFrom(
    type,
    ids,
    new Set(
      declared
        .filter((kind) => !wireOf(kind.id).inbound)
        .map((kind) => kind.id),
    ),
  );
  // A lookup carries only the edges that start at a row.
  await readInbound(
    marfa,
    declared
      .filter((kind) => wireOf(kind.id).inbound)
      .flatMap((kind) =>
        [...found.values()]
          .filter(
            ({ item }) =>
              kind.from_type_constraints?.includes(item.type) === true,
          )
          .map(({ item, edges }) => ({ kind, item, edges })),
      ),
    listings,
  );
  return found;
}

// An edge's other end can move only where the other holds one edge of the kind
// (`one-to-one` or `one-to-many`); an edge the row it reached has already
// agreed is a move a run has carried, or a change to the edge's properties,
// unless a change of the row still waits: the edge may be back where it was. The
// kit moves an edge only to put back a declined change, and then only its other
// end, to the row it had agreed.
export function mayHaveLeft(
  kinds: Iterable<ConnectionDefinition>,
  updated: readonly Updated[],
  agreed: (id: string) => Agreement | undefined,
): Map<string, Map<string, { row: string; at: string }>> {
  const sought = new Map<string, Map<string, { row: string; at: string }>>();
  const declared = [...kinds];
  for (const { edgeType, row, other, at } of updated) {
    for (const kind of declared) {
      const { connections, waiting } = agreed(row) ?? {};
      if (
        wireOf(kind.id).edge !== edgeType ||
        (kind.cardinality !== "one-to-one" &&
          kind.cardinality !== "one-to-many") ||
        (connections?.[kind.id]?.includes(other) === true &&
          waiting?.[connectionsKey] === undefined)
      )
        continue;
      const others =
        sought.get(kind.id) ?? new Map<string, { row: string; at: string }>();
      others.set(other, { row, at });
      sought.set(kind.id, others);
    }
  }
  return sought;
}

export interface Carried {
  readonly connections: Record<string, Connected>;
  readonly agreed: Record<string, string[]>;
  // Marfa's agreed position of each target moved or removed, which a decline
  // puts back.
  readonly restore?: Record<string, Record<string, number | null>>;
  readonly deferred: boolean;
  readonly unplaced: boolean;
}

export type Undo = Readonly<
  Record<
    string,
    {
      readonly remove: string[];
      readonly redraw: string[];
      readonly place: Readonly<Record<string, number | null>>;
    }
  >
>;

// What the vendor holds of a row's connections once it takes these.
export const sentOf = (
  { connections }: Pick<JournaledCarried, "connections"> = { connections: {} },
): Record<string, EdgeWrite> =>
  Object.fromEntries(
    Object.entries(connections).map(
      ([type, { added, removed, moved = [] }]) => {
        const at: Record<string, number | null> = {};
        for (const { id, position = null } of added)
          if (position !== null) at[id] = position;
        for (const { item, position } of moved) at[item.id] = position;
        const ids = (rows: readonly Item[]) => rows.map(({ id }) => id);
        return [type, { added: ids(added), removed: ids(removed), at }];
      },
    ),
  );

export function undoOf(moved: JournaledCarried): Undo {
  return Object.fromEntries(
    Object.entries(moved.connections).map(([type, carried]) => [
      type,
      {
        remove: carried.added.map((row) => row.id),
        redraw: carried.removed.map((row) => row.id),
        place: moved.restore?.[type] ?? {},
      },
    ]),
  );
}

// What the vendor names of each row's connections, by type.
type Named = ReadonlyMap<string, Readonly<Record<string, readonly Target[]>>>;

const drawnIn = (
  rows: ReadonlyMap<string, { edges: readonly Edge[] }>,
  type: string,
  from: string,
  to: string,
): Edge | undefined =>
  rows
    .get(from)
    ?.edges.find((edge) => edge.edge_type === type && edge.to_id === to);

const notInMarfa = "an item that Marfa doesn't hold";

const holdsOne = ({ cardinality }: ConnectionDefinition): boolean =>
  cardinality === "many-to-one" || cardinality === "one-to-one";

function withoutWritten(agreement: Agreement, type: string): Agreement {
  const { writing, ...edges } = agreement.edges ?? {};
  if (writing === undefined) return agreement;
  const types = { ...writing.types };
  Reflect.deleteProperty(types, type);
  return withEdgeMarks(agreement, {
    ...edges,
    writing: { ...writing, types },
  });
}

export class Connections {
  // Where the log stood as this run read it.
  readTo: string | undefined;
  // The vendor's positions first held back in this run, by row, type and target.
  private readonly heldThisRun = new Set<string>();
  private readonly triesLeft = new Map<string, number>();
  // What this run's answered changes took out, by row, type and target.
  private readonly takenOut = new Set<string>();

  constructor(
    private readonly marfa: Marfa,
    private readonly kinds: ReadonlyMap<string, ConnectionDefinition>,
    private readonly lanes: ReadonlyMap<string, { spec: Spec; rows: Rows }>,
    private readonly store: Store,
    private readonly hooks: Hooks,
    private readonly signal: AbortSignal,
    private readonly retired: ReadonlySet<string> = new Set(),
    private readonly tryAgain = true,
    private readonly symmetric: ReadonlySet<string> = new Set(),
    private readonly onePlace: ReadonlySet<string> = new Set(),
    private readonly timedMoves: ReadonlySet<string> = new Set(),
  ) {}

  isRetired(row: string, connection: string): boolean {
    return this.retired.has(`${row} ${connection}`);
  }

  mirrored(spec: Spec, type: string): boolean {
    return (
      !this.isRetired(spec.type, type) &&
      (!spec.twoWay || spec.readOnly.has(type))
    );
  }

  // The connections a row of this type is read and put back through; a retired
  // one is only cleared, never adopted.
  typesFrom(type: string): string[] {
    return [...this.kinds.values()]
      .filter(
        (kind) =>
          kind.from_type_constraints?.includes(type) === true &&
          !this.isRetired(type, kind.id) &&
          this.lanes.get(type)?.spec.unfit?.has(kind.id) !== true,
      )
      .map((kind) => kind.id);
  }

  async edgesOf(
    ids: readonly string[],
    listings?: EdgeListings,
  ): Promise<Map<string, { item: Item; edges: Edge[] }>> {
    const [type] = this.lanes.keys();
    if (ids.length === 0 || type === undefined) return new Map();
    return readEdges(this.marfa, type, ids, this.kinds.values(), listings);
  }

  // Those of these rows whose connections `settleEnds` and `differ` would leave.
  async unchanged(
    type: string,
    ids: readonly string[],
    listings: EdgeListings,
  ): Promise<ReadonlySet<string>> {
    const connects = [...this.kinds.values()].some(
      (kind) => kind.from_type_constraints?.includes(type) !== false,
    );
    if (!connects) return new Set(ids);
    const stand = new Set<string>();
    const found = await this.edgesOf(ids, listings);
    for (const [id, { item, edges }] of found) {
      const agreement = this.store.get(id);
      if (
        agreement !== undefined &&
        this.drawnHere(item, agreement, edges).length === 0 &&
        !(await this.differ(item, agreement, edges))
      )
        stand.add(id);
    }
    return stand;
  }

  // The connections a new row's create draws, which `connect` then finds. Left
  // to `connect`: a target that holds one of the type, which another row may
  // have to let go first, several for a row that holds one, one that both its
  // ends name, and what a create can't name, a position or an edge that runs
  // into the row.
  ofNew(named: Entry["connections"]): Record<string, string[]> {
    const carried: Record<string, string[]> = {};
    for (const [type, targets] of Object.entries(named ?? {})) {
      const kind = this.kinds.get(type);
      if (
        kind === undefined ||
        wireOf(type).inbound ||
        this.symmetric.has(type) ||
        kind.cardinality.startsWith("one-to-") ||
        (kind.cardinality === "many-to-one" && targets.length > 1) ||
        targets.some(
          (target) => kind.to_type_constraints?.includes(target.type) !== true,
        )
      )
        continue;
      const ids = targets.flatMap(({ type: to, id, position }) =>
        position === undefined
          ? (this.lanes.get(to)?.rows.standing(id)?.id ?? [])
          : [],
      );
      if (ids.length > 0) carried[type] = [...new Set(ids)];
    }
    return carried;
  }

  // A `cascade` edge's target goes with its source, a `with-hosts` edge's
  // source with its target.
  async above(ids: readonly string[]): Promise<Map<string, Set<string>>> {
    const found = await this.edgesOf(ids);
    const result = new Map<string, Set<string>>();
    const add = (row: string, over: string): void => {
      const set = result.get(row) ?? new Set<string>();
      set.add(over);
      result.set(row, set);
    };
    for (const [id, { edges }] of found) {
      for (const edge of edges) {
        const kind = this.kinds.get(edge.edge_type);
        const rule = kind?.cascade_on_delete;
        if (kind === undefined || (rule !== "cascade" && rule !== "with-hosts"))
          continue;
        // Read from the row's side: an inbound edge runs from the other row.
        const fromOther = wireOf(kind.id).inbound;
        if (fromOther === (rule === "cascade")) add(id, edge.to_id);
        else add(edge.to_id, id);
      }
    }
    return result;
  }

  // `edge.updated` carries the edge only as it stands, so the row a person
  // moved it away from is found among the agreements: the one that agreed the
  // edge's other end.
  async leftBehind(updated: readonly Updated[]): Promise<Map<string, string>> {
    const sought = mayHaveLeft(this.kinds.values(), updated, (id) =>
      this.store.get(id),
    );
    if (sought.size === 0) return new Map();
    const holds = (agreement: Agreement) =>
      [...sought].flatMap(([kind, others]) =>
        (agreement.connections?.[kind] ?? []).flatMap((other) => {
          const moved = others.get(other);
          return moved === undefined ? [] : [moved];
        }),
      );
    const ids = await this.store.holding(
      (agreement) => holds(agreement).length > 0,
      this.signal,
    );
    const left = new Map<string, string>();
    for (const id of ids) {
      const agreement = this.store.get(id);
      if (agreement === undefined) continue;
      for (const { row, at } of holds(agreement)) {
        if (row !== id && !left.has(id)) left.set(id, at);
      }
    }
    return left;
  }

  sayMoved(id: string, { moveKept = [], moveLost = [] }: Conflicts): void {
    if (moveKept.length > 0) {
      const to = this.store.settled(id, "moveKept", moveKept);
      const advice = to.some((place) => place.startsWith(notInMarfa))
        ? ""
        : ". For the vendor's instead, connect it there in Marfa";
      this.hooks.condition(
        `move-kept:${id}`,
        `the vendor moved ${id} too, to ${to.join(" and ")}, which is not written: the move made in Marfa stands and is carried back${advice}`,
      );
    }
    if (moveLost.length > 0)
      this.hooks.condition(
        `move-lost:${id}`,
        `the vendor moved ${id} later, so the move made in Marfa, to ${this.store.settled(id, "moveLost", moveLost).join(" and ")}, is not carried back. For that one instead, connect it there again`,
      );
  }

  sayStays(
    id: string,
    { connections }: JournaledCarried,
    now: NonNullable<Entry["connections"]>,
  ): void {
    for (const type of this.onePlace) {
      const { added = [], removed = [] } = connections[type] ?? {};
      const named = (now[type] ?? []).map(keyOf);
      const stays = removed.find((row) =>
        named.includes(this.keyOfRow(row.id) ?? ""),
      );
      if (added.length === 0 && stays !== undefined)
        this.hooks.condition(
          `one-place:${id}:${type}`,
          `${id} was taken out of ${stays.id} in Marfa and stays there, since the vendor keeps every such item somewhere. To move it, connect it to another by ${type}`,
        );
    }
  }

  tookOut(row: string, { connections }: JournaledCarried): void {
    for (const [type, { removed }] of Object.entries(connections))
      for (const { id } of removed)
        this.takenOut.add(`${row} ${carriedKey(type, id)}`);
  }

  // Whether what is agreed of a row holds this connection, or what was sent of it
  // may.
  private claims(id: string, type: string, target: string): boolean {
    const agreement = this.store.get(id);
    return (
      this.takenOut.has(`${id} ${carriedKey(type, target)}`) ||
      (agreement !== undefined &&
        [
          ...(agreement.connections?.[type] ?? []),
          ...(vendorConnections(agreement, type) ?? []),
          ...(agreement.edges?.sent?.[type]?.added ?? []),
        ].includes(target))
    );
  }

  // Those of a connection that means the same from both ends which are not agreed.
  private drawnHere(
    item: Item,
    agreement: Agreement | undefined,
    edges: readonly Edge[],
  ): Edge[] {
    const spec = this.lanes.get(item.type)?.spec;
    return spec === undefined
      ? []
      : edges.filter(
          ({ edge_type: type, to_id: other }) =>
            this.symmetric.has(type) &&
            !this.mirrored(forRow(spec, item), type) &&
            agreement?.connections?.[type]?.includes(other) !== true,
        );
  }

  // Of a connection that means the same from both ends, a person can draw a
  // second from the other end, or put one there in its place. What is agreed goes
  // to the end that it runs from now, and of two, the agreed or else the first
  // stays.
  async settleEnds(
    changed: ReadonlyMap<string, { item: Item; edges: Edge[] }>,
  ): Promise<void> {
    const drawn = [...changed].flatMap(([id, { item, edges }]) =>
      this.drawnHere(item, this.store.get(id), edges),
    );
    const others = new Set(drawn.map((edge) => edge.to_id));
    await this.store.fetch(others);
    const unread = [...others].filter((id) => !changed.has(id));
    const rows = new Map([...changed, ...(await this.edgesOf(unread))]);
    for (const edge of drawn) {
      const { edge_type: type, from_id: id, to_id: other } = edge;
      // Already taken away, as the later of the two.
      if (rows.get(id)?.edges.includes(edge) !== true) continue;
      const back = drawnIn(rows, type, other, id);
      if (this.claims(other, type, id)) {
        if (back === undefined) this.handOver(type, other, id);
        else await this.undraw(rows, edge);
      } else if (back !== undefined && !this.claims(id, type, other))
        await this.undraw(
          rows,
          edge.created_at <= back.created_at ? back : edge,
        );
    }
  }

  private async undraw(
    rows: ReadonlyMap<string, { item: Item; edges: Edge[] }>,
    edge: Edge,
  ): Promise<void> {
    const { id, edge_type: type, from_id: from, to_id: to } = edge;
    const row = rows.get(from);
    if (row === undefined || !(await this.disconnect(id, row.item, type, to)))
      return;
    row.edges.splice(row.edges.indexOf(edge), 1);
  }

  private handOver(type: string, from: string, to: string): void {
    const [giving, taking] = [this.store.get(from), this.store.get(to)];
    if (giving === undefined || taking?.connections?.[type] === undefined)
      return;
    const added = (targets: readonly string[] = [], held = targets) =>
      held.includes(to) ? [...new Set([...targets, from])] : targets;
    const sent = giving.edges?.sent?.[type];
    this.store.set(
      from,
      withoutSentEdges(
        agreedOnEdges(giving, type, { added: [], removed: [to] }),
        type,
        new Set([to]),
      ),
    );
    this.store.set(
      to,
      withSentEdges(
        withConnections(
          taking,
          type,
          added(taking.connections[type], giving.connections?.[type] ?? []),
          added(
            vendorConnections(taking, type),
            vendorConnections(giving, type) ?? [],
          ),
        ),
        {
          [type]: {
            added: [],
            removed: sent?.removed.includes(to) === true ? [from] : [],
          },
        },
      ),
    );
  }

  // The vendor names a connection that means the same from both ends on each of
  // its items. It belongs to one: the one that claims it or that it runs from,
  // or else the first by link.
  private async fromOneEnd(
    named: Named,
    edges: ReadonlyMap<string, { edges: readonly Edge[] }>,
  ): Promise<Named> {
    const both = [...named].flatMap(([id, said]) =>
      [...this.symmetric].flatMap((type) =>
        (said[type] ?? []).map((target) => ({ id, type, target })),
      ),
    );
    if (both.length === 0) return named;
    const { found } = await this.resolve(both.map(({ target }) => target));
    await this.store.fetch(
      both.flatMap(({ id, type, target }) => {
        const other = found.get(keyOf(target))?.id;
        return other === undefined || this.claims(id, type, other)
          ? []
          : [other];
      }),
    );
    const belongs = (id: string, type: string, target: Target): boolean => {
      const other = found.get(keyOf(target))?.id;
      if (other !== undefined) {
        if (this.claims(id, type, other)) return true;
        if (this.claims(other, type, id)) return false;
        const runs = drawnIn(edges, type, id, other) !== undefined;
        if (runs !== (drawnIn(edges, type, other, id) !== undefined))
          return runs;
      }
      return (this.keyOfRow(id) ?? "") < keyOf(target);
    };
    return new Map(
      [...named].map(([id, said]) => [
        id,
        Object.fromEntries(
          Object.entries(said).map(([type, targets]) => [
            type,
            this.symmetric.has(type)
              ? targets.filter((target) => belongs(id, type, target))
              : targets,
          ]),
        ),
      ]),
    );
  }

  // Removals go first, so a target with one source moves, not refused.
  async connect(
    stated: Named,
    retry: readonly string[],
    incoming: ReadonlyMap<string, Entry> = new Map(),
    carrying: readonly string[] = [],
    {
      checkpoint = false,
      changedAt,
    }: { checkpoint?: boolean; changedAt?: string | undefined } = {},
  ): Promise<void> {
    // One waiting since before the mapping dropped its type goes on waiting.
    const waitingOn = (id: string): string[] => {
      const unfit = this.rowOf(id)?.spec.unfit;
      const { pending, pendingAt, refusals } = this.store.get(id) ?? {};
      return [
        ...Object.keys(pending ?? {}),
        ...Object.keys(pendingAt ?? {}),
        ...Object.entries(refusals ?? {}).flatMap(([type, { targets }]) =>
          targets.length > 0 ? [type] : [],
        ),
      ].filter((type) => unfit?.has(type) !== true);
    };
    const given = [...new Set([...stated.keys(), ...retry])];
    const ids = given.filter(
      (id) =>
        this.rowOf(id)?.item.state !== "trashed" &&
        (Object.keys(stated.get(id) ?? {}).length > 0 ||
          waitingOn(id).length > 0),
    );
    const edges = await this.edgesOf(ids);
    const asRead = (id: string) => edges.get(id)?.item;
    // Every target in one lookup, before each plan asks for its own.
    await this.resolve(
      ids.flatMap((id) => {
        const agreement = this.store.get(id);
        if (agreement === undefined) return [];
        const said = stated.get(id) ?? {};
        return [
          ...Object.values(said).flat(),
          ...waitingOn(id)
            .filter((type) => said[type] === undefined)
            .flatMap((type) => wishes(agreement, type).map(targetOf)),
        ];
      }),
    );
    const named = await this.fromOneEnd(stated, edges);
    await this.agreeSent(named);
    const carried = await this.carriedInto(carrying);
    const planned: Plan[] = [];
    for (const id of ids) {
      const agreement = this.store.get(id);
      if (agreement === undefined) continue;
      const said = named.get(id) ?? {};
      for (const type of new Set([...Object.keys(said), ...waitingOn(id)])) {
        const candidate = incoming.get(id);
        const entry =
          said[type] !== undefined &&
          candidate?.connections?.[type] !== undefined
            ? candidate
            : undefined;
        const found = await this.freshOwned(id, entry, asRead);
        if (found === undefined) continue;
        const plan = await this.plan(
          found,
          agreement,
          type,
          said[type],
          edges.get(id)?.edges ?? [],
          entry,
          carried,
          checkpoint,
          entry?.changed_at ?? changedAt,
        );
        if (plan !== undefined) planned.push(plan);
      }
    }
    const agreeable = this.withRoom(planned);
    for (const { item, conflict } of agreeable)
      if (conflict !== undefined) this.sayMoved(item.id, conflict);
    const unkept = await this.keepWrites(agreeable);
    const plans = agreeable.filter(({ item }) => !unkept.has(item.id));
    for (const plan of plans) {
      for (const [target, edge] of plan.remove) {
        if (
          !(await this.disconnect(
            edge,
            plan.item,
            plan.type,
            target,
            plan.entry,
          ))
        ) {
          plan.kept.add(target);
          plan.vendor?.add(target);
        }
      }
    }
    const adds = plans
      .flatMap((plan) => {
        const { targets = [], tried = "" } = plan.before ?? {};
        return plan.add.map((target) => {
          const turn = targets.indexOf(plan.keys.get(target) ?? "");
          return { plan, target, turn, tried: turn < 0 ? "" : tried };
        });
      })
      // New ones first, then the rows tried longest ago, each from its front.
      .sort(
        (one, other) =>
          Math.sign(one.turn + 1) - Math.sign(other.turn + 1) ||
          one.tried.localeCompare(other.tried) ||
          (one.plan === other.plan ? one.turn - other.turn : 0),
      );
    const byRow = new Map(
      plans.map((plan) => [`${plan.item.id} ${plan.type}`, plan]),
    );
    const refusals = await this.link(
      adds.map(({ plan, target, turn }) => ({
        item: plan.item,
        type: plan.type,
        target,
        position: plan.placed.get(target),
        ...(plan.entry !== undefined && { entry: plan.entry }),
        again: turn >= 0,
      })),
      true,
    );
    const untried = new Set<string>();
    for (const { id, type, target, why } of refusals) {
      const plan = byRow.get(`${id} ${type}`);
      const key = plan?.keys.get(target);
      if (plan === undefined || key === undefined) continue;
      plan.refused.set(key, plan.placed.get(target));
      if (why === undefined) untried.add(`${id} ${type} ${key}`);
      else plan.why = why;
      plan.kept.delete(target);
      plan.vendor?.delete(target);
      plan.placed.delete(target);
    }
    if (this.tryAgain && untried.size > 0) {
      const now = new Date().toISOString();
      for (const { plan, target, turn } of adds) {
        const key = plan.keys.get(target) ?? "";
        if (turn < 0 || untried.has(`${plan.item.id} ${plan.type} ${key}`))
          continue;
        plan.tried = now;
        if (!plan.refused.has(key)) continue;
        // To the back of its row's turns.
        const position = plan.refused.get(key);
        plan.refused.delete(key);
        plan.refused.set(key, position);
      }
    }
    const missed = await this.reposition(
      plans.flatMap((plan) =>
        plan.place.map((edge) => ({
          item: plan.item,
          type: plan.type,
          edge,
          position: plan.placed.get(edge.to_id) ?? null,
          ...(plan.entry !== undefined && { entry: plan.entry }),
        })),
      ),
    );
    const after = await this.readOwned(plans.map(({ item }) => item));
    for (const plan of plans) {
      for (const edge of plan.place)
        if (missed.has(edge.id)) plan.placed.delete(edge.to_id);
      if (
        (await this.freshOwned(plan.item.id, plan.entry, (id) =>
          after.get(id),
        )) === undefined
      )
        continue;
      const kept = this.store.get(plan.item.id);
      if (kept === undefined) continue;
      const { type, before } = plan;
      const agreement = withoutWritten(kept, type);
      const next = this.keeping(
        { pending: plan.unresolved, at: plan.pendingAt },
        plan.refused,
        {
          why: plan.why ?? before?.why ?? "",
          more: plan.unkept,
          tried: plan.tried ?? before?.tried,
        },
        (waits) =>
          this.agreeOn(
            agreement,
            type,
            plan.kept,
            waits,
            plan.vendor,
            plan.placed,
          ),
      );
      if (JSON.stringify(next) !== JSON.stringify(kept)) {
        this.store.set(plan.item.id, next);
      }
      if (plan.putBack) this.putBackCondition(plan.item.id, plan.type);
      if (plan.seeds !== undefined && plan.remove.length > 0)
        this.seededCondition(plan.item.id, plan.type);
    }
  }

  // Leaves out each plan that Marfa has no room to agree on, for the entry to be
  // read again from where it was.
  private withRoom(planned: readonly Plan[]): Plan[] {
    const settled = new Map<string, Agreement>();
    return planned.filter((plan) => {
      const { item, type, kept, vendor, placed, unresolved, pendingAt } = plan;
      const { id } = item;
      const agreement = settled.get(id) ?? this.store.get(id);
      if (agreement === undefined) return true;
      const waits = { pending: unresolved, at: pendingAt, refusals: undefined };
      const next = this.agreeOn(
        withoutWritten(agreement, type),
        type,
        kept,
        waits,
        vendor,
        placed,
      );
      // One that says nothing new meets an edit that has no room to be noted.
      if (
        this.store.hasRoomFor(id, next) ||
        isDeepStrictEqual(next, agreement)
      ) {
        settled.set(id, next);
        return true;
      }
      this.store.oversized.set(id, "vendor");
      if (plan.entry === undefined) return false;
      this.hooks.unresolved?.();
      const rows = this.rowOf(id)?.rows;
      if (rows !== undefined) rows.held += 1;
      return false;
    });
  }

  private seededCondition(id: string, type: string): void {
    this.hooks.condition(
      `connections-seeded:${id}:${type}`,
      `the ${type} connections of ${id} had nothing agreed, so they took the vendor's and nothing was carried back`,
    );
  }

  // Saves what the plans are about to write, in one request, so the next run
  // agrees on it where this one stops first. Answers the rows that must not be
  // written, since Marfa kept nothing. An agreement with no room goes without.
  private async keepWrites(
    plans: readonly Plan[],
  ): Promise<ReadonlySet<string>> {
    const keeping = new Set<string>();
    for (const { item, type, add, remove, place, placed, seeds } of plans) {
      const agreement = this.store.get(item.id);
      if (
        agreement === undefined ||
        add.length + remove.length + place.length === 0
      )
        continue;
      const at = Object.fromEntries(
        [...add, ...place.map((edge) => edge.to_id)].flatMap((target) => {
          const position = placed.get(target);
          return position === undefined ? [] : [[target, position]];
        }),
      );
      const { writing, ...edges } = agreement.edges ?? {};
      const seeded = [
        ...(writing?.seeds ?? []),
        ...(seeds !== undefined && remove.length > 0 ? [type] : []),
      ];
      const next = withEdgeMarks(
        // What the row held is agreed with what was then written of it.
        seeds === undefined
          ? agreement
          : withConnections(agreement, type, seeds, seeds),
        {
          ...edges,
          writing: {
            ...(this.readTo !== undefined && { after: this.readTo }),
            types: {
              ...writing?.types,
              [type]: { added: add, removed: remove.map(([to]) => to), at },
            },
            ...(seeded.length > 0 && { seeds: seeded }),
          },
        },
      );
      if (!fitsWhole(next)) continue;
      this.store.set(item.id, next);
      keeping.add(item.id);
    }
    return this.store.keep(keeping, () => {
      if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
    });
  }

  // Agrees on what a run cut off before it saved that had written of the row's
  // connections, as far as the log or its edges now show that it held it since.
  agreeWritten(
    id: string,
    agreement: Agreement,
    shown: readonly EdgeSeen[],
    edges: readonly Edge[],
  ): Agreement {
    const { writing, ...marks } = agreement.edges ?? {};
    if (writing === undefined) return agreement;
    let next = withEdgeMarks(agreement, marks);
    for (const [type, { added, removed, at = {} }] of Object.entries(
      writing.types,
    )) {
      const wire = wireOf(type);
      const now = edges.filter((edge) => edge.edge_type === type);
      const seen = [
        ...now.map((edge) => ({ edge, target: edge.to_id, gone: false })),
        ...shown
          .filter(
            (one) =>
              one.edge.edge_type === wire.edge &&
              isAfter(one.at, writing.after),
          )
          .map(({ edge, gone }) => ({
            edge,
            target: wire.inbound ? edge.from_id : edge.to_id,
            gone,
          })),
      ];
      const held = (target: string, position?: number | null): boolean =>
        seen.some(
          (one) =>
            !one.gone &&
            one.target === target &&
            (position === undefined || positionOn(one.edge) === position),
        );
      next = agreedOnEdges(next, type, {
        added: added.filter((target) => held(target)),
        removed: removed.filter(
          (target) =>
            !now.some((edge) => edge.to_id === target) ||
            seen.some((one) => one.gone && one.target === target),
        ),
        at: Object.fromEntries(
          Object.entries(at).filter(([target, position]) =>
            held(target, position),
          ),
        ),
      });
      if (writing.seeds?.includes(type) === true)
        this.seededCondition(id, type);
    }
    return next;
  }

  // Agrees on what was sent of these rows' connections and got no answer, as far
  // as the vendor now names it. What a person did of them since is then carried.
  private async agreeSent(named: Named): Promise<void> {
    const due = [...named].flatMap(([id, stated]) => {
      const agreement = this.store.get(id);
      return Object.entries(agreement?.edges?.sent ?? {}).flatMap(
        ([type, { added, removed }]) => {
          const kind = this.kinds.get(type);
          const said = stated[type];
          if (agreement === undefined || kind === undefined || !said) return [];
          const agreed = vendorConnections(agreement, type) ?? [];
          const known = new Set([...agreed, ...added, ...removed]);
          const before = wishes(agreement, type);
          return [{ id, type, kind, said, added, known, before }];
        },
      );
    });
    const { found, purged } = await this.resolve(
      due.flatMap(({ said }) => said),
    );
    const settling = due.map((one) => {
      const rows = new Map<string, number | undefined>();
      const rowless: Target[] = [];
      for (const target of one.said) {
        const row = found.get(keyOf(target));
        if (row === undefined) rowless.push(target);
        else rows.set(row.id, target.position);
      }
      const isOff = rowless.some((target) => this.isOff(target.type));
      const isPurged = rowless.some((target) => purged.has(keyOf(target)));
      // Any of these may be what a name with no row to read stands for.
      const doubted =
        isOff || isPurged
          ? [...one.known].filter((target) => !rows.has(target))
          : [];
      return { ...one, rows, rowless, isOff, isPurged, doubted };
    });
    const absent = await this.absent([
      ...new Set(settling.flatMap(({ doubted }) => doubted)),
    ]);
    for (const one of settling) {
      const { id, type, added, known, rows } = one;
      const agreement = this.store.get(id);
      if (agreement === undefined) continue;
      const unread = new Set(
        one.doubted.filter((target) => absent.has(target)),
      );
      const isOne = holdsOne(one.kind);
      if (isOne && one.isPurged)
        for (const target of added)
          if (unread.has(target)) rows.set(target, undefined);
      // Of a type that allows several, a connector may keep to one: a new place
      // is where the vendor moved the row itself.
      const isMoved =
        added.length > 0 &&
        one.said.some((target) => {
          const key = keyOf(target);
          const row = found.get(key);
          return (
            !one.before.includes(key) &&
            (row === undefined ? !purged.has(key) : !known.has(row.id))
          );
        });
      const next = agreeSentEdges(agreement, type, rows, {
        holdsOne: isOne,
        ruledOut: isOne ? one.said.length > 0 : isMoved,
        unread: one.isOff ? unread : new Set(),
      });
      this.store.set(id, {
        ...next,
        waiting: {
          [connectionsKey]: new Date().toISOString(),
          ...next.waiting,
        },
      });
      this.rowOf(id)?.rows.marked.add(id);
    }
  }

  private async plan(
    found: { item: Item; spec: Spec },
    agreement: Agreement,
    type: string,
    stated: readonly Target[] | undefined,
    edges: readonly Edge[],
    entry: Entry | undefined,
    carried: ReadonlySet<string>,
    checkpoint: boolean,
    changedAt: string | undefined,
  ): Promise<Plan | undefined> {
    const { item, spec } = found;
    const kind = this.kinds.get(type);
    const wished = wishes(agreement, type);
    const waitedAt = agreement.pendingAt?.[type] ?? {};
    const said = saidOf(agreement, type, stated);
    const outside = (said ?? []).filter(
      (target) => kind?.to_type_constraints?.includes(target.type) !== true,
    );
    if (kind === undefined || outside.length > 0) {
      this.hooks.condition(
        `connection-refused:${item.id}:${type}`,
        `the vendor names ${type} connections from ${item.id} that the connector does not declare for their ends, so they are not written`,
      );
      this.hooks.unresolved?.();
      return undefined;
    }
    const agreedList = vendorConnections(agreement, type);
    const agreed = new Set(agreedList ?? []);
    const seeding = said !== undefined && agreedList === undefined;
    const before = agreement.refusals?.[type];
    const named = said ?? wished.map(targetOf);
    // Held back from an earlier run while Marfa's change to the target was
    // carried: written once it is not, whether or not the vendor names it again.
    const owed =
      said === undefined
        ? Object.keys(waitedAt)
            .filter((key) => !named.some((target) => keyOf(target) === key))
            .map(targetOf)
        : [];
    const { found: known, purged } = await this.resolve([...named, ...owed]);
    // A later scope may still bring a purged target back.
    const sought = checkpoint
      ? named
      : named.filter((target) => !purged.has(keyOf(target)));
    const held = sought.flatMap((target): [string, Item][] => {
      const row = known.get(keyOf(target));
      return row === undefined ? [] : [[keyOf(target), row]];
    });
    const live = held.filter(([, row]) => row.state !== "trashed");
    const binned = held.filter(([, row]) => row.state === "trashed");
    const wanted = new Set([
      ...(said === undefined ? agreed : []),
      ...live.map(([, row]) => row.id),
    ]);
    const vendors = new Set([
      ...agreed,
      ...wanted,
      ...binned.map(([, row]) => row.id),
    ]);
    const current = await this.own(edges, kind, vendors);
    const mirror =
      !this.isRetired(spec.type, type) &&
      (this.mirrored(spec, type) || seeding);
    // No edge is drawn to a row in the bin, so only one the row already holds
    // stays, or one a person removed, which is still to be carried.
    const standing = binned.filter(
      ([, row]) => current.has(row.id) || (!mirror && agreed.has(row.id)),
    );
    for (const [, row] of standing) wanted.add(row.id);
    const resolved = new Map([...live, ...standing]);
    const absent = sought
      .map((target) => keyOf(target))
      .filter((key) => !resolved.has(key));
    // Which of the targets agreed the vendor still names can't be told while it
    // names one that the key can't read, nor whether a person removed one.
    const unread = absent.some((key) => this.isOff(targetOf(key).type));
    if (unread) {
      // Nor whether it was the change sent that took out one still marked so.
      for (const target of agreement.edges?.sent?.[type]?.removed ?? [])
        if (agreed.has(target)) wanted.add(target);
      for (const target of await this.absent(
        [...agreed].filter(
          (target) => !wanted.has(target) && (current.has(target) || !mirror),
        ),
      ))
        wanted.add(target);
    }
    // Nor which of them it is that the vendor names, once a purge left only its key.
    if (!mirror && named.some((target) => purged.has(keyOf(target))))
      for (const target of agreed) if (!current.has(target)) wanted.add(target);
    const refused = new Map<string, number | undefined>(
      before?.targets
        .filter((key) => absent.includes(key))
        .map((key) => [key, undefined]),
    );
    // An edge a purge took is no change a person made: it is let go, never
    // put back.
    if (said === undefined && mirror) {
      const gone = await this.absent(
        [...agreed].filter((target) => !current.has(target)),
      );
      for (const target of gone) wanted.delete(target);
    }
    // Where only the vendor held one as agreed, the row's is a person's since.
    const own = agreement.connections?.[type] ?? [];
    // Where each side put an item that has one place. One that a side only took
    // out has no conflict with the other's move, which takes it out too.
    const drawn =
      mirror || !(holdsOne(kind) || this.onePlace.has(type))
        ? []
        : [...current.values()].filter((edge) => !own.includes(edge.to_id));
    // The vendor can't be asked to put it in a place that it doesn't have.
    const atVendor = await this.told(
      [...this.lanes.values()].flatMap(({ rows }) =>
        drawn.flatMap((edge) => rows.known(edge.to_id) ?? []),
      ),
    );
    const mine = drawn.filter(
      ({ to_id: to }) => vendors.has(to) || atVendor.has(to),
    );
    const theirs =
      mine.length === 0 || said === undefined || unread
        ? []
        : said.filter((target) => {
            const row = known.get(keyOf(target))?.id ?? "";
            return (
              !wished.includes(keyOf(target)) &&
              !agreed.has(row) &&
              !current.has(row)
            );
          });
    // What an item was made again with is older than the item, but no older than
    // when that was noted.
    const movedAt = [
      own.length === 0 ? agreement.waiting?.[connectionsKey] : undefined,
      ...mine.map((edge) => edge.updated_at),
    ].reduce((one, other) => (laterThan(other, one) ? other : one));
    // One that Marfa can't draw is being deleted, and the item with it.
    const takesTheirs =
      theirs.length > 0 &&
      this.timedMoves.has(type) &&
      laterThan(changedAt, movedAt) &&
      theirs.every(
        (target) =>
          !purged.has(keyOf(target)) &&
          known.get(keyOf(target))?.state !== "trashed",
      );
    const add =
      mine.length > 0 && !takesTheirs
        ? []
        : [...wanted].filter(
            (target) => !current.has(target) && (mirror || !agreed.has(target)),
          );
    const remove = [...current]
      .filter(
        ([target, edge]) =>
          !wanted.has(target) &&
          (mirror ||
            (agreed.has(target) && own.includes(target)) ||
            (takesTheirs && mine.includes(edge))),
      )
      .map(([target, edge]): [string, string] => [target, edge.id]);
    const told = new Map<string, { key: string; position: number }>();
    const pendingAt: Record<string, number> = {};
    for (const target of sought) {
      const key = keyOf(target);
      const position = said === undefined ? waitedAt[key] : target.position;
      if (position === undefined || !takesPosition(kind)) continue;
      const row = resolved.get(key);
      if (row === undefined) pendingAt[key] = position;
      else told.set(row.id, { key, position });
    }
    for (const target of owed) {
      const key = keyOf(target);
      const row = known.get(key);
      const position = waitedAt[key];
      if (row !== undefined && position !== undefined && wanted.has(row.id))
        told.set(row.id, { key, position });
    }
    const placed = new Map<string, number>();
    const place: Edge[] = [];
    let moved = false;
    for (const [target, { key, position }] of told) {
      const edge = current.get(target);
      // A connection the vendor adds is drawn with its position, held or not.
      if (edge === undefined) {
        if (add.includes(target)) placed.set(target, position);
        continue;
      }
      const now = positionOn(edge);
      const waits = carried.has(carriedKey(type, target));
      if (now === position && waits) continue;
      const agreedAt = agreedPosition(agreement, type, target);
      const wishedAt = wished.includes(key) ? waitedAt[key] : undefined;
      const was =
        agreedAt ??
        (wishedAt === undefined || now === null
          ? undefined
          : { marfa: wishedAt, vendor: wishedAt });
      const changed = was?.vendor !== position;
      if (now !== position) {
        // Unchanged at the vendor, Marfa's own move is carried; changed on
        // both sides since they agreed, Marfa's stands and is carried.
        if (!mirror && (!changed || (was !== undefined && now !== was.marfa))) {
          if (agreedAt === undefined) placed.set(target, position);
          continue;
        }
        if (waits) {
          pendingAt[key] = position;
          const owedBefore =
            waitedAt[key] !== undefined &&
            agreement.pending?.[type]?.includes(key) !== true;
          const heldKey = `${item.id} ${type} ${key}`;
          if (owedBefore && !this.heldThisRun.has(heldKey))
            this.hooks.condition(
              `positions-held:${type}:${target}`,
              `the vendor's positions of the ${type} connections into ${target} have waited more than one run behind a change made in Marfa that is not yet carried`,
            );
          else this.heldThisRun.add(heldKey);
          continue;
        }
        place.push(edge);
        moved ||= !changed;
      }
      placed.set(target, position);
    }
    const diverged =
      moved ||
      [...current.keys()].some(
        (target) => !agreed.has(target) && !wanted.has(target),
      ) ||
      [...agreed].some((target) => wanted.has(target) && !current.has(target));
    // Where the two sides were settled apart, each keeps its own but for what
    // the vendor changed since.
    const settledApart =
      !takesTheirs &&
      agreement.apart?.[type] !== undefined &&
      !this.mirrored(spec, type);
    return {
      item,
      ...(entry !== undefined && { entry }),
      type,
      add,
      remove,
      ...(theirs.length > 0 && {
        conflict: takesTheirs
          ? { moveLost: mine.map((edge) => `${edge.to_id} by ${type}`) }
          : {
              moveKept: theirs.map(
                (target) =>
                  `${known.get(keyOf(target))?.id ?? notInMarfa} by ${type}`,
              ),
            },
      }),
      kept: new Set(
        settledApart
          ? [
              ...own.filter(
                (target) => wanted.has(target) || !agreed.has(target),
              ),
              ...[...wanted].filter((target) => !agreed.has(target)),
            ]
          : wanted,
      ),
      ...(settledApart && { vendor: new Set(wanted) }),
      keys: new Map([...resolved].map(([key, row]) => [row.id, key])),
      unresolved: (unread && said !== undefined
        ? [allKey, ...sought.map(keyOf)]
        : absent
      ).filter((key) => !refused.has(key)),
      refused,
      before,
      unkept: said === undefined ? (before?.more ?? 0) : 0,
      placed,
      place,
      pendingAt,
      putBack: this.mirrored(spec, type) && !seeding && diverged,
      ...(seeding && { seeds: [...current.keys()] }),
    };
  }

  // Another's, e.g. a note's attached file, isn't the connector's.
  private async own(
    edges: readonly Edge[],
    kind: ConnectionDefinition,
    known: ReadonlySet<string>,
    placing = false,
    read = (ids: readonly string[]) => this.rows(ids),
  ): Promise<Map<string, Edge>> {
    // References, excerpts, notes about a row, what a row was derived from
    // and a file's attachments are shared with links people make themselves,
    // even between the connector's own types. Only its agreed or requested
    // targets belong to this connector's reconciliation, and, for a create the
    // connection places, the edges it is made under.
    const ofType = edges.filter(
      (edge) =>
        edge.edge_type === kind.id &&
        (placing || !sharedWithPeople.has(kind.id) || known.has(edge.to_id)),
    );
    const unknown = ofType
      .map((edge) => edge.to_id)
      .filter((target) => !known.has(target));
    const rows = await read(unknown);
    return new Map(
      ofType
        .filter((edge) => {
          if (known.has(edge.to_id)) return true;
          const row = rows.get(edge.to_id);
          return (
            row !== undefined &&
            kind.to_type_constraints?.includes(row.type) === true
          );
        })
        .map((edge) => [edge.to_id, edge]),
    );
  }

  async standing(
    item: Item,
    spec: Spec,
    agreement: Agreement,
    edges: readonly Edge[],
  ): Promise<Record<string, Record<string, number | null>>> {
    const standing: Record<string, Record<string, number | null>> = {};
    for (const type of this.typesFrom(item.type)) {
      const kind = this.kinds.get(type);
      const agreed = agreement.connections?.[type];
      if (
        kind === undefined ||
        agreed === undefined ||
        this.mirrored(spec, type)
      )
        continue;
      const own = await this.own(edges, kind, new Set(agreed));
      standing[type] = Object.fromEntries(
        [...own].map(([target, edge]) => [target, positionOn(edge)]),
      );
    }
    return standing;
  }

  // The targets that a connection carried from Marfa in this run reaches,
  // leaves or moves within. The vendor's positions into them wait until it is
  // carried, so a connector places Marfa's moves against Marfa's order alone.
  // A row in the bin carries none until its restore.
  private async carriedInto(ids: readonly string[]): Promise<Set<string>> {
    const held = new Set<string>();
    const waiting = ids.filter(
      (id) => this.store.get(id)?.waiting?.[connectionsKey] !== undefined,
    );
    if (waiting.length === 0 || ![...this.kinds.values()].some(takesPosition))
      return held;
    for (const [id, { item, edges }] of await this.edgesOf(waiting)) {
      const agreement = this.store.get(id);
      const spec = this.lanes.get(item.type)?.spec;
      if (
        agreement === undefined ||
        spec === undefined ||
        item.state === "trashed"
      )
        continue;
      const row = forRow(spec, item);
      for (const type of this.typesFrom(item.type)) {
        const kind = this.kinds.get(type);
        const agreedList = agreement.connections?.[type];
        if (
          kind === undefined ||
          agreedList === undefined ||
          !takesPosition(kind) ||
          this.mirrored(row, type)
        )
          continue;
        const agreed = new Set(agreedList);
        const current = await this.own(edges, kind, agreed);
        for (const target of agreed)
          if (!current.has(target)) held.add(carriedKey(type, target));
        for (const [target, edge] of current) {
          const was = agreedPosition(agreement, type, target);
          if (
            !agreed.has(target) ||
            (was !== undefined && positionOn(edge) !== was.marfa)
          )
            held.add(carriedKey(type, target));
        }
      }
    }
    return held;
  }

  // Those of the two-way connections agreed that the row no longer holds.
  async removed(
    item: Item,
    spec: Spec,
    agreed: Readonly<Record<string, readonly string[]>>,
    edges: readonly Edge[],
  ): Promise<Record<string, string[]>> {
    const removed: Record<string, string[]> = {};
    for (const type of this.typesFrom(item.type)) {
      const kind = this.kinds.get(type);
      const was = agreed[type];
      if (kind === undefined || was === undefined || this.mirrored(spec, type))
        continue;
      const own = await this.own(edges, kind, new Set(was));
      removed[type] = was.filter((target) => !own.has(target));
    }
    return removed;
  }

  async differ(
    item: Item,
    agreement: Agreement,
    edges: readonly Edge[],
  ): Promise<boolean> {
    for (const type of this.typesFrom(item.type)) {
      const kind = this.kinds.get(type);
      if (kind === undefined) continue;
      const agreed = new Set(agreement.connections?.[type] ?? []);
      const current = await this.own(edges, kind, agreed);
      if (
        current.size !== agreed.size ||
        [...agreed].some((target) => !current.has(target)) ||
        [...current].some(([target, edge]) => {
          const was = agreedPosition(agreement, type, target);
          return was !== undefined && positionOn(edge) !== was.marfa;
        })
      ) {
        return true;
      }
    }
    return false;
  }

  // Every edge across the rows is removed before any is drawn: an edge a person
  // moved from one row to another leaves the row it reached before the row it
  // left draws it again, which a target holding one edge needs.
  async putBack(
    rows: readonly {
      item: Item;
      spec: Spec;
      agreement: Agreement;
      edges: readonly Edge[];
    }[],
  ): Promise<Map<string, Agreement>> {
    const plans: {
      item: Item;
      type: string;
      agreement: Agreement;
      add: string[];
      remove: [string, string][];
      place: Edge[];
      kept: Set<string>;
      refused: Map<string, number | undefined>;
      why?: string;
      landed: boolean;
    }[] = [];
    for (const { item, spec, agreement, edges } of rows) {
      for (const type of this.typesFrom(item.type)) {
        const agreedList = agreement.connections?.[type];
        if (!this.mirrored(spec, type)) continue;
        // Nothing agreed on a two-way kind: the vendor's set is taken when it
        // next names one.
        if (spec.twoWay && agreedList === undefined) continue;
        const kind = this.kinds.get(type);
        if (kind === undefined) continue;
        const agreed = new Set(agreedList ?? []);
        const current = await this.own(edges, kind, agreed);
        const add = [...agreed].filter((target) => !current.has(target));
        // One a person drew that the vendor names too is what waited.
        const wished = wishes(agreement, type);
        const remove = [...current]
          .filter(
            ([target]) =>
              !agreed.has(target) &&
              !wished.includes(this.keyOfRow(target) ?? ""),
          )
          .map(([target, edge]): [string, string] => [target, edge.id]);
        const place = [...current].flatMap(([target, edge]) => {
          const was = agreedPosition(agreement, type, target);
          return was === undefined || positionOn(edge) === was.marfa
            ? []
            : [edge];
        });
        if (add.length === 0 && remove.length === 0 && place.length === 0)
          continue;
        plans.push({
          item,
          type,
          agreement,
          add,
          remove,
          place,
          kept: new Set(agreed),
          refused: new Map(
            agreement.refusals?.[type]?.targets.map((key) => [key, undefined]),
          ),
          landed: false,
        });
      }
    }
    for (const plan of plans) {
      for (const [target, edge] of plan.remove) {
        if (await this.disconnect(edge, plan.item, plan.type, target))
          plan.landed = true;
        else plan.kept.add(target);
      }
    }
    // A target purged meanwhile is let go, which no person changed.
    const gone = await this.absent([
      ...new Set(plans.flatMap((plan) => plan.add)),
    ]);
    const adds = plans.flatMap((plan) =>
      plan.add
        .filter((target) => !gone.has(target))
        .map((target) => ({ plan, target })),
    );
    const at = (plan: (typeof plans)[number], target: string) =>
      agreedPosition(plan.agreement, plan.type, target)?.marfa ?? undefined;
    const refused = await this.link(
      adds.map(({ plan, target }) => ({
        item: plan.item,
        type: plan.type,
        target,
        position: at(plan, target),
      })),
    );
    for (const { plan, target } of adds) {
      const one = refused.find(
        ({ id, type, target: to }) =>
          id === plan.item.id && type === plan.type && to === target,
      );
      if (one === undefined) {
        plan.landed = true;
        continue;
      }
      plan.kept.delete(target);
      const key = this.keyOfRow(target);
      if (key !== undefined) plan.refused.set(key, at(plan, target));
      if (one.why !== undefined) plan.why = one.why;
    }
    const missed = await this.reposition(
      plans.flatMap((plan) =>
        plan.place.map((edge) => ({
          item: plan.item,
          type: plan.type,
          edge,
          position: at(plan, edge.to_id) ?? null,
        })),
      ),
    );
    for (const plan of plans) {
      if (plan.place.some((edge) => !missed.has(edge.id))) plan.landed = true;
    }
    for (const plan of plans) {
      for (const target of plan.add)
        if (gone.has(target)) plan.kept.delete(target);
    }
    const next = new Map(rows.map((row) => [row.item.id, row.agreement]));
    for (const { item, spec } of rows) {
      const own = plans.filter((plan) => plan.item.id === item.id);
      if (own.length === 0) continue;
      if (
        spec.policy !== undefined &&
        (await this.freshOwned(item.id)) === undefined
      )
        continue;
      for (const plan of own) {
        const agreement = next.get(item.id);
        if (agreement === undefined) continue;
        const { type, kept } = plan;
        if (plan.landed) this.putBackCondition(item.id, type);
        const before = agreement.refusals?.[type];
        next.set(
          item.id,
          this.keeping(
            {
              pending: agreement.pending?.[type] ?? [],
              at: agreement.pendingAt?.[type] ?? {},
            },
            plan.refused,
            {
              why: plan.why ?? before?.why ?? "",
              more: before?.more ?? 0,
              tried: before?.tried,
            },
            (waits) => this.agreeOn(agreement, type, kept, waits),
          ),
        );
      }
    }
    return next;
  }

  // One write for each connection type, so a stop leaves the type as it stood
  // or as put back, never between: the one edge added is removed, the one
  // removed drawn again, a moved one moved back, and anything more sets the
  // row's edges of the type whole. Where the row holds an edge of the type to a
  // row the key cannot read, which no whole set may name, the edges are drawn
  // again and then removed one by one.
  async putBackDeclined(
    item: Item,
    undo: Undo,
    edges: readonly Edge[],
  ): Promise<{ landed: string[]; waits: string[] }> {
    const landed: string[] = [];
    const waits: string[] = [];
    for (const [type, { remove, redraw, place }] of Object.entries(undo)) {
      const kind = this.kinds.get(type);
      if (kind === undefined) continue;
      const current = await this.own(
        edges,
        kind,
        new Set([...remove, ...redraw]),
      );
      const removing = remove.filter((target) => current.has(target));
      // A target purged meanwhile is not drawn again; the vendor's next
      // entry says where the row sits.
      const absent = redraw.filter((target) => !current.has(target));
      const gone = await this.absent(absent);
      const drawing = absent.filter((target) => !gone.has(target));
      let done =
        removing.length === 0 && drawing.length === 0
          ? undefined
          : await this.undoOnce(item, kind, edges, current, removing, drawing);
      if (done !== false && Object.keys(place).length > 0) {
        // Read again: a redrawn edge holds no position until it is given one.
        const now = await this.own(
          (await this.edgesOf([item.id])).get(item.id)?.edges ?? [],
          kind,
          new Set(Object.keys(place)),
        );
        const writes = Object.entries(place).flatMap(([target, position]) => {
          const edge = now.get(target);
          return edge === undefined || positionOn(edge) === position
            ? []
            : [{ item, type, edge, position }];
        });
        if (writes.length > 0)
          done = (await this.reposition(writes)).size === 0;
      }
      if (done !== undefined) (done ? landed : waits).push(type);
    }
    return { landed, waits };
  }

  private async undoOnce(
    item: Item,
    kind: ConnectionDefinition,
    edges: readonly Edge[],
    current: ReadonlyMap<string, Edge>,
    removing: readonly string[],
    drawing: readonly string[],
  ): Promise<boolean> {
    const [taken] = removing;
    const [drawn] = drawing;
    if (removing.length === 1 && drawing.length === 0 && taken !== undefined) {
      const edge = current.get(taken);
      return (
        edge !== undefined &&
        (await this.disconnect(edge.id, item, kind.id, taken))
      );
    }
    if (removing.length === 0 && drawing.length === 1 && drawn !== undefined) {
      return await this.drawBack(item, kind.id, [drawn]);
    }
    const wire = wireOf(kind.id);
    // Where the row holds one edge of the kind, its far end moves.
    const movable = holdsOne(kind);
    const moved =
      removing.length === 1 && drawing.length === 1 && movable
        ? current.get(taken ?? "")
        : undefined;
    if (moved === undefined && wire.inbound) {
      // Several edges into the row are held by the rows at their other
      // end, which no one write sets.
      return false;
    }
    if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
    const found = this.rowOf(item.id);
    if (found !== undefined && suspended(found.spec, found.item)) {
      this.hooks.omitted?.();
      return false;
    }
    const named = [...removing, ...drawing].join(", ");
    // By edge, since a person may have drawn another to the same row since.
    const undone = new Map(
      removing.flatMap((target) => {
        const edge = current.get(target);
        return edge === undefined ? [] : [[edge.id, target] as const];
      }),
    );
    try {
      if (moved !== undefined && drawn !== undefined) {
        if ((await this.freshOwned(item.id)) === undefined) return false;
        await this.marfa.moveEdge(
          moved.id,
          moved.version,
          wire.inbound ? "from_id" : "to_id",
          drawn,
        );
        return true;
      }
      const whole = await this.setWhole(
        item,
        wire.edge,
        kind.id,
        undone,
        drawing,
      );
      if (whole !== "unreadable") return whole;
    } catch (error) {
      if (
        !(error instanceof Refusal) ||
        error.status === undefined ||
        causeOf(error) !== "refused"
      )
        throw error;
      this.refused(item, kind.id, named, `${error.code}, ${error.detail}`);
      return false;
    }
    return await this.edgeByEdge(item, kind.id, undone, drawing);
  }

  // A stop between leaves the row holding both, which the next run reads as the
  // declined addition alone: never a removal no one made.
  private async edgeByEdge(
    item: Item,
    type: string,
    removing: ReadonlyMap<string, string>,
    drawing: readonly string[],
  ): Promise<boolean> {
    if (!(await this.drawBack(item, type, drawing))) return false;
    let done = true;
    for (const [edge, target] of removing)
      if (!(await this.disconnect(edge, item, type, target))) done = false;
    return done;
  }

  private async drawBack(
    item: Item,
    type: string,
    targets: readonly string[],
  ): Promise<boolean> {
    const refused = await this.link(
      targets.map((target) => ({ item, type, target })),
    );
    for (const { target, why } of refused)
      if (why !== undefined) this.refused(item, type, target, why);
    return refused.length === 0;
  }

  // The item's version doesn't cover its edges. Marfa checks the outbound
  // edge IDs and versions separately (`edges/inline-read-stale`).
  // A target the key can't read rules out a whole list, even for a kept edge.
  private async setWhole(
    item: Item,
    edgeType: string,
    type: string,
    removing: ReadonlyMap<string, string>,
    drawing: readonly string[],
  ): Promise<boolean | "unreadable"> {
    for (let attempt = 0; ; attempt += 1) {
      const found = await this.freshOwned(item.id);
      if (found === undefined) return false;
      const fresh =
        found.spec.policy === undefined
          ? await this.marfa.item(item.id)
          : found.item;
      if (fresh === undefined || fresh.state === "trashed") return false;
      const edges = (await this.edgesOf([item.id])).get(item.id)?.edges ?? [];
      const read = edges.filter(
        (edge) => edge.edge_type === type && edge.from_id === item.id,
      );
      const targets = new Set(
        read.filter(({ id }) => !removing.has(id)).map((edge) => edge.to_id),
      );
      for (const target of drawing) targets.add(target);
      for (const target of targets) {
        // A row in the bin reads as missing here too, which the edge by edge
        // writes put back as well.
        if ((await this.marfa.item(target)) === undefined) return "unreadable";
      }
      try {
        await this.marfa.setEdges(item.id, fresh.version, edgeType, read, [
          ...targets,
        ]);
        return true;
      } catch (error) {
        if (
          attempt > 0 ||
          !(error instanceof Refusal) ||
          error.code !== "version_conflict"
        )
          throw error;
      }
    }
  }

  // What `changes` answers of each of these rows, their edges and the rows at
  // the other end read for all of them at once.
  async changesOf(
    rows: readonly {
      readonly item: Item;
      readonly spec: Spec;
      readonly agreement: Agreement;
    }[],
  ): Promise<Map<string, Carried>> {
    const found = await this.edgesOf(rows.map(({ item }) => item.id));
    const differing = rows.flatMap(({ item, agreement }) =>
      differingIn(agreement, found.get(item.id)?.edges ?? []),
    );
    const others = await this.rows([...new Set(differing)]);
    await this.told([...others.values()]);
    const changes = new Map<string, Carried>();
    for (const { item, spec, agreement } of rows)
      changes.set(
        item.id,
        await this.changes(
          item,
          spec,
          agreement,
          found.get(item.id)?.edges ?? [],
          false,
          (ids) =>
            Promise.resolve(
              new Map(
                ids.flatMap((id) => {
                  const row = others.get(id);
                  return row === undefined ? [] : [[id, row]];
                }),
              ),
            ),
        ),
      );
    return changes;
  }

  async changes(
    item: Item,
    spec: Spec,
    agreement: Agreement,
    edges: readonly Edge[],
    created: boolean,
    read = (ids: readonly string[]) => this.rows(ids),
  ): Promise<Carried> {
    const connections: Record<string, Connected> = {};
    const agreed: Record<string, string[]> = { ...agreement.connections };
    const restore: Record<string, Record<string, number | null>> = {};
    let deferred = false;
    let unplaced = false;
    for (const type of this.typesFrom(item.type)) {
      const kind = this.kinds.get(type);
      const agreedList = agreement.connections?.[type];
      if (
        kind === undefined ||
        (agreedList === undefined && !created) ||
        (this.mirrored(spec, type) && !created)
      ) {
        continue;
      }
      // The vendor holds none of a create's, whatever an earlier try agreed.
      const was = new Set(created ? [] : (agreedList ?? []));
      const current = await this.own(
        edges,
        kind,
        new Set(agreedList ?? []),
        created && this.mirrored(spec, type),
        read,
      );
      const now = new Set(current.keys());
      const at = (target: string) => {
        const edge = current.get(target);
        return edge === undefined ? null : positionOn(edge);
      };
      const before = (target: string) =>
        agreedPosition(agreement, type, target)?.marfa;
      const added = [...now].filter((target) => !was.has(target));
      const removed = [...was].filter((target) => !now.has(target));
      if (created) agreed[type] = [];
      const moved = [...now].filter((target) => {
        const position = before(target);
        return (
          was.has(target) && position !== undefined && at(target) !== position
        );
      });
      if (added.length === 0 && removed.length === 0 && moved.length === 0)
        continue;
      const rows = await read([...added, ...removed, ...moved]);
      const atVendor = await this.told([...rows.values()]);
      const told = (target: string): Item | undefined => {
        const row = rows.get(target);
        return row !== undefined && atVendor.has(target) ? row : undefined;
      };
      const carried: Connected = {
        added: added.flatMap((target) => {
          const row = told(target);
          return row === undefined ? [] : [{ ...row, position: at(target) }];
        }),
        removed: removed.flatMap((target) => told(target) ?? []),
        moved: moved.flatMap((target) => {
          const item = told(target);
          return item === undefined ? [] : [{ item, position: at(target) }];
        }),
      };
      const places = Object.fromEntries(
        [...removed, ...moved].flatMap((target) => {
          const position = before(target);
          return position === undefined ? [] : [[target, position]];
        }),
      );
      if (Object.keys(places).length > 0) restore[type] = places;
      // Added to a target not yet at the vendor: carried once it is, and
      // a create a mirrored one places waits for it.
      const untold = added.some((target) => told(target) === undefined);
      // A target of a kind that is off is carried as removed once it is on.
      const unread = kind.to_type_constraints?.some((to) => this.isOff(to))
        ? removed.filter((target) => !rows.has(target))
        : [];
      deferred ||= untold || unread.length > 0;
      unplaced ||= untold && this.mirrored(spec, type);
      const next = new Set(was);
      for (const row of carried.added) next.add(row.id);
      for (const target of removed)
        if (!unread.includes(target)) next.delete(target);
      agreed[type] = [...next].sort();
      if (
        carried.added.length > 0 ||
        carried.removed.length > 0 ||
        carried.moved.length > 0
      ) {
        connections[type] = carried;
      }
    }
    return {
      connections,
      agreed,
      ...(Object.keys(restore).length > 0 && { restore }),
      deferred,
      unplaced,
    };
  }

  // What a journaled change leaves agreed, from what is agreed now: a read since
  // it was sent may have agreed on more.
  agreedAfter(
    sentOn: Agreement["connections"] = {},
    moved: JournaledCarried,
    now: Agreement["connections"] = {},
  ): JournaledCarried {
    const agreed: Record<string, string[]> = { ...now };
    for (const [type, to] of Object.entries(moved.agreed)) {
      const from = sentOn[type] ?? [];
      const left = (now[type] ?? from).filter(
        (target) => to.includes(target) || !from.includes(target),
      );
      const added = to.filter((target) => !from.includes(target));
      agreed[type] = [...new Set([...left, ...added])].sort();
    }
    return { ...moved, agreed };
  }

  // Of a row just linked to what a create or remake made, whose connections
  // there are unknown: each one that is carried counts as not yet carried.
  unknownAtVendor(spec: Spec, agreement: Agreement): Agreement {
    const types = this.typesFrom(spec.type);
    if (types.length === 0) return agreement;
    const connections = { ...agreement.connections };
    for (const type of types)
      if (!this.mirrored(spec, type)) connections[type] = [];
    const next: Agreement = {
      ...agreement,
      connections,
      waiting: {
        ...agreement.waiting,
        [connectionsKey]: new Date().toISOString(),
      },
    };
    Reflect.deleteProperty(next, "apart");
    return next;
  }

  private putBackCondition(id: string, type: string): void {
    this.hooks.condition(
      `connections-put-back:${id}:${type}`,
      `the ${type} connections of ${id} were changed in Marfa and put back from the vendor, which Marfa mirrors`,
    );
  }

  // Of the targets Marfa refused, as many as fit wait beside the others.
  private keeping(
    waits: Omit<Waits, "refusals">,
    refused: ReadonlyMap<string, number | undefined>,
    said: { why: string; more: number; tried: string | undefined },
    agree: (waits: Waits) => Agreement,
  ): Agreement {
    const keeps = (most: number): Agreement => {
      const kept = [...refused].slice(0, most);
      const over = new Set([...refused.keys()].slice(most));
      const more = said.more + over.size;
      return agree({
        pending: waits.pending,
        at: Object.fromEntries(
          [
            ...Object.entries(waits.at).filter(([key]) => !over.has(key)),
            ...kept,
          ].filter((one): one is [string, number] => one[1] !== undefined),
        ),
        refusals:
          kept.length === 0 && more === 0
            ? undefined
            : {
                targets: kept.map(([key]) => key),
                why: said.why,
                ...(more > 0 && { more }),
                ...(said.tried !== undefined && { tried: said.tried }),
              },
      });
    };
    let most = Math.min(refused.size, refusedKept);
    let next = keeps(most);
    while (most > 0 && !fits(next, restoreBytes)) next = keeps((most -= 1));
    return next;
  }

  // The targets by which the vendor may still hold a row that no longer has them.
  leftBy(agreement: Agreement, { agreed }: Pick<Carried, "agreed">): string[] {
    return Object.entries(agreed).flatMap(([type, targets]) =>
      [
        ...(vendorConnections(agreement, type) ?? []),
        ...(agreement.edges?.sent?.[type]?.added ?? []),
      ].filter((target) => !targets.includes(target)),
    );
  }

  // A person's change to the one connection of a type that a row may hold
  // takes the place of the one that waits.
  replaced(
    agreement: Agreement,
    type: string,
    { added, removed, moved }: Connected,
  ): Agreement {
    const kind = this.kinds.get(type);
    if (kind === undefined || !holdsOne(kind)) {
      const pending = agreement.pending?.[type];
      if (pending?.includes(allKey) !== true) return agreement;
      // What the vendor last named, with what it has since taken.
      const names = new Set(pending);
      const at = { ...agreement.pendingAt?.[type] };
      const key = ({ id }: Item): string => this.keyOfRow(id) ?? "";
      for (const item of removed) {
        names.delete(key(item));
        Reflect.deleteProperty(at, key(item));
      }
      for (const item of added) names.add(key(item));
      for (const { item, position } of [
        ...added.map((item) => ({ item, position: item.position })),
        ...moved,
      ])
        if (position !== null) at[key(item)] = position;
      return withWaits(agreement, type, {
        pending: [...names].filter((one) => one !== ""),
        at,
        refusals: agreement.refusals?.[type],
      });
    }
    const gone = wishes(agreement, type);
    return withWaits(agreement, type, {
      pending: [],
      at: Object.fromEntries(
        Object.entries(agreement.pendingAt?.[type] ?? {}).filter(
          ([key]) => !gone.includes(key),
        ),
      ),
      refusals: undefined,
    });
  }

  // From what still waits as the run ends, whatever was refused in it.
  sayRefused(): void {
    const byType = new Map<string, { row: string; refusals: Refusals }[]>();
    for (const [row, agreement] of this.store.agreements())
      for (const [type, refusals] of Object.entries(agreement.refusals ?? {})) {
        if (
          !this.kinds.has(type) ||
          this.rowOf(row)?.spec.unfit?.has(type) === true
        )
          continue;
        const held = byType.get(type) ?? [];
        held.push({ row, refusals });
        byType.set(type, held);
      }
    for (const [type, held] of byType) {
      const waits = held.flatMap(({ row, refusals: { targets, why } }) =>
        targets.map((target) => ({ row, target, why })),
      );
      const [first] = waits;
      if (waits.length <= refusedNamed) {
        for (const { row, target, why } of waits)
          this.hooks.condition(
            `connection-refused:${row}:${type}:${target}`,
            `Marfa refused the ${type} connection from ${row} to ${target}, so it waits and is tried again at each scheduled run: ${why}`,
          );
      } else if (first !== undefined) {
        const rows = new Set(waits.map(({ row }) => row)).size;
        this.hooks.condition(
          `connections-refused:${type}`,
          `Marfa refused ${String(waits.length)} ${type} connections from ${String(rows)} ${rows === 1 ? "item" : "items"}, so they wait and are tried again at scheduled runs. Where an item may hold only one such connection, remove the one it holds to let the vendor's in. The first is from ${first.row} to ${first.target}: ${first.why}`,
        );
      }
      const over = held.flatMap(({ row, refusals: { more = 0 } }) =>
        more > 0 ? [{ row, more }] : [],
      );
      const again =
        "that Marfa refused have no room to wait, so they are tried again only when the vendor next sends";
      if (over.length <= refusedNamed) {
        for (const { row, more } of over)
          this.hooks.condition(
            `connections-unkept:${row}:${type}`,
            `${String(more)} more ${type} connections from ${row} ${again} the item`,
          );
      } else {
        const more = over.reduce((sum, one) => sum + one.more, 0);
        this.hooks.condition(
          `connections-unkept:${type}`,
          `${String(more)} more ${type} connections from ${String(over.length)} items ${again} each item`,
        );
      }
    }
  }

  // Every target in one lookup, before each entry asks for its own.
  async know(entries: readonly Entry[]): Promise<void> {
    await this.resolve(
      entries.flatMap(({ connections }) =>
        Object.values(connections ?? {}).flat(),
      ),
    );
  }

  // All that the entry of a row connects it to, by each type that the vendor
  // changed since the two sides agreed.
  async newerOf(
    { id }: Pick<Item, "id">,
    spec: Spec,
    agreement: Agreement,
    named: Entry["connections"] = {},
  ): Promise<Readonly<Record<string, readonly NewerTarget[]>>> {
    const newer: Record<string, NewerTarget[]> = {};
    for (const [type, targets] of Object.entries(named)) {
      if (
        !spec.connections.has(type) ||
        spec.unfit?.has(type) === true ||
        targets.some((target) => this.isOff(target.type))
      )
        continue;
      const pending = agreement.pending?.[type] ?? [];
      const { found, purged } = await this.resolve([
        ...targets,
        ...pending.filter((key) => key !== allKey).map(targetOf),
      ]);
      const rows = targets.flatMap((target) => found.get(keyOf(target)) ?? []);
      if (this.symmetric.has(type))
        await this.store.fetch(rows.map((row) => row.id));
      const refused = agreement.refusals?.[type]?.targets ?? [];
      const agreed = new Set(vendorConnections(agreement, type));
      const now: NewerTarget[] = [];
      let isMoved = false;
      // Of one named twice, a read agrees the last.
      const once = new Map(targets.map((target) => [keyOf(target), target]));
      for (const [key, target] of once) {
        const { id: row, state } = found.get(key) ?? {};
        if (row === undefined && purged.has(key)) {
          now.push(key);
          continue;
        }
        // One that the other end holds is agreed there.
        if (
          row !== undefined &&
          this.symmetric.has(type) &&
          !agreed.has(row) &&
          this.claims(row, type, id)
        )
          continue;
        const { position } = target;
        const isAgreed =
          refused.includes(key) ||
          (row !== undefined && agreed.has(row)) ||
          // One that waits is agreed as it is until a run could have drawn it.
          ((row === undefined || state === "trashed") && pending.includes(key));
        const at =
          (row && agreedPosition(agreement, type, row)?.vendor) ??
          agreement.pendingAt?.[type]?.[key];
        isMoved ||= !isAgreed || (position !== undefined && position !== at);
        now.push(
          position === undefined ? (row ?? key) : [row ?? key, position],
        );
        if (row !== undefined) agreed.delete(row);
      }
      // One that a purge took is no change of the vendor's.
      if (!isMoved && agreed.size > 0)
        isMoved = (await this.rows([...agreed])).size > 0;
      if (isMoved) newer[type] = now;
    }
    return newer;
  }

  // Connects a row, now out of the bin, as a read of the vendor would have, but
  // leaves it as it is where Marfa can draw none of the vendor's. Answers those
  // left for a later run, as Marfa doesn't hold a target yet, unless it `gaveUp`.
  async takeNewer(
    id: string,
    { connections: newer = {}, changed_at: changedAt, sought: gaveUp }: Newer,
  ): Promise<NonNullable<Newer["connections"]>> {
    const all = Object.values(newer).flat().map(placeOf);
    const isKey = (at: string): boolean => at.includes(" ");
    const rows = await this.rows(
      all.flatMap(({ at }) => (isKey(at) ? [] : [at])),
    );
    const { found, purged } = await this.resolve(
      all.flatMap(({ at }) => (isKey(at) ? [targetOf(at)] : [])),
    );
    const isUnheld = (at: string): boolean =>
      isKey(at) && !found.has(at) && !purged.has(at);
    const rowOf = (at: string): Item | undefined =>
      rows.get(at) ?? found.get(at);
    const isApart = all.some(({ at }) => rowOf(at)?.state !== "active");
    const edges = isApart
      ? ((await this.edgesOf([id])).get(id)?.edges ?? [])
      : [];
    const ends = await this.rows(edges.map((edge) => edge.to_id));
    const named: Record<string, Target[]> = {};
    const waits: Record<string, readonly NewerTarget[]> = {};
    const drawn = this.typesFrom(this.rowOf(id)?.item.type ?? "");
    for (const [type, targets] of Object.entries(newer)) {
      if (!drawn.includes(type)) continue;
      const unheld = targets.map(placeOf).filter(({ at }) => isUnheld(at));
      if (unheld.length > 0 && gaveUp !== true) {
        waits[type] = targets;
        this.hooks.condition(
          `restore-waits:${id}`,
          `the restore of ${id} waits for the next run, since the vendor had connected it to ${unheld.map(({ at }) => targetOf(at).id).join(", ")} just before its trash, which Marfa doesn't hold yet`,
        );
        continue;
      }
      const held = edges.flatMap((edge) =>
        edge.edge_type === type ? [edge.to_id] : [],
      );
      const stated: Target[] = [];
      const lost: string[] = [];
      for (const { at, position } of targets.map(placeOf)) {
        const row = rowOf(at);
        const key = row && this.keyOfRow(row.id);
        const name = isKey(at) ? targetOf(at).id : at;
        // An edge stays on the row while its other end is in the bin.
        if (row?.state === "trashed" && !held.includes(row.id))
          lost.push(`${row.id}, which is in the bin`);
        else if (key !== undefined)
          stated.push({
            ...targetOf(key),
            ...(position !== undefined && { position }),
          });
        else
          lost.push(
            isUnheld(at)
              ? `${name}, which Marfa doesn't hold`
              : `${name}, which is gone from Marfa`,
          );
      }
      const keeps = lost.length > 0 && stated.length === 0;
      if (!keeps) named[type] = stated;
      if (lost.length === 0) continue;
      const left = held.filter(
        (one) => (ends.get(one)?.state ?? "trashed") !== "trashed",
      );
      this.hooks.condition(
        `restored-apart:${id}:${type}`,
        `the vendor had changed the ${type} connections of ${id} just before its trash, to ${lost.join(", and ")}, so its restore leaves ${
          !keeps
            ? `${lost.length > 1 ? "those" : "that one"} out`
            : left.length > 0
              ? `it connected to ${left.join(", ")} instead`
              : "it with none"
        }`,
      );
    }
    if (Object.keys(named).length > 0)
      await this.connect(new Map([[id, named]]), [], new Map(), [], {
        changedAt,
      });
    return waits;
  }

  private keyOfRow(id: string): string | undefined {
    for (const { spec, rows } of this.lanes.values()) {
      const row = rows.known(id);
      if (row === undefined) continue;
      const own =
        spec.link === undefined ? row.source_id : rows.linkOf(row.properties);
      return own === undefined ? undefined : keyOf({ type: row.type, id: own });
    }
    return undefined;
  }

  private agreeOn(
    agreement: Agreement,
    type: string,
    targets: ReadonlySet<string>,
    waits: Waits,
    vendor = targets,
    placed: ReadonlyMap<string, number> = new Map(),
  ): Agreement {
    let next = withConnections(
      withWaits(agreement, type, waits),
      type,
      targets,
      vendor,
    );
    const held = new Set([...targets, ...vendor]);
    for (const target of Object.keys(agreement.positions?.[type] ?? {}))
      if (!held.has(target))
        next = withPosition(next, type, target, null, null);
    for (const [target, position] of placed)
      next = withPosition(next, type, target, position, position);
    return next;
  }

  private async resolve(
    targets: readonly Target[],
  ): Promise<{ found: Map<string, Item>; purged: Set<string> }> {
    const found = new Map<string, Item>();
    const purged = new Set<string>();
    const byType = new Map<string, Target[]>();
    for (const target of targets) {
      byType.set(target.type, [...(byType.get(target.type) ?? []), target]);
    }
    for (const [type, named] of byType) {
      const rows = this.lanes.get(type)?.rows;
      if (rows === undefined) continue;
      const held = await rows.named(named.map((target) => target.id));
      for (const target of named) {
        const row = held.found.get(target.id);
        if (row !== undefined) found.set(keyOf(target), row);
        else if (held.purged.has(target.id)) purged.add(keyOf(target));
      }
    }
    return { found, purged };
  }

  private async rows(ids: readonly string[]): Promise<Map<string, Item>> {
    const [type] = this.lanes.keys();
    if (ids.length === 0 || type === undefined) return new Map();
    const found = await this.marfa.lookup(type, { ids });
    for (const item of found.data) this.lanes.get(item.type)?.rows.adopt(item);
    return new Map(found.data.map((item) => [item.id, item]));
  }

  private async absent(ids: readonly string[]): Promise<Set<string>> {
    const rows = await this.rows(ids);
    return new Set(ids.filter((id) => !rows.has(id)));
  }

  async placementOf(
    item: Pick<Item, "type">,
    spec: Spec,
    agreement: Agreement,
  ): Promise<Record<string, Item[]> | undefined> {
    const types = this.typesFrom(item.type).filter(
      (type) => spec.twoWay && spec.readOnly.has(type),
    );
    const ids = types.flatMap((type) => agreement.connections?.[type] ?? []);
    if (ids.length === 0) return undefined;
    const rows = await this.rows(ids);
    const told = await this.told([...rows.values()]);
    const placement = Object.fromEntries(
      types
        .map((type): [string, Item[]] => [
          type,
          (agreement.connections?.[type] ?? []).flatMap((id) => {
            const row = rows.get(id);
            return row !== undefined && told.has(id) ? [row] : [];
          }),
        ])
        .filter(([, rows]) => rows.length > 0),
    );
    return Object.keys(placement).length === 0 ? undefined : placement;
  }

  private async told(rows: readonly Item[]): Promise<Set<string>> {
    const told = new Set<string>();
    for (const { rows: lane } of this.lanes.values()) {
      for (const id of await lane.told(rows)) told.add(id);
    }
    return told;
  }

  private isOff(type: string): boolean {
    return this.lanes.get(type)?.spec.off !== undefined;
  }

  private rowOf(
    id: string,
  ): { item: Item; spec: Spec; rows: Rows } | undefined {
    for (const { spec, rows } of this.lanes.values()) {
      const item = rows.known(id);
      if (item !== undefined) return { item, spec, rows };
    }
    return undefined;
  }

  private readOwned(items: readonly Item[]): Promise<Map<string, Item>> {
    return this.rows([
      ...new Set(
        items
          .filter(({ id }) => this.rowOf(id)?.spec.policy !== undefined)
          .map(({ id }) => id),
      ),
    ]);
  }

  private async freshOwned(
    id: string,
    entry?: Entry,
    read: (id: string) => Item | undefined | Promise<Item | undefined> = (id) =>
      this.marfa.item(id),
  ): Promise<{ item: Item; spec: Spec } | undefined> {
    const found = this.rowOf(id);
    if (found !== undefined && suspended(found.spec, found.item, entry)) {
      this.hooks.omitted?.();
      return undefined;
    }
    if (found?.spec.policy === undefined) return found;
    const item = await read(id);
    if (
      item?.type !== found.spec.type ||
      item.state === "trashed" ||
      forRow(found.spec, item, entry).owned === false
    ) {
      this.hooks.omitted?.();
      return undefined;
    }
    this.lanes.get(item.type)?.rows.adopt(item);
    return { item, spec: found.spec };
  }

  private async guarded(
    item: Item,
    write: (fresh: Item) => Promise<void>,
    entry?: Entry,
    justRead = false,
  ): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      const found = await this.freshOwned(
        item.id,
        entry,
        justRead && attempt === 0 ? () => item : undefined,
      );
      if (found === undefined) return false;
      try {
        await write(found.item);
        return true;
      } catch (error) {
        if (
          attempt > 0 ||
          !(error instanceof Refusal) ||
          // A row that went to the bin keeps its version, and is refused as
          // one that is not there.
          (error.code !== "version_conflict" && error.code !== "item_not_found")
        )
          throw error;
      }
    }
  }

  private async disconnect(
    edge: string,
    item: Item,
    type: string,
    target: string,
    entry?: Entry,
  ): Promise<boolean> {
    if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
    const found = this.rowOf(item.id);
    if (found !== undefined && suspended(found.spec, found.item, entry)) {
      this.hooks.omitted?.();
      return false;
    }
    try {
      if (this.rowOf(item.id)?.spec.policy !== undefined) {
        // Read again first: Marfa removes an edge from a row in the bin, whose
        // version is the one it had out of it.
        return await this.guarded(
          item,
          (fresh) => this.marfa.disconnect(edge, fresh.version),
          entry,
        );
      }
      await this.marfa.disconnect(edge);
      return true;
    } catch (error) {
      if (!(error instanceof Refusal) || error.status === undefined) {
        throw error;
      }
      if (causeOf(error) !== "refused") throw error;
      this.refused(item, type, target, `${error.code}, ${error.detail}`);
      this.hooks.unresolved?.();
      return false;
    }
  }

  private async link(
    adds: readonly {
      item: Item;
      type: string;
      target: string;
      position?: number | undefined;
      entry?: Entry;
      again?: boolean;
    }[],
    justRead = false,
  ): Promise<Unlinked[]> {
    if (adds.length === 0) return [];
    if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
    const refused: Unlinked[] = [];
    const plain = [];
    for (const add of adds) {
      const left = this.triesLeft.get(add.type) ?? refusedAgain;
      if (add.again === true && (!this.tryAgain || left === 0)) {
        refused.push({ id: add.item.id, type: add.type, target: add.target });
        continue;
      }
      const found = this.rowOf(add.item.id);
      if (found !== undefined && suspended(found.spec, found.item, add.entry)) {
        this.hooks.omitted?.();
        refused.push({ id: add.item.id, type: add.type, target: add.target });
        continue;
      }
      if (this.rowOf(add.item.id)?.spec.policy === undefined) {
        plain.push(add);
        continue;
      }
      let why: string | undefined;
      try {
        if (
          await this.guarded(
            add.item,
            (fresh) =>
              this.marfa.connectExact(
                fresh,
                add.type,
                add.target,
                add.position === undefined
                  ? undefined
                  : { position: add.position },
              ),
            add.entry,
            justRead,
          )
        ) {
          // What stood in the way of the others may be gone too.
          this.triesLeft.delete(add.type);
          continue;
        }
      } catch (error) {
        if (!(error instanceof Refusal) || causeOf(error) !== "refused")
          throw error;
        why = refusalWords(error.code, error.detail);
        if (add.again === true) this.triesLeft.set(add.type, left - 1);
      }
      refused.push({
        id: add.item.id,
        type: add.type,
        target: add.target,
        why,
      });
    }
    const results = await this.marfa.connect(
      plain.map(({ item, type, target, position }) => {
        const wire = wireOf(type);
        return {
          ...(wire.inbound
            ? { from_id: target, to_id: item.id }
            : { from_id: item.id, to_id: target }),
          edge_type: wire.edge,
          ...(position !== undefined && { properties: { position } }),
        };
      }),
    );
    for (const result of results) {
      const add = plain[result.index];
      if (result.outcome !== "errored" || add === undefined) continue;
      refused.push({
        id: add.item.id,
        type: add.type,
        target: add.target,
        why: refusalWords(
          result.error?.code ?? "unknown",
          result.error?.message ?? "",
        ),
      });
    }
    return refused;
  }

  // Each write names the edge's version as read, so one a person changed or
  // removed since is left as it is; the edges not written are returned. Never
  // `/edges/bulk`, which draws a new edge where the one read is gone.
  private async reposition(
    writes: readonly {
      item: Item;
      type: string;
      edge: Edge;
      position: number | null;
      entry?: Entry;
    }[],
  ): Promise<Set<string>> {
    const missed = new Set<string>();
    for (const write of writes) {
      if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
      const found = this.rowOf(write.item.id);
      if (
        found !== undefined &&
        suspended(found.spec, found.item, write.entry)
      ) {
        this.hooks.omitted?.();
        missed.add(write.edge.id);
        continue;
      }
      try {
        if (
          found?.spec.policy === undefined ||
          (await this.freshOwned(write.item.id, write.entry)) !== undefined
        ) {
          await this.marfa.placeEdge(
            write.edge.id,
            write.edge.version,
            write.position,
          );
          continue;
        }
      } catch (error) {
        if (!(error instanceof Refusal) || causeOf(error) !== "refused")
          throw error;
        if (
          error.code !== "version_conflict" &&
          error.code !== "edge_not_found"
        ) {
          this.refused(
            write.item,
            write.type,
            write.edge.to_id,
            `${error.code}, ${error.detail}`,
          );
          this.hooks.unresolved?.();
        }
      }
      missed.add(write.edge.id);
    }
    return missed;
  }

  private refused(item: Item, type: string, target: string, why: string) {
    this.hooks.condition(
      `connection-refused:${item.id}:${type}:${target}`,
      `the server refused the ${type} connection from ${item.id} to ${target}: ${why}`,
    );
  }
}

// `why` is left out of one that was not tried.
interface Unlinked {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly why?: string | undefined;
}

function refusalWords(code: string, detail: string): string {
  return capBytes(`${code}, ${detail}`, reasonBytes);
}

interface Plan {
  readonly item: Item;
  readonly entry?: Entry;
  readonly type: string;
  readonly add: readonly string[];
  readonly remove: readonly [string, string][];
  readonly conflict?: Conflicts;
  readonly kept: Set<string>;
  // What the vendor holds, where it is agreed to differ from `kept`.
  readonly vendor?: Set<string>;
  // The key of each target a row holds, by the row.
  readonly keys: ReadonlyMap<string, string>;
  readonly unresolved: readonly string[];
  readonly refused: Map<string, number | undefined>;
  readonly before: Refusals | undefined;
  readonly unkept: number;
  why?: string;
  tried?: string;
  // The position to agree for each target, once its edge holds it.
  readonly placed: Map<string, number>;
  // The edges to give the position `placed` names.
  readonly place: readonly Edge[];
  readonly pendingAt: Readonly<Record<string, number>>;
  readonly putBack: boolean;
  // What the row held of the type, where nothing was agreed for it.
  readonly seeds?: readonly string[];
}
