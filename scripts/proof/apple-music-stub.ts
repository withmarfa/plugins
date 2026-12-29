import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  answerSignature,
  hash,
  keyBytes,
  requestSignature,
  sorted,
  stubKey,
} from "./apple-bridge-stub.js";
import { createResettingServer } from "./resetting-server.js";

// A stand-in for the Apple bridge, holding a Music library and taking writes as
// the "Music library", "Music revision", "Music artwork" and "Music writes"
// sections of `docs/protocol.md` in withmarfa/apple-bridge say. It signs and
// checks requests by the protocol's test vector key.

export const musicPlugin = "apple-music";

export interface StubFolder {
  id: string;
  name: string;
  parent: string | null;
}

export interface StubPlaylist {
  id: string;
  name: string;
  description: string;
  kind: "playlist" | "smart" | "apple_music";
  published: boolean | null;
  folder: string | null;
  entries: string[];
}

export interface StubAlbum {
  id: string;
  title: string | null;
  artist: string | null;
  year: number | null;
  trackCount: number | null;
  discCount: number | null;
  compilation: boolean;
  artwork: Uint8Array | null;
}

export interface StubSong {
  id: string;
  title: string;
  artist: string | null;
  albumArtist: string | null;
  album: string;
  albumTitle: string | null;
  composer: string | null;
  genre: string | null;
  duration: number;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  released: string | null;
  added: string | null;
  lastPlayed: string | null;
  playCount: number;
  skipCount: number;
  lastSkipped: string | null;
  inLibrary: boolean;
  mediaKind: "song" | "music_video";
  favorite: boolean;
  disliked: boolean;
  rating: number | null;
  cloudStatus: string | null;
}

export interface StubWrite {
  target: string;
  body: Record<string, unknown>;
}

type Json = Record<string, unknown>;

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body: Json,
  ) {
    super(String(body["message"] ?? body["error"]));
  }
}

const refused = (code: string, message: string): Refusal =>
  new Refusal(422, { code, error: "refused", message });

const notFound = (message: string): Refusal =>
  new Refusal(404, { error: "not_found", message });

const conflict = (what: "playlist" | "song", held: Json): Refusal =>
  new Refusal(409, {
    error: "conflict",
    message: `The ${what} changed since it was read. Nothing was written.`,
    [what]: held,
  });

// The reasons the protocol answers with `retry` true.
const retried = new Set([
  "store_busy",
  "write_failed",
  "write_busy",
  "music_starting",
  "music_busy",
  "music_writing",
]);

const unavailableMessages: Readonly<Record<string, string>> = {
  music_library_shrank:
    "Music holds far fewer songs than the bridge has read before, as when Music is signed out of iCloud Music Library, so the bridge serves and writes nothing until they are back. If the songs were removed on purpose, run apple-bridge accept music.",
  music_signed_out:
    "Music isn't signed in to an Apple Account on this Mac. Sign in to Music, then try again.",
};

const persistentId = (): string => randomBytes(8).toString("hex").toUpperCase();

const isPersistentId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9A-F]{16}$/.test(value);

const largestRange = 8 * 1024 * 1024;
const mostSteps = 2500;

// What each write route takes besides `request`, which every one needs.
const fields = {
  create: ["name", "description", "folder", "songs"],
  change: ["etag", "name", "description", "folder", "remove", "add", "order"],
  delete: ["etag"],
  restore: [],
  song: ["etag", "favorite", "disliked", "rating"],
} as const;

type Write = keyof typeof fields;

interface Input {
  readonly request: string;
  readonly etag: string;
  readonly name: string | undefined;
  readonly description: string | undefined;
  readonly folder: string | null | undefined;
  readonly songs: string[];
  readonly remove: string[];
  readonly add: string[];
  readonly order: string[] | undefined;
  readonly favorite: boolean | undefined;
  readonly disliked: boolean | undefined;
  readonly rating: number | undefined;
}

