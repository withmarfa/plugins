import type {
  Entry,
  Item,
  ScopedRunContext,
  SettingsDeclaration,
  Target,
} from "@withmarfa/connector";
import { RefusedAddress } from "@withmarfa/connector/network";
import { TooLarge, TooManyRedirects } from "@withmarfa/feeds";

export type Scope = Pick<
  ScopedRunContext<SettingsDeclaration>,
  "held" | "inspect" | "upsert" | "signal" | "log"
>;

export type Why = "soon" | "later" | "large";

export interface Refusal {
  h: string;
  u: number;
  n: number;
  m?: number;
}
export type Refusals = Record<string, Refusal>;

const minute = 60_000;
const day = 24 * 60 * minute;
export const maxRefusals = 1024;
export const maxRemovals = 4096;

export function stillRefused(
  refusals: Readonly<Refusals>,
  key: string,
  hash: string,
  now: number,
  capMb?: number,
): Refusal | undefined {
  const held = refusals[key];
  if (held?.h !== hash || held.u <= now) return undefined;
  return held.m !== undefined && capMb !== undefined && capMb > held.m
    ? undefined
    : held;
}

export function refuse(
  kept: Refusals,
  earlier: Readonly<Refusals>,
  key: string,
  hash: string,
  why: Why,
  now: number,
  capMb?: number,
): void {
  const before = earlier[key];
  const tries = before?.h === hash ? before.n + 1 : 1;
  const wait =
    why === "soon"
      ? Math.min(30 * minute * 2 ** (tries - 1), day)
      : why === "large"
        ? 365 * day
        : 7 * day;
  kept[key] = {
    h: hash,
    u: now + wait,
    n: tries,
    ...(why === "large" && capMb !== undefined && { m: capMb }),
  };
}

export function cappedRefusals(kept: Refusals): Refusals {
  return Object.fromEntries(
    Object.entries(kept)
      .sort(([, a], [, b]) => b.u - a.u)
      .slice(0, maxRefusals),
  );
}

export function whyNot(error: unknown): Why {
  if (error instanceof TooLarge) return "large";
  return error instanceof RefusedAddress || error instanceof TooManyRedirects
    ? "later"
    : "soon";
}

export const whyStatus = (status: number): Why =>
  status === 404 || status === 410 ? "later" : "soon";

export async function heldBy(
  context: Pick<Scope, "held">,
  type: string,
): Promise<Map<string, Item>> {
  const rows = new Map<string, Item>();
  for (const row of await context.held(type, { state: "any", edges: true })) {
    if (row.source_id !== undefined) rows.set(row.source_id, row);
  }
  return rows;
}

const inspected = 100;

export async function purged(
  context: Pick<Scope, "inspect">,
  type: string,
  keys: readonly string[],
): Promise<Set<string>> {
  const gone = new Set<string>();
  for (let at = 0; at < keys.length; at += inspected) {
    const { tombstones } = await context.inspect(type, {
      source_ids: keys.slice(at, at + inspected),
    });
    for (const tombstone of tombstones) gone.add(tombstone.key);
  }
  return gone;
}

export async function stored(
  context: Pick<Scope, "inspect">,
  type: string,
  sourceId: string,
): Promise<boolean> {
  const { items } = await context.inspect(type, { source_ids: [sourceId] });
  const made = items.find((item) => item.source_id === sourceId);
  return typeof made?.properties["blob_ref"] === "string";
}

const reaches = (item: Item, edge: string): string[] =>
  item.edges?.[edge]?.data.map((one) => one.to_id) ?? [];

// A write names every target of a type, so a repair repeats the properties the row holds.
export async function repairEdges(
  context: Pick<Scope, "upsert">,
  type: string,
  rows: ReadonlyMap<string, Item>,
  edge: string,
  fields: readonly string[],
  wanted: (
    sourceId: string,
  ) => { ids: string[]; targets: Target[] } | undefined,
): Promise<number> {
  const entries: Entry[] = [];
  for (const [sourceId, row] of rows) {
    if (row.state !== "active") continue;
    const want = wanted(sourceId);
    if (want === undefined) continue;
    const have = reaches(row, edge);
    if (want.ids.every((id) => have.includes(id))) continue;
    entries.push({
      source_id: sourceId,
      properties: Object.fromEntries(
        fields
          .filter((field) => row.properties[field] !== undefined)
          .map((field) => [field, row.properties[field]]),
      ),
      connections: { [edge]: want.targets },
    });
  }
  if (entries.length > 0) await context.upsert(type, entries);
  return entries.length;
}
