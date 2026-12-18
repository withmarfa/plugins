import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  answerSignature,
  hash,
  keyBytes,
  requestSignature,
  sorted,
  stubKey,
} from "../../../scripts/proof/apple-bridge-stub.js";

// A stand-in for the Apple bridge that serves and writes Music as the bridge's
// Music routes do. It signs and checks requests by the protocol's test vector key.

export const musicPlugin = "apple-music";

export interface StubFolder {
  id: string;
  name: string;
  parent: string | null;
}

export interface StubPlaylist {
  id: string;
  name: string;
  description: string | null;
  kind: "playlist" | "smart" | "apple_music";
  published: boolean | null;
  folder: string | null;
  entries: string[];
  readOnly: "smart" | "apple_music" | "published" | "unknown" | null;
}

export interface StubAlbum {
  id: string;
  title: string;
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
  album: string | null;
  albumTitle: string | null;
  composer: string | null;
  genre: string | null;
  duration: number | null;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  released: string | null;
  added: string | null;
  lastPlayed: string | null;
  playCount: number | null;
  skipCount: number | null;
  lastSkipped: string | null;
  inLibrary: boolean;
  mediaKind: string | null;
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

const rejected = (code: string, message: string): Refusal =>
  new Refusal(422, { error: code, code, message });

// The reasons the protocol answers with `retry` true.
const retried = new Set([
  "store_busy",
  "write_failed",
  "write_busy",
  "music_starting",
  "music_busy",
  "music_writing",
]);

const persistentId = (): string => randomBytes(8).toString("hex").toUpperCase();

export class MusicStub {
  account = "account-hash-1";
  readonly folders = new Map<string, StubFolder>();
  readonly playlists = new Map<string, StubPlaylist>();
  readonly albums = new Map<string, StubAlbum>();
  readonly songs = new Map<string, StubSong>();
  /** Deleted playlists the bridge keeps a copy of, for a restore. */
  readonly deleted = new Map<string, StubPlaylist>();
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
  /** Songs Music won't add to a playlist, such as one gone from the library. */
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
    this.server = createServer((request, response) => {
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
    title: string,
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

  song(
    title: string,
    album: StubAlbum | null,
    options: Partial<Omit<StubSong, "id" | "album" | "albumTitle">> = {},
  ): StubSong {
    const song: StubSong = {
      id: persistentId(),
      title,
      artist: album?.artist ?? "An Artist",
      albumArtist: album?.artist ?? null,
      album: album?.id ?? null,
      albumTitle: album?.title ?? null,
      composer: null,
      genre: "Pop",
      duration: 201.5,
      trackNumber: 1,
      discNumber: 1,
      year: album?.year ?? 2019,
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
      description: null,
      kind: "playlist",
      published: false,
      folder: null,
      readOnly: null,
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
    const served = {
      ...one,
      favorite: one.inLibrary ? one.favorite : null,
      disliked: one.inLibrary ? one.disliked : null,
      cloudStatus: one.inLibrary ? one.cloudStatus : null,
    };
    // The bridge's etag covers only what a song write changes.
    return {
      ...served,
      etag: hash([served.favorite, served.disliked, served.rating]),
    };
  }

  // A song write's answer holds only what a song change writes.
  private songAnswer(one: StubSong): Json {
    const { id, favorite, disliked, rating, etag } = this.servedSong(one);
    return { id, favorite, disliked, rating, etag };
  }

  private servedPlaylist(one: StubPlaylist): Json {
    const served = {
      ...one,
      entries: one.entries.filter((song) => this.songs.has(song)),
      songCount: one.entries.length,
    };
    return { ...served, etag: hash(served) };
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

  private sections(): [string, Json][] {
    const byId = <T extends { id: string }>(items: Iterable<T>): T[] =>
      [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
    return [
      ...byId(this.folders.values()).map((one): [string, Json] => [
        "folders",
        { ...one },
      ]),
      ...byId(this.playlists.values()).map((one): [string, Json] => [
        "playlists",
        this.servedPlaylist(one),
      ]),
      ...byId(this.albums.values()).map((one): [string, Json] => [
        "albums",
        this.servedAlbum(one),
      ]),
      ...byId(this.songs.values()).map((one): [string, Json] => [
        "songs",
        this.servedSong(one),
      ]),
    ];
  }

  revision(): string {
    return hash([this.account, this.sections()]);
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
      return this.answer(401, { error: "not_approved" }, "");
    let status = 200;
    let answer: unknown;
    try {
      if (plugin !== musicPlugin)
        throw new Refusal(403, { error: "wrong_app" });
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
            reason === "music_library_shrank"
              ? "Music holds far fewer songs than when the bridge last read it, so the bridge serves nothing until it is back. If the songs were removed on purpose, run apple-bridge accept music."
              : `The bridge can't reach Music (${reason}).`,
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
    if (!target.startsWith("/v1/music/artwork/")) return undefined;
    const [, id, offset, length] =
      /^\/v1\/music\/artwork\/([0-9A-F]{16})\?offset=(\d+)&length=(\d+)$/.exec(
        target,
      ) ?? [];
    if (id === undefined)
      throw rejected("invalid_request", "offset and length are required.");
    const art = this.albums.get(id)?.artwork;
    if (art === undefined || art === null || this.missingArtwork.has(id)) {
      this.artworkMisses += 1;
      throw new Refusal(404, { error: "not_found" });
    }
    if (Number(offset) === 0) this.artworkReads += 1;
    return Buffer.from(
      art.subarray(Number(offset), Number(offset) + Number(length)),
    );
  }

  private read(target: string): unknown {
    const [path, query] = target.split("?");
    if (path === "/v1/music/revision") return { revision: this.revision() };
    if (path === "/v1/music/library")
      return this.page(new URLSearchParams(query).get("page"));
    throw new Refusal(404, { error: "not_found" });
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
    if (target === "/v1/music/playlists") return this.create(body);
    const playlist =
      /^\/v1\/music\/playlists\/([0-9A-F]{16})\/(change|delete|restore)$/.exec(
        target,
      );
    if (playlist?.[1] !== undefined) {
      const [, id, action] = playlist;
      if (action === "change") return this.change(id, body);
      if (action === "delete") return this.remove(id, body);
      return this.restore(id, body);
    }
    const song = /^\/v1\/music\/songs\/([0-9A-F]{16})\/change$/.exec(target);
    if (song?.[1] !== undefined) return this.changeSong(song[1], body);
    throw new Refusal(404, { error: "not_found" });
  }

  // `asked` is the request's name, description and songs, or for a restore the copy's.
  private earlier(
    request: unknown,
    asked: () => Pick<StubPlaylist, "name" | "description" | "entries">,
  ): Json | undefined {
    if (typeof request !== "string") return undefined;
    const id = this.made.get(request);
    if (id === undefined) return undefined;
    const playlist = this.playlists.get(id);
    if (playlist === undefined) return { id, made: "deleted", playlist: null };
    const { name, description, entries } = asked();
    const notAdded = entries.filter((one) => !playlist.entries.includes(one));
    return {
      applied:
        playlist.name === name &&
        (description === null || playlist.description === description),
      id,
      made: "earlier",
      notAdded,
      playlist: this.servedPlaylist(playlist),
    };
  }

  private make(
    request: string,
    from: Omit<StubPlaylist, "id">,
  ): { playlist: StubPlaylist; notAdded: string[] } {
    const notAdded = from.entries.filter(
      (one) =>
        this.songs.get(one)?.inLibrary !== true || this.refuseToAdd.has(one),
    );
    const playlist = {
      ...from,
      id: persistentId(),
      entries: from.entries.filter((one) => !notAdded.includes(one)),
    };
    this.playlists.set(playlist.id, playlist);
    this.made.set(request, playlist.id);
    return { playlist, notAdded };
  }

  private create(body: Json): unknown {
    const done = this.earlier(body["request"], () => ({
      name: String(body["name"]),
      description:
        typeof body["description"] === "string" ? body["description"] : null,
      entries: Array.isArray(body["songs"]) ? (body["songs"] as string[]) : [],
    }));
    if (done !== undefined) return done;
    const name = body["name"];
    if (typeof name !== "string" || name === "" || name.includes("\n"))
      throw rejected("invalid_name", "A playlist's name must be one line.");
    const folder = typeof body["folder"] === "string" ? body["folder"] : null;
    if (folder !== null && !this.folders.has(folder))
      throw rejected("folder_not_found", "Music has no such folder.");
    const songs = Array.isArray(body["songs"])
      ? (body["songs"] as string[])
      : [];
    const { playlist, notAdded } = this.make(String(body["request"]), {
      name,
      description:
        typeof body["description"] === "string" ? body["description"] : null,
      kind: "playlist",
      published: false,
      folder,
      entries: songs,
      readOnly: null,
    });
    return {
      applied: true,
      id: playlist.id,
      made: "new",
      notAdded,
      playlist: this.servedPlaylist(playlist),
    };
  }

  private writable(id: string, etag: unknown): StubPlaylist {
    const playlist = this.playlists.get(id);
    if (playlist === undefined)
      throw new Refusal(404, {
        error: "not_found",
        message: "No such playlist.",
      });
    if (playlist.readOnly !== null)
      throw rejected("read_only_playlist", "This playlist is read only.");
    const served = this.servedPlaylist(playlist);
    if (served["etag"] !== etag)
      throw new Refusal(409, {
        error: "conflict",
        message: "The playlist changed since it was read.",
        playlist: served,
      });
    return playlist;
  }

  private change(id: string, body: Json): unknown {
    const playlist = this.writable(id, body["etag"]);
    const list = (key: string): string[] =>
      Array.isArray(body[key]) ? (body[key] as string[]) : [];
    const remove = new Set(list("remove"));
    const add = list("add");
    if (add.some((one) => remove.has(one)))
      throw rejected(
        "invalid_request",
        "A song can't be both added and removed.",
      );
    for (const one of add) {
      const song = this.songs.get(one);
      if (song === undefined)
        throw rejected("song_not_found", "Music has no such song.");
      if (!song.inLibrary)
        throw rejected("song_not_in_library", "The song isn't in the library.");
    }
    const folder = body["folder"];
    if (typeof folder === "string" && !this.folders.has(folder))
      throw rejected("folder_not_found", "Music has no such folder.");
    if (folder === null && playlist.folder !== null)
      throw rejected(
        "cannot_leave_folder",
        "Music can move a playlist into a folder but not out to the top of the library.",
      );
    const kept = playlist.entries.filter((one) => !remove.has(one));
    const present = new Set(kept);
    const result = [...kept, ...add.filter((one) => !present.has(one))];
    const order = body["order"];
    if (Array.isArray(order)) {
      if (present.size !== kept.length)
        throw rejected("duplicate_songs", "The playlist holds a song twice.");
      if (
        order.length !== result.length ||
        new Set(order).size !== order.length ||
        !order.every((one) => result.includes(one as string))
      )
        throw rejected(
          "order_mismatch",
          "order must hold exactly the playlist's songs.",
        );
    }
    const notAdded = add.filter((one) => this.refuseToAdd.has(one));
    if (typeof body["name"] === "string") playlist.name = body["name"];
    if (typeof body["description"] === "string")
      playlist.description = body["description"];
    if (folder !== undefined)
      playlist.folder = typeof folder === "string" ? folder : null;
    const before = playlist.entries;
    playlist.entries = (
      Array.isArray(order) ? (order as string[]) : result
    ).filter((one) => !notAdded.includes(one));
    const undone = this.undone.findIndex((one) =>
      one.test(`/v1/music/playlists/${id}/change`),
    );
    if (undone >= 0) {
      this.undone.splice(undone, 1);
      playlist.entries = before;
      return {
        applied: false,
        id,
        notAdded,
        playlist: this.servedPlaylist(playlist),
      };
    }
    return {
      applied: true,
      id,
      notAdded,
      playlist: this.servedPlaylist(playlist),
    };
  }

  private remove(id: string, body: Json): unknown {
    if (!this.playlists.has(id) && this.deleted.has(id))
      return { applied: true, deleted: true };
    const playlist = this.writable(id, body["etag"]);
    this.playlists.delete(id);
    this.deleted.set(id, playlist);
    return { applied: true, deleted: true };
  }

  private restore(id: string, body: Json): unknown {
    const done = this.earlier(body["request"], () => {
      const made = this.playlists.get(
        this.made.get(String(body["request"])) ?? "",
      );
      return {
        name: made?.name ?? "",
        description: made?.description ?? null,
        entries: [],
      };
    });
    if (done !== undefined) return done;
    const copy = this.deleted.get(id);
    if (copy === undefined)
      throw new Refusal(404, { error: "not_found", message: "No copy kept." });
    this.deleted.delete(id);
    const { playlist, notAdded } = this.make(String(body["request"]), copy);
    return {
      applied: true,
      id: playlist.id,
      made: "new",
      notAdded,
      playlist: this.servedPlaylist(playlist),
    };
  }

  private changeSong(id: string, body: Json): unknown {
    const song = this.songs.get(id);
    if (song === undefined)
      throw new Refusal(404, { error: "not_found", message: "No such song." });
    if (!song.inLibrary)
      throw rejected("song_not_in_library", "The song isn't in the library.");
    if (body["favorite"] === true && body["disliked"] === true)
      throw rejected("invalid_request", "Not both loved and disliked.");
    const rating = body["rating"];
    if (
      rating !== undefined &&
      (typeof rating !== "number" ||
        rating % 20 !== 0 ||
        rating < 0 ||
        rating > 100)
    )
      throw rejected(
        "invalid_rating",
        "rating must be 0 to 100 in steps of 20.",
      );
    if (this.servedSong(song)["etag"] !== body["etag"])
      throw new Refusal(409, {
        error: "conflict",
        message: "The song changed since it was read.",
        song: this.songAnswer(song),
      });
    // Love and dislike exclude each other in Music.
    if (body["favorite"] === true) song.disliked = false;
    if (body["disliked"] === true) song.favorite = false;
    if (typeof body["favorite"] === "boolean") song.favorite = body["favorite"];
    if (typeof body["disliked"] === "boolean") song.disliked = body["disliked"];
    if (typeof rating === "number") song.rating = rating === 0 ? null : rating;
    return { applied: true, song: this.songAnswer(song) };
  }
}