function inputOf(write: Write, body: Json): Input {
  const invalid = (message: string): Refusal =>
    refused("invalid_request", message);
  const known: readonly string[] = fields[write];
  for (const name of Object.keys(body))
    if (name !== "request" && !known.includes(name))
      throw invalid(`This route doesn't take the field ${name}.`);
  const text = (name: string): string | undefined => {
    const value = body[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw invalid(`${name} must be a string.`);
    return value;
  };
  const flag = (name: string): boolean | undefined => {
    const value = body[name];
    if (value !== undefined && typeof value !== "boolean")
      throw invalid(`${name} must be true or false.`);
    return value;
  };
  const songs = (name: string): string[] | undefined => {
    const value = body[name];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every(isPersistentId))
      throw invalid(
        `${name} must hold persistent IDs, as the library serves them.`,
      );
    if (new Set(value).size !== value.length)
      throw invalid(`${name} names a song more than once.`);
    return value;
  };
  const request = text("request");
  if (request === undefined || !/^[A-Za-z0-9-]{1,64}$/.test(request))
    throw invalid("request must be 1 to 64 letters, digits and hyphens.");
  const etag = text("etag");
  if (known.includes("etag") && (etag === undefined || etag === ""))
    throw invalid("This route needs the etag of what it changes.");
  const folder = text("folder");
  if (folder !== undefined && !isPersistentId(folder))
    throw invalid("folder must be a persistent ID, as the library serves it.");
  const rating = body["rating"];
  if (
    rating !== undefined &&
    (typeof rating !== "number" || !Number.isInteger(rating))
  )
    throw invalid("rating must be a whole number.");
  return {
    request,
    etag: etag ?? "",
    name: text("name"),
    description: text("description"),
    folder: write === "change" && body["folder"] === null ? null : folder,
    songs: songs("songs") ?? [],
    remove: songs("remove") ?? [],
    add: songs("add") ?? [],
    order: songs("order"),
    favorite: flag("favorite"),
    disliked: flag("disliked"),
    rating,
  };
}

// The songs Music moves to the end to turn `entries` into `order`: all but the
// longest start of `order` that already stands in order.
function movesTo(entries: readonly string[], order: readonly string[]): number {
  let staying = 0;
  for (const song of entries) if (song === order[staying]) staying += 1;
  return order.length - staying;
}

type Asked = Pick<StubPlaylist, "name" | "description" | "folder" | "entries">;

export class MusicStub {
  account = "account-hash-1";
  readonly folders = new Map<string, StubFolder>();
  readonly playlists = new Map<string, StubPlaylist>();
  readonly albums = new Map<string, StubAlbum>();
  readonly songs = new Map<string, StubSong>();
  // Deleted playlists the bridge keeps a copy of, with the playlist a restore made of it.
  readonly deleted = new Map<string, StubPlaylist & { restoredAs?: string }>();
  /** Each create or restore `request`, with the playlist it made. */
  readonly made = new Map<string, string>();
  readonly writes: StubWrite[] = [];
  /** Items of every section per page of the library. */
  pageSize = 1000;
  /** Every route answers this `503` while set. */
  unavailable: string | undefined;
  /** How many `503` answers `unavailable` gives before it clears. */
  unavailableAnswers = Infinity;
  /** The next write whose target matches answers this way and changes nothing. */
  readonly refusals: { target: RegExp; status: number; body: Json }[] = [];
  // Songs Music doesn't add to a playlist though the library holds them.
  readonly refuseToAdd = new Set<string>();
  libraryReads = 0;
  // The next write to a matching target is made, and its answer lost.
  readonly lostAnswers: RegExp[] = [];
  // The next playlist change to a matching target, which Music undoes before the read-back.
  readonly undone: RegExp[] = [];
  // Run just before the next write to a matching target, as a change made in Music since the read.
  readonly meanwhile: { target: RegExp; then: () => void }[] = [];
  artworkReads = 0;
  artworkMisses = 0;
  // Whether iTunesLibrary lists a playlist as soon as Music makes it.
  listsNew = true;
  // Playlists iTunesLibrary doesn't list yet. The library doesn't serve one, and
  // only the write that made it may touch it.
  readonly unlisted = new Set<string>();
  // Albums whose artwork iTunesLibrary doesn't load at the moment.
  readonly missingArtwork = new Set<string>();

  private server: Server | undefined;
  private portNumber = 0;
  private readonly key = keyBytes(stubKey);
  private snapshot: { pages: Json[]; token: string } | undefined;

  get port(): number {
    return this.portNumber;
  }

