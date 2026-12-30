import {
  agreedPosition,
  laterThan,
  mark,
  type Agreement,
} from "./agreement.js";
import type { Item } from "./define.js";
import { keyHash, packed, unpacked } from "./holds.js";
import { withoutPlace, type LeftRows } from "./left-rows.js";
import type { Edge, TaggedRow } from "./marfa.js";
import { unpackPositions } from "./purges.js";
import { making } from "./replay.js";
import { watchedFields, type Spec } from "./rows.js";
import { wireOf } from "./shipped.js";
import { rememberMove } from "./status.js";
import type { CarriedKind, Kept } from "./store.js";
import { backup, unsentMark } from "./unsent.js";
import type { Around, EdgeSeen, Frame, LogRead } from "./watch.js";

// What the state keeps of the restore that brought it.
export interface Restored {
  // When, by this instance's clock. Each agreement that the archive brought was
  // saved at that very time.
  readonly at: string;
  // Where this instance's log stood as the restore ended. A Marfa from before it
  // kept that says nothing.
  readonly from?: string;
  // The types, as written, whose owner's items may have waited there to be made
  // at the vendor.
  readonly owners?: readonly string[];
  // The items whose create had no answer there, as `packed` packs their hashes.
  readonly creates?: string;
  readonly dropped?: KeptDropped;
}

// The restore that brought a state, as Marfa says it: its time, and the newest event
// of the log once it had written everything.
export interface Restore {
  readonly at: string;
  readonly eventId: string;
}

export const restoreOf = ({
  restored_at: at,
  restored_event_id: eventId,
}: Readonly<Record<string, unknown>>): Restore | undefined =>
  typeof at === "string" && typeof eventId === "string"
    ? { at, eventId }
    : undefined;

// What isn't sent, until a run that ended well has said so.
export interface KeptDropped {
  readonly waited?: LetGo;
  readonly rows?: Readonly<Record<string, DroppedRows>>;
}

interface LetGo {
  readonly carries: boolean;
  readonly purges: number;
  readonly creates: number;
}

interface DroppedRows {
  readonly first: readonly string[];
  // As `packed` packs their hashes, since a run that stops finds some again.
  readonly ids: string;
}

export function withoutDropped(restored: Restored): Restored {
  const next = { ...restored };
  Reflect.deleteProperty(next, "dropped");
  return next;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

function droppedOf(value: unknown): KeptDropped | undefined {
  if (!isRecord(value)) return undefined;
  const { waited, rows } = value;
  return {
    ...(isRecord(waited) &&
      typeof waited["carries"] === "boolean" &&
      Number.isSafeInteger(waited["purges"]) &&
      Number.isSafeInteger(waited["creates"]) && {
        waited: waited as unknown as LetGo,
      }),
    ...(isRecord(rows) && {
      rows: Object.fromEntries(
        Object.entries(rows).filter(
          (entry): entry is [string, Record<string, unknown> & DroppedRows] =>
            isRecord(entry[1]) &&
            isTexts(entry[1]["first"]) &&
            typeof entry[1]["ids"] === "string",
        ),
      ),
    }),
  };
}

export function restoredOf(value: unknown): Restored | undefined {
  if (!isRecord(value) || typeof value["at"] !== "string") return undefined;
  const { at, from, owners, creates } = value;
  const dropped = droppedOf(value["dropped"]);
  return {
    at,
    ...(typeof from === "string" && { from }),
    ...(isTexts(owners) && { owners }),
    ...(typeof creates === "string" && { creates }),
    ...(dropped !== undefined && { dropped }),
  };
}

// A key is minted after the instance that it is of, and both ids hold the time.
const mintedAt = (id: string): number =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(id)
    ? Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)
    : Number.NaN;

// A kit before v0.0.54 kept no instance in the state, only the keys it ran as.
export function isAnothers(
  { instance, ownKeys: [last] = [] }: Pick<Kept, "instance" | "ownKeys">,
  here: { readonly instance: string; readonly keyId: string },
): boolean {
  if (instance !== undefined) return instance !== here.instance;
  return (
    last !== undefined &&
    last !== here.keyId &&
    mintedAt(last) < mintedAt(here.instance)
  );
}

