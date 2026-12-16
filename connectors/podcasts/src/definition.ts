import {
  defineConnector,
  type SettingsDeclaration,
  type TypeDefinition,
} from "@withmarfa/connector";
import { feedList, privateHosts } from "./settings.js";
import episodeType from "./podcast.episode.json" with { type: "json" };
import showType from "./podcast.show.json" with { type: "json" };
import { readFeeds } from "./run.js";

export const showFields = [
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

export const episodeFields = [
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
    name: "podcasts_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

export function connector() {
  return defineConnector({
    name: "podcasts",
    title: "Podcasts",
    mark: "lucide:podcast",
    maker: "WithMarfa",
    description:
      "The podcasts you follow, as shows and their episodes, read from each show's RSS feed.",
    source: "podcasts",
    sourceName: "Podcasts",
    sourceMark: "lucide:podcast",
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
        holdArchives: true,
      },
      {
        name: "episode",
        direction: "in",
        type: episodeType as TypeDefinition,
        fields: episodeFields,
        readOnly: ["thumbnail", "chapters"],
        derived: ["thumbnail", "chapters"],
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
    ],
    settings,
    checkEnv(env) {
      feedList(env.podcasts_feeds);
      privateHosts(env.podcasts_private_hosts);
    },
    run: readFeeds,
  });
}
