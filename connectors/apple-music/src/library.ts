import {
  BridgeSnapshotExpired,
  type Bridge,
  type BridgeFile,
} from "@withmarfa/apple-bridge";

export interface Folder {
  readonly id: string;
  readonly name: string | null;
  readonly parent: string | null;
}

export interface Playlist {
  readonly id: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly kind: string;
  readonly published: boolean | null;
  readonly folder: string | null;
  // Song ids in Music's order; a song held twice is listed twice.
  readonly entries: readonly string[];
  // Every entry Music holds, those the library doesn't serve included.
  readonly songCount: number;
  readonly readOnly: string | null;
  readonly etag: string;
}

export interface Album {
  readonly id: string;
  readonly title: string | null;
  readonly artist: string | null;
  readonly year: number | null;
  readonly trackCount: number | null;
  readonly discCount: number | null;
  readonly compilation: boolean;
  readonly artwork: BridgeFile | null;
}

export interface Song {
  readonly id: string;
  readonly title: string | null;
  readonly artist: string | null;
  readonly albumArtist: string | null;
  readonly album: string | null;
  readonly albumTitle: string | null;
  readonly composer: string | null;
  readonly genre: string | null;
  readonly duration: number | null;
  readonly trackNumber: number | null;
  readonly discNumber: number | null;
  readonly year: number | null;
  readonly released: string | null;
  readonly added: string | null;
  readonly lastPlayed: string | null;
  readonly playCount: number | null;
  readonly skipCount: number | null;
  readonly lastSkipped: string | null;
  readonly inLibrary: boolean;
  readonly mediaKind: string | null;
  // Null for a song that is only in a playlist, which Music holds none of these for.
  readonly favorite: boolean | null;
  readonly disliked: boolean | null;
  readonly rating: number | null;
  readonly cloudStatus: string | null;
  readonly etag: string;
}

// What a song change answers: the fields it writes, as Music holds them after.
export type SongState = Pick<
  Song,
  "id" | "favorite" | "disliked" | "rating" | "etag"
>;

export interface Library {
  readonly account: string;
  readonly folders: readonly Folder[];
  readonly playlists: readonly Playlist[];
  readonly albums: readonly Album[];
  readonly songs: readonly Song[];
  readonly revision: string;
}

export interface Answer {
  // Whether Music shows the write when read back, now and a few seconds on.
  readonly applied: boolean;
  readonly id: string | undefined;
  // `new` or `earlier` for a create or restore, `deleted` where the playlist
  // that request made is gone since.
  readonly made: string | undefined;
  readonly deleted: boolean;
  readonly playlist: Playlist | null;
  readonly song: SongState | null;
  readonly notAdded: readonly string[];
}

export class Malformed extends Error {
  override name = "Malformed";

  constructor(what: string) {
    super(
      `The Apple bridge answered ${what} in a shape this connector doesn't read, so nothing was read or written.`,
    );
  }
}

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Malformed(what);
  return value as Json;
}

function array(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Malformed(what);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new Malformed(what);
  return value;
}

function maybeText(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  return text(value, what);
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new Malformed(what);
  return value;
}

function maybeFlag(value: unknown, what: string): boolean | null {
  if (value === null || value === undefined) return null;
  return flag(value, what);
}

function maybeNumber(value: unknown, what: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Malformed(what);
  return value;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Malformed(what);
  return value;
}

export function folderOf(value: unknown): Folder {
  const what = "a folder";
  const one = object(value, what);
  return {
    id: text(one["id"], what),
    name: maybeText(one["name"], what),
    parent: maybeText(one["parent"], what),
  };
}

export function playlistOf(value: unknown): Playlist {
  const what = "a playlist";
  const one = object(value, what);
  return {
    id: text(one["id"], what),
    name: maybeText(one["name"], what),
    description: maybeText(one["description"], what),
    kind: text(one["kind"], what),
    published: maybeFlag(one["published"], what),
    folder: maybeText(one["folder"], what),
    entries: array(one["entries"], what).map((entry) => text(entry, what)),
    songCount: count(one["songCount"], what),
    readOnly: maybeText(one["readOnly"], what),
    etag: text(one["etag"], what),
  };
}

function artworkOf(value: unknown): BridgeFile | null {
  if (value === null || value === undefined) return null;
  const what = "an album's artwork";
  const one = object(value, what);
  const size = count(one["size"], what);
  const sha256 = text(one["sha256"], what);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Malformed(what);
  return { size, sha256 };
}

export function albumOf(value: unknown): Album {
  const what = "an album";
  const one = object(value, what);
  return {
    id: text(one["id"], what),
    title: maybeText(one["title"], what),
    artist: maybeText(one["artist"], what),
    year: maybeNumber(one["year"], what),
    trackCount: maybeNumber(one["trackCount"], what),
    discCount: maybeNumber(one["discCount"], what),
    compilation: maybeFlag(one["compilation"], what) ?? false,
    artwork: artworkOf(one["artwork"]),
  };
}