export interface TakenOver {
  readonly instance: string;
  readonly at: string;
  readonly from: string | undefined;
  readonly owners: readonly string[];
  readonly carries: boolean;
  readonly kinds: readonly {
    readonly type: string;
    readonly carriesFrom: string | undefined;
    readonly target: string | undefined;
  }[];
}

// Another instance kept this state, and may have sent what waits in it since.
// Its places in the log are of that instance's log too. Every kind then begins
// here, as one that is turned on does.
export function takeOver(
  kept: Kept,
  { instance, at, from, owners, carries, kinds }: TakenOver,
): void {
  const purges = new Set([
    ...(kept.purges ?? []).map(({ id }) => id),
    ...(kept.outbound ?? []).flatMap(({ change, purged }) =>
      change.kind === "purged" || purged !== undefined ? [change.item.id] : [],
    ),
  ]);
  const creates = new Set([
    ...Object.keys(kept.unanswered?.sent ?? {}),
    ...(kept.outbound ?? []).filter(making).map(({ change }) => change.item.id),
  ]);
  const waited: LetGo = {
    carries,
    purges: (kept.loggedPurges ?? []).reduce(
      (sum, { at: positions }) => sum + unpackPositions(positions).length,
      purges.size,
    ),
    creates: creates.size + (kept.unanswered?.more?.count ?? 0),
  };
  const everWaited = new Set([
    ...(unpacked(kept.restored?.creates) ?? []),
    ...[...creates].map((id) => keyHash("", id)),
  ]);
  for (const key of [
    "cursor",
    "outbound",
    "purges",
    "loggedPurges",
    "purgedWith",
    "unanswered",
    "uncleared",
    "earlier",
  ] as const)
    Reflect.deleteProperty(kept, key);
  kept.instance = instance;
  kept.restored = {
    at,
    ...(from !== undefined && { from }),
    ...(owners.length > 0 && { owners }),
    ...(everWaited.size > 0 && { creates: packed(everWaited) }),
    dropped: { waited },
  };
  if (from !== undefined) kept.cursor = from;
  // Followed no further than the cursor, each type is compared whole.
  kept.watched = [];
  kept.carried = Object.fromEntries(
    kinds.map(({ type, carriesFrom }): [string, CarriedKind] => [
      type,
      {
        on: false,
        ...(carriesFrom !== undefined && { key: carriesFrom }),
        since: at,
      },
    ]),
  );
  const leftRows: Record<string, Record<string, LeftRows>> = {};
  for (const { type: own, target } of kinds) {
    const types = new Set([
      ...Object.keys(kept.leftRows?.[own] ?? {}),
      ...Object.keys(kept.onTypes?.[own] ?? {}),
    ]);
    for (const type of types) {
      (leftRows[own] ??= {})[type] = {
        ...withoutPlace(kept.leftRows?.[own]?.[type] ?? {}),
        ...(from !== undefined && type !== target && { from }),
        unproven: true,
      };
    }
  }
  kept.leftRows = leftRows;
  kept.conditions = Object.fromEntries(
    new Dropped(kept.restored.dropped).conditions(),
  );
}

const unsentAs = (
  { unsent, ...agreement }: Agreement,
  field: string,
  word: string | null,
): Agreement => ({
  ...agreement,
  unsent: { ...unsent, [field]: { ...unsent?.[field], mark: mark(word) } },
});

// A move of a row whose status is not to be sent, which stays so.
export function rememberUnsent(
  agreement: Agreement,
  field: string,
  written: string | null,
  view: unknown,
  type: string,
): Agreement {
  const next = rememberMove(
    unsentAs(agreement, field, written),
    field,
    written,
    view,
    type,
    false,
  );
  const base = agreement.paired?.base;
  return next.paired === undefined || base === undefined
    ? next
    : { ...next, paired: { ...next.paired, base } };
}

// Tells what was done since a restore, or since a kind began later. An archive's
// times are of another clock, so what this instance's log shows after the restore
// was done here, whatever its time, and the rest came with the archive.
export class SinceRestore {
  private readonly rows = new Map<string, Around>();
  private isLost = false;

  constructor(
    private readonly at: string | undefined,
    // Nothing where the log no longer reaches back to the restore. Times are then
    // all there is to go by.
    private readonly read: (
      ids: ReadonlySet<string>,
    ) => Promise<ReadonlyMap<string, Around> | undefined>,
  ) {}

