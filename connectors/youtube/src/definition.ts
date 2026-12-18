import {
  Unreachable,
  defineConnector,
  type Connector,
  type TypeDefinition,
} from "@withmarfa/connector";
import {
  GoogleError,
  connectGoogle,
  type GoogleOptions,
} from "@withmarfa/google";
import { YoutubeApi } from "./api.js";
import {
  channelFields,
  channelType,
  inCollection,
  name,
  needs,
  playlistFields,
  playlistType,
  settings,
  signIn,
  source,
  videoFields,
  videoType,
  youtubeScope,
  type Settings,
} from "./config.js";
import { nextPacificMidnight } from "./quota.js";
import { readYoutube } from "./run.js";
import type { Options as ThumbnailOptions } from "./thumbnails.js";
import channelDefinition from "./youtube.channel.json" with { type: "json" };
import playlistDefinition from "./youtube.playlist.json" with { type: "json" };
import videoDefinition from "./youtube.video.json" with { type: "json" };

export interface YoutubeOptions extends GoogleOptions {
  /** Makes thumbnails from addresses a test serves; Google's own pictures are fetched as usual. */
  readonly thumbnails?: ThumbnailOptions | undefined;
}

export function connector(options?: YoutubeOptions): Connector<Settings> {
  const base = options?.endpoints?.api ?? "https://www.googleapis.com";
  const now = options?.now ?? Date.now;
  return defineConnector({
    name,
    title: "YouTube",
    mark: "simple-icons:youtube",
    maker: "WithMarfa",
    marfa: "0.0.145",
    description:
      "The videos you like, your playlists and the channels you subscribe to on YouTube, read only, through the YouTube Data API.",
    source,
    sourceName: "YouTube",
    sourceMark: "simple-icons:youtube",
    readme: "connectors/youtube/README.md",
    runEvery: 180,
    types: [
      {
        name: "video",
        direction: "in",
        type: videoDefinition as TypeDefinition,
        fields: videoFields,
        readOnly: ["thumbnail"],
        derived: ["thumbnail"],
        holdArchives: true,
      },
      {
        name: "channel",
        direction: "in",
        type: channelDefinition as TypeDefinition,
        fields: channelFields,
        readOnly: ["thumbnail"],
        derived: ["thumbnail"],
        holdArchives: true,
      },
      {
        name: "playlist",
        direction: "in",
        type: playlistDefinition as TypeDefinition,
        fields: playlistFields,
        readOnly: ["thumbnail"],
        derived: ["thumbnail"],
        holdArchives: true,
      },
    ],
    connections: [
      {
        id: inCollection,
        label: "In collection",
        cardinality: "many-to-many",
        from_type_constraints: [videoType],
        to_type_constraints: [playlistType, channelType],
      },
    ],
    settings,
    signIn,
    async run(context) {
      const google = connectGoogle(context, needs, options);
      try {
        const access = await google.ready();
        if (!access.has(youtubeScope))
          throw new Unreachable(
            `The Google grant lacks ${youtubeScope}, so nothing is read from YouTube until you sign in again with \`marfa plugins sign-in ${name}\``,
            { scope: "youtube:scope" },
          );
        await readYoutube(
          context,
          new YoutubeApi(google, base),
          access.account,
          options?.thumbnails,
        );
      } catch (error) {
        // The day's quota is spent: nothing has been written, and the next run reads from the start once it resets.
        if (error instanceof GoogleError && error.kind === "quota") {
          const retryAt = nextPacificMidnight(now());
          context.log.condition(
            "youtube:quota",
            `YouTube's quota for the day is spent, so nothing was read or changed. The connector reads again after midnight Pacific time (${retryAt}).`,
          );
          throw new Unreachable(error.message, { retryAt });
        }
        throw error;
      }
    },
  });
}
