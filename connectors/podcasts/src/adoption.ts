import type {
  Entry,
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import { sameTitle } from "./identity.js";

export interface Dated {
  readonly source_id: string;
  readonly title: string | undefined;
  readonly published_at: string | undefined;
}

const day = 86_400_000;

const timeOf = (iso: string | undefined): number | undefined => {
  const time = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isFinite(time) ? time : undefined;
};

/**
 * Pairs each entry no row holds with the one row of the same show that it
 * replaces: the same title, both dates within a day, and a key the feed no
 * longer gives. An entry or row with a second candidate is left alone.
 */
export function adoptions(
  entries: readonly Dated[],
  orphans: readonly Dated[],
): Map<string, string> {
  const candidates = new Map<string, string[]>();
  const claims = new Map<string, number>();
  for (const entry of entries) {
    const at = timeOf(entry.published_at);
    if (at === undefined) continue;
    const matches = orphans
      .filter((row) => {
        const then = timeOf(row.published_at);
        return (
          then !== undefined &&
          Math.abs(then - at) <= day &&
          sameTitle(entry.title, row.title)
        );
      })
      .map((row) => row.source_id);
    candidates.set(entry.source_id, matches);
    for (const id of matches) claims.set(id, (claims.get(id) ?? 0) + 1);
  }
  const adopted = new Map<string, string>();
  for (const [id, matches] of candidates) {
    const [only] = matches;
    if (matches.length === 1 && only !== undefined && claims.get(only) === 1)
      adopted.set(id, only);
  }
  return adopted;
}

export function ownerOf(
  sourceId: string,
  shows: Iterable<string>,
): string | undefined {
  let owner: string | undefined;
  for (const show of shows)
    if (
      sourceId.startsWith(`${show}:`) &&
      show.length > (owner?.length ?? -1)
    )
      owner = show;
  return owner;
}

/** A kind keyed by its episode's key and a suffix, which moves with the episode. */
export interface Follower {
  readonly type: string;
  readonly suffix: string;
  readonly entry: (episodeId: string, held: Item) => Entry;
}

/**
 * Moves each follower of an adopted episode onto its new key, and returns the
 * new keys of followers a person trashed or purged, which stay removed.
 */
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
    const { items, tombstones } = await context.inspect(follower.type, {
      source_ids: [...fromOld.keys()],
    });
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