  async know(ids: Iterable<string>): Promise<void> {
    const wanted = new Set([...ids].filter((id) => !this.rows.has(id)));
    if (this.at === undefined || this.isLost || wanted.size === 0) return;
    const shown = await this.read(wanted);
    this.isLost = shown === undefined;
    for (const [id, row] of shown ?? []) this.rows.set(id, row);
  }

  // What a run's own read of the log says of a row, where that is enough: the row
  // was made here, or nothing is said by a read of all since the restore.
  note(id: string, { rows, tags, edges }: LogRead, isWhole: boolean): void {
    // A row that a run compares whole is among them with no event.
    const frames = (rows.get(id)?.frames ?? []).filter(
      ({ event }) => event !== undefined,
    );
    const isMade = frames.some(({ event }) => event === "item.created");
    const isQuiet = frames.length === 0 && !tags.has(id) && !edges.has(id);
    if (isMade || (isWhole && isQuiet))
      this.rows.set(id, {
        frames,
        tags: tags.get(id) ?? [],
        edges: edges.get(id) ?? [],
      });
  }

  shown(id: string): Around | undefined {
    return this.rows.get(id);
  }

  isChanged(kind: Spec, { id, updated_at }: Item, since: string): boolean {
    const row = this.rows.get(id);
    return this.isLater(updated_at, since, row && isChanged(kind, row));
  }

  isBinned({ id, trashed_at, updated_at }: Item, since: string): boolean {
    const isHere = this.rows
      .get(id)
      ?.frames.some(
        ({ event = "", item }) => moves.has(event) && item.state === "trashed",
      );
    return this.isLater(trashed_at ?? updated_at, since, isHere);
  }

  // Whether this version of the row gave way to the next.
  isReplaced(
    id: string,
    { version, created_at }: { version: number; created_at: string },
    since: string,
  ): boolean {
    const before = this.rows.get(id)?.before;
    return this.isLater(
      created_at,
      since,
      before && version >= before.raw.version,
    );
  }

  isDrawn(id: string, edge: Edge, since: string): boolean {
    const isHere = this.edgeSeen(id, edge)?.some(({ made }) => made === true);
    return this.isLater(edge.created_at, since, isHere);
  }

  isMoved(id: string, edge: Edge, since: string): boolean {
    const isHere = this.edgeSeen(id, edge)?.some(({ gone }) => !gone);
    return this.isLater(edge.updated_at, since, isHere);
  }

  private edgeSeen(id: string, edge: Edge): EdgeSeen[] | undefined {
    return this.rows.get(id)?.edges.filter((one) => one.edge.id === edge.id);
  }

  private isLater(
    time: string,
    since: string,
    isHere: boolean | undefined,
  ): boolean {
    if (isHere === undefined) return laterThan(time, since);
    return isHere && (since === this.at || laterThan(time, since));
  }
}

// Marfa writes the text that it reads from a file onto its item, and a write of
// connections alone is logged as the item's too. Neither changes the item.
function isChanged(kind: Spec, { before, frames, tags }: Around): boolean {
  if (
    frames.some(
      ({ event = "" }) => event === "item.created" || moves.has(event),
    )
  )
    return true;
  if (before === undefined) return frames.length > 0;
  const tagsIn = (one: Pick<TaggedRow, "tags">): string =>
    mark([...one.tags].sort());
  return (
    tags.some((one) => tagsIn(one) !== tagsIn(before)) ||
    frames.some(({ item }) =>
      watchedFields(kind).some(
        (field) =>
          unsentMark(kind, item, field) !==
          unsentMark(kind, before.item, field),
      ),
    )
  );
}

type Drop = "binned" | "made" | "changed" | "kept";

export const saysRestored = (key: string): boolean =>
  key === "restored" ||
  /^restored-(binned|made|changed|kept):/.test(key) ||
  /^(purges|creates)-let-go:restored$/.test(key);

