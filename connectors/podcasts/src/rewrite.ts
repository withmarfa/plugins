import { createHash } from "node:crypto";

// The kit keeps every row a run writes until the run ends, so episodes written before are written again a share at a time.
export const maxRewritesPerFeed = 500;
export const maxRewritesPerRun = 2_000;

// What each of `waiting` feeds still to come may write again of the `room` left in the run, so the room a feed leaves goes to those after it.
export const shareOf = (room: number, waiting: number): number =>
  Math.min(
    maxRewritesPerFeed,
    Math.max(1, Math.floor(room / Math.max(1, waiting))),
  );

const maxDepth = 9;
const perBucket = 32;
const width = 8;
// No hash is written with this character, so a bucket that holds it is dirty until a run settles it.
const unmatched = "*".repeat(width);

export const hash48 = (text: string): string =>
  createHash("sha256")
    .update(text)
    .digest()
    .subarray(0, 6)
    .toString("base64url");

const emptyHash = hash48("");

// `key` is hexadecimal; `hash` covers everything an episode's entry is made from.
export interface Mark {
  readonly key: string;
  readonly hash: string;
}

const signed = (mark: Mark): string => mark.key + mark.hash;

export const depthFor = (count: number): number =>
  Math.min(maxDepth, Math.max(0, Math.ceil(Math.log2(count / perBucket))));

// The first `depth` bits of the key, which is hexadecimal.
export const bucketOf = (key: string, depth: number): number =>
  depth === 0 ? 0 : Number.parseInt(key.slice(0, 3), 16) >> (12 - depth);

function hashesAt(depth: number, marks: readonly Mark[]): string[] {
  const signs: string[][] = Array.from({ length: 2 ** depth }, () => []);
  for (const mark of marks)
    signs[bucketOf(mark.key, depth)]?.push(signed(mark));
  return signs.map((one) => hash48(one.sort().join("")));
}

// A bucket at `to` is clean only when every bucket at `from` it overlaps is.
function regroup(
  clean: readonly boolean[],
  from: number,
  to: number,
): boolean[] {
  return Array.from({ length: 2 ** to }, (_, bucket) => {
    if (to >= from) return clean[bucket >> (to - from)] === true;
    const span = 2 ** (from - to);
    return clean.slice(bucket * span, (bucket + 1) * span).every(Boolean);
  });
}

function storedHashes(stored: string | undefined): string[] | undefined {
  if (stored === undefined) return undefined;
  const count = stored.length / width;
  const depth = Math.log2(count);
  if (!Number.isInteger(depth) || depth > maxDepth) return undefined;
  return Array.from({ length: count }, (_, bucket) =>
    stored.slice(bucket * width, (bucket + 1) * width),
  );
}

export interface Judged {
  readonly depth: number;
  readonly clean: readonly boolean[];
  // The stored hashes, while they are at `depth`.
  readonly stored: readonly string[] | undefined;
}

// Which buckets of the episodes written before changed since their hashes were stored, judged at the stored depth and then taken to the depth `known` calls for.
export function judged(
  stored: string | undefined,
  known: readonly Mark[],
): Judged {
  const depth = depthFor(known.length);
  const held =
    storedHashes(stored) ?? Array.from({ length: 2 ** depth }, () => emptyHash);
  const from = Math.log2(held.length);
  const clean = hashesAt(from, known).map((hash, at) => hash === held[at]);
  return {
    depth,
    clean: regroup(clean, from, depth),
    stored: from === depth ? held : undefined,
  };
}

// The known episodes of dirty buckets, whole buckets in the order of their newest episode, while they fit `allowance`. The first bucket is taken whatever the allowance, if it fits `room`, so a share below one bucket still settles.
export function rewrites<T extends Mark>(
  { depth, clean }: Judged,
  newestFirst: readonly T[],
  allowance: number,
  room: number,
): T[] {
  const buckets = new Map<number, T[]>();
  for (const one of newestFirst) {
    const bucket = bucketOf(one.key, depth);
    if (clean[bucket] === true) continue;
    const list = buckets.get(bucket) ?? [];
    list.push(one);
    buckets.set(bucket, list);
  }
  const chosen: T[] = [];
  for (const list of buckets.values()) {
    const fits =
      chosen.length === 0
        ? list.length <= room
        : chosen.length + list.length <= Math.min(allowance, room);
    if (!fits) break;
    chosen.push(...list);
  }
  return chosen;
}

// A bucket settles when it was clean or every known episode in it was converted, and then hashes its known episodes with the new ones written.
export function settled(
  judgedNow: Judged,
  known: readonly Mark[],
  converted: ReadonlySet<string>,
  written: readonly Mark[],
): { buckets: string; dirty: boolean } {
  const touched = new Set<number>();
  const left = new Set<number>();
  for (const mark of known) {
    const bucket = bucketOf(mark.key, judgedNow.depth);
    (converted.has(mark.key) ? touched : left).add(bucket);
  }
  const clean = judgedNow.clean.map((was, at) => was || !left.has(at));
  const all = [...known, ...written];
  const depth = depthFor(all.length);
  const now = regroup(clean, judgedNow.depth, depth);
  const hashes = hashesAt(depth, all);
  const kept = now.map((settles, at) => {
    if (settles) return hashes[at] ?? unmatched;
    // A partly rewritten bucket must not match its old hash, or a feed that reverts would leave the rewritten episodes changed.
    if (depth === judgedNow.depth && !touched.has(at))
      return judgedNow.stored?.[at] ?? unmatched;
    return unmatched;
  });
  return { buckets: kept.join(""), dirty: now.includes(false) };
}

// What a feed lists, so a feed whose bytes change while nothing in it does is left alone.
export const digestOf = (show: string, marks: readonly Mark[]): string =>
  hash48(show + marks.map(signed).sort().join(""));
