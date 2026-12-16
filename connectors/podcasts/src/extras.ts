import type { RunContext, SettingsDeclaration } from "@withmarfa/connector";
import { hostOf } from "@withmarfa/connector/network";
import {
  forgetRefusals,
  heldThumbnail,
  rowThumbnail,
  thumbnailFromAddress,
  thumbnailRefused,
  thumbnailTurns,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { hashed, streamFrom, TooLarge } from "@withmarfa/feeds";
import { ownerOf } from "./adoption.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import { chaptersOf, podcastsAgent } from "./read.js";
import type { Row } from "./rows.js";

type Context = Pick<RunContext<SettingsDeclaration>, "derive" | "signal">;

export const maxThumbnailsPerRun = 50;
export const maxChaptersPerRun = 50;
// A fetch that has begun may take up to 30 seconds more.
export const maxExtrasMs = 5 * 60 * 1000;
export const maxChaptersBytes = 2 * 1024 * 1024;
export const chaptersMs = 30_000;
export const maxChapterRefusals = 1024;
const soonMs = 30 * 60 * 1000;
const laterMs = 7 * 24 * 60 * 60 * 1000;

// Only the host the owner listed for this feed, and only when the picture is on it too.
export function privateHostsFor(
  listed: ReadonlySet<string>,
  feedOrigin: string | undefined,
  address: string,
): ReadonlySet<string> {
  const feed = URL.parse(feedOrigin ?? "");
  const picture = URL.parse(address);
  if (feed === null || picture === null) return new Set();
  const host = hostOf(picture);
  return host === hostOf(feed) && listed.has(host)
    ? new Set([host])
    : new Set();
}

export const showIdOfRow = (sourceId: string): string =>
  sourceId.slice("show:".length);

export interface Rows {
  readonly shows: Map<string, Row>;
  readonly episodes: Map<string, Row>;
}

export interface Thumbnailed {
  made: number;
  refused: number;
  left: number;
  refusals: ThumbnailRefusals;
  cursor?: string;
}

// A thumbnail is kept while the image's address is the one it was made from, since each write carries it only then.
export async function makeThumbnails(
  context: Context,
  rows: Rows,
  options: {
    privateHosts: ReadonlySet<string>;
    refusals: Readonly<ThumbnailRefusals>;
    cursor?: unknown;
    now?: () => number;
    make?: typeof thumbnailFromAddress;
  },
): Promise<Thumbnailed> {
  const now = options.now ?? Date.now;
  const started = now();
  const refusals: ThumbnailRefusals = { ...options.refusals };
  const result: Thumbnailed = { made: 0, refused: 0, left: 0, refusals };
  if (typeof options.cursor === "string") result.cursor = options.cursor;
  const seen = new Set<string>();
  const showIds = new Map(
    [...rows.shows.keys()].map((id) => [showIdOfRow(id), id]),
  );
  const sharing = new Map<string, { thumbnail: string; ids: string[] }>();
  let fetched = 0;
  const visit = async (
    type: string,
    id: string,
    row: Row,
    cursor: boolean,
  ): Promise<void> => {
    const image = row.image;
    if (
      image === undefined ||
      heldThumbnail(image, row.thumbnail) !== undefined
    )
      return;
    const show = rows.shows.get(
      showIds.get(ownerOf(id, showIds.keys()) ?? "") ?? "",
    );
    if (show?.image === image) {
      const shared = heldThumbnail(image, show.thumbnail);
      if (shared === undefined || row.state !== "active") return;
      const ids = sharing.get(image)?.ids ?? [];
      sharing.set(image, { thumbnail: shared, ids: [...ids, id] });
      rows.episodes.set(id, { ...row, thumbnail: shared });
      return;
    }
    seen.add(id);
    // Kept for a row in the bin or archived too, which brings no new look when it comes back.
    if (thumbnailRefused(id, image, refusals, now)) {
      result.refused += 1;
      return;
    }
    if (row.state !== "active") return;
    if (fetched >= maxThumbnailsPerRun || now() - started >= maxExtrasMs) {
      result.left += 1;
      return;
    }
    fetched += 1;
    if (cursor) result.cursor = id;
    context.signal.throwIfAborted();
    const got = await rowThumbnail(id, image, {
      thumbnail: row.thumbnail,
      refusals,
      now,
      ...(options.make !== undefined && { make: options.make }),
      picture: {
        privateHosts: privateHostsFor(options.privateHosts, row.origin, image),
        signal: context.signal,
      },
    });
    if (got.state === "refused") result.refused += 1;
    if (got.state !== "made") return;
    // A person may have changed the image while the picture was fetched.
    await context.derive(
      type,
      [id],
      { thumbnail: got.uri },
      { when: { image_url: image } },
    );
    (type === showType.id ? rows.shows : rows.episodes).set(id, {
      ...row,
      thumbnail: got.uri,
    });
    result.made += 1;
  };
  for (const [id, row] of [...rows.shows])
    await visit(showType.id, id, row, false);
  for (const id of thumbnailTurns(rows.episodes.keys(), options.cursor)) {
    const row = rows.episodes.get(id);
    if (row !== undefined) await visit(episodeType.id, id, row, true);
  }
  for (const [image, { thumbnail, ids }] of sharing) {
    await context.derive(
      episodeType.id,
      ids,
      { thumbnail },
      { when: { image_url: image } },
    );
    result.made += ids.length;
  }
  forgetRefusals(refusals, seen);
  return result;
}

/** By a hash of the episode's key: until when, and a hash of the address refused. */
export type ChapterRefusals = Record<string, { h: string; u: number }>;

export type ChaptersAnswer = { json: unknown } | "later" | "soon";

export type GetChapters = (
  address: string,
  privateHosts: ReadonlySet<string>,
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
    return error instanceof TooLarge ? "later" : "soon";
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

export interface Chaptered {
  made: number;
  refused: number;
  left: number;
  refusals: ChapterRefusals;
  cursor?: string;
}

export async function fetchChapters(
  context: Context,
  episodes: Map<string, Row>,
  options: {
    privateHosts: ReadonlySet<string>;
    refusals: Readonly<ChapterRefusals>;
    cursor?: unknown;
    now?: () => number;
    get?: GetChapters;
  },
): Promise<Chaptered> {
  const now = options.now ?? Date.now;
  const get = options.get ?? gettingChapters;
  const started = now();
  const kept: ChapterRefusals = {};
  const result: Chaptered = { made: 0, refused: 0, left: 0, refusals: kept };
  if (typeof options.cursor === "string") result.cursor = options.cursor;
  let fetched = 0;
  for (const id of thumbnailTurns(episodes.keys(), options.cursor)) {
    const row = episodes.get(id);
    const address = row?.chaptersUrl;
    if (
      row === undefined ||
      address === undefined ||
      row.chapters !== undefined
    )
      continue;
    const key = hashed(id);
    const refused = options.refusals[key];
    if (refused?.h === hashed(address) && refused.u > now()) {
      kept[key] = refused;
      result.refused += 1;
      continue;
    }
    if (row.state !== "active") continue;
    if (fetched >= maxChaptersPerRun || now() - started >= maxExtrasMs) {
      result.left += 1;
      continue;
    }
    fetched += 1;
    result.cursor = id;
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
      result.refused += 1;
      continue;
    }
    await context.derive(
      episodeType.id,
      [id],
      { chapters },
      { when: { chapters_url: address } },
    );
    episodes.set(id, { ...row, chapters });
    result.made += 1;
  }
  const newest = Object.entries(kept)
    .sort(([, a], [, b]) => b.u - a.u)
    .slice(0, maxChapterRefusals);
  result.refusals = Object.fromEntries(newest);
  return result;
}
