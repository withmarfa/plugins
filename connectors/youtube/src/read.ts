import type { HeldRows } from "@withmarfa/connector";
import {
  isMissing,
  type ChannelInfo,
  type Listed,
  type Playlist,
  type Rating,
  type Subscription,
  type VideoInfo,
  type YoutubeApi,
} from "./api.js";
import { inCollection, playlistType, videoType } from "./config.js";
import {
  bySourceId,
  idOf,
  number,
  playlistKey,
  text,
  videoKey,
  type Row,
} from "./keys.js";

/** What Marfa holds of the connector's rows, by `source_id`. */
export interface Held {
  readonly videos: ReadonlyMap<string, Row>;
  readonly channels: ReadonlyMap<string, Row>;
  readonly playlists: ReadonlyMap<string, Row>;
}

export interface Reading {
  readonly account: string;
  /** The playlist Liked videos is kept in. */
  readonly likes: string;
  /** How many likes YouTube counts, which may be more than it lists. */
  readonly count: number | undefined;
  /** The likes YouTube lists, newest first. */
  readonly liked: readonly Listed[];
  /** The person's own playlists, in YouTube's order, each read whole or skipped. */
  readonly playlists: readonly Playlist[];
  readonly contents: ReadonlyMap<string, readonly Listed[]>;
  /** Playlists YouTube lists whose entries could not be read, so what Marfa holds of them stands. */
  readonly skipped: ReadonlySet<string>;
  /** Held playlists YouTube answers empty for. */
  readonly gone: readonly string[];
  readonly subscriptions: ReadonlyMap<string, Subscription>;
  /** Held channels YouTube confirms the person no longer subscribes to. */
  readonly unsubscribed: readonly string[];
  readonly channels: ReadonlyMap<string, ChannelInfo>;
  /** The videos `videos.list` showed, among those it was asked about. */
  readonly videos: ReadonlyMap<string, VideoInfo>;
  /** The videos it was asked about. */
  readonly asked: ReadonlySet<string>;
  readonly ratings: ReadonlyMap<string, Rating>;
  /**
   * The videos Marfa holds in Liked videos and in each skipped playlist, by
   * playlist ID, or those it may hold there where the mapping keeps no connection.
   */
  readonly members: ReadonlyMap<string, ReadonlySet<string>>;
}

interface Linking {
  linkedEach(
    type: string,
    connection: string,
    targets: { type: string; ids: readonly string[] },
    options?: { rows?: "told" | "all"; state?: "active" | "any" },
  ): Promise<ReadonlyMap<string, HeldRows> | undefined>;
}

function active(items: ReadonlyMap<string, Row>): Row[] {
  return [...items.values()].filter((item) => item.state === "active");
}

function heldIds(items: ReadonlyMap<string, Row>): string[] {
  return active(items).flatMap((item) =>
    item.source_id === undefined ? [] : [idOf(item.source_id)],
  );
}

/**
 * Everything the run needs of YouTube and of what Marfa holds, read before a
 * row is written. Throws for a read that fails, so nothing is written or
 * archived on a part of the picture. Returns `undefined` for an account with no
 * channel.
 */
