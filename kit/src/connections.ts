import {
  agreedPosition,
  vendorConnections,
  withConnections,
  withPosition,
  type Agreement,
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
import { fits, restoreBytes, type Store } from "./store.js";
import type { Updated } from "./watch.js";

export const connectionsKey = "@connections";

function keyOf(target: Target): string {
  return `${target.type} ${target.id}`;
}

function targetOf(key: string): Target {
  const at = key.indexOf(" ");
  return { type: key.slice(0, at), id: key.slice(at + 1) };
}

function placesOf(
  waits: ReadonlyMap<string, number | undefined>,
): Record<string, number> {
  return Object.fromEntries(
    [...waits].flatMap(([key, position]) =>
      position === undefined ? [] : [[key, position]],
    ),
  );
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

const inboundReads = 8;

// Of one connection type, beside the targets Marfa does not hold yet.
const refusedKept = 100;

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

// A listing of the edge type costs a request for every 500 edges of that type
// in the instance, the ones the key may not read included, and so serves many
// rows; one request for each row serves few. It is given up when it takes more
// pages than the rows would take requests, so a small run never costs more than
// twice the rows. Only the edges that point at a row asked about are kept.
async function readInbound(
  marfa: Marfa,
  reads: readonly Inbound[],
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
      group.length < listedFrom
        ? undefined
        : await marfa.edgesOfType(edgeType, group.length);
    if (listed !== undefined) {
      const into = new Map<string, Edge[]>();
      for (const edge of listed) {
        into.set(edge.to_id, [...(into.get(edge.to_id) ?? []), edge]);
      }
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
  );
  return found;
}

// An edge's other end can move only where the other holds one edge of the kind
// (`one-to-one` or `one-to-many`); an edge the row it reached has already
// agreed is a move a run has carried, or a change to the edge's properties. The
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
      if (
        wireOf(kind.id).edge !== edgeType ||
        (kind.cardinality !== "one-to-one" &&
          kind.cardinality !== "one-to-many") ||
        agreed(row)?.connections?.[kind.id]?.includes(other) === true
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

export class Connections {
  // The vendor's positions first held back in this run, by row, type and target.
  private readonly heldThisRun = new Set<string>();

  constructor(
    private readonly marfa: Marfa,
    private readonly kinds: ReadonlyMap<string, ConnectionDefinition>,
    private readonly lanes: ReadonlyMap<string, { spec: Spec; rows: Rows }>,
    private readonly store: Store,
    private readonly hooks: Hooks,
    private readonly signal: AbortSignal,
    private readonly retired: ReadonlySet<string> = new Set(),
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
  ): Promise<Map<string, { item: Item; edges: Edge[] }>> {
    const [type] = this.lanes.keys();
    if (ids.length === 0 || type === undefined) return new Map();
    return readEdges(this.marfa, type, ids, this.kinds.values());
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

  // Removals go first, so a target with one source moves, not refused.
  async connect(
    named: ReadonlyMap<string, Readonly<Record<string, readonly Target[]>>>,
    retry: readonly string[],
    incoming: ReadonlyMap<string, Entry> = new Map(),
    carrying: readonly string[] = [],
    { checkpoint = false }: { checkpoint?: boolean } = {},
  ): Promise<void> {
    // One waiting since before the mapping dropped its type goes on waiting.
    const waitingOn = (id: string): string[] => {
      const unfit = this.rowOf(id)?.spec.unfit;
      const { pending, pendingAt } = this.store.get(id) ?? {};
      return [
        ...Object.keys(pending ?? {}),
        ...Object.keys(pendingAt ?? {}),
      ].filter((type) => unfit?.has(type) !== true);
    };
    const ids = [...new Set([...named.keys(), ...retry])].filter(
      (id) =>
        this.rowOf(id)?.item.state !== "trashed" &&
        (Object.keys(named.get(id) ?? {}).length > 0 ||
          waitingOn(id).length > 0),
    );
    const edges = await this.edgesOf(ids);
    const asRead = (id: string) => edges.get(id)?.item;
    const carried = await this.carriedInto(carrying);
    const plans: Plan[] = [];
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
        );
        if (plan !== undefined) plans.push(plan);
      }
    }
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
    const adds = plans.flatMap((plan) =>
      plan.add.map((target) => ({ plan, target })),
    );
    for (const refused of await this.link(
      adds.map(({ plan, target }) => ({
        item: plan.item,
        type: plan.type,
        target,
        position: plan.placed.get(target),
        ...(plan.entry !== undefined && { entry: plan.entry }),
      })),
      true,
    )) {
      const plan = plans.find(
        ({ item, type }) => item.id === refused.id && type === refused.type,
      );
      if (plan === undefined) continue;
      plan.refused.set(refused.target, plan.placed.get(refused.target));
      plan.kept.delete(refused.target);
      plan.vendor?.delete(refused.target);
      plan.placed.delete(refused.target);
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
      const agreement = this.store.get(plan.item.id);
      if (agreement === undefined) continue;
      const next = this.keeping(plan.item, plan.type, plan.refused, (waits) =>
        this.agreeOn(
          agreement,
          plan.type,
          plan.kept,
          [...plan.unresolved, ...waits.keys()],
          plan.vendor,
          {
            at: plan.placed,
            pending: { ...plan.pendingAt, ...placesOf(waits) },
          },
        ),
      );
      if (JSON.stringify(next) !== JSON.stringify(agreement)) {
        this.store.set(plan.item.id, next);
      }
      if (plan.putBack) this.putBackCondition(plan.item.id, plan.type);
      if (plan.seeded) {
        this.hooks.condition(
          `connections-seeded:${plan.item.id}:${plan.type}`,
          `the ${plan.type} connections of ${plan.item.id} had nothing agreed, so they took the vendor's and nothing was carried back`,
        );
      }
    }
  }

  private async plan(
    found: { item: Item; spec: Spec },
    agreement: Agreement,
    type: string,
    said: readonly Target[] | undefined,
    edges: readonly Edge[],
    entry: Entry | undefined,
    carried: ReadonlySet<string>,
    checkpoint: boolean,
  ): Promise<Plan | undefined> {
    const { item, spec } = found;
    const kind = this.kinds.get(type);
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
    const named = said ?? (agreement.pending?.[type] ?? []).map(targetOf);
    const waitedAt = agreement.pendingAt?.[type] ?? {};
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
    const current = await this.own(
      edges,
      kind,
      new Set([...agreed, ...wanted, ...binned.map(([, row]) => row.id)]),
    );
    // No edge is drawn to a row in the bin, so only one the row already holds stays.
    const standing = binned.filter(([, row]) => current.has(row.id));
    for (const [, row] of standing) wanted.add(row.id);
    const resolved = new Map([...live, ...standing]);
    const unresolved = sought
      .map((target) => keyOf(target))
      .filter((key) => !resolved.has(key));
    const mirror =
      !this.isRetired(spec.type, type) &&
      (this.mirrored(spec, type) || seeding);
    // An edge a purge took is no change a person made: it is let go, never
    // put back.
    if (said === undefined && mirror) {
      const gone = await this.absent(
        [...agreed].filter((target) => !current.has(target)),
      );
      for (const target of gone) wanted.delete(target);
    }
    const add = [...wanted].filter(
      (target) => !current.has(target) && (mirror || !agreed.has(target)),
    );
    const remove = [...current]
      .filter(
        ([target]) => !wanted.has(target) && (mirror || agreed.has(target)),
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
      const was = agreedPosition(agreement, type, target);
      const changed = was?.vendor !== position;
      if (now !== position) {
        // Unchanged at the vendor, Marfa's own move is carried; changed on
        // both sides since they agreed, Marfa's stands and is carried.
        if (!mirror && (!changed || (was !== undefined && now !== was.marfa)))
          continue;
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
      agreement.apart?.[type] !== undefined && !this.mirrored(spec, type);
    return {
      item,
      ...(entry !== undefined && { entry }),
      type,
      add,
      remove,
      kept: new Set(
        settledApart
          ? [
              ...(agreement.connections?.[type] ?? []).filter(
                (target) => wanted.has(target) || !agreed.has(target),
              ),
              ...[...wanted].filter((target) => !agreed.has(target)),
            ]
          : wanted,
      ),
      ...(settledApart && { vendor: new Set(wanted) }),
      unresolved,
      refused: new Map(),
      placed,
      place,
      pendingAt,
      putBack: this.mirrored(spec, type) && !seeding && diverged,
      seeded: seeding && remove.length > 0,
    };
  }

  // Another's, e.g. a note's attached file, isn't the connector's.
  private async own(
    edges: readonly Edge[],
    kind: ConnectionDefinition,
    known: ReadonlySet<string>,
    placing = false,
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
    const rows = await this.rows(unknown);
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
        const remove = [...current]
          .filter(([target]) => !agreed.has(target))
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
          refused: new Map(),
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
      if (
        refused.some(
          (one) =>
            one.id === plan.item.id &&
            one.type === plan.type &&
            one.target === target,
        )
      ) {
        plan.kept.delete(target);
        plan.refused.set(target, at(plan, target));
      } else plan.landed = true;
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
        if (plan.landed) this.putBackCondition(item.id, plan.type);
        next.set(
          item.id,
          this.keeping(item, plan.type, plan.refused, (waits) =>
            this.agreeOn(
              agreement,
              plan.type,
              plan.kept,
              [...(agreement.pending?.[plan.type] ?? []), ...waits.keys()],
              plan.kept,
              {
                at: new Map(),
                pending: {
                  ...agreement.pendingAt?.[plan.type],
                  ...placesOf(waits),
                },
              },
            ),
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
      return (
        (await this.link([{ item, type: kind.id, target: drawn }])).length === 0
      );
    }
    const wire = wireOf(kind.id);
    // Where the row holds one edge of the kind, its far end moves.
    const movable =
      kind.cardinality === "many-to-one" || kind.cardinality === "one-to-one";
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
        removing,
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
    return await this.edgeByEdge(item, kind.id, removing, drawing);
  }

  // A stop between leaves the row holding both, which the next run reads as the
  // declined addition alone: never a removal no one made.
  private async edgeByEdge(
    item: Item,
    type: string,
    removing: readonly string[],
    drawing: readonly string[],
  ): Promise<boolean> {
    const refused = await this.link(
      drawing.map((target) => ({ item, type, target })),
    );
    if (refused.length > 0) return false;
    const edges = (await this.edgesOf([item.id])).get(item.id)?.edges ?? [];
    let done = true;
    for (const target of removing) {
      const edge = edges.find(
        (one) =>
          one.edge_type === type &&
          one.from_id === item.id &&
          one.to_id === target,
      );
      if (
        edge !== undefined &&
        !(await this.disconnect(edge.id, item, type, target))
      )
        done = false;
    }
    return done;
  }

  // Sets the row's edges of the type whole from those read just before the
  // write, less the removed, with the drawn; each other edge of the type stays,
  // such as one a person drew meanwhile. The write names the version read and
  // is made once more where a field changed in between. Marfa refuses it where
  // the key cannot read a target, such as the owner's own row, so it is not
  // sent then and the answer is `unreadable`.
  private async setWhole(
    item: Item,
    edgeType: string,
    type: string,
    removing: readonly string[],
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
      const targets = new Set(
        edges
          .filter((edge) => edge.edge_type === type && edge.from_id === item.id)
          .map((edge) => edge.to_id)
          .filter((target) => !removing.includes(target)),
      );
      for (const target of drawing) targets.add(target);
      for (const target of targets) {
        // A row in the bin reads as missing here too, which the edge by edge
        // writes put back as well.
        if ((await this.marfa.item(target)) === undefined) return "unreadable";
      }
      try {
        await this.marfa.setEdges(item.id, fresh.version, edgeType, [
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

  async changes(
    item: Item,
    spec: Spec,
    agreement: Agreement,
    edges: readonly Edge[],
    created: boolean,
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
      const rows = await this.rows([...added, ...removed, ...moved]);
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
      deferred ||= untold;
      unplaced ||= untold && this.mirrored(spec, type);
      const next = new Set(was);
      for (const row of carried.added) next.add(row.id);
      for (const target of removed) next.delete(target);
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

  private putBackCondition(id: string, type: string): void {
    this.hooks.condition(
      `connections-put-back:${id}:${type}`,
      `the ${type} connections of ${id} were changed in Marfa and put back from the vendor, which Marfa mirrors`,
    );
  }

  // As many of the refused targets as fit wait with those Marfa does not hold
  // yet, and are tried again with them.
  private keeping(
    item: Item,
    type: string,
    refused: ReadonlyMap<string, number | undefined>,
    agree: (waits: ReadonlyMap<string, number | undefined>) => Agreement,
  ): Agreement {
    let waits = new Map<string, number | undefined>();
    let next = agree(waits);
    for (const [target, position] of refused) {
      const key = this.keyOfRow(target);
      if (key === undefined) continue;
      const more = new Map(waits).set(key, position);
      const tried = agree(more);
      if (more.size > refusedKept || !fits(tried, restoreBytes)) break;
      waits = more;
      next = tried;
    }
    const left = refused.size - waits.size;
    if (left > 0)
      this.hooks.condition(
        `connections-unkept:${item.id}:${type}`,
        `${String(left)} of the ${type} connections from ${item.id} that Marfa refused are past the ${String(refusedKept)} of a type that the kit keeps for a row, or what its agreement has room for, so they are tried again only when the vendor next sends the row`,
      );
    return next;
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
    unresolved: readonly string[],
    vendor = targets,
    placed: {
      at: ReadonlyMap<string, number>;
      pending: Readonly<Record<string, number>>;
    } = { at: new Map(), pending: agreement.pendingAt?.[type] ?? {} },
  ): Agreement {
    const pending = { ...agreement.pending };
    if (unresolved.length > 0) pending[type] = [...unresolved].sort();
    else Reflect.deleteProperty(pending, type);
    const pendingAt = { ...agreement.pendingAt };
    if (Object.keys(placed.pending).length > 0)
      pendingAt[type] = { ...placed.pending };
    else Reflect.deleteProperty(pendingAt, type);
    const waiting = { ...agreement.waiting };
    if (Object.keys(pending).length > 0 || Object.keys(pendingAt).length > 0) {
      waiting[connectKey] ??= new Date().toISOString();
    } else Reflect.deleteProperty(waiting, connectKey);
    let next = withConnections(agreement, type, targets, vendor);
    Reflect.deleteProperty(next, "pending");
    Reflect.deleteProperty(next, "waiting");
    if (Object.keys(pending).length > 0) next.pending = pending;
    if (Object.keys(waiting).length > 0) next.waiting = waiting;
    const held = new Set([...targets, ...vendor]);
    for (const target of Object.keys(agreement.positions?.[type] ?? {}))
      if (!held.has(target))
        next = withPosition(next, type, target, null, null);
    for (const [target, position] of placed.at)
      next = withPosition(next, type, target, position, position);
    Reflect.deleteProperty(next, "pendingAt");
    if (Object.keys(pendingAt).length > 0) next.pendingAt = pendingAt;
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
    item: Item,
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

  private rowOf(id: string): { item: Item; spec: Spec } | undefined {
    for (const { spec, rows } of this.lanes.values()) {
      const item = rows.known(id);
      if (item !== undefined) return { item, spec };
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
    }[],
    justRead = false,
  ): Promise<{ id: string; type: string; target: string }[]> {
    if (adds.length === 0) return [];
    if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
    const refused: { id: string; type: string; target: string }[] = [];
    const plain = [];
    for (const add of adds) {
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
        )
          continue;
      } catch (error) {
        if (!(error instanceof Refusal) || causeOf(error) !== "refused")
          throw error;
        this.refused(
          add.item,
          add.type,
          add.target,
          `${error.code}, ${error.detail}`,
        );
      }
      refused.push({ id: add.item.id, type: add.type, target: add.target });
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
      refused.push({ id: add.item.id, type: add.type, target: add.target });
      this.refused(
        add.item,
        add.type,
        add.target,
        `${result.error?.code ?? "unknown"}, ${result.error?.message ?? ""}`,
      );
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

interface Plan {
  readonly item: Item;
  readonly entry?: Entry;
  readonly type: string;
  readonly add: readonly string[];
  readonly remove: readonly [string, string][];
  readonly kept: Set<string>;
  // What the vendor holds, where it is agreed to differ from `kept`.
  readonly vendor?: Set<string>;
  readonly unresolved: readonly string[];
  // Each target Marfa refused to connect, with the position it was to have.
  readonly refused: Map<string, number | undefined>;
  // The position to agree for each target, once its edge holds it.
  readonly placed: Map<string, number>;
  // The edges to give the position `placed` names.
  readonly place: readonly Edge[];
  readonly pendingAt: Readonly<Record<string, number>>;
  readonly putBack: boolean;
  readonly seeded: boolean;
}
