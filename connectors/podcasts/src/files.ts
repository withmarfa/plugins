import type {
  Entry,
  Item,
  ScopedRunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { BodyTooLarge, FetchRefused } from "@withmarfa/connector/fetch";
import { RefusedAddress } from "@withmarfa/connector/network";
import { hashed } from "@withmarfa/feeds";
import episodeType from "./podcast.episode.json" with { type: "json" };
import type { Row } from "./rows.js";

export type Scope = Pick<
  ScopedRunContext<SettingsDeclaration>,
  "inspect" | "linkedEach" | "upsert" | "signal" | "log"
>;

export type Why = "soon" | "later" | "large" | "short";

export interface Refusal {
  h: string;
  u: number;
  n: number;
  m?: number;
  // How many times in a row the file was refused as far shorter than its episode.
  s?: number;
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
  const short =
    why === "short" ? (before?.h === hash ? (before.s ?? 0) : 0) + 1 : 0;
  // A file refused as too short twice is not a fetch that failed: the feed overstates its duration, so it waits as a missing file does.
  const wait =
    why === "soon" || (why === "short" && short < 2)
      ? Math.min(30 * minute * 2 ** (tries - 1), day)
      : why === "large"
        ? 365 * day
        : Math.min(
            7 * day * 2 ** Math.max(0, why === "short" ? short - 2 : tries - 1),
            56 * day,
          );
  kept[key] = {
    h: hash,
    u: now + wait,
    n: tries,
    ...(short > 0 && { s: short }),
    ...(why === "large" && capMb !== undefined && { m: capMb }),
  };
}

// A refusal that has run out is kept, so the next failure waits longer; at
// the cap, those that run out last are kept.
export function cappedRefusals(kept: Refusals): Refusals {
  return Object.fromEntries(
    Object.entries(kept)
      .sort(([, a], [, b]) => b.u - a.u)
      .slice(0, maxRefusals),
  );
}

export function refusalsIn(value: unknown): Refusals {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Refusals)
    : {};
}

export function whyNot(error: unknown): Why {
  if (error instanceof BodyTooLarge) return "large";
  return error instanceof RefusedAddress ||
    (error instanceof FetchRefused && error.reason === "too_many_redirects")
    ? "later"
    : "soon";
}

export const whyStatus = (status: number): Why =>
  status === 404 || status === 410 ? "later" : "soon";

// Marfa's item lookup takes at most 500 keys.
const batch = 500;

export interface Wanted {
  id: string;
  episode: string;
  address: string;
  row: Row;
}

export async function byKey(
  context: Pick<Scope, "inspect">,
  type: string,
  keys: readonly string[],
): Promise<{ items: Item[]; tombstones: { key: string }[] }> {
  const items: Item[] = [];
  const tombstones: { key: string }[] = [];
  for (let at = 0; at < keys.length; at += batch) {
    const found = await context.inspect(type, {
      source_ids: keys.slice(at, at + batch),
    });
    items.push(...found.items);
    tombstones.push(...found.tombstones);
  }
  return { items, tombstones };
}

export type Current = (item: Item, address: string) => boolean;

// Of the files wanted, those still to make, read by key a batch at a time and
// never by listing the type. A row a person trashed or archived is left, and
// so is one they purged or one in the ledger: none is made again, and `gone`
// names the trashed, archived and purged for the ledger, which carries the
// removal across a change of the episode's key. `saved` holds each active row that is up to date,
// and `todo` names the row each holds that is not.
export async function planned(
  context: Pick<Scope, "inspect">,
  type: string,
  wanted: readonly Wanted[],
  {
    removed,
    current,
  }: {
    removed: ReadonlySet<string>;
    current: Current;
  },
): Promise<{
  todo: (Wanted & { item?: Item })[];
  gone: string[];
  saved: { wanted: Wanted; item: Item }[];
}> {
  const { items, tombstones } = await byKey(
    context,
    type,
    wanted.map(({ id }) => id),
  );
  const held = new Map<string, Item>();
  for (const item of items)
    if (item.source_id !== undefined) held.set(item.source_id, item);
  const purged = new Set(tombstones.map(({ key }) => key));
  const todo: (Wanted & { item?: Item })[] = [];
  const gone: string[] = [];
  const saved: { wanted: Wanted; item: Item }[] = [];
  for (const one of wanted) {
    const item = held.get(one.id);
    if (item !== undefined) {
      if (item.state !== "active") {
        gone.push(one.id);
        continue;
      }
      if (current(item, one.address)) saved.push({ wanted: one, item });
      else todo.push({ ...one, item });
    } else if (purged.has(one.id)) gone.push(one.id);
    else if (!removed.has(hashed(one.id))) todo.push(one);
  }
  return { todo, gone, saved };
}

// Whether a write of the row left it up to date with the address.
export async function stored(
  context: Pick<Scope, "inspect">,
  type: string,
  { id, address }: Pick<Wanted, "id" | "address">,
  current: Current,
): Promise<boolean> {
  const { items } = await context.inspect(type, { source_ids: [id] });
  const made = items.find((item) => item.source_id === id);
  return made !== undefined && current(made, address);
}

// An entry written again from what a row holds. An owner's mapping can leave a
// field out of the row's view, so what it lacks is kept as Marfa has it.
export function heldFields(
  held: Item,
  fields: readonly string[],
  more: Record<string, unknown> = {},
): Pick<Entry, "properties" | "keep"> {
  const properties: Record<string, unknown> = {
    ...Object.fromEntries(
      fields.map((field) => [field, held.properties[field]]),
    ),
    ...more,
  };
  return {
    properties,
    keep: fields.filter((field) => properties[field] === undefined),
  };
}

// Code points, so a character is never split.
export const cut = (text: string, length: number): string =>
  Array.from(text).slice(0, length).join("");

export async function connectedTo(
  context: Pick<Scope, "linkedEach">,
  type: string,
  edge: string,
  target: string,
  ids: readonly string[],
): Promise<Map<string, Item[]> | undefined> {
  const found = new Map<string, Item[]>();
  for (let at = 0; at < ids.length; at += batch) {
    const rows = await context.linkedEach(
      type,
      edge,
      { type: target, ids: ids.slice(at, at + batch) },
      { rows: "all" },
    );
    if (rows === undefined) return undefined;
    for (const [id, held] of rows)
      if (held.rows.length > 0) found.set(id, held.rows);
  }
  return found;
}

// Moves, under each episode's key, the active file an episode holds under
// another key (found through its connection to the episode), and names the
// keys it made. A purged or binned one is not found here: its key is in the
// ledger.
export async function movedByEdge(
  context: Pick<Scope, "linkedEach" | "upsert">,
  type: string,
  edge: string,
  wanted: readonly Pick<Wanted, "episode" | "address">[],
  entry: (episode: string, held: Item, address: string) => Entry,
): Promise<Set<string>> {
  if (wanted.length === 0) return new Set();
  const found = await connectedTo(
    context,
    type,
    edge,
    episodeType.id,
    wanted.map(({ episode }) => episode),
  );
  const entries = wanted.flatMap(({ episode, address }) => {
    const held = found?.get(episode)?.[0];
    return held?.source_id === undefined
      ? []
      : [{ ...entry(episode, held, address), movedFrom: held.source_id }];
  });
  if (entries.length > 0) await context.upsert(type, entries);
  return new Set(entries.map(({ source_id }) => source_id));
}
