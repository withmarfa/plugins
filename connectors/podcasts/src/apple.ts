import { getFeed } from "@withmarfa/feeds";
import type { Feed } from "./settings.js";
import { podcastsAgent } from "./read.js";

export type AppleCache = Record<string, { u: string; t: number; r?: 1 }>;

export const appleCacheBytes = 32 * 1024;
export const appleLookupMs = 30 * 86_400_000;
// Apple's lookup asks for no more than about 20 calls a minute.
export const maxAppleCalls = 20;
export const appleIdsPerCall = 50;
const maxAnswerBytes = 1024 * 1024;

export type Lookup = (
  address: string,
  signal: AbortSignal,
) => Promise<{ status: number; bytes?: Uint8Array }>;

const lookingUp: Lookup = (address, signal) =>
  getFeed(address, { Accept: "application/json" }, new Set(), signal, {
    maxBytes: maxAnswerBytes,
    userAgent: podcastsAgent,
  });

export interface Resolved {
  /** The feed address for each Apple entry, by feed key. */
  resolved: Map<string, string>;
  unresolved: Map<string, "unanswered" | "unknown">;
  cache: AppleCache;
}

function addressesIn(bytes: Uint8Array): Map<string, string> | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  const results = (answer as { results?: unknown }).results;
  if (!Array.isArray(results)) return new Map();
  const found = new Map<string, string>();
  for (const result of results as unknown[]) {
    if (typeof result !== "object" || result === null) continue;
    const { collectionId, feedUrl } = result as Record<string, unknown>;
    const url = typeof feedUrl === "string" ? URL.parse(feedUrl) : null;
    if (
      typeof collectionId === "number" &&
      (url?.protocol === "https:" || url?.protocol === "http:")
    ) {
      found.set(String(collectionId), url.href);
    }
  }
  return found;
}

export async function resolveApple(
  feeds: readonly Feed[],
  kept: Readonly<AppleCache>,
  {
    now,
    signal,
    lookup = lookingUp,
  }: { now: number; signal: AbortSignal; lookup?: Lookup },
): Promise<Resolved> {
  const resolved = new Map<string, string>();
  const unresolved = new Map<string, "unanswered" | "unknown">();
  const fresh: AppleCache = {};
  const gone = new Set<string>();
  const due = new Map<string, Feed[]>();
  for (const feed of feeds) {
    if (feed.apple === undefined) continue;
    const held = kept[feed.apple.id];
    if (held !== undefined && held.r !== 1 && now - held.t < appleLookupMs) {
      resolved.set(feed.key, held.u);
      continue;
    }
    const country = due.get(feed.apple.country) ?? [];
    due.set(feed.apple.country, [...country, feed]);
  }
  let calls = 0;
  for (const [country, waiting] of due) {
    for (let at = 0; at < waiting.length; at += appleIdsPerCall) {
      const batch = waiting.slice(at, at + appleIdsPerCall);
      let found: Map<string, string> | undefined;
      if (calls < maxAppleCalls) {
        calls += 1;
        const query = new URLSearchParams({
          id: batch.map((feed) => feed.apple?.id).join(","),
          entity: "podcast",
          country,
        });
        try {
          const answer = await lookup(
            `https://itunes.apple.com/lookup?${query.toString()}`,
            signal,
          );
          if (answer.status === 200 && answer.bytes !== undefined) {
            found = addressesIn(answer.bytes);
          }
        } catch (error) {
          if (signal.aborted) throw error;
        }
      }
      for (const feed of batch) {
        const id = feed.apple?.id ?? "";
        const address = found?.get(id);
        if (address !== undefined) {
          fresh[id] = { u: address, t: now };
          resolved.set(feed.key, address);
          continue;
        }
        const stale = kept[id];
        if (found !== undefined) gone.add(id);
        else if (stale !== undefined) {
          resolved.set(feed.key, stale.u);
          continue;
        }
        unresolved.set(
          feed.key,
          found === undefined ? "unanswered" : "unknown",
        );
      }
    }
  }
  const cache: AppleCache = {};
  let size = 2;
  for (const feed of feeds) {
    const id = feed.apple?.id;
    const entry = id === undefined ? undefined : (fresh[id] ?? kept[id]);
    if (id === undefined || entry === undefined || gone.has(id) || id in cache)
      continue;
    const bytes = JSON.stringify({ [id]: entry }).length - 1;
    if (size + bytes > appleCacheBytes) continue;
    cache[id] = entry;
    size += bytes;
  }
  return { resolved, unresolved, cache };
}