export async function read(
  api: YoutubeApi,
  context: Linking,
  account: string,
  held: Held,
): Promise<Reading | undefined> {
  const channel = await api.channel();
  if (channel === undefined) return undefined;
  // The playlist YouTube keeps a person's likes in, the same for every account.
  const likes = channel.likes ?? "LL";

  const [counted] = await api.playlistsById([likes]);
  const own = await api.playlists();
  const subscriptions = new Map(
    (await api.subscriptions()).map((one) => [one.channel, one]),
  );
  const liked = await api.entries(likes);

  // A playlist Marfa holds that the list leaves out is asked for by its ID: only an empty answer says it is gone.
  const listed = new Set(own.map((one) => one.id));
  const missing = heldIds(held.playlists).filter(
    (id) => id !== likes && !listed.has(id),
  );
  const gone: string[] = [];
  if (missing.length > 0) {
    const found = new Map(
      (await api.playlistsById(missing)).map((one) => [one.id, one]),
    );
    for (const id of missing) {
      const one = found.get(id);
      if (one === undefined) gone.push(id);
      else own.push(one);
    }
  }

  const contents = new Map<string, readonly Listed[]>();
  const skipped = new Set<string>();
  for (const one of own) {
    try {
      contents.set(one.id, await api.entries(one.id));
    } catch (error) {
      if (!isMissing(error)) throw error;
      skipped.add(one.id);
    }
  }

  // The same for a subscription: the list reaches 1,000, so one it leaves out is asked for.
  const unsubscribed: string[] = [];
  const absent = heldIds(held.channels).filter((id) => !subscriptions.has(id));
  if (absent.length > 0) {
    const still = new Map(
      (await api.subscriptionsTo(absent)).map((one) => [one.channel, one]),
    );
    for (const id of absent) {
      const one = still.get(id);
      if (one === undefined) unsubscribed.push(id);
      else subscriptions.set(id, one);
    }
  }
  const heldChannels = new Set(heldIds(held.channels));
  const channels = new Map(
    (
      await api.channels(
        [...subscriptions.keys()].filter((id) => !heldChannels.has(id)),
      )
    ).map((one) => [one.id, one]),
  );

  const likedNow = new Set(liked.map((one) => videoKey(account, one.video)));
  const seen = new Set<string>();
  for (const entries of [liked, ...contents.values()])
    for (const one of entries) seen.add(one.video);
  const heldVideos = new Map(
    active(held.videos).flatMap((item) =>
      item.source_id === undefined
        ? []
        : [[idOf(item.source_id), item] as const],
    ),
  );

  // What Marfa holds in the lists whose entries stand in for what was not read.
  const targets = [likes, ...skipped];
  const found = await context.linkedEach(
    videoType,
    inCollection,
    {
      type: playlistType,
      ids: targets.map((id) => playlistKey(account, id)),
    },
    { rows: "all" },
  );
  // A like that came in with a playlist may have no `liked_at`.
  const mayBeIn = (list: string): string[] =>
    [...heldVideos]
      .filter(
        ([id, item]) =>
          !seen.has(id) ||
          (list === likes && text(item, "liked_at") !== undefined),
      )
      .map(([id]) => videoKey(account, id));
  const members = new Map<string, ReadonlySet<string>>(
    targets.map((id) => [
      id,
      new Set(
        found === undefined
          ? mayBeIn(id)
          : bySourceId(
              found.get(playlistKey(account, id)) ?? { rows: [], waiting: [] },
            ).keys(),
      ),
    ]),
  );

  // A like the list does not show is asked for, as is a video new to Marfa that is in no list of likes while the list is cut, and a held video in no list, whose place in Liked videos an earlier mapping may have dropped.
  const cut = counted?.count !== undefined && counted.count > liked.length;
  const unlisted = [...(members.get(likes) ?? [])]
    .filter((key) => !likedNow.has(key))
    .map(idOf);
  const beyond = cut
    ? [...seen].filter(
        (id) => !likedNow.has(videoKey(account, id)) && !heldVideos.has(id),
      )
    : [];
  const loose = [...heldVideos.keys()].filter((id) => !seen.has(id));
  const ratings = await api.ratings([
    ...new Set([...unlisted, ...beyond, ...loose]),
  ]);

  // Unliked only when the video is still shown, since a deleted video answers `none` too.
  // A held video no list read is asked for if it lacks its length or is marked unavailable, which YouTube may have undone.
  const asked = new Set<string>([
    ...[...seen].filter((id) => !heldVideos.has(id)),
    ...[...heldVideos]
      .filter(([id, item]) =>
        item.properties["unavailable"] === true
          ? !seen.has(id)
          : number(item, "duration") === undefined,
      )
      .map(([id]) => id),
    ...unlisted.filter((id) => {
      const rating = ratings.get(id);
      return rating === "none" || rating === "dislike";
    }),
  ]);
  const videos = new Map(
    (await api.videos([...asked])).map((one) => [one.id, one]),
  );

  return {
    account,
    likes,
    count: counted?.count,
    liked,
    playlists: own,
    contents,
    skipped,
    gone,
    subscriptions,
    unsubscribed,
    channels,
    videos,
    asked,
    ratings,
    members,
  };
}
