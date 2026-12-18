import { GoogleError, type Google } from "@withmarfa/google";
import { maxIds } from "./config.js";

type Json = Readonly<Record<string, unknown>>;

export type Privacy = "public" | "unlisted" | "private";

export interface OwnChannel {
  readonly id: string;
  /** The playlist Liked videos is kept in. */
  readonly likes: string | undefined;
}

export interface Playlist {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly privacy: Privacy | undefined;
  readonly image: string | undefined;
  /** How many entries YouTube counts, which a list may show fewer of. */
  readonly count: number | undefined;
}

export interface Listed {
  readonly video: string;
  /** When the entry joined the playlist; for Liked videos, when the video was liked. */
  readonly added: string | undefined;
  readonly title: string;
  readonly description: string;
  readonly image: string | undefined;
  readonly channel: string | undefined;
  readonly author: string | undefined;
  readonly published: string | undefined;
  readonly privacy: Privacy | undefined;
}

export interface Subscription {
  readonly channel: string;
  readonly subscribed: string | undefined;
  readonly title: string;
  readonly description: string;
  readonly image: string | undefined;
}

export interface ChannelInfo {
  readonly id: string;
  readonly handle: string | undefined;
  readonly title: string;
  readonly description: string;
  readonly image: string | undefined;
}

export interface VideoInfo {
  readonly id: string;
  /** Seconds; 0 for a live broadcast, which has no length yet. */
  readonly duration: number | undefined;
  readonly language: string | undefined;
  readonly title: string;
  readonly description: string;
  readonly image: string | undefined;
  readonly channel: string | undefined;
  readonly author: string | undefined;
  readonly published: string | undefined;
}

export type Rating = "like" | "dislike" | "none";

