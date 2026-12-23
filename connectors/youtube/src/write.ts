import type { Entry, Target } from "@withmarfa/connector";
import { withHeldThumbnail } from "@withmarfa/connector/thumbnails";
import type { Listed } from "./api.js";
import {
  channelType,
  inCollection,
  playlistType,
  videoFields,
  videoType,
} from "./config.js";
import {
  channelKey,
  channelUrl,
  idOf,
  number,
  playlistKey,
  playlistUrl,
  text,
  videoKey,
  watchUrl,
  type Row,
} from "./keys.js";
import type { Held, Reading } from "./read.js";

export interface Written {
  readonly channels: Entry[];
  readonly playlists: Entry[];
  readonly videos: Entry[];
  readonly archive: {
    readonly channels: string[];
    readonly playlists: string[];
    readonly videos: string[];
  };
  /** How many likes YouTube counts beyond those it lists. */
  readonly beyond: number;
}

type Properties = Record<string, unknown>;

// An entry clears what it leaves out, so a field with nothing to say is left out.
function clean(properties: Properties): Properties {
  return Object.fromEntries(
    Object.entries(properties).filter(
      ([, value]) => value !== undefined && value !== null && value !== "",
    ),
  );
}

function carried(item: Row | undefined): Properties {
  return Object.fromEntries(
    videoFields.flatMap((field) => {
      const value = item?.properties[field];
      return value === undefined || value === null || field === "thumbnail"
        ? []
        : [[field, value]];
    }),
  );
}

function seconds(time: string | undefined): number | undefined {
  const at = time === undefined ? Number.NaN : Date.parse(time);
  return Number.isFinite(at) ? at / 1000 : undefined;
}

// Newest first, and never moved by the likes after it. YouTube gives a like's time only to the second, so `tie` keeps its order within one second.
function likedPosition(time: string | undefined, tie = 0): number | undefined {
  const at = seconds(time);
  return at === undefined ? undefined : -at + tie / 1000;
}

function placed(type: string, id: string, position?: number): Target {
  return { type, id, ...(position !== undefined && { position }) };
}

/**
 * The rows and archives a run's reading comes to. `thumbnails` names the types
 * whose rows the server takes a thumbnail on.
 */
