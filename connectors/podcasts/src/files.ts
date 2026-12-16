import type {
  Item,
  ScopedRunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { RefusedAddress } from "@withmarfa/connector/network";
import { hashed, TooLarge, TooManyRedirects } from "@withmarfa/feeds";
import type { Row } from "./rows.js";

export type Scope = Pick<
  ScopedRunContext<SettingsDeclaration>,
  "inspect" | "linkedEach" | "upsert" | "signal" | "log"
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

// Those still waiting, or the longest waiting at the cap.
export function cappedRefusals(kept: Refusals, now: number): Refusals {
  return Object.fromEntries(
    Object.entries(kept)
      .filter(([, refusal]) => refusal.u > now)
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

// What `inspect` and `linkedEach` are asked for at once.
const batch = 500;

export interface Wanted {
  id: string;
  episode: string;
  address: string;
  row: Row;
}

// Of the files wanted, those still to make, read by key a batch at a time and
// never by listing the type. A row a person trashed or archived is left; one
// they purged, or one in the ledger, is never made again, and `gone` names
// the purged for the ledger. `saved` holds each active row that is up to date.
export async function planned(
  context: Pick<Scope, "inspect">,
  type: string,
  wanted: readonly Wanted[],
  {
    removed,
    current,
  }: {
    removed: ReadonlySet<string>;
    current: (item: Item, address: string) => boolean;
  },
): Promise<{
  todo: Wanted[];
  gone: string[];
  saved: { wanted: Wanted; item: Item }[];
}> {
  const held = new Map<string, Item>();
  const purged = new Set<string>();
  for (let at = 0; at < wanted.length; at += batch) {
    const { items, tombstones } = await context.inspect(type, {
      source_ids: wanted.slice(at, at + batch).map(({ id }) => id),
    });
    for (const item of items)
      if (item.source_id !== undefined) held.set(item.source_id, item);
    for (const tombstone of tombstones) purged.add(tombstone.key);
  }
  const todo: Wanted[] = [];
  const gone: string[] = [];
  const saved: { wanted: Wanted; item: Item }[] = [];
  for (const one of wanted) {
    const item = held.get(one.id);
    if (item !== undefined) {
      if (item.state !== "active") continue;
      if (current(item, one.address)) saved.push({ wanted: one, item });
      else todo.push(one);
    } else if (purged.has(one.id)) gone.push(one.id);
    else if (!removed.has(hashed(one.id))) todo.push(one);
  }
  return { todo, gone, saved };
}

// Whether a write of the row made its file: the row holds the bytes' reference.
export async function stored(
  context: Pick<Scope, "inspect">,
  type: string,
  sourceId: string,
): Promise<boolean> {
  const { items } = await context.inspect(type, { source_ids: [sourceId] });
  const made = items.find((item) => item.source_id === sourceId);
  return typeof made?.properties["blob_ref"] === "string";
}

// The active rows of `type` connected to each of these targets, a batch at a time.
export async function connectedTo(
  context: Pick<Scope, "linkedEach">,
  type: string,
  edge: string,
  target: string,
  ids: readonly string[],
): Promise<Map<string, Item[]>> {
  const found = new Map<string, Item[]>();
  for (let at = 0; at < ids.length; at += batch) {
    const rows = await context.linkedEach(
      type,
      edge,
      { type: target, ids: ids.slice(at, at + batch) },
      { rows: "all" },
    );
    for (const [id, items] of rows) if (items.length > 0) found.set(id, items);
  }
  return found;
}
