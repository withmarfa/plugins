import type { Entry, Target, TypeDefinition } from "@withmarfa/connector";
import type { Album, Folder, Playlist, Song } from "./library.js";
import albumDefinition from "./apple.music.album.json" with { type: "json" };
import folderDefinition from "./apple.music.folder.json" with { type: "json" };
import playlistDefinition from "./apple.music.playlist.json" with { type: "json" };
import songDefinition from "./apple.music.song.json" with { type: "json" };

export const songType = songDefinition as TypeDefinition;
export const albumType = albumDefinition as TypeDefinition;
export const playlistType = playlistDefinition as TypeDefinition;
export const folderType = folderDefinition as TypeDefinition;
export const inCollection = "in-collection";
export const childOf = "child-of";
export const thumbnailField = "thumbnail";

export const untitledSong = "Untitled song";
export const untitledAlbum = "Untitled album";
export const untitledPlaylist = "Untitled playlist";
export const untitledFolder = "Untitled folder";

export const songKey = (id: string): string => `song:${id}`;
export const albumKey = (id: string): string => `album:${id}`;
export const playlistKey = (id: string): string => `playlist:${id}`;
export const folderKey = (id: string): string => `folder:${id}`;

export type Placed = Target & { readonly position?: number };

// Music keeps a star rating as 0 to 100 in steps of 20; Marfa's is 1 to 5.
export function ratingOf(value: number | null): number | null {
  if (value === null || value <= 0) return null;
  return Math.min(5, Math.max(1, Math.round(value / 20)));
}

export function musicRating(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.min(5, Math.max(0, value)) * 20
    : 0;
}

export const albumPosition = (song: Song): number | undefined =>
  song.trackNumber === null
    ? undefined
    : (song.discNumber ?? 1) * 1000 + song.trackNumber;

const readOnlyReasons: Readonly<Record<string, string>> = {
  smart: "It's a Smart Playlist, which Music fills by its own rules.",
  apple_music: "It's an Apple Music playlist, which Apple keeps.",
  published:
    "It's published to Apple Music, so a change would reach other people.",
};

export function readOnlyReasonOf(playlist: Playlist): string | undefined {
  if (playlist.readOnly === null) return undefined;
  return (
    readOnlyReasons[playlist.readOnly] ??
    "The Apple bridge can't tell whether other people share it, so Marfa doesn't change it."
  );
}

export const folderReadOnly = "Marfa doesn't change folders in Music.";
export const notInLibrary =
  "The song is only in a playlist, not in your library, so Marfa can't change it in Music.";

function yearStart(year: number | null): string | null {
  return year === null || !Number.isInteger(year) || year < 1 || year > 9999
    ? null
    : `${String(year).padStart(4, "0")}-01-01T00:00:00.000Z`;
}

// Where each song stands in each playlist: its first place, from 1.
export type Places = ReadonlyMap<string, readonly Placed[]>;

export function placesOf(playlists: readonly Playlist[]): Places {
  const places = new Map<string, Placed[]>();
  for (const playlist of playlists) {
    const seen = new Set<string>();
    playlist.entries.forEach((song, at) => {
      if (seen.has(song)) return;
      seen.add(song);
      const held = places.get(song) ?? [];
      held.push({ type: playlistType.id, id: playlist.id, position: at + 1 });
      places.set(song, held);
    });
  }
  return places;
}

export function songEntry(
  song: Song,
  places: Places,
  albums: ReadonlySet<string>,
): Entry {
  const position = albumPosition(song);
  const album: Placed[] =
    song.album !== null && albums.has(song.album)
      ? [
          {
            type: albumType.id,
            id: song.album,
            ...(position !== undefined && { position }),
          },
        ]
      : [];
  return {
    source_id: songKey(song.id),
    properties: {
      song_id: song.id,
      title:
        song.title === null || song.title === "" ? untitledSong : song.title,
      author: song.artist,
      album: song.albumTitle,
      album_artist: song.albumArtist,
      composer: song.composer,
      genre: song.genre,
      duration: song.duration,
      track_number: song.trackNumber,
      disc_number: song.discNumber,
      year: song.year,
      published_at: song.released ?? yearStart(song.year),
      added_at: song.added,
      last_played_at: song.lastPlayed,
      play_count: song.playCount,
      skip_count: song.skipCount,
      last_skipped_at: song.lastSkipped,
      in_library: song.inLibrary,
      media_kind: song.mediaKind,
      cloud_status: song.cloudStatus,
      rating: ratingOf(song.rating),
      disliked: song.disliked,
    },
    ...(song.added !== null && { occurred_at: song.added }),
    ...(song.favorite !== null && { favorite: song.favorite }),
    readOnlyReason: song.inLibrary ? undefined : notInLibrary,
    connections: {
      [inCollection]: [...album, ...(places.get(song.id) ?? [])],
    },
  };
}

export function albumEntry(album: Album): Entry {
  return {
    source_id: albumKey(album.id),
    properties: {
      album_id: album.id,
      title:
        album.title === null || album.title === ""
          ? untitledAlbum
          : album.title,
      author: album.artist,
      year: album.year,
      published_at: yearStart(album.year),
      num_tracks: album.trackCount,
      disc_count: album.discCount,
      compilation: album.compilation,
      artwork_key: album.artwork?.sha256 ?? null,
    },
  };
}

export function playlistEntry(playlist: Playlist): Entry {
  return {
    source_id: playlistKey(playlist.id),
    properties: {
      playlist_id: playlist.id,
      title:
        playlist.name === null || playlist.name === ""
          ? untitledPlaylist
          : playlist.name,
      description: playlist.description === "" ? null : playlist.description,
      playlist_kind: playlist.kind,
      published: playlist.published,
      song_count: playlist.songCount,
    },
    readOnlyReason: readOnlyReasonOf(playlist),
    connections: {
      [childOf]:
        playlist.folder === null
          ? []
          : [{ type: folderType.id, id: playlist.folder }],
    },
  };
}

export function folderEntry(folder: Folder): Entry {
  return {
    source_id: folderKey(folder.id),
    properties: {
      folder_id: folder.id,
      title:
        folder.name === null || folder.name === ""
          ? untitledFolder
          : folder.name,
    },
    readOnlyReason: folderReadOnly,
    connections: {
      [childOf]:
        folder.parent === null
          ? []
          : [{ type: folderType.id, id: folder.parent }],
    },
  };
}
