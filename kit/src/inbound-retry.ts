import { createHash } from "node:crypto";
import type {
  Change,
  ConnectionDefinition,
  Entry,
  InboundEntry,
  Item,
  Target,
  Waiting,
} from "./define.js";
import { laterThan } from "./agreement.js";
import { wireOf } from "./shipped.js";
import { statusVendorKey } from "./status.js";
import { cleaned, instant } from "./values.js";

// A row Marfa refused for its values, kept until it lands or is let go.
export interface WaitingRow {
  type: string;
  sourceId: string;
  link?: string;
  changedAt?: string | undefined;
  code: string;
  reason: string;
  // Left out where it cannot be kept, as when it is too large.
  entry?: InboundEntry;
}

export function checkedJson(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || seen.has(value))
    throw new Error("what is kept must be lossless JSON");
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    throw new Error("what is kept must be lossless JSON");
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw new Error("what is kept must be lossless JSON");
  seen.add(value);
  try {
    return Array.isArray(value)
      ? Array.from(value, (item) => checkedJson(item, seen))
      : Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, item]) => [key, checkedJson(item, seen)]),
        );
  } finally {
    seen.delete(value);
  }
}
export function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(checkedJson(value)))
    .digest("hex");
}
export function keptEntry(entry: Entry): InboundEntry {
  if (entry.file !== undefined)
    throw new Error("an entry with a file cannot be kept");
  if (typeof entry.source_id !== "string" || entry.source_id.length === 0)
    throw new Error("an entry kept needs a source ID");
  const allowed = new Set([
    "source_id",
    "properties",
    "occurred_at",
    "changed_at",
    "movedFrom",
    "connections",
    "file",
    "tags",
    "favorite",
    "readOnlyReason",
  ]);
  if (Object.keys(entry).some((key) => !allowed.has(key)))
    throw new Error("an entry kept holds unknown fields");
  const properties = cleaned(entry.properties);
  if (
    Object.hasOwn(entry.properties, statusVendorKey) &&
    entry.properties[statusVendorKey] === null
  ) {
    properties[statusVendorKey] = null;
  }
  return checkedJson({
    source_id: entry.source_id,
    properties,
    ...(entry.occurred_at !== undefined && {
      occurred_at: instant(entry.occurred_at),
    }),
    ...(entry.changed_at !== undefined && {
      changed_at: instant(entry.changed_at),
    }),
    ...(entry.movedFrom !== undefined && { movedFrom: entry.movedFrom }),
    ...(entry.connections !== undefined && {
      connections: entry.connections,
    }),
    ...(entry.tags !== undefined && { tags: [...entry.tags] }),
    ...(entry.favorite !== undefined && { favorite: entry.favorite }),
    ...(entry.readOnlyReason !== undefined && {
      readOnlyReason: entry.readOnlyReason,
    }),
  }) as InboundEntry;
}

export const rowKey = ({
  type,
  sourceId,
}: Pick<WaitingRow, "type" | "sourceId">): string =>
  JSON.stringify([type, sourceId]);

export const keyOf = (row: WaitingRow): string => row.link ?? row.sourceId;

const mostRows = 128;
const mostBytes = 64 * 1024;

export function fitsJournal(rows: readonly WaitingRow[]): boolean {
  return (
    rows.length <= mostRows &&
    Buffer.byteLength(JSON.stringify(rows), "utf8") <= mostBytes
  );
}

function waitingRow(
  type: string,
  entry: Entry,
  link: string | undefined,
  refusal: { code: string; reason: string },
): WaitingRow {
  const named: WaitingRow = {
    type,
    sourceId: entry.source_id,
    ...(link !== undefined && { link }),
    ...(entry.changed_at !== undefined && {
      changedAt: instant(entry.changed_at),
    }),
    ...refusal,
  };
  // The state is a request as well, and would be too large with it.
  if (refusal.code === "request_too_large") return named;
  try {
    const whole = { ...named, entry: keptEntry(entry) };
    return fitsJournal([whole]) ? whole : named;
  } catch {
    return named;
  }
}

function speaksFor(
  entry: Entry,
  link: string | undefined,
  row: WaitingRow,
): boolean {
  const before =
    typeof entry.movedFrom === "string" ? [entry.movedFrom] : entry.movedFrom;
  return (
    row.sourceId === entry.source_id ||
    (link !== undefined && row.link === link) ||
    before?.includes(row.link ?? row.sourceId) === true
  );
}

function replaces(
  entry: Entry,
  link: string | undefined,
  row: WaitingRow,
): boolean {
  return (
    speaksFor(entry, link, row) &&
    (entry.changed_at === undefined ||
      !laterThan(row.changedAt, entry.changed_at))
  );
}