export function songOf(value: unknown): Song {
  const what = "a song";
  const one = object(value, what);
  return {
    id: text(one["id"], what),
    title: maybeText(one["title"], what),
    artist: maybeText(one["artist"], what),
    albumArtist: maybeText(one["albumArtist"], what),
    album: maybeText(one["album"], what),
    albumTitle: maybeText(one["albumTitle"], what),
    composer: maybeText(one["composer"], what),
    genre: maybeText(one["genre"], what),
    duration: maybeNumber(one["duration"], what),
    trackNumber: maybeNumber(one["trackNumber"], what),
    discNumber: maybeNumber(one["discNumber"], what),
    year: maybeNumber(one["year"], what),
    released: maybeText(one["released"], what),
    added: maybeText(one["added"], what),
    lastPlayed: maybeText(one["lastPlayed"], what),
    playCount: maybeNumber(one["playCount"], what),
    skipCount: maybeNumber(one["skipCount"], what),
    lastSkipped: maybeText(one["lastSkipped"], what),
    inLibrary: flag(one["inLibrary"], what),
    mediaKind: maybeText(one["mediaKind"], what),
    favorite: maybeFlag(one["favorite"], what),
    disliked: maybeFlag(one["disliked"], what),
    rating: maybeNumber(one["rating"], what),
    cloudStatus: maybeText(one["cloudStatus"], what),
    etag: text(one["etag"], what),
  };
}

function songStateOf(value: unknown): SongState {
  const what = "a song";
  const one = object(value, what);
  return {
    id: text(one["id"], what),
    favorite: maybeFlag(one["favorite"], what),
    disliked: maybeFlag(one["disliked"], what),
    rating: maybeNumber(one["rating"], what),
    etag: text(one["etag"], what),
  };
}

export function answerOf(value: unknown): Answer {
  const what = "a write";
  const body = object(value, what);
  return {
    applied: body["applied"] === true,
    id: maybeText(body["id"], what) ?? undefined,
    made: maybeText(body["made"], what) ?? undefined,
    deleted: body["deleted"] === true,
    playlist:
      body["playlist"] === undefined || body["playlist"] === null
        ? null
        : playlistOf(body["playlist"]),
    song:
      body["song"] === undefined || body["song"] === null
        ? null
        : songStateOf(body["song"]),
    notAdded: (body["notAdded"] === undefined
      ? []
      : array(body["notAdded"], what)
    ).map((one) => text(one, what)),
  };
}

const libraryRoute = "/v1/music/library";
// A snapshot lasts 120 seconds at the bridge; a library that outlasts it three
// times in a row fails the run rather than read for ever.
const tries = 3;

export async function readLibrary(bridge: Bridge): Promise<Library> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await pages(bridge);
    } catch (error) {
      if (!(error instanceof BridgeSnapshotExpired) || attempt >= tries)
        throw error;
    }
  }
}

// Each page holds a slice of each kind, in the order folders, playlists,
// albums, songs, so a kind can run over several pages.
async function pages(bridge: Bridge): Promise<Library> {
  const first = object(await bridge.get(libraryRoute), "the library");
  const account = text(first["account"], "the library");
  const revision = text(first["revision"], "the library");
  const folders: Folder[] = [];
  const playlists: Playlist[] = [];
  const albums: Album[] = [];
  const songs: Song[] = [];
  let page = first;
  for (;;) {
    const what = "a page of the library";
    if (
      text(page["revision"], what) !== revision ||
      text(page["account"], what) !== account
    )
      throw new Malformed("pages of two libraries");
    for (const one of array(page["folders"], what)) folders.push(folderOf(one));
    for (const one of array(page["playlists"], what))
      playlists.push(playlistOf(one));
    for (const one of array(page["albums"], what)) albums.push(albumOf(one));
    for (const one of array(page["songs"], what)) songs.push(songOf(one));
    const next = maybeText(page["next"], what);
    if (next === null) break;
    // The client refuses a target holding `%`, so a page value is sent only
    // as characters a query takes unescaped.
    if (!/^[A-Za-z0-9._~-]{1,512}$/.test(next))
      throw new Malformed("a page value");
    page = object(await bridge.get(`${libraryRoute}?page=${next}`), what);
  }
  return { account, folders, playlists, albums, songs, revision };
}

export async function readRevision(bridge: Bridge): Promise<string> {
  return text(
    object(await bridge.get("/v1/music/revision"), "the revision")["revision"],
    "the revision",
  );
}

export const artworkRoute = (album: string): string =>
  `/v1/music/artwork/${album}`;