const saidWaited = ({
  carries,
  purges,
  creates,
}: LetGo): [string, string][] => [
  [
    "restored",
    `the connector's state came with ${backup}${carries ? ", so nothing that waited there is sent to the vendor. What is done here since the restore is sent, but for what another condition names" : ""}`,
  ],
  ...(purges === 0
    ? []
    : [
        [
          "purges-let-go:restored",
          purges === 1
            ? `1 purge that waited in ${backup} is not sent, so the vendor may still hold that item. If it is no longer wanted, delete it there`
            : `${String(purges)} purges that waited in ${backup} are not sent, so the vendor may still hold those items. If they are no longer wanted, delete them there`,
        ] satisfies [string, string],
      ]),
  ...(creates === 0
    ? []
    : [
        [
          "creates-let-go:restored",
          `the vendor had not answered whether it made ${String(creates)} new ${creates === 1 ? "item" : "items"} by the time of ${backup}, so ${creates === 1 ? "it is" : "they are"} not sent again. The vendor may hold a copy, which can come in as another item`,
        ] satisfies [string, string],
      ]),
];

function saidRows(
  what: Drop,
  type: string,
  first: readonly string[],
  rows: number,
  atLeast: boolean,
): string {
  const one = rows === 1 && !atLeast;
  const more = rows - first.length;
  const named = `${atLeast ? "at least " : ""}${String(rows)} ${rows === 1 ? "row" : "rows"} of ${type} (${first.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""})`;
  switch (what) {
    case "binned":
      return `${named} went to the bin before ${backup}. No trash that waited there is sent, nor a purge of one now, so the vendor may still hold ${one ? "it" : "them"}. To delete one there, restore it, let the connector run, then put it in the bin again`;
    case "made":
      return `${named} may have waited in ${backup} to be made at the vendor, so ${one ? "it is" : "they are"} not made there until ${one ? "it changes" : "each changes"}. If the vendor made one meanwhile, it can come in as another item`;
    case "changed":
      return `${named} ${one ? "holds a change" : "hold changes"} that waited in ${backup}, or that nothing shows was made since, so ${one ? "it stays" : "they stay"} in Marfa only. A change made from now on is sent`;
    case "kept":
      return `the vendor changed what is named here just before ${named} went to the bin. Nothing shows that ${one ? "it" : "each"} came out of the bin since ${backup}, so ${one ? "it keeps" : "they keep"} what Marfa has. If you want the vendor's, set it in Marfa`;
  }
}

const namedRows = 5;

// What a restore keeps from the vendor, by the condition that says so.
export class Dropped {
  private readonly waited: LetGo | undefined;
  private readonly unnamed: ReadonlySet<string>;
  private readonly rows: Map<string, { first: string[]; ids: Set<string> }>;

  constructor(
    kept: KeptDropped | undefined,
    // What the last run said, also of rows that the state had no room to name.
    said: Kept["conditions"] = {},
  ) {
    this.waited = kept?.waited;
    this.unnamed = new Set(
      Object.keys(said).filter(
        (key) =>
          !Object.hasOwn(kept?.rows ?? {}, key.slice("restored-".length)),
      ),
    );
    this.rows = new Map(
      Object.entries(kept?.rows ?? {}).map(([key, { first, ids }]) => [
        key,
        { first: [...first], ids: unpacked(ids) ?? new Set() },
      ]),
    );
  }

  note(what: Drop, type: string, id: string, named = id): void {
    const key = `${what}:${type}`;
    const rows = this.rows.get(key) ?? { first: [], ids: new Set() };
    this.rows.set(key, rows);
    const hash = keyHash("", id);
    if (rows.ids.has(hash)) return;
    rows.ids.add(hash);
    if (rows.first.length < namedRows) rows.first.push(named);
  }

  get size(): number {
    return [...this.rows.values()].reduce((sum, { ids }) => sum + ids.size, 0);
  }

  conditions(): [string, string][] {
    return [
      ...(this.waited === undefined ? [] : saidWaited(this.waited)),
      ...[...this.rows].map(([key, { first, ids }]): [string, string] => {
        const at = key.indexOf(":");
        const what = key.slice(0, at) as Drop;
        const condition = `restored-${key}`;
        return [
          condition,
          saidRows(
            what,
            key.slice(at + 1),
            first,
            ids.size,
            this.unnamed.has(condition),
          ),
        ];
      }),
    ];
  }

