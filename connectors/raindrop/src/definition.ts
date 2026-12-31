import {
  defineConnector,
  SettingsRefused,
  type Item,
} from "@withmarfa/connector";
import { Pacer, type PacerClock } from "@withmarfa/connector/pacer";
import { thumbnailFromAddress } from "@withmarfa/connector/thumbnails";
import { endpoint, RaindropClient } from "./client.js";
import { read } from "./read.js";
import { settings } from "./settings.js";
import { carry, preflight, remake, type Writing } from "./write.js";
import {
  attachedTo,
  bookmarkType,
  childOf,
  collectionType,
  copyType,
  excerptOf,
  fileType,
  highlightType,
  inCollection,
} from "./rows.js";

export interface Options {
  readonly now?: () => Date;
  readonly clock?: PacerClock;
  readonly thumbnail?: typeof thumbnailFromAddress;
}

function copyCondition(copy: Item): string {
  const title = copy.properties["title"];
  const named =
    typeof title === "string" && title !== "" ? title : "A bookmark";
  return `"${named}" holds a change to a bookmark that Raindrop did not take. Copy what you need into the bookmark in Raindrop, then put the copy in the bin.`;
}

function wholeNumber(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SettingsRefused(`${name} is not a whole number above zero`);
  }
}

export function connector(options: Options = {}) {
  const now = options.now ?? (() => new Date());
  const thumbnail = options.thumbnail ?? thumbnailFromAddress;
  let paced: { perMinute: number; pacer: Pacer } | undefined;
  const pacerFor = (perMinute: number): Pacer => {
    if (paced?.perMinute !== perMinute) {
      paced = {
        perMinute,
        pacer: new Pacer({
          perMinute,
          ...(options.clock !== undefined && { clock: options.clock }),
        }),
      };
    }
    return paced.pacer;
  };
  const writing: Writing = { pacerFor, refiled: new Map() };
  return defineConnector({
    name: "raindrop",
    title: "Raindrop.io",
    mark: "lucide:droplet",
    maker: "WithMarfa",
    description:
      "Bookmarks, collections and highlights from a Raindrop.io account, Trash included.",
    source: "raindrop",
    sourceName: "Raindrop.io",
    sourceMark: "lucide:droplet",
    readme: "connectors/raindrop/README.md",
    types: [
      {
        name: "bookmark",
        direction: "both",
        type: bookmarkType,
        fields: [
          "raindrop_id",
          "raindrop_account",
          "url",
          "title",
          "description",
          "notes",
          "image_url",
          "raindrop_type",
          "reminder_at",
          "broken",
          "domain",
          "copy_status",
          "saved_at",
          "saved_by",
          "in_trash",
          "raindrop_collection",
          "thumbnail",
          "original_values",
        ],
        // A second bookmark in Raindrop would be a duplicate nobody asked for.
        conflictedCopy: { create: false, condition: copyCondition },
        tags: true,
        favorite: true,
        readOnly: [
          "raindrop_account",
          "raindrop_type",
          "broken",
          "domain",
          "copy_status",
          "saved_at",
          "saved_by",
          "in_trash",
          "raindrop_collection",
          "thumbnail",
          "original_values",
        ],
        // Leaving Raindrop's Trash changes `in_trash`, which is the vendor's
        // doing, so a row trashed in Marfa comes back with it.
        derived: [
          "broken",
          "copy_status",
          "domain",
          "raindrop_collection",
          "thumbnail",
        ],
        revive: true,
        archived: (properties) => properties["in_trash"] === true,
      },
      {
        name: "collection",
        direction: "both",
        type: collectionType,
        fields: [
          "collection_id",
          "raindrop_account",
          "raindrop_parent",
          "title",
          "public",
          "shared",
          "access_level",
          "color",
          "cover_url",
          "view",
          "position",
          "group",
          "original_values",
        ],
        readOnly: [
          "raindrop_account",
          "raindrop_parent",
          "public",
          "shared",
          "access_level",
          "color",
          "cover_url",
          "view",
          "position",
          "group",
          "original_values",
        ],
        derived: [
          "access_level",
          "raindrop_parent",
          "shared",
          "position",
          "group",
        ],
        holdArchives: true,
      },
      {
        name: "highlight",
        direction: "both",
        type: highlightType,
        fields: [
          "highlight_id",
          "raindrop_account",
          "text",
          "note",
          "color",
          "raindrop_color",
          "highlighted_at",
          "raindrop_bookmark",
        ],
        // Where a highlight sits is Raindrop's: the create and a remake are
        // handed its bookmark, and a change made in Marfa is put back.
        readOnly: [
          "raindrop_account",
          "text",
          "highlighted_at",
          "raindrop_bookmark",
          excerptOf,
        ],
        holdArchives: true,
      },
      {
        name: "copy",
        direction: "in",
        type: copyType,
        fields: [
          "raindrop_id",
          "raindrop_account",
          "copied_at",
          "raindrop_size",
          "blob_ref",
          "mime_type",
          "title",
        ],
      },
      {
        name: "file",
        direction: "in",
        type: fileType,
        fields: [
          "raindrop_id",
          "raindrop_account",
          "file_name",
          "raindrop_size",
          "blob_ref",
          "mime_type",
          "title",
        ],
      },
    ],
    connections: [
      {
        id: inCollection,
        label: "In collection",
        cardinality: "many-to-many",
        from_type_constraints: [bookmarkType.id],
        to_type_constraints: [collectionType.id],
      },
      {
        id: childOf,
        label: "Child of",
        cardinality: "many-to-one",
        cascade_on_delete: "cascade",
        from_type_constraints: [collectionType.id],
        to_type_constraints: [collectionType.id],
      },
      {
        id: excerptOf,
        label: "Excerpt of",
        cardinality: "many-to-one",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [highlightType.id],
        to_type_constraints: [bookmarkType.id],
      },
      {
        id: attachedTo,
        label: "Attached to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [copyType.id, fileType.id],
        to_type_constraints: [bookmarkType.id],
      },
    ],
    onePlace: [inCollection],
    timedMoves: [inCollection],
    settings,
    carries: (env) =>
      env.raindrop_read_only
        ? []
        : [bookmarkType.id, collectionType.id, highlightType.id],
    checkEnv(env) {
      endpoint(env.raindrop_api_url);
      wholeNumber(
        "raindrop_requests_per_minute",
        env.raindrop_requests_per_minute,
      );
      wholeNumber("raindrop_file_max_bytes", env.raindrop_file_max_bytes);
    },
    async run(context) {
      const { env, signal, waitUntil } = context;
      const client = new RaindropClient({
        base: env.raindrop_api_url,
        token: env.raindrop_token,
        signal,
        pacer: pacerFor(env.raindrop_requests_per_minute),
        waitUntil,
      });
      await read(context, {
        client,
        now,
        thumbnail,
        apiUrl: env.raindrop_api_url,
        maxBytes: env.raindrop_file_max_bytes,
        refiled: writing.refiled,
      });
      writing.refiled.clear();
    },
    onChange: (change, context) => carry(change, context, writing),
    remake: (change, context) => remake(change, context, writing),
    preflight: (inventory, context) => preflight(inventory, context, writing),
  });
}