  async start(): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const answer = this.handle(
          request.method ?? "GET",
          request.url ?? "/",
          request.headers.authorization ?? "",
          Buffer.concat(chunks),
        );
        response.writeHead(answer.status, answer.headers);
        response.end(answer.body);
      });
    });
    await new Promise<void>((done) =>
      this.server?.listen(0, "127.0.0.1", done),
    );
    this.portNumber = (this.server.address() as AddressInfo).port;
    return this;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((done) => {
      server.close(() => {
        done();
      });
    });
  }

  folder(name: string, parent: StubFolder | null = null): StubFolder {
    const folder = { id: persistentId(), name, parent: parent?.id ?? null };
    this.folders.set(folder.id, folder);
    return folder;
  }

  album(
    title: string | null,
    options: Partial<Omit<StubAlbum, "id">> = {},
  ): StubAlbum {
    const album: StubAlbum = {
      id: persistentId(),
      title,
      artist: "An Artist",
      year: 2019,
      trackCount: 10,
      discCount: 1,
      compilation: false,
      artwork: null,
      ...options,
    };
    this.albums.set(album.id, album);
    return album;
  }

  // Music gives every song an album, so one on none gets an album with no title.
  song(
    title: string,
    on: StubAlbum | null,
    options: Partial<Omit<StubSong, "id" | "album" | "albumTitle">> = {},
  ): StubSong {
    const album =
      on ?? this.album(null, { artist: null, trackCount: null, discCount: 1 });
    const song: StubSong = {
      id: persistentId(),
      title,
      artist: album.artist ?? "An Artist",
      albumArtist: album.artist,
      album: album.id,
      albumTitle: album.title,
      composer: null,
      genre: "Pop",
      duration: 201.5,
      trackNumber: 1,
      discNumber: 1,
      year: album.year ?? 2019,
      released: null,
      added: "2026-11-02T10:00:00.000Z",
      lastPlayed: null,
      playCount: 0,
      skipCount: 0,
      lastSkipped: null,
      inLibrary: true,
      mediaKind: "song",
      favorite: false,
      disliked: false,
      rating: null,
      cloudStatus: "subscription",
      ...options,
    };
    this.songs.set(song.id, song);
    return song;
  }

  playlist(
    name: string,
    songs: readonly StubSong[] = [],
    options: Partial<Omit<StubPlaylist, "id" | "name" | "entries">> = {},
  ): StubPlaylist {
    const playlist: StubPlaylist = {
      id: persistentId(),
      name,
      description: "",
      kind: "playlist",
      published: false,
      folder: null,
      ...options,
      entries: songs.map((one) => one.id),
    };
    this.playlists.set(playlist.id, playlist);
    return playlist;
  }

  /** The playlist's songs' titles, in Music's order. */
  titles(playlist: StubPlaylist | string): string[] {
    const id = typeof playlist === "string" ? playlist : playlist.id;
    return (this.playlists.get(id)?.entries ?? []).map(
      (one) => this.songs.get(one)?.title ?? one,
    );
  }

  writesTo(path?: RegExp): StubWrite[] {
    return this.writes.filter(
      (one) => path === undefined || path.test(one.target),
    );
  }

  private servedSong(one: StubSong): Json {
    const served = one.inLibrary
      ? one
      : {
          ...one,
          favorite: null,
          disliked: null,
          rating: null,
          cloudStatus: null,
        };
    const { favorite, disliked, rating } = served;
    return { ...served, etag: hash({ favorite, disliked, rating }) };
  }

  private songAnswer(one: StubSong): Json {
    const { id, favorite, disliked, rating, etag } = this.servedSong(one);
    return { id, favorite, disliked, rating, etag };
  }

  private readOnly(one: StubPlaylist): string | null {
    if (one.kind !== "playlist") return one.kind;
    if (one.published === true) return "published";
    return one.published === null ||
      one.entries.some((song) => !this.songs.has(song))
      ? "unknown"
      : null;
  }

  private servedPlaylist(one: StubPlaylist): Json & { etag: string } {
    const { name, description, folder, entries } = one;
    return {
      ...one,
      songCount: entries.length,
      readOnly: this.readOnly(one),
      etag: hash({ name, description, folder, entries }),
    };
  }

  private servedAlbum(one: StubAlbum): Json {
    return {
      ...one,
      artwork:
        one.artwork === null
          ? null
          : {
              size: one.artwork.byteLength,
              sha256: createHash("sha256").update(one.artwork).digest("hex"),
            },
    };
  }

  // The library's songs and those in a playlist other than Apple Music's, with their albums.
  private sections(): [string, Json][] {
    const byId = <T extends { id: string }>(items: Iterable<T>): T[] =>
      [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
    const playlists = byId(this.playlists.values()).filter(
      (one) => !this.unlisted.has(one.id),
    );
    const listed = new Set(
      playlists
        .filter((one) => one.kind !== "apple_music")
        .flatMap((one) => one.entries),
    );
    const songs = byId(this.songs.values()).filter(
      (one) => one.inLibrary || listed.has(one.id),
    );
    const served = new Set(songs.map((one) => one.id));
    const albums = new Set(songs.map((one) => one.album));
    return [
      ...byId(this.folders.values()).map((one): [string, Json] => [
        "folders",
        { ...one },
      ]),
      ...playlists.map((one): [string, Json] => [
        "playlists",
        {
          ...this.servedPlaylist(one),
          entries: one.entries.filter((song) => served.has(song)),
        },
      ]),
      ...byId(this.albums.values())
        .filter((one) => albums.has(one.id))
        .map((one): [string, Json] => ["albums", this.servedAlbum(one)]),
      ...songs.map((one): [string, Json] => ["songs", this.servedSong(one)]),
    ];
  }

  // Plays and skips, and a Smart Playlist's songs, don't move the revision.
  revision(): string {
    const quiet = this.sections().map(([section, item]) => {
      if (section === "songs")
        return {
          ...item,
          lastPlayed: null,
          playCount: 0,
          skipCount: 0,
          lastSkipped: null,
        };
      return section === "playlists" && item["kind"] === "smart"
        ? { ...item, entries: [], songCount: 0, etag: "" }
        : item;
    });
    return hash([this.account, quiet]);
  }

  private library(): Json[] {
    const all = this.sections();
    const head = { account: this.account, revision: this.revision() };
    const pages: Json[] = [];
    for (let at = 0; at === 0 || at < all.length; at += this.pageSize) {
      const page: Record<string, Json[]> = {
        folders: [],
        playlists: [],
        albums: [],
        songs: [],
      };
      for (const [section, item] of all.slice(at, at + this.pageSize))
        page[section]?.push(item);
      pages.push({ ...head, ...page });
    }
    return pages;
  }

  private handle(
    method: string,
    target: string,
    authorization: string,
    body: Buffer,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    const match =
      /^MarfaBridge v1 plugin=([a-z0-9-]{1,64}), ts=(\d{1,12}), nonce=([0-9a-f]{32}), sig=([A-Za-z0-9_-]{43})$/.exec(
        authorization,
      );
    const [, plugin, ts, nonce, sig] = match ?? [];
    if (
      ts === undefined ||
      nonce === undefined ||
      sig === undefined ||
      !timingSafeEqual(
        Buffer.from(sig),
        Buffer.from(
          requestSignature(this.key, { method, target, ts, nonce, body }),
        ),
      )
    )
      return this.answer(
        401,
        { error: "not_approved", message: "The plugin isn't approved." },
        "",
      );
    let status = 200;
    let answer: unknown;
    try {
      if (plugin !== musicPlugin)
        throw new Refusal(403, {
          error: "wrong_app",
          message: "This plugin may not reach Music.",
        });
      const reason = this.unavailable;
      if (reason !== undefined) {
        this.unavailableAnswers -= 1;
        if (this.unavailableAnswers <= 0) {
          this.unavailable = undefined;
          this.unavailableAnswers = Infinity;
        }
        throw new Refusal(503, {
          error: "unavailable",
          message:
            unavailableMessages[reason] ??
            `The bridge can't reach Music (${reason}).`,
          reason,
          retry: retried.has(reason),
        });
      }
      if (method === "POST") {
        const sent = JSON.parse(body.toString("utf8")) as Json;
        this.writes.push({ target, body: sent });
        const changed = this.meanwhile.findIndex((one) =>
          one.target.test(target),
        );
        if (changed >= 0) this.meanwhile.splice(changed, 1)[0]?.then();
        const refusal = this.refusals.findIndex((one) =>
          one.target.test(target),
        );
        if (refusal >= 0) {
          const [taken] = this.refusals.splice(refusal, 1);
          if (taken !== undefined) throw new Refusal(taken.status, taken.body);
        }
        answer = this.write(target, sent);
        const lost = this.lostAnswers.findIndex((one) => one.test(target));
        if (lost >= 0) {
          this.lostAnswers.splice(lost, 1);
          throw new Refusal(504, {
            error: "outcome_unknown",
            message: "Music didn't finish the change in time.",
          });
        }
      } else {
        const bytes = this.artwork(target);
        if (bytes !== undefined) return this.raw(bytes, nonce);
        answer = this.read(target);
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      status = error.status;
      answer = error.body;
    }
    return this.answer(status, answer, nonce);
  }

  private answer(
    status: number,
    value: unknown,
    nonce: string,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    const body = Buffer.from(JSON.stringify(sorted(value)));
    return {
      status,
      headers: {
        "Content-Type": "application/json",
        ...(nonce !== "" && {
          "MarfaBridge-Signature": `v1 ${answerSignature(this.key, { nonce, status, body })}`,
        }),
      },
      body,
    };
  }

  private raw(
    body: Buffer,
    nonce: string,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    return {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "MarfaBridge-Signature": `v1 ${answerSignature(this.key, { nonce, status: 200, body })}`,
      },
      body,
    };
  }

  private artwork(target: string): Buffer | undefined {
    const [, id, search] =
      /^\/v1\/music\/artwork\/([0-9A-F]{16})(?:\?(.*))?$/.exec(target) ?? [];
    if (id === undefined) return undefined;
    const invalid = (message: string): Refusal =>
      new Refusal(422, { error: "invalid_request", message });
    const query = new URLSearchParams(search);
    const [offset, length] = ["offset", "length"].map((name) => {
      const value = query.get(name) ?? "";
      return /^\d{1,18}$/.test(value) ? Number(value) : -1;
    }) as [number, number];
    if (offset < 0 || length < 1 || length > largestRange)
      throw invalid("Give offset and length as whole numbers.");
    const art = this.missingArtwork.has(id)
      ? undefined
      : this.albums.get(id)?.artwork;
    if (art == null) {
      this.artworkMisses += 1;
      throw notFound("The bridge has no such file.");
    }
    if (offset > art.byteLength)
      throw invalid("The offset is past the end of the file.");
    if (offset === 0) this.artworkReads += 1;
    return Buffer.from(art.subarray(offset, offset + length));
  }

  private read(target: string): unknown {
    const [path, query] = target.split("?");
    if (path === "/v1/music/revision") return { revision: this.revision() };
    if (path === "/v1/music/library")
      return this.page(new URLSearchParams(query).get("page"));
    throw notFound("The bridge has no such route.");
  }

  private page(page: string | null): Json {
    if (page === null) {
      this.libraryReads += 1;
      this.snapshot = {
        pages: this.library(),
        token: randomBytes(8).toString("hex"),
      };
    }
    const snapshot = this.snapshot;
    const [token, at] = page === null ? [undefined, 0] : page.split(".");
    if (page !== null && (snapshot === undefined || token !== snapshot.token))
      throw new Refusal(409, {
        error: "snapshot_expired",
        message: "The bridge no longer holds that read.",
      });
    const pages = snapshot?.pages ?? [];
    const index = Number(at);
    return {
      ...(pages[index] ?? {}),
      next:
        index + 1 < pages.length
          ? `${snapshot?.token ?? ""}.${String(index + 1)}`
          : null,
    };
  }

  private write(target: string, body: Json): unknown {
    if (target === "/v1/music/playlists")
      return this.create(inputOf("create", body));
    const [, what, id, action] =
      /^\/v1\/music\/(playlists|songs)\/([0-9A-F]{16})\/(change|delete|restore)$/.exec(
        target,
      ) ?? [];
    if (id !== undefined && what === "songs" && action === "change")
      return this.changeSong(id, inputOf("song", body));
    if (id !== undefined && what === "playlists") {
      if (action === "change") return this.change(id, inputOf("change", body));
      if (action === "delete") return this.remove(id, inputOf("delete", body));
      return this.restore(id, inputOf("restore", body));
    }
    throw notFound("The bridge has no such route.");
  }

  // What an earlier try with the same `request` made, beside what that request asked for.
  private earlier(request: string, asked: Asked | undefined): Json | undefined {
    const id = this.made.get(request);
    if (id === undefined) return undefined;
    const playlist = this.playlists.get(id);
    if (playlist === undefined) return { id, made: "deleted", playlist: null };
    const holds = (song: string): boolean => playlist.entries.includes(song);
    return {
      applied:
        playlist.name === asked?.name &&
        playlist.description === asked.description &&
        playlist.folder === this.existing(asked.folder) &&
        playlist.entries.join() === asked.entries.filter(holds).join(),
      id,
      made: "earlier",
      notAdded: asked?.entries.filter((one) => !holds(one)) ?? [],
      playlist: this.servedPlaylist(playlist),
    };
  }

  private existing(folder: string | null): string | null {
    return folder !== null && this.folders.has(folder) ? folder : null;
  }

  private make(request: string, asked: Asked): Json {
    const added = (one: string): boolean =>
      this.songs.get(one)?.inLibrary === true && !this.refuseToAdd.has(one);
    const playlist: StubPlaylist = {
      ...asked,
      id: persistentId(),
      kind: "playlist",
      published: false,
      folder: this.existing(asked.folder),
      entries: asked.entries.filter(added),
    };
    this.playlists.set(playlist.id, playlist);
    this.made.set(request, playlist.id);
    if (!this.listsNew) this.unlisted.add(playlist.id);
    return {
      applied: true,
      id: playlist.id,
      made: "new",
      notAdded: asked.entries.filter((one) => !added(one)),
      playlist: this.servedPlaylist(playlist),
    };
  }

  private checkText({ name, description }: Input): void {
    if (
      name !== undefined &&
      (name === "" || name.length > 255 || /[\r\n]/.test(name))
    )
      throw refused(
        "invalid_name",
        "A playlist's name must be one line of 1 to 255 characters.",
      );
    if (description !== undefined && description.length > 4096)
      throw refused(
        "invalid_description",
        "A playlist's description may be at most 4096 characters.",
      );
  }

  private checkFolder(folder: string | null | undefined): void {
    if (typeof folder === "string" && !this.folders.has(folder))
      throw refused(
        "folder_not_found",
        `Music has no folder with the persistent ID ${folder}.`,
      );
  }

  private checkSongs(songs: readonly string[]): void {
    const missing = songs.filter((one) => !this.songs.get(one)?.inLibrary);
    if (missing.length === 0) return;
    const unknown = missing.find((one) => !this.songs.has(one));
    throw unknown === undefined
      ? refused(
          "song_not_in_library",
          `${missing.join(", ")} isn't in the library. The bridge adds only songs in the library; add it in Music first.`,
        )
      : refused(
          "song_not_found",
          `Music has no song with the persistent ID ${unknown}.`,
        );
  }

  private checkSteps(steps: number): void {
    if (steps > mostSteps)
      throw refused(
        "too_many_changes",
        `The change needs ${String(steps)} steps in Music, more than the ${String(mostSteps)} that fit the write deadline. Send it in smaller changes.`,
      );
  }

  private create(input: Input): unknown {
    const { name, songs } = input;
    if (name === undefined)
      throw refused("invalid_request", "A new playlist needs a name.");
    const asked: Asked = {
      name,
      description: input.description ?? "",
      folder: input.folder ?? null,
      entries: songs,
    };
    const done = this.earlier(input.request, asked);
    if (done !== undefined) return done;
    this.checkText(input);
    this.checkFolder(input.folder);
    this.checkSongs(songs);
    this.checkSteps(songs.length + 3);
    return this.make(input.request, asked);
  }

  private writable(id: string, etag: string): StubPlaylist {
    const playlist = this.playlists.get(id);
    if (playlist === undefined)
      throw notFound("Music has no such playlist. It may have been deleted.");
    if (this.readOnly(playlist) !== null || this.unlisted.has(id))
      throw refused("read_only_playlist", "This playlist is read only.");
    const served = this.servedPlaylist(playlist);
    if (served.etag !== etag) throw conflict("playlist", served);
    return playlist;
  }

  private change(id: string, input: Input): unknown {
    const playlist = this.writable(id, input.etag);
    const { name, description, folder, add, order } = input;
    this.checkText(input);
    this.checkFolder(folder);
    if (folder === null && playlist.folder !== null)
      throw refused(
        "cannot_leave_folder",
        "Music can move a playlist into a folder but not out to the top of the library. Move it in Music.",
      );
    if (add.some((one) => input.remove.includes(one)))
      throw refused(
        "invalid_request",
        "A song can't be both added and removed in one change.",
      );
    this.checkSongs(add);
    const before = playlist.entries;
    const kept = before.filter((one) => !input.remove.includes(one));
    const result = [...kept, ...add.filter((one) => !kept.includes(one))];
    if (order !== undefined) {
      if (new Set(kept).size !== kept.length)
        throw refused(
          "duplicate_songs",
          "The playlist holds a song more than once, so the bridge doesn't reorder it: a move could take away a copy.",
        );
      if (
        order.length !== result.length ||
        !order.every((one) => result.includes(one))
      )
        throw refused(
          "order_mismatch",
          "order must hold exactly the playlist's songs after the removals and additions, each once.",
        );
    }
    this.checkSteps(
      [name, description, folder].filter((one) => one !== undefined).length +
        (before.length - kept.length) +
        (result.length - kept.length) +
        (order === undefined ? 0 : movesTo(result, order)),
    );
    const added = result.slice(kept.length);
    const notAdded = added.filter((one) => this.refuseToAdd.has(one));
    if (name !== undefined) playlist.name = name;
    if (description !== undefined) playlist.description = description;
    if (typeof folder === "string") playlist.folder = folder;
    // The bridge leaves the order alone when Music didn't add every song of it.
    playlist.entries =
      order !== undefined && notAdded.length === 0
        ? order
        : result.filter((one) => !notAdded.includes(one));
    const undone = this.undone.findIndex((one) =>
      one.test(`/v1/music/playlists/${id}/change`),
    );
    if (undone >= 0) {
      this.undone.splice(undone, 1);
      playlist.entries = before;
    }
    const expected = (order ?? result).filter((one) => !notAdded.includes(one));
    return {
      applied: playlist.entries.join() === expected.join(),
      id,
      notAdded,
      playlist: this.servedPlaylist(playlist),
    };
  }

  private remove(id: string, { etag }: Input): unknown {
    if (!this.playlists.has(id) && this.deleted.has(id))
      return { applied: true, deleted: true };
    this.deleted.set(id, this.writable(id, etag));
    this.playlists.delete(id);
    return { applied: true, deleted: true };
  }

  private restore(id: string, { request }: Input): unknown {
    const copy = this.deleted.get(id);
    const done = this.earlier(request, copy);
    if (done !== undefined) return done;
    if (copy === undefined)
      throw notFound(
        "The bridge keeps no copy of this playlist. It keeps one for 30 days after a delete.",
      );
    if (copy.restoredAs !== undefined)
      throw notFound(
        `The bridge already restored this playlist, as ${copy.restoredAs}.`,
      );
    const { name, description, folder, entries } = copy;
    const answer = this.make(request, { name, description, folder, entries });
    copy.restoredAs = String(answer["id"]);
    return answer;
  }

  private changeSong(id: string, input: Input): unknown {
    const { favorite, disliked, rating } = input;
    if (favorite === true && disliked === true)
      throw refused(
        "invalid_request",
        "A song can't be both loved and disliked.",
      );
    if (rating !== undefined && ![0, 20, 40, 60, 80, 100].includes(rating))
      throw refused(
        "invalid_rating",
        "rating must be 0, 20, 40, 60, 80 or 100.",
      );
    const song = this.songs.get(id);
    if (song === undefined) throw notFound("Music has no such song.");
    if (!song.inLibrary)
      throw refused("song_not_in_library", "The song isn't in the library.");
    const held = this.songAnswer(song);
    if (held["etag"] !== input.etag) throw conflict("song", held);
    if (favorite !== undefined) song.favorite = favorite;
    if (disliked !== undefined) song.disliked = disliked;
    // Love and dislike exclude each other in Music.
    if (favorite === true) song.disliked = false;
    if (disliked === true) song.favorite = false;
    if (rating !== undefined) song.rating = rating === 0 ? null : rating;
    return { applied: true, song: this.songAnswer(song) };
  }
}
