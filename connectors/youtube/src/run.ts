import type { Entry, Item, RunContext } from "@withmarfa/connector";
import type { ThumbnailRefusals } from "@withmarfa/connector/thumbnails";
import type { YoutubeApi } from "./api.js";
import {
  channelType,
  playlistType,
  videoType,
  type Settings,
} from "./config.js";
import { read, type Held } from "./read.js";
import {
  makeThumbnails,
  picturesOf,
  type Options as ThumbnailOptions,
} from "./thumbnails.js";
import { build } from "./write.js";

export type Context = RunContext<Settings>;

// A run's writes go in batches the server takes whole.
const batch = 500;

function bySourceId(items: readonly Item[]): Map<string, Item> {
  return new Map(
    items.flatMap((item) =>
      item.source_id === undefined ? [] : [[item.source_id, item] as const],
    ),
  );
}

async function upsert(
  context: Context,
  type: string,
  entries: readonly Entry[],
): Promise<void> {
  for (let at = 0; at < entries.length; at += batch)
    await context.upsert(type, entries.slice(at, at + batch));
}

/**
 * One run: everything is read from YouTube and Marfa first, then written, so a
 * read that fails or a quota that runs out leaves Marfa as it was.
 */
export async function readYoutube(
  context: Context,
  api: YoutubeApi,
  account: string,
  make?: ThumbnailOptions,
): Promise<void> {
  const held: Held = {
    videos: bySourceId(await context.held(videoType, { state: "any" })),
    channels: bySourceId(await context.held(channelType, { state: "any" })),
    playlists: bySourceId(await context.held(playlistType, { state: "any" })),
  };
  const reading = await read(api, context, account, held);
  if (reading === undefined) {
    context.log.condition(
      "youtube:no-channel",
      "This Google account has no YouTube channel, so it has no likes, playlists or subscriptions to read. Nothing in Marfa was changed.",
    );
    return;
  }
  const thumbnails = new Set(
    [videoType, channelType, playlistType].filter((type) =>
      context.written(type).includes("thumbnail"),
    ),
  );
  const written = build(reading, held, thumbnails);
  if (written.beyond > 0)
    context.log.condition(
      "youtube:window",
      `YouTube counts ${String(written.beyond)} more likes than it lists. It lists only about the newest 5,000, so older likes already in Marfa stay, and none past the list are added.`,
    );

  await upsert(context, channelType, written.channels);
  await upsert(context, playlistType, written.playlists);
  await upsert(context, videoType, written.videos);
  for (const [type, keys, sent, rows] of [
    [videoType, written.archive.videos, written.videos, held.videos],
    [channelType, written.archive.channels, written.channels, held.channels],
    [
      playlistType,
      written.archive.playlists,
      written.playlists,
      held.playlists,
    ],
  ] as const) {
    const listed = new Set(sent.map((entry) => entry.source_id));
    const gone = context
      .waiting(type)
      .flatMap(({ key }) => (listed.has(key) || rows.has(key) ? [] : [key]));
    if (keys.length + gone.length > 0)
      await context.archive(type, [...keys, ...gone]);
  }

  const refusals = (context.state.get("thumbnail_refusals") ??
    {}) as ThumbnailRefusals;
  const pictures = [
    ...picturesOf(videoType, written.videos, held.videos),
    ...picturesOf(channelType, written.channels, held.channels),
    ...picturesOf(playlistType, written.playlists, held.playlists),
  ].filter((one) => thumbnails.has(one.type));
  const done = await makeThumbnails(
    context,
    pictures,
    { refusals, cursor: context.state.get("thumbnail_cursor") },
    make,
  );
  context.state.set("thumbnail_refusals", refusals);
  context.state.set("thumbnail_cursor", done.cursor ?? null);
  context.log.info(
    `${String(written.videos.length)} videos, ${String(written.playlists.length)} playlists and ${String(written.channels.length)} channels read; ${String(written.archive.videos.length + written.archive.channels.length + written.archive.playlists.length)} archived; thumbnails: ${String(done.made)} made, ${String(done.refused)} refused, ${String(done.left)} left for the next run`,
  );
}
