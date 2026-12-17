import {
  BridgeSnapshotExpired,
  BridgeUnavailable,
  connectBridge,
  guardAccounts,
  type Bridge,
} from "@withmarfa/apple-bridge";
import type { SettingValues, State, Unreachable } from "@withmarfa/connector";
import {
  readLibrary,
  type Album,
  type Answer,
  type Folder,
  type Library,
  type Playlist,
  type Song,
} from "./library.js";
import { placesOf, type Places } from "./rows.js";
import { name, type Settings } from "./settings.js";

// What the connector keeps between runs in its process. `main` builds the
// definition again at every run start, so this lives outside it.
export interface Memory {
  revision: string | undefined;
  // Each album's entry as last written, and the artwork its thumbnail shows.
  albums: Map<string, AlbumMemo> | undefined;
  // Matches the state's only while every write of the run that set it landed.
  albumsToken: string | undefined;
}

export interface AlbumMemo {
  readonly digest: string;
  readonly thumbnail: string | null;
}

export const newMemory = (): Memory => ({
  revision: undefined,
  albums: undefined,
  albumsToken: undefined,
});

interface SessionContext {
  readonly env: SettingValues<Settings>;
  readonly signal: AbortSignal;
  readonly state: State;
  readonly waitUntil: (retryAt: string) => Promise<void>;
}

// A write of 972 songs' order takes Music about 16 seconds, and the bridge
// allows a write 60.
const writeTimeoutMs = 75_000;
// The bridge answers `music_starting` with `retry` while Music opens.
const busyTries = 3;
const busyWaitMs = 10_000;

// One run's view of Music: the library as last read, with each write's answer
// taken in, so a later write in the run sends the `etag` the one before left.
export class Session {
  readonly bridge: Bridge;
  private read: Library | undefined;
  private reading: Promise<Library> | undefined;
  private readonly songs = new Map<string, Song>();
  private readonly playlists = new Map<string, Playlist>();
  // Each playlist's songs at the place Marfa holds them: as the read wrote
  // them, then as each change this run carried placed them.
  private readonly marfaPlaces = new Map<string, Map<string, number>>();
  // Each playlist's hold on removals, once this run worked it out: `null` where none holds.
  readonly removals = new Map<string, Unreachable | null>();

  constructor(private readonly context: SessionContext) {
    this.bridge = connectBridge({
      plugin: name,
      key: context.env.apple_bridge_key,
      port: context.env.apple_bridge_port,
      signal: context.signal,
      timeoutMs: writeTimeoutMs,
    });
  }

  library(): Promise<Library> {
    if (this.read !== undefined) return Promise.resolve(this.current());
    this.reading ??= this.reread().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  async reread(): Promise<Library> {
    const library = await this.readWhole();
    guardAccounts(
      this.context.state,
      [{ id: library.account, active: true }],
      this.context.env,
      name,
    );
    this.read = library;
    this.songs.clear();
    this.playlists.clear();
    this.marfaPlaces.clear();
    for (const one of library.songs) this.songs.set(one.id, one);
    for (const one of library.playlists) this.playlists.set(one.id, one);
    return this.current();
  }

  private async readWhole(): Promise<Library> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await readLibrary(this.bridge);
      } catch (error) {
        // `readLibrary` has already read again for an expired snapshot.
        if (
          error instanceof BridgeSnapshotExpired ||
          !(error instanceof BridgeUnavailable) ||
          !error.retry ||
          attempt >= busyTries
        )
          throw error;
        await this.context.waitUntil(
          new Date(Date.now() + busyWaitMs).toISOString(),
        );
      }
    }
  }

  private current(): Library {
    if (this.read === undefined) throw new Error("the library is not read");
    return {
      ...this.read,
      playlists: [...this.playlists.values()],
      songs: [...this.songs.values()],
    };
  }

  song(id: string): Song | undefined {
    return this.songs.get(id);
  }

  playlist(id: string): Playlist | undefined {
    return this.playlists.get(id);
  }

  folder(id: string): Folder | undefined {
    return this.read?.folders.find((one) => one.id === id);
  }

  albums(): ReadonlySet<string> {
    return new Set((this.read?.albums ?? []).map((one: Album) => one.id));
  }

  places(): Places {
    return placesOf([...this.playlists.values()]);
  }

  // Where Marfa holds `song` in `playlist`, as far as this run knows.
  marfaPlace(playlist: string, song: string): number | undefined {
    const kept = this.marfaPlaces.get(playlist)?.get(song);
    if (kept !== undefined) return kept;
    const entries = this.read?.playlists.find(
      (one) => one.id === playlist,
    )?.entries;
    const at = entries?.indexOf(song) ?? -1;
    return at < 0 ? undefined : at + 1;
  }

  placed(playlist: string, song: string, position: number): void {
    const kept = this.marfaPlaces.get(playlist) ?? new Map<string, number>();
    kept.set(song, position);
    this.marfaPlaces.set(playlist, kept);
  }

  took(answer: Pick<Answer, "song" | "playlist">): void {
    const { song } = answer;
    const known = song === null ? undefined : this.songs.get(song.id);
    if (song !== null && known !== undefined)
      this.songs.set(song.id, { ...known, ...song });
    if (answer.playlist !== null)
      this.playlists.set(answer.playlist.id, answer.playlist);
  }

  dropPlaylist(id: string): void {
    this.playlists.delete(id);
  }
}

// The reader's context and the one preflight and the outbound callbacks share
// hold the same state object for a run, so a run reads the library once
// before its first carry and keeps it for every carry after.
const sessions = new WeakMap<State, Session>();

export function sessionFor(context: SessionContext): Session {
  const found = sessions.get(context.state);
  if (found !== undefined) return found;
  const session = new Session(context);
  sessions.set(context.state, session);
  return session;
}
