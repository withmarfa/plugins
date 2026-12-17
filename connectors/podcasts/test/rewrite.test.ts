import { hashed } from "@withmarfa/feeds";
import { describe, expect, it } from "vitest";
import {
  bucketOf,
  hash48,
  judged,
  type Mark,
  maxRewritesPerFeed,
  maxRewritesPerRun,
  rewrites,
  settled,
  shareOf,
} from "../src/rewrite.js";

const keyOf = (name: string): string => hashed(name).slice(0, 12);
const marksOf = (prefix: string, count: number, version = "a"): Mark[] =>
  Array.from({ length: count }, (_, at) => {
    const key = keyOf(`${prefix}-${String(count - at)}`);
    return { key, hash: hash48(version + key) };
  });
const changed = (mark: Mark): Mark => ({ ...mark, hash: hash48(mark.hash) });
const firstIn = (marks: readonly Mark[], depth: number, bucket: number) =>
  marks.findIndex((mark) => bucketOf(mark.key, depth) === bucket);
const storedFor = (marks: readonly Mark[]): string =>
  settled(judged(undefined, []), [], new Set(), marks).buckets;

describe("judging buckets when the depth changes", () => {
  it("keeps the halves of a clean bucket clean and both halves of a dirty one dirty as it grows", () => {
    const base = marksOf("grow", 64);
    const stored = storedFor(base);
    expect(stored).toHaveLength(2 * 8);
    const at = firstIn(base, 1, 0);
    const known = base.map((mark, index) =>
      index === at ? changed(mark) : mark,
    );
    const extra = marksOf("extra", 40).find(
      (mark) => bucketOf(mark.key, 1) === 0,
    );
    if (extra === undefined) throw new Error("no extra episode in bucket 0");
    known.push(extra);
    const now = judged(stored, known);
    expect(now.depth).toBe(2);
    expect(now.clean).toEqual([false, false, true, true]);
    // Rewriting nothing leaves the same buckets dirty at the new depth.
    const after = settled(now, known, new Set(), []);
    expect(after.dirty).toBe(true);
    expect(judged(after.buckets, known).clean).toEqual(now.clean);
  });

  it("keeps a bucket clean as it shrinks only when every bucket it takes in was clean", () => {
    const base = marksOf("shrink", 65);
    const stored = storedFor(base);
    expect(stored).toHaveLength(4 * 8);
    const gone = firstIn(base, 2, 3);
    const known = base.filter((_, index) => index !== gone);
    const now = judged(stored, known);
    expect(now.depth).toBe(1);
    expect(now.clean).toEqual([true, false]);
    const both = judged(
      stored,
      known.map((mark, index) =>
        index === firstIn(known, 2, 0) ? changed(mark) : mark,
      ),
    );
    expect(both.clean).toEqual([false, false]);
  });

  it("settles every bucket once each dirty one is rewritten whole", () => {
    const base = marksOf("settle", 65);
    const stored = storedFor(base);
    const known = base
      .filter((_, index) => index !== firstIn(base, 2, 3))
      .map((mark, index) => (index === 10 ? changed(mark) : mark));
    const now = judged(stored, known);
    const chosen = rewrites(now, known, maxRewritesPerFeed, maxRewritesPerRun);
    const after = settled(
      now,
      known,
      new Set(chosen.map((mark) => mark.key)),
      [],
    );
    expect(after.dirty).toBe(false);
    expect(judged(after.buckets, known).clean.every(Boolean)).toBe(true);
  });
});

describe("settling a bucket", () => {
  it("keeps a partly rewritten bucket dirty when the feed goes back to what it listed before", () => {
    const base = marksOf("revert", 64);
    const stored = storedFor(base);
    const edited = base.map(changed);
    const now = judged(stored, edited);
    expect(now.clean).toEqual([false, false]);
    const part = edited
      .filter((mark) => bucketOf(mark.key, 1) === 0)
      .slice(0, 5)
      .map((mark) => mark.key);
    const after = settled(now, edited, new Set(part), []);
    expect(judged(after.buckets, base).clean).toEqual([false, true]);
  });
});