  kept(): KeptDropped | undefined {
    if (this.waited === undefined && this.rows.size === 0) return undefined;
    return {
      ...(this.waited !== undefined && { waited: this.waited }),
      ...(this.rows.size > 0 && {
        rows: Object.fromEntries(
          [...this.rows].map(([key, { first, ids }]) => [
            key,
            { first, ids: packed(ids) },
          ]),
        ),
      }),
    };
  }
}

// A row as it stood at its kind's `since`, as far as what was done since shows.
export interface StoodAt {
  // By field that somebody wrote since, the row before that.
  readonly fields: ReadonlyMap<string, Written["properties"]>;
  // Where it moved since.
  readonly state?: Agreement["state"];
  readonly connections?: ReturnType<typeof standingAt>;
  readonly tagged?: Pick<TaggedRow, "raw" | "tags">;
  // They were written since, and nothing shows what they were.
  readonly tagsWritten: boolean;
  // Marfa answers no version of a row in the bin, so its fields are settled once
  // it's out.
  readonly fieldsUnread?: true;
}

export const asItStands: StoodAt = { fields: new Map(), tagsWritten: false };

// One version of a row by the kind's own names, and whether the next replaced it
// since.
export interface Written {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly byKit: boolean;
  readonly isReplaced: boolean;
}

// The kit's own write, such as the move of a row onto another type, can change
// how a value reads. `versions` are in order.
export function writtenSince(
  kind: Spec,
  fields: readonly string[],
  versions: readonly Written[],
): StoodAt["fields"] {
  const written = new Map<string, Written["properties"]>();
  for (let at = versions.length - 1; at > 0; at -= 1) {
    const [before, after] = [versions[at - 1], versions[at]];
    if (before?.isReplaced !== true) break;
    if (after === undefined || after.byKit) continue;
    for (const field of fields)
      if (unsentMark(kind, before, field) !== unsentMark(kind, after, field))
        written.set(field, before.properties);
  }
  return written;
}

const moves = new Set(["item.trashed", "item.restored", "item.state_changed"]);

// A change of state moves no version, so the log alone says when a row left the
// bin or the archive, and it is read from after the restore.
export function stateBefore(
  state: Item["state"],
  agreed: Agreement["state"],
  frames: readonly Frame[],
  isBinned: boolean,
): Agreement["state"] | undefined {
  const moved = frames.filter(({ event = "" }) => moves.has(event));
  const first = moved[0]?.item;
  if (state === "trashed")
    return first === undefined && !isBinned
      ? undefined
      : agreed === "trashed"
        ? "active"
        : agreed;
  if (first === undefined) return undefined;
  if (state !== "active" || first.state !== "active") return "active";
  // A move out of the bin can be logged as a change of state first.
  return moved.some(
    ({ event, item }) =>
      event === "item.restored" && item.updated_at === first.updated_at,
  )
    ? "trashed"
    : "archived";
}

// The connections as they stood at `since`, as far as the edges and the log say.
// `shown` holds what this instance's log says of the row.
export function standingAt(
  is: Record<"drawn" | "moved", (edge: Edge) => boolean>,
  standing: Readonly<Record<string, Readonly<Record<string, number | null>>>>,
  agreement: Agreement,
  edges: readonly Edge[],
  shown: readonly EdgeSeen[],
): Record<string, Record<string, number | null>> {
  return Object.fromEntries(
    Object.entries(standing).map(([type, now]) => {
      const agreed = agreement.connections?.[type] ?? [];
      const before = new Map(Object.entries(now));
      const place = (target: string, position: number | null): void => {
        const was = agreedPosition(agreement, type, target);
        before.set(target, was === undefined ? position : was.marfa);
      };
      for (const edge of edges) {
        const position = now[edge.to_id];
        if (
          edge.edge_type !== type ||
          position === undefined ||
          !is.moved(edge)
        )
          continue;
        if (!is.drawn(edge) && agreed.includes(edge.to_id))
          place(edge.to_id, position);
        else before.delete(edge.to_id);
      }
      const wire = wireOf(type);
      for (const { edge, gone } of shown)
        if (gone && edge.edge_type === wire.edge && !is.drawn(edge))
          place(wire.inbound ? edge.from_id : edge.to_id, null);
      return [type, Object.fromEntries(before)];
    }),
  );
}