export function readJournal(value: unknown): WaitingRow[] {
  checkedJson(value);
  if (!Array.isArray(value) || !fitsJournal(value as WaitingRow[]))
    throw new Error("the rows that wait are more than the state may hold");
  const keys = new Set<string>();
  for (const raw of value) {
    const row = raw as Partial<Record<keyof WaitingRow, unknown>> | null;
    const { type, sourceId, entry } = row ?? {};
    if (
      [type, sourceId, row?.code].some(
        (one) => typeof one !== "string" || one === "",
      ) ||
      typeof row?.reason !== "string" ||
      [row.link, row.changedAt].some(
        (one) => one !== undefined && typeof one !== "string",
      )
    )
      throw new Error("a row that waits cannot be read");
    if (
      entry !== undefined &&
      ((entry as Entry).source_id !== sourceId ||
        digest(keptEntry(entry as Entry)) !== digest(entry))
    )
      throw new Error("the entry of a row that waits cannot be read");
    keys.add(rowKey({ type: String(type), sourceId: String(sourceId) }));
  }
  if (keys.size !== value.length) throw new Error("a row waits twice");
  return structuredClone(value as WaitingRow[]);
}

// The connections, by ID, whose target takes the row that names it along.
export interface Parts {
  readonly archived: ReadonlySet<string>;
  readonly binned: ReadonlySet<string>;
}

export function partsOf(connections: readonly ConnectionDefinition[]): Parts {
  // The server takes a `with-hosts` edge's source with its target, and a
  // `cascade` edge's target with its source.
  const hanging = (rule: string, inbound: boolean): string[] =>
    connections
      .filter(
        ({ id, cascade_on_delete: on }) =>
          on === rule && wireOf(id).inbound === inbound,
      )
      .map(({ id }) => id);
  const archived = hanging("with-hosts", false);
  return {
    archived: new Set(archived),
    binned: new Set([...archived, ...hanging("cascade", true)]),
  };
}

export type Ending =
  // Marfa took the entry, or the service said it after what waits.
  | { type: string; entry: Entry; link: string | undefined }
  // Deleted at the service, or put in the bin or purged by a person.
  | { type: string; keys: ReadonlySet<string>; parts: ReadonlySet<string> }
  | { off: (type: string) => boolean };

// What a change told the service: the change itself, with the service's answer.
export interface Told {
  readonly change: Change;
  readonly answer: Entry | undefined;
  readonly linkOf: (
    type: string,
    item: Pick<Item, "properties">,
  ) => string | undefined;
}

// Whether every host the row goes with is one of these.
export function hangsFrom(
  { entry }: WaitingRow,
  parts: ReadonlySet<string>,
  is: (host: Target) => boolean,
): boolean {
  return Object.entries(entry?.connections ?? {}).some(
    ([id, hosts]) => parts.has(id) && hosts.length > 0 && hosts.every(is),
  );
}

export class WaitingRows {
  private readonly rows: Map<string, WaitingRow>;

  constructor(kept: readonly WaitingRow[]) {
    this.rows = new Map(kept.map((row) => [rowKey(row), row]));
  }

  list(): WaitingRow[] {
    return [...this.rows.values()];
  }

  replacedBy(
    type: string,
    entry: Entry,
    link: string | undefined,
  ): WaitingRow[] {
    return this.list().filter((row) => this.ends(row, { type, entry, link }));
  }

  // `false` where there is no room for it, so what it would replace waits on.
  setAside(
    type: string,
    entry: Entry,
    link: string | undefined,
    refusal: { code: string; reason: string },
  ): boolean {
    const row = waitingRow(type, entry, link, refusal);
    const rest = this.list().filter(
      (one) => !this.ends(one, { type, entry, link }),
    );
    if (rest.some((one) => rowKey(one) === rowKey(row))) return true;
    if (!fitsJournal([...rest, row])) return false;
    this.letGo({ type, entry, link });
    this.rows.set(rowKey(row), row);
    return true;
  }

  // The one way out of waiting. What waits with a row goes with it.
  letGo(ending: Ending): void {
    for (const key of [...this.rows.keys()]) {
      const row = this.rows.get(key);
      if (row === undefined) continue;
      const left = this.ends(row, ending)
        ? undefined
        : "keys" in ending
          ? apart(row, ending)
          : row;
      if (left !== undefined) {
        this.rows.set(key, left);
        continue;
      }
      this.rows.delete(key);
      if ("keys" in ending)
        this.letGo({ ...ending, type: row.type, keys: new Set([keyOf(row)]) });
    }
  }