interface Feed {
  readonly prefix: string;
  listed: Mark[];
  stored: string | undefined;
  // What Marfa holds for each episode written, by key.
  readonly held: Map<string, string>;
}

// One run over every feed as `readFeeds` makes it: new episodes, then the known episodes of dirty buckets, sharing the run's allowance in feed order.
function runOnce(feeds: readonly Feed[]): number[] {
  let room = maxRewritesPerRun;
  return feeds.map((feed, at) => {
    const known = feed.listed.filter((mark) => feed.held.has(mark.key));
    const fresh = feed.listed.filter((mark) => !feed.held.has(mark.key));
    const now = judged(feed.stored, known);
    const waiting = feeds.slice(at).filter(
      (one) =>
        !judged(
          one.stored,
          one.listed.filter((mark) => one.held.has(mark.key)),
        ).clean.every(Boolean),
    ).length;
    const chosen = rewrites(now, known, shareOf(room, waiting), room);
    room -= chosen.length;
    for (const mark of [...fresh, ...chosen])
      feed.held.set(mark.key, mark.hash);
    feed.stored = settled(
      now,
      known,
      new Set(chosen.map((mark) => mark.key)),
      fresh,
    ).buckets;
    return chosen.length;
  });
}

const feedOf = (prefix: string, count: number): Feed => {
  const listed = marksOf(prefix, count);
  const feed: Feed = { prefix, listed, stored: undefined, held: new Map() };
  runOnce([feed]);
  return feed;
};
const current = (feed: Feed): boolean =>
  feed.listed.every((mark) => feed.held.get(mark.key) === mark.hash);

describe("a bulk change at scale", () => {
  it("settles a hundred feeds of about 200 episodes that all change at once, though a share is below one bucket, and never rewrites over 2,000 a run", () => {
    const feeds = Array.from({ length: 100 }, (_, at) =>
      feedOf(`s${String(at)}`, 200 + (at % 5)),
    );
    for (const feed of feeds)
      feed.listed = marksOf(feed.prefix, feed.listed.length, "b");
    const totals: number[] = [];
    while (totals.length < 20) {
      const total = runOnce(feeds).reduce((sum, one) => sum + one, 0);
      totals.push(total);
      if (total === 0) break;
    }
    expect(Math.max(...totals)).toBeLessThanOrEqual(maxRewritesPerRun);
    expect(totals.at(-1)).toBe(0);
    expect(feeds.every(current)).toBe(true);
  });

  it("rewrites all 12,000 episodes of a feed that changes them at once, while a new episode arrives every run, then goes quiet", () => {
    const feed = feedOf("big", 12_000);
    let count = 12_000;
    const runs: number[] = [];
    while (runs.length < 40) {
      count += 1;
      feed.listed = marksOf("big", count, "b");
      const [rewritten = 0] = runOnce([feed]);
      runs.push(rewritten);
      if (rewritten === 0) break;
    }
    expect(Math.max(...runs)).toBeLessThanOrEqual(maxRewritesPerFeed);
    expect(runs.length).toBeLessThanOrEqual(28);
    expect(runs.at(-1)).toBe(0);
    expect(current(feed)).toBe(true);
  });

  it("rewrites at most 2,000 a run across twenty feeds of 2,000 and one of 12,000 changing at once, and finishes them all", () => {
    const feeds = [
      ...Array.from({ length: 20 }, (_, at) => feedOf(`f${String(at)}`, 2_000)),
      feedOf("big", 12_000),
    ];
    for (const feed of feeds)
      feed.listed = marksOf(feed.prefix, feed.listed.length, "b");
    const totals: number[] = [];
    while (totals.length < 60) {
      const total = runOnce(feeds).reduce((sum, one) => sum + one, 0);
      totals.push(total);
      if (total === 0) break;
    }
    expect(Math.max(...totals)).toBeLessThanOrEqual(maxRewritesPerRun);
    expect(totals.at(-1)).toBe(0);
    expect(feeds.every(current)).toBe(true);
    // The bucket hashes a feed keeps: 64 at 2,000 episodes and 512 at 12,000, 8 characters each.
    expect(feeds.map((feed) => feed.stored?.length)).toEqual([
      ...Array<number>(20).fill(512),
      4_096,
    ]);
  });
});