// 5,000 likes at 50 a page is 100 pages; this stops a loop on a page that never ends.
const mostPages = 2_000;

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(from: Json | undefined, key: string): string | undefined {
  const value = from?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function object(from: Json | undefined, key: string): Json | undefined {
  const value = from?.[key];
  return isJson(value) ? value : undefined;
}

function items(from: Json, key = "items"): Json[] {
  const value = from[key];
  return Array.isArray(value) ? value.filter(isJson) : [];
}

function whole(from: Json | undefined, key: string): number | undefined {
  const value = from?.[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : typeof value === "string" && /^\d+$/.test(value)
      ? Number(value)
      : undefined;
}

function privacyOf(from: Json | undefined): Privacy | undefined {
  const value = text(from, "privacyStatus");
  return value === "public" || value === "unlisted" || value === "private"
    ? value
    : undefined;
}

// The largest picture YouTube lists, on a web address only.
const sizes = ["maxres", "standard", "high", "medium", "default"] as const;

function pictureOf(snippet: Json | undefined): string | undefined {
  const pictures = object(snippet, "thumbnails");
  for (const size of sizes) {
    const url = text(object(pictures, size), "url");
    if (url !== undefined && URL.parse(url)?.protocol === "https:") return url;
  }
  return undefined;
}

// ISO 8601 as `videos.list` gives it, such as PT1H2M3S or P0D, in seconds.
export function secondsOf(duration: string | undefined): number | undefined {
  const found = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
    duration ?? "",
  );
  if (found === null) return undefined;
  const [days = 0, hours = 0, minutes = 0, seconds = 0] = found
    .slice(1)
    // A group the duration lacks is undefined at run time.
    .map((part) => Number(part || 0));
  return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

function read<T>(body: unknown, as: (from: Json) => T): T {
  if (!isJson(body))
    throw new GoogleError(
      "YouTube answered without what was asked for",
      "passing",
    );
  return as(body);
}

function playlistOf(from: Json): Playlist | undefined {
  const id = text(from, "id");
  if (id === undefined) return undefined;
  const snippet = object(from, "snippet");
  return {
    id,
    title: text(snippet, "title") ?? "",
    description: text(snippet, "description") ?? "",
    privacy: privacyOf(object(from, "status")),
    image: pictureOf(snippet),
    count: whole(object(from, "contentDetails"), "itemCount"),
  };
}

function listedOf(from: Json): Listed | undefined {
  const snippet = object(from, "snippet");
  const details = object(from, "contentDetails");
  const video =
    text(details, "videoId") ?? text(object(snippet, "resourceId"), "videoId");
  if (video === undefined) return undefined;
  return {
    video,
    added: text(snippet, "publishedAt"),
    title: text(snippet, "title") ?? "",
    description: text(snippet, "description") ?? "",
    image: pictureOf(snippet),
    channel: text(snippet, "videoOwnerChannelId"),
    author: text(snippet, "videoOwnerChannelTitle"),
    published: text(details, "videoPublishedAt"),
    privacy: privacyOf(object(from, "status")),
  };
}

function subscriptionOf(from: Json): Subscription | undefined {
  const snippet = object(from, "snippet");
  const channel = text(object(snippet, "resourceId"), "channelId");
  if (channel === undefined) return undefined;
  return {
    channel,
    subscribed: text(snippet, "publishedAt"),
    title: text(snippet, "title") ?? "",
    description: text(snippet, "description") ?? "",
    image: pictureOf(snippet),
  };
}

function channelOf(from: Json): ChannelInfo | undefined {
  const id = text(from, "id");
  if (id === undefined) return undefined;
  const snippet = object(from, "snippet");
  const handle = text(snippet, "customUrl");
  return {
    id,
    handle:
      handle === undefined || handle.startsWith("@") ? handle : `@${handle}`,
    title: text(snippet, "title") ?? "",
    description: text(snippet, "description") ?? "",
    image: pictureOf(snippet),
  };
}

function videoOf(from: Json): VideoInfo | undefined {
  const id = text(from, "id");
  if (id === undefined) return undefined;
  const snippet = object(from, "snippet");
  return {
    id,
    duration: secondsOf(text(object(from, "contentDetails"), "duration")),
    language:
      text(snippet, "defaultAudioLanguage") ?? text(snippet, "defaultLanguage"),
    title: text(snippet, "title") ?? "",
    description: text(snippet, "description") ?? "",
    image: pictureOf(snippet),
    channel: text(snippet, "channelId"),
    author: text(snippet, "channelTitle"),
    published: text(snippet, "publishedAt"),
  };
}

function chunks<T>(all: readonly T[], size: number): T[][] {
  const parts: T[][] = [];
  for (let at = 0; at < all.length; at += size)
    parts.push(all.slice(at, at + size));
  return parts;
}

/** Whether YouTube answered that the playlist does not exist or is not the person's to read. */
export function isMissing(error: unknown): boolean {
  return (
    error instanceof GoogleError &&
    error.status === 404 &&
    error.reason === "playlistNotFound"
  );
}

/** Reads of the YouTube Data API, each costing at least one unit of the day's quota. */
export class YoutubeApi {
  constructor(
    private readonly google: Google,
    private readonly base: string,
  ) {}

  private async ask(
    path: string,
    query: Record<string, string>,
  ): Promise<Json> {
    const url = new URL(`${this.base}/youtube/v3/${path}`);
    for (const [key, value] of Object.entries(query))
      url.searchParams.set(key, value);
    return read(await this.google.json(url), (body) => body);
  }

  private async all<T>(
    path: string,
    query: Record<string, string>,
    as: (from: Json) => T | undefined,
  ): Promise<T[]> {
    const found: T[] = [];
    let token: string | undefined;
    for (let page = 0; page < mostPages; page += 1) {
      const body = await this.ask(path, {
        ...query,
        maxResults: "50",
        ...(token !== undefined && { pageToken: token }),
      });
      for (const one of items(body)) {
        const made = as(one);
        if (made !== undefined) found.push(made);
      }
      token = text(body, "nextPageToken");
      if (token === undefined) return found;
    }
    throw new GoogleError("YouTube kept answering with more pages", "passing");
  }

  /** The person's channel, or `undefined` for an account with none. */
  async channel(): Promise<OwnChannel | undefined> {
    const body = await this.ask("channels", {
      part: "id,contentDetails",
      mine: "true",
    });
    const [first] = items(body);
    const id = text(first, "id");
    if (first === undefined || id === undefined) return undefined;
    return {
      id,
      likes: text(
        object(object(first, "contentDetails"), "relatedPlaylists"),
        "likes",
      ),
    };
  }

  /** The person's own playlists; Liked videos is not among them. */
  playlists(): Promise<Playlist[]> {
    return this.all(
      "playlists",
      { part: "snippet,status,contentDetails", mine: "true" },
      playlistOf,
    );
  }

  /** The playlists YouTube still answers for among these. */
  async playlistsById(ids: readonly string[]): Promise<Playlist[]> {
    const found: Playlist[] = [];
    for (const part of chunks(ids, maxIds)) {
      const body = await this.ask("playlists", {
        part: "snippet,status,contentDetails",
        id: part.join(","),
      });
      for (const one of items(body)) {
        const made = playlistOf(one);
        if (made !== undefined) found.push(made);
      }
    }
    return found;
  }

  /** Every entry of a playlist, in YouTube's order. Throws a `GoogleError` that `isMissing` knows for one that is gone. */
  entries(playlist: string): Promise<Listed[]> {
    return this.all(
      "playlistItems",
      { part: "snippet,status,contentDetails", playlistId: playlist },
      listedOf,
    );
  }

  /** The subscriptions YouTube lists, at most the first 1,000. */
  subscriptions(): Promise<Subscription[]> {
    return this.all(
      "subscriptions",
      { part: "snippet", mine: "true" },
      subscriptionOf,
    );
  }

  /** The subscriptions to these channels, for the ones the list does not reach. */
  async subscriptionsTo(channels: readonly string[]): Promise<Subscription[]> {
    const found: Subscription[] = [];
    for (const part of chunks(channels, 100))
      found.push(
        ...(await this.all(
          "subscriptions",
          { part: "snippet", mine: "true", forChannelId: part.join(",") },
          subscriptionOf,
        )),
      );
    return found;
  }

  async channels(ids: readonly string[]): Promise<ChannelInfo[]> {
    const found: ChannelInfo[] = [];
    for (const part of chunks(ids, maxIds)) {
      const body = await this.ask("channels", {
        part: "snippet",
        id: part.join(","),
      });
      for (const one of items(body)) {
        const made = channelOf(one);
        if (made !== undefined) found.push(made);
      }
    }
    return found;
  }

  /** The videos YouTube shows among these; a deleted or private one is left out. */
  async videos(ids: readonly string[]): Promise<VideoInfo[]> {
    const found: VideoInfo[] = [];
    for (const part of chunks(ids, maxIds)) {
      const body = await this.ask("videos", {
        part: "snippet,contentDetails",
        id: part.join(","),
      });
      for (const one of items(body)) {
        const made = videoOf(one);
        if (made !== undefined) found.push(made);
      }
    }
    return found;
  }

  /** How the person rates each video; one YouTube does not name is left out. */
  async ratings(ids: readonly string[]): Promise<Map<string, Rating>> {
    const found = new Map<string, Rating>();
    for (const part of chunks(ids, maxIds)) {
      const body = await this.ask("videos/getRating", { id: part.join(",") });
      for (const one of items(body)) {
        const id = text(one, "videoId");
        const rating = text(one, "rating");
        if (
          id !== undefined &&
          (rating === "like" || rating === "dislike" || rating === "none")
        )
          found.set(id, rating);
      }
    }
    return found;
  }
}