  private ends(row: WaitingRow, ending: Ending): boolean {
    if ("off" in ending) return ending.off(row.type);
    if (row.type !== ending.type) return false;
    return "keys" in ending
      ? ending.keys.has(keyOf(row))
      : replaces(ending.entry, ending.link, row);
  }

  // The service holds what the change carried, and the rest waits on.
  told(is: (row: WaitingRow) => boolean, told: Told): void {
    for (const row of this.list()) {
      if (row.entry === undefined || !is(row)) continue;
      const entry = after(row.entry, told);
      if (digest(entry) === digest(row.entry)) continue;
      const link = told.linkOf(row.type, entry);
      this.replace({ ...row, ...(link !== undefined && { link }) }, entry);
    }
  }

  derive(
    type: string,
    keys: readonly string[],
    values: Readonly<Record<string, unknown>>,
    when: Readonly<Record<string, unknown>> = {},
  ): void {
    for (const row of this.list()) {
      const { entry } = row;
      if (
        entry === undefined ||
        row.type !== type ||
        !keys.includes(keyOf(row))
      )
        continue;
      const holds = Object.entries(when).every(
        ([field, value]) =>
          digest(entry.properties[field] ?? null) === digest(value ?? null),
      );
      if (holds)
        this.replace(
          row,
          keptEntry({
            ...entry,
            properties: { ...entry.properties, ...values },
          }),
        );
    }
  }

  private replace(row: WaitingRow, entry: InboundEntry): void {
    const named = { ...row };
    delete named.entry;
    const next: WaitingRow = {
      ...row,
      ...(entry.changed_at !== undefined && { changedAt: entry.changed_at }),
      entry,
    };
    const key = rowKey(row);
    const rest = this.list().filter((one) => rowKey(one) !== key);
    this.rows.set(key, fitsJournal([...rest, next]) ? next : named);
  }
}

export function shownWaiting(
  row: WaitingRow,
  link: string | undefined,
): Waiting {
  return {
    ...(row.entry === undefined
      ? {
          source_id: row.sourceId,
          properties:
            link !== undefined && row.link !== undefined
              ? { [link]: row.link }
              : {},
        }
      : structuredClone(row.entry)),
    key: keyOf(row),
    type: row.type,
    whole: row.entry !== undefined,
  };
}

// The row without the hosts that went, or nothing where none is left.
function apart(
  row: WaitingRow,
  { type, keys, parts }: Extract<Ending, { keys: unknown }>,
): WaitingRow | undefined {
  const { entry } = row;
  if (entry?.connections === undefined) return row;
  const connections = { ...entry.connections };
  let changed = false;
  for (const [id, hosts] of Object.entries(entry.connections)) {
    if (!parts.has(id)) continue;
    const left = hosts.filter((one) => one.type !== type || !keys.has(one.id));
    if (left.length === hosts.length) continue;
    if (left.length === 0) return undefined;
    connections[id] = left;
    changed = true;
  }
  return changed ? { ...row, entry: { ...entry, connections } } : row;
}

function after(
  entry: InboundEntry,
  { change, answer, linkOf }: Told,
): InboundEntry {
  const { item, changed, tags, favorite } = change;
  const targetOf = (one: Item): Target => ({
    type: one.type,
    id: linkOf(one.type, one) ?? one.source_id ?? one.id,
  });
  const connections = { ...entry.connections };
  for (const [id, { added, removed, moved }] of Object.entries(
    change.connections ?? {},
  )) {
    const had = connections[id];
    if (had === undefined) continue;
    const placed = [
      ...added.map((one) => ({ item: one, position: one.position })),
      ...moved,
    ].map(({ item: one, position }) => ({
      ...targetOf(one),
      ...(position !== null && { position }),
    }));
    const said = new Set([...placed, ...removed.map(targetOf)].map(nameOf));
    connections[id] = [
      ...had.filter((target) => !said.has(nameOf(target))),
      ...placed,
    ];
  }
  const removed = new Set(tags?.removed);
  return keptEntry({
    ...entry,
    properties: {
      ...entry.properties,
      ...Object.fromEntries(
        [...changed].map((field) => [field, item.properties[field]]),
      ),
      ...answer?.properties,
    },
    ...(laterThan(answer?.changed_at, entry.changed_at) && {
      changed_at: answer?.changed_at,
    }),
    ...(entry.connections !== undefined && {
      connections: { ...connections, ...answer?.connections },
    }),
    ...(entry.tags !== undefined &&
      tags !== undefined && {
        tags: [
          ...new Set([
            ...entry.tags.filter((tag) => !removed.has(tag)),
            ...tags.added,
          ]),
        ],
      }),
    ...(favorite !== undefined && { favorite }),
  });
}

const nameOf = ({ type, id }: Target): string => JSON.stringify([type, id]);
