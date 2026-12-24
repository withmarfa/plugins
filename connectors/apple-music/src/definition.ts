import {
  checkAccountsSetting,
  checkBridgeEnv,
  connectBridge,
} from "@withmarfa/apple-bridge";
import {
  defineConnector,
  type Connector,
  type RunContext,
} from "@withmarfa/connector";
import { makeThumbnails, upsertAlbums } from "./albums.js";
import { readRevision } from "./library.js";
import {
  albumType,
  childOf,
  folderEntry,
  folderType,
  inCollection,
  playlistEntry,
  playlistType,
  songEntry,
  songType,
  thumbnailField,
} from "./rows.js";
import { newMemory, sessionFor, type Memory } from "./session.js";
import { name, settings, type Settings } from "./settings.js";
import {
  carry,
  endRemovals,
  preflight,
  remake,
  unclaimed,
  unlisted,
} from "./write.js";

const source = "apple-music";

async function archiveGone(
  context: RunContext<Settings>,
  type: string,
  link: string,
  present: ReadonlySet<string>,
): Promise<void> {
  const gone: string[] = [];
  const { rows, waiting } = await context.held(type);
  for (const row of [...rows, ...waiting]) {
    const id = row.properties[link];
    if (typeof id === "string" && !present.has(id)) gone.push(id);
  }
  if (gone.length > 0) await context.archive(type, gone);
}

const songFields = [
  "song_id",
  "title",
  "author",
  "album",
  "album_artist",
  "composer",
  "genre",
  "duration",
  "track_number",
  "disc_number",
  "year",
  "published_at",
  "added_at",
  "last_played_at",
  "play_count",
  "skip_count",
  "last_skipped_at",
  "in_library",
  "media_kind",
  "cloud_status",
  "rating",
  "disliked",
];

const albumFields = [
  "album_id",
  "title",
  "author",
  "year",
  "published_at",
  "num_tracks",
  "disc_count",
  "compilation",
  "artwork_key",
  thumbnailField,
];

export function connectorWith(memory: Memory) {
  return (): Connector<Settings> => {
    checkAccountsSetting(settings, name);
    return defineConnector({
      name,
      title: "Apple Music",
      mark: "simple-icons:applemusic",
      maker: "WithMarfa",
      marfa: "0.0.145",
      description:
        "Songs, albums, playlists and folders from the Music app on a Mac, with playlists, loves and ratings kept in step both ways through the Apple bridge.",
      source,
      sourceName: "Apple Music",
      sourceMark: "simple-icons:applemusic",
      readme: "connectors/apple-music/README.md",
      types: [
        {
          name: "song",
          direction: "both",
          type: songType,
          fields: songFields,
          readOnly: songFields.filter(
            (one) => one !== "rating" && one !== "disliked",
          ),
          favorite: true,
          tags: false,
          holdArchives: true,
        },
        {
          name: "album",
          direction: "in",
          type: albumType,
          fields: albumFields,
          readOnly: albumFields,
          derived: [thumbnailField],
          holdArchives: true,
        },
        {
          name: "playlist",
          direction: "both",
          type: playlistType,
          fields: [
            "playlist_id",
            "title",
            "description",
            "playlist_kind",
            "published",
            "song_count",
          ],
          readOnly: ["playlist_kind", "published", "song_count"],
          holdArchives: true,
        },
        {
          name: "folder",
          direction: "in",
          type: folderType,
          fields: ["folder_id", "title"],
          holdArchives: true,
        },
      ],
      connections: [
        {
          id: inCollection,
          label: "In collection",
          cardinality: "many-to-many",
          from_type_constraints: [songType.id],
          to_type_constraints: [albumType.id, playlistType.id],
        },
        {
          id: childOf,
          label: "Child of",
          cardinality: "many-to-one",
          cascade_on_delete: "cascade",
          from_type_constraints: [playlistType.id, folderType.id],
          to_type_constraints: [folderType.id],
        },
      ],
      settings,
      carries: (env) =>
        env.apple_music_read_only ? [] : [songType.id, playlistType.id],
      checkEnv(env) {
        checkBridgeEnv(env);
      },
      async run(context) {
        const session = sessionFor(context);
        // Read again, so what a create or a restore earlier in the run made
        // is in the library the archives are worked out from.
        const library = await session.reread();
        const { hints } = context;
        session.waiting =
          hints === undefined
            ? undefined
            : (hints.get(songType.id) ?? new Set());
        const left = await unclaimed(context, library);
        const waited = unlisted(context.state, library);
        await endRemovals(context, session);
        const playlists = library.playlists.filter(
          (one) => !left.playlists.has(one.id) && !left.made.has(one.id),
        );
        const wanted = (type: string, id: string): boolean =>
          hints === undefined || hints.get(type)?.has(id) === true;
        const albums = new Set(library.albums.map((one) => one.id));
        const places = session.places();
        // Some of these are not handed over, such as those a run for named rows is not asked for.
        for (const [type, found] of [
          [folderType.id, library.folders],
          [playlistType.id, library.playlists],
          [albumType.id, library.albums],
          [songType.id, library.songs],
        ] as const)
          context.stillThere(
            type,
            found.map((one) => one.id),
          );
        await context.upsert(
          folderType.id,
          library.folders
            .filter((one) => wanted(folderType.id, one.id))
            .map(folderEntry),
        );
        await context.upsert(
          playlistType.id,
          playlists
            .filter((one) => wanted(playlistType.id, one.id))
            .map(playlistEntry),
        );
        await upsertAlbums(
          context,
          memory,
          library.albums.filter((one) => wanted(albumType.id, one.id)),
          hints === undefined,
        );
        await context.upsert(
          songType.id,
          library.songs
            .filter((one) => wanted(songType.id, one.id))
            .map((one) => songEntry(one, places, albums)),
        );
        if (hints === undefined) {
          await archiveGone(
            context,
            folderType.id,
            "folder_id",
            new Set(library.folders.map((one) => one.id)),
          );
          await archiveGone(
            context,
            playlistType.id,
            "playlist_id",
            new Set([
              ...library.playlists.map((one) => one.id),
              ...left.made,
              ...waited,
            ]),
          );
          await archiveGone(context, albumType.id, "album_id", albums);
          await archiveGone(
            context,
            songType.id,
            "song_id",
            new Set(library.songs.map((one) => one.id)),
          );
          memory.revision = library.revision;
          await makeThumbnails(context, memory, session.bridge, library.albums);
        }
      },
      async changed({ env, signal }) {
        const bridge = connectBridge({
          plugin: name,
          key: env.apple_bridge_key,
          port: env.apple_bridge_port,
          signal,
        });
        return (await readRevision(bridge)) !== memory.revision;
      },
      onChange: (change, context) => carry(change, context),
      remake: (change, context) => remake(change, context),
      preflight: (inventory, context) => preflight(inventory, context),
    });
  };
}

export const connector = connectorWith(newMemory());
