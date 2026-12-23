import type { RunContext, SettingsDeclaration } from "@withmarfa/connector";
import { BodyTooLarge } from "@withmarfa/connector/fetch";
import { hostOf, type PrivateHosts } from "@withmarfa/connector/network";
import {
  heldThumbnail,
  rowThumbnail,
  thumbnailFromAddress,
  thumbnailRefused,
  thumbnailTurns,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { hashed, streamFrom } from "@withmarfa/feeds";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import { chaptersOf, podcastsAgent } from "./read.js";
import { rowsOf, type Row } from "./rows.js";

type Context = Pick<RunContext<SettingsDeclaration>, "derive" | "signal">;

export const maxThumbnailsPerRun = 50;
export const maxChaptersPerRun = 50;
// A fetch that has begun may take up to 30 seconds more.
const maxExtrasMs = 5 * 60 * 1000;
const maxChaptersBytes = 2 * 1024 * 1024;
const chaptersMs = 30_000;
const maxChapterRefusals = 1024;
const soonMs = 30 * 60 * 1000;
const laterMs = 7 * 24 * 60 * 60 * 1000;

// Only the host the owner listed for this feed, and only when the picture is on it too.
export function privateHostsFor(
  listed: PrivateHosts,
  feedOrigin: string | undefined,
  address: string,
): PrivateHosts | undefined {
  const feed = URL.parse(feedOrigin ?? "");
  const picture = URL.parse(address);
  if (feed === null || picture === null) return undefined;
  const host = hostOf(picture);
  return host === hostOf(feed) && listed.has(host) ? listed : undefined;
}

export const showIdOfRow = (sourceId: string): string =>
  sourceId.slice("show:".length);

// One kind of work done on each show's episodes in turn, within its own budget for the run.
export interface Pass {
  visit(
    show: { readonly id: string; readonly row: Row | undefined },
    episodes: ReadonlyMap<string, Row>,
  ): Promise<void>;
  // True once the pass can fetch nothing more this run.
  readonly spent: boolean;
  readonly done: Tally;
}

export interface Tally {
  made: number;
  refused: number;
  // Those the pass had no budget left for.
  left: number;
}

// An `http` address with no port is asked for over `https`, so only another first address that is not `https` is refused unasked.
function refusedUnasked(address: string, reason: string): boolean {
  if (reason === "invalid_address") return true;
  if (reason !== "not_https") return false;
  const url = URL.parse(address);
  return (
    url !== null &&
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && url.port === "")
  );
}

// A thumbnail is kept while the image's address is the one it was made from, since each write carries it only then.
export function thumbnailPass(
  context: Context,
  options: {
    kinds: { readonly shows: boolean; readonly episodes: boolean };
    privateHosts: PrivateHosts;
    // Changed in place.
    refusals: ThumbnailRefusals;
    now?: () => number;
    make?: typeof thumbnailFromAddress;
  },
): Pass & { readonly done: Tally } {
  const now = options.now ?? Date.now;
  const started = now();
  const { kinds, refusals } = options;
  const done: Tally = { made: 0, refused: 0, left: 0 };
  let fetched = 0;
  const spent = (): boolean =>
    fetched >= maxThumbnailsPerRun || now() - started >= maxExtrasMs;
  const makeFrom = options.make ?? thumbnailFromAddress;
  // An address refused before any request costs none of the run's share.
  const making: typeof thumbnailFromAddress = async (address, picture) => {
    const got = await makeFrom(address, picture);
    if (!got.ok && refusedUnasked(address, got.reason)) fetched -= 1;
    return got;
  };
  // Kept for a row in the bin or archived too, which brings no new look when it comes back.
  const make = async (
    id: string,
    row: Row,
    origin: string | undefined,
  ): Promise<string | undefined> => {
    const image = row.image;
    if (image === undefined) return undefined;
    const held = heldThumbnail(image, row.thumbnail);
    if (held !== undefined) return held;
    if (thumbnailRefused(id, image, refusals, now)) {
      done.refused += 1;
      return undefined;
    }
    if (row.state !== "active") return undefined;
    if (spent()) {
      done.left += 1;
      return undefined;
    }
    fetched += 1;
    context.signal.throwIfAborted();
    const got = await rowThumbnail(id, image, {
      thumbnail: row.thumbnail,
      refusals,
      now,
      make: making,
      picture: {
        privateHosts: privateHostsFor(options.privateHosts, origin, image),
        signal: context.signal,
      },
    });
    if (got.state === "refused") done.refused += 1;
    return got.state === "made" ? got.uri : undefined;
  };
  // A person may have changed the image while the picture was fetched.
  const derive = async (
    type: string,
    ids: string[],
    image: string,
    thumbnail: string,
  ): Promise<void> => {
    await context.derive(
      type,
      ids,
      { thumbnail },
      { when: { image_url: image } },
    );
    done.made += ids.length;
  };
  return {
    done,
    get spent() {
      return spent();
    },
    async visit(show, episodes) {
      const art = show.row?.image;
      // Made once for the episodes that show the show's artwork, and given to the show only when its kind takes it.
      let shared: string | undefined;
      if (show.row !== undefined && art !== undefined) {
        shared = await make(show.id, show.row, show.row.origin);
        if (
          kinds.shows &&
          shared !== undefined &&
          shared !== show.row.thumbnail
        )
          await derive(showType.id, [show.id], art, shared);
      }
      if (!kinds.episodes) return;
      const sharing: string[] = [];
      for (const [id, row] of episodes) {
        const image = row.image;
        if (
          image === undefined ||
          heldThumbnail(image, row.thumbnail) !== undefined
        )
          continue;
        if (image === art) {
          if (shared !== undefined && row.state === "active") sharing.push(id);
          continue;
        }
        const thumbnail = await make(id, row, row.origin);
        if (thumbnail !== undefined)
          await derive(episodeType.id, [id], image, thumbnail);
      }
      if (art !== undefined && shared !== undefined && sharing.length > 0)
        await derive(episodeType.id, sharing, art, shared);
    },
  };
}