export function build(
  reading: Reading,
  held: Held,
  thumbnails: ReadonlySet<string>,
): Written {
  const { account, likes } = reading;
  const entry = (
    type: string,
    key: string,
    properties: Properties,
    was: Row | undefined,
    occurred?: string,
    connections?: Entry["connections"],
  ): Entry => {
    const made: Entry = {
      source_id: key,
      properties: clean(properties),
      ...(occurred !== undefined && { occurred_at: occurred }),
      ...(connections !== undefined && { connections }),
    };
    return thumbnails.has(type)
      ? withHeldThumbnail(made, text(was, "thumbnail"))
      : made;
  };

  const channels = [...reading.subscriptions.values()].map((one) => {
    const key = channelKey(account, one.channel);
    const was = held.channels.get(key);
    return entry(
      channelType,
      key,
      {
        channel_id: one.channel,
        handle:
          reading.channels.get(one.channel)?.handle ?? text(was, "handle"),
        subscribed_at: one.subscribed,
        title: one.title,
        body: one.description,
        url: channelUrl(one.channel),
        image_url: one.image,
        medium: "video",
      },
      was,
      one.subscribed,
    );
  });

  const likedKey = playlistKey(account, likes);
  const playlists: Entry[] = [
    entry(
      playlistType,
      likedKey,
      {
        playlist_id: likes,
        playlist_type: "liked",
        privacy: "private",
        title: "Liked videos",
        url: playlistUrl(likes),
      },
      held.playlists.get(likedKey),
    ),
    ...reading.playlists.map((one) => {
      const key = playlistKey(account, one.id);
      return entry(
        playlistType,
        key,
        {
          playlist_id: one.id,
          playlist_type: "own",
          privacy: one.privacy,
          title: one.title,
          description: one.description,
          url: playlistUrl(one.id),
          image_url: one.image,
        },
        held.playlists.get(key),
      );
    }),
  ];

  // Each video's first entry in Liked videos and then in each playlist, and its first place in each.
  const first = new Map<string, Listed>();
  const places = new Map<string, Map<string, number>>();
  const lists: (readonly [string, readonly Listed[]])[] = [
    [likes, reading.liked],
    ...reading.contents,
  ];
  for (const [list, entries] of lists)
    entries.forEach((one, place) => {
      if (!first.has(one.video)) first.set(one.video, one);
      const at = places.get(one.video) ?? new Map<string, number>();
      if (!at.has(list)) at.set(list, place);
      places.set(one.video, at);
    });
  const liked = new Map<string, Listed>();
  const ties = new Map<string, number>();
  const inSecond = new Map<string, number>();
  for (const one of reading.liked)
    if (!liked.has(one.video)) {
      liked.set(one.video, one);
      if (one.added !== undefined) {
        const tie = inSecond.get(one.added) ?? 0;
        ties.set(one.video, tie);
        inSecond.set(one.added, tie + 1);
      }
    }

  // A like past the list stands until YouTube says it is gone and still shows the video.
  const heldLike = (id: string): boolean =>
    reading.members.get(likes)?.has(videoKey(account, id)) === true;
  const unliked = (id: string): boolean => {
    const rating = reading.ratings.get(id);
    return (
      (rating === "none" || rating === "dislike") && reading.videos.has(id)
    );
  };
  const stillLiked = (id: string): boolean =>
    liked.has(id) ||
    (heldLike(id) ? !unliked(id) : reading.ratings.get(id) === "like");

  const wanted = new Set<string>(first.keys());
  for (const id of [
    ...[...(reading.members.get(likes) ?? [])].map(idOf),
    ...reading.ratings.keys(),
  ])
    if (stillLiked(id)) wanted.add(id);
  for (const list of reading.skipped)
    for (const key of reading.members.get(list) ?? []) wanted.add(idOf(key));

  const videos: Entry[] = [];
  for (const id of wanted) {
    const key = videoKey(account, id);
    const was = held.videos.get(key);
    const listed = first.get(id);
    const info = reading.videos.get(id);
    // YouTube names no channel on the entry of a video it no longer shows.
    const gone = listed !== undefined && listed.channel === undefined;
    if (listed === undefined && was === undefined) continue;
    const kept = was !== undefined && (listed === undefined || gone);
    const likedAt =
      liked.get(id)?.added ??
      (stillLiked(id) ? text(was, "liked_at") : undefined);
    const properties: Properties =
      listed !== undefined && !gone
        ? {
            title: listed.title,
            body: listed.description,
            author: listed.author,
            channel_id: listed.channel,
            published_at: listed.published,
            image_url: listed.image ?? info?.image ?? text(was, "image_url"),
            privacy: listed.privacy ?? text(was, "privacy"),
            unavailable: false,
          }
        : kept
          ? {
              ...carried(was),
              unavailable:
                gone ||
                (reading.asked.has(id)
                  ? !reading.videos.has(id)
                  : was.properties["unavailable"] === true),
            }
          : {
              title: listed?.title,
              body: listed?.description,
              privacy: listed?.privacy,
              unavailable: true,
            };
    Object.assign(properties, {
      video_id: id,
      url: watchUrl(id),
      medium: "video",
      liked_at: likedAt,
      duration: info?.duration ?? number(was, "duration"),
      language: info?.language ?? text(was, "language"),
    });

    const connections: Target[] = [];
    for (const [list, place] of places.get(id) ?? [])
      connections.push(
        placed(
          playlistType,
          playlistKey(account, list),
          list === likes
            ? (likedPosition(likedAt, ties.get(id)) ?? place)
            : place,
        ),
      );
    if (!places.get(id)?.has(likes) && stillLiked(id))
      connections.push(
        placed(playlistType, likedKey, likedPosition(likedAt, ties.get(id))),
      );
    for (const list of reading.skipped)
      if (
        reading.members.get(list)?.has(key) === true &&
        places.get(id)?.has(list) !== true
      )
        connections.push(placed(playlistType, playlistKey(account, list)));
    const channel = text({ properties, state: "active" }, "channel_id");
    if (channel !== undefined && reading.subscriptions.has(channel))
      connections.push(placed(channelType, channelKey(account, channel)));

    videos.push(
      entry(
        videoType,
        key,
        properties,
        was,
        likedAt ?? text({ properties, state: "active" }, "published_at"),
        { [inCollection]: connections },
      ),
    );
  }

  const unwanted = [...held.videos.values()].filter(
    (item) =>
      item.state === "active" &&
      item.source_id !== undefined &&
      !wanted.has(idOf(item.source_id)),
  );
  return {
    channels,
    playlists,
    videos,
    archive: {
      channels: reading.unsubscribed.map((id) => channelKey(account, id)),
      playlists: reading.gone.map((id) => playlistKey(account, id)),
      videos: unwanted.flatMap((item) => item.source_id ?? []),
    },
    beyond: Math.max(0, (reading.count ?? 0) - reading.liked.length),
  };
}
