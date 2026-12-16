import type {
  Entry,
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { folded } from "./identity.js";

export interface Dated {
  readonly source_id: string;
  readonly title: string | undefined;
  readonly published_at: string | undefined;
}

const day = 86_400_000;
const inspectBatch = 500;

const timeOf = (iso: string | undefined): number | undefined => {
  const time = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isFinite(time) ? time : undefined;
};

function once(list: readonly Dated[]): Map<string, Dated> {
  const seen = new Map<string, Dated | undefined>();
  for (const one of list) {
    const title = folded(one.title);
    if (title !== undefined) seen.set(title, seen.has(title) ? undefined : one);
  }
  return new Map(
    [...seen].flatMap(([title, one]) =>
      one === undefined ? [] : [[title, one] as const],
    ),
  );
}

// Pairs each of `a` with the one of `b` of the same title, when each list holds
// that title once and their dates are within a day.
export function byTitle(
  a: readonly Dated[],
  b: readonly Dated[],
): Map<Dated, Dated> {
  const theirs = once(b);
  const pairs = new Map<Dated, Dated>();
  for (const [title, mine] of once(a)) {
    const their = theirs.get(title);
    const at = timeOf(mine.published_at);
    const then = timeOf(their?.published_at);
    if (
      their !== undefined &&
      at !== undefined &&
      then !== undefined &&
      Math.abs(then - at) <= day
    )
      pairs.set(mine, their);
  }
  return pairs;
}

// Pairs each newcomer with the row of the show it replaces, under a key the
// feed no longer gives: by `byTitle` over every episode the feed lists and
// every row the show holds, never a row older than the feed's oldest episode,
// and, unless the show is known to be `rekeyed`, only when three pairs agree,
// or every episode of a feed of fewer.
export function adoptions(
  newcomers: readonly Dated[],
  { listed, held }: { listed: readonly Dated[]; held: readonly Dated[] },
  rekeyed = false,
): Map<string, string> {
  const fresh = new Set(newcomers.map((one) => one.source_id));
  const inFeed = new Set(listed.map((one) => one.source_id));
  const oldest = Math.min(
    ...listed.flatMap((one) => timeOf(one.published_at) ?? []),
  );
  const adopted = new Map<string, string>();
  for (const [mine, their] of byTitle(listed, held)) {
    if (
      fresh.has(mine.source_id) &&
      !inFeed.has(their.source_id) &&
      (timeOf(their.published_at) ?? 0) >= oldest
    )
      adopted.set(mine.source_id, their.source_id);
  }
  return rekeyed || adopted.size >= Math.min(3, listed.length)
    ? adopted
    : new Map<string, string>();
}

// A kind keyed by its episode's key and a suffix, which moves with the episode.
export interface Follower {
  readonly type: string;
  readonly suffix: string;
  readonly entry: (episodeId: string, held: Item) => Entry;
}

// Moves each follower of an adopted episode onto its new key, and returns the
// new keys of followers a person trashed or purged, which stay removed.
export async function carryFollowers(
  context: Pick<RunContext<SettingsDeclaration>, "inspect" | "upsert">,
  adopted: ReadonlyMap<string, string>,
  followers: readonly Follower[],
): Promise<Set<string>> {
  const removed = new Set<string>();
  if (adopted.size === 0) return removed;
  for (const follower of followers) {
    const fromOld = new Map(
      [...adopted].map(([now, old]) => [`${old}${follower.suffix}`, now]),
    );
    const items: Item[] = [];
    const tombstones: { key: string }[] = [];
    const keys = [...fromOld.keys()];
    for (let at = 0; at < keys.length; at += inspectBatch) {
      const found = await context.inspect(follower.type, {
        source_ids: keys.slice(at, at + inspectBatch),
      });
      items.push(...found.items);
      tombstones.push(...found.tombstones);
    }
    const entries: Entry[] = [];
    for (const item of items) {
      const now = fromOld.get(item.source_id ?? "");
      if (now === undefined) continue;
      if (item.state === "trashed") {
        removed.add(`${now}${follower.suffix}`);
        continue;
      }
      entries.push({
        ...follower.entry(now, item),
        movedFrom: item.source_id ?? "",
      });
    }
    for (const tombstone of tombstones) {
      const now = fromOld.get(tombstone.key);
      if (now !== undefined) removed.add(`${now}${follower.suffix}`);
    }
    if (entries.length > 0) await context.upsert(follower.type, entries);
  }
  return removed;
}