// By a hash of the episode's key: until when, and a hash of the address refused.
export type ChapterRefusals = Record<string, { h: string; u: number }>;

type ChaptersAnswer = { json: unknown } | "later" | "soon";

export type GetChapters = (
  address: string,
  privateHosts: PrivateHosts | undefined,
  signal: AbortSignal,
) => Promise<ChaptersAnswer>;

const gettingChapters: GetChapters = async (address, privateHosts, outer) => {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(chaptersMs)]);
  try {
    const answer = await streamFrom(
      address,
      { Accept: "application/json+chapters, application/json" },
      privateHosts,
      signal,
      {
        maxBytes: maxChaptersBytes,
        firstByteMs: chaptersMs,
        userAgent: podcastsAgent,
        decode: true,
      },
    );
    if (answer.body === undefined) {
      return answer.status === 404 || answer.status === 410 ? "later" : "soon";
    }
    const chunks: Buffer[] = [];
    for await (const chunk of answer.body) chunks.push(chunk as Buffer);
    try {
      return {
        json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      };
    } catch {
      return "later";
    }
  } catch (error) {
    if (outer.aborted) throw error;
    return error instanceof BodyTooLarge ? "later" : "soon";
  }
};

export function chaptersIn(
  answer: unknown,
): ReturnType<typeof chaptersOf> | undefined {
  const list = (answer as { chapters?: unknown } | null)?.chapters;
  if (!Array.isArray(list)) return undefined;
  return chaptersOf(
    list.flatMap((chapter: unknown) => {
      if (typeof chapter !== "object" || chapter === null) return [];
      const { startTime, title, url, img } = chapter as Record<string, unknown>;
      return typeof startTime === "number"
        ? [
            {
              start: startTime,
              title: typeof title === "string" ? title : undefined,
              url: typeof url === "string" ? url : undefined,
              image: typeof img === "string" ? img : undefined,
            },
          ]
        : [];
    }),
  );
}

