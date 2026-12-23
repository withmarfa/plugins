import { createHash } from "node:crypto";
import type { Entry, InboundEntry } from "./define.js";
import { laterThan } from "./agreement.js";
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

export const rowKey = (type: string, sourceId: string): string =>
  JSON.stringify([type, sourceId]);

const mostRows = 128;
const mostBytes = 64 * 1024;

export function fitsJournal(rows: readonly WaitingRow[]): boolean {
  return (
    rows.length <= mostRows &&
    Buffer.byteLength(JSON.stringify(rows), "utf8") <= mostBytes
  );
}

export function waitingRow(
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

export function speaksFor(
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

export function replaces(
  entry: Entry,
  link: string | undefined,
  row: WaitingRow,
): boolean {
  return (
    speaksFor(entry, link, row) && !laterThan(row.changedAt, entry.changed_at)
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
      digest(keptEntry(entry as Entry)) !== digest(entry)
    )
      throw new Error("the entry of a row that waits cannot be read");
    keys.add(rowKey(String(type), String(sourceId)));
  }
  if (keys.size !== value.length) throw new Error("a row waits twice");
  return structuredClone(value as WaitingRow[]);
}
