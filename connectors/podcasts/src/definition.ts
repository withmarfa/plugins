import {
  defineConnector,
  SettingsRefused,
  type SettingsDeclaration,
  type TypeDefinition,
} from "@withmarfa/connector";
import { feedList, privateHosts } from "./settings.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import audioType from "./podcast.audio.json" with { type: "json" };
import transcriptType from "./podcast.transcript.json" with { type: "json" };
import { audioFields } from "./audio.js";
import { transcriptFields } from "./transcripts.js";
import { readFeeds } from "./run.js";

const showFields = [
  "title",
  "description",
  "body",
  "author",
  "url",
  "image_url",
  "language",
  "medium",
  "status",
  "feed_hash",
  "feed_origin",
  "show_guid",
  "categories",
  "explicit",
  "show_type",
  "thumbnail",
];

const episodeFields = [
  "title",
  "description",
  "body",
  "author",
  "url",
  "published_at",
  "image_url",
  "language",
  "medium",
  "season_number",
  "episode_number",
  "duration",
  "media_url",
  "mime_type",
  "feed_hash",
  "feed_origin",
  "episode_guid",
  "episode_type",
  "explicit",
  "audio_size",
  "chapters",
  "chapters_url",
  "transcript_url",
  "thumbnail",
];

export const maxAudioMb = 4096;

export const settings = [
  {
    name: "podcasts_feeds",
    label: "Podcasts",
    kind: "text",
    // A secret, since a private feed's address carries its token.
    secret: true,
    multiline: true,
    required: true,
  },
  {
    name: "podcasts_back_catalogue",
    label: "Bring each show's back catalogue",
    kind: "boolean",
    default: false,
  },
  { name: "podcasts_private_hosts", label: "Private hosts", kind: "text" },
  {
    name: "podcasts_audio_max_mb",
    label: "Largest audio file to save, in megabytes",
    kind: "number",
    default: 500,
  },
  {
    name: "podcasts_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

export function connector() {
  return defineConnector({
    name: "podcasts",
    title: "Podcasts",
    mark: "lucide:mic",
    maker: "WithMarfa",
    description:
      "The podcasts you follow, as shows and their episodes, read from each show's RSS feed.",
    source: "podcasts",
    sourceName: "Podcasts",
    sourceMark: "lucide:mic",
    readme: "connectors/podcasts/README.md",
    types: [
      {
        name: "show",
        direction: "in",
        // Imported JSON widens every string; the check on start holds the file to the server's.
        type: showType as TypeDefinition,
        fields: showFields,
        readOnly: ["thumbnail"],
        derived: ["thumbnail"],
        readsBack: [
          "feed_origin",
          "feed_hash",
          "show_guid",
          "image_url",
          "title",
        ],
        holdArchives: true,
      },
      {
        name: "episode",
        direction: "in",
        type: episodeType as TypeDefinition,
        fields: episodeFields,
        readOnly: ["thumbnail", "chapters"],
        derived: ["thumbnail", "chapters"],
        readsBack: [
          "feed_origin",
          "media_url",
          "transcript_url",
          "mime_type",
          "duration",
          "language",
          "published_at",
          "chapters_url",
          "image_url",
          "title",
        ],
      },
      {
        name: "transcript",
        direction: "in",
        type: transcriptType as TypeDefinition,
        fields: transcriptFields,
      },
      {
        name: "audio",
        direction: "in",
        enabled: false,
        type: audioType as TypeDefinition,
        fields: audioFields,
      },
    ],
    connections: [
      {
        id: "in-collection",
        label: "In collection",
        cardinality: "many-to-many",
        from_type_constraints: [episodeType.id],
        to_type_constraints: [showType.id],
      },
      {
        id: "derived-from",
        label: "Derived from",
        cardinality: "many-to-many",
        cascade_on_delete: "orphan",
        from_type_constraints: [transcriptType.id],
        to_type_constraints: [episodeType.id, audioType.id],
      },
      {
        id: "attached-to",
        label: "Attached to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [audioType.id, transcriptType.id],
        to_type_constraints: [episodeType.id],
      },
    ],
    settings,
    checkEnv(env) {
      feedList(env.podcasts_feeds);
      privateHosts(env.podcasts_private_hosts);
      const megabytes = env.podcasts_audio_max_mb;
      if (
        !Number.isFinite(megabytes) ||
        megabytes < 1 ||
        megabytes > maxAudioMb
      ) {
        throw new SettingsRefused(
          `podcasts_audio_max_mb is ${String(megabytes)}, and must be from 1 to ${String(maxAudioMb)}`,
        );
      }
    },
    run: readFeeds,
  });
}