// Refusals of rows no visit reaches end with their wait, or the newest are kept at the cap.
export function chaptersPass(
  context: Context,
  options: {
    privateHosts: PrivateHosts;
    refusals: Readonly<ChapterRefusals>;
    now?: () => number;
    get?: GetChapters;
  },
): Pass & { readonly done: Tally; refusals(): ChapterRefusals } {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingChapters;
  const started = now();
  const kept: ChapterRefusals = { ...options.refusals };
  const done: Tally = { made: 0, refused: 0, left: 0 };
  let fetched = 0;
  const spent = (): boolean =>
    fetched >= maxChaptersPerRun || now() - started >= maxExtrasMs;
  return {
    done,
    get spent() {
      return spent();
    },
    refusals() {
      const at = now();
      return Object.fromEntries(
        Object.entries(kept)
          .filter(([, refusal]) => refusal.u > at)
          .sort(([, a], [, b]) => b.u - a.u)
          .slice(0, maxChapterRefusals),
      );
    },
    async visit(_show, episodes) {
      for (const [id, row] of episodes) {
        const key = hashed(id);
        const address = row.chaptersUrl;
        if (address === undefined || row.chapters !== undefined) {
          Reflect.deleteProperty(kept, key);
          continue;
        }
        const refused = kept[key];
        if (refused?.h === hashed(address) && refused.u > now()) {
          done.refused += 1;
          continue;
        }
        if (row.state !== "active") continue;
        if (spent()) {
          done.left += 1;
          continue;
        }
        fetched += 1;
        context.signal.throwIfAborted();
        const answer = await get(
          address,
          privateHostsFor(options.privateHosts, row.origin, address),
          context.signal,
        );
        const chapters =
          answer === "later" || answer === "soon"
            ? undefined
            : chaptersIn(answer.json);
        if (chapters === undefined || chapters.length === 0) {
          kept[key] = {
            h: hashed(address),
            u: now() + (answer === "soon" ? soonMs : laterMs),
          };
          done.refused += 1;
          continue;
        }
        Reflect.deleteProperty(kept, key);
        await context.derive(
          episodeType.id,
          [id],
          { chapters },
          { when: { chapters_url: address } },
        );
        done.made += 1;
      }
    },
  };
}

type Swept = Pick<RunContext<SettingsDeclaration>, "held" | "linked">;

// Episodes a sweep reads in one run, so the rows the kit keeps of them stay within the heap.
export const maxSweptEpisodes = 5_000;

// Visits shows with each pass, one show's episodes at a time: the show after
// `cursor` first, so every show has its turn, then those named in `first`, then
// the rest in turn. Stops once every pass is spent or `maxSweptEpisodes` are
// read, and says where the next run goes on. When every pass is spent, or the
// sweep was whole, that is the first show a pass left work in. When the
// episodes read ran out first it is the last show read, since a pass that
// leaves work in the same show every run would otherwise keep the shows beyond
// the limit from ever being visited.
export async function sweep(
  context: Swept,
  shows: ReadonlyMap<string, Row>,
  passes: readonly Pass[],
  { first, cursor }: { first: ReadonlySet<string>; cursor: unknown },
): Promise<{ whole: boolean; cursor?: string }> {
  const [next, ...rest] = thumbnailTurns(
    [...shows.keys()].filter((id) => !first.has(id)),
    cursor,
  );
  const turns = [
    ...(next === undefined ? [] : [next]),
    ...[...first].filter((id) => shows.has(id)),
    ...rest,
  ];
  const left = (): number =>
    passes.reduce((sum, pass) => sum + pass.done.left, 0);
  let starved: string | undefined;
  const resume = (
    whole: boolean,
    last: string | undefined,
    anchored = true,
  ) => {
    const from = anchored ? starved : undefined;
    const at =
      from === undefined
        ? last
        : thumbnailTurns(shows.keys())
            .filter((id) => id < from)
            .at(-1);
    return { whole, ...(at !== undefined && { cursor: at }) };
  };
  let read = 0;
  // The newest episodes of every show, read once, where the mapping keeps no connection that names a show's.
  let newest: Map<string, Row> | undefined;
  const episodesOf = async (id: string): Promise<Map<string, Row>> => {
    const prefix = `${showIdOfRow(id)}:`;
    const connected = await context.linked(
      episodeType.id,
      "in-collection",
      { type: showType.id, id },
      { rows: "all" },
    );
    const rows =
      connected === undefined
        ? (newest ??= rowsOf(
            (
              await context.held(episodeType.id, {
                state: "active",
                most: maxSweptEpisodes,
              })
            ).rows,
          ))
        : rowsOf(connected.rows);
    return new Map([...rows].filter(([key]) => key.startsWith(prefix)));
  };
  for (const [at, id] of turns.entries()) {
    const spent = passes.every((pass) => pass.spent);
    if (spent || read >= maxSweptEpisodes) {
      return resume(
        false,
        turns.slice(0, at).findLast((one) => !first.has(one)) ??
          (typeof cursor === "string" ? cursor : undefined),
        spent,
      );
    }
    const episodes = await episodesOf(id);
    read += episodes.size;
    const before = left();
    for (const pass of passes)
      await pass.visit({ id, row: shows.get(id) }, episodes);
    if (starved === undefined && left() > before) starved = id;
  }
  return resume(true, undefined);
}
