import {
  BridgeSnapshotExpired,
  BridgeUnavailable,
  connectBridge,
  guardAccounts,
  type Bridge,
} from "@withmarfa/apple-bridge";
import type { SettingValues, State } from "@withmarfa/connector";
import {
  readLibrary,
  type Account,
  type Folder,
  type Library,
  type Note,
} from "./library.js";
import { viewOf, type View } from "./rows.js";
import { name, type Settings } from "./settings.js";

interface SessionContext {
  readonly env: SettingValues<Settings>;
  readonly signal: AbortSignal;
  readonly state: State;
  readonly waitUntil: (retryAt: string) => Promise<void>;
}

// The bridge answers `store_busy` with `retry` while it hashes the files of a
// large library, which the first read of one waits on.
const busyTries = 5;
const busyWaitMs = 20_000;

// One run's view of Notes: the bridge the run reads through, and the library
// as last read, held to the accounts the owner last confirmed, with each
// write's answer taken in, so a later write in the run sends the `etag` the
// bridge gave the one before.
export class Session {
  readonly bridge: Bridge;
  private read: Library | undefined;
  private seen: View | undefined;
  private reading: Promise<Library> | undefined;
  private readonly notes = new Map<string, Note>();
  private readonly folders = new Map<string, Folder>();
  private readonly accounts = new Map<string, Account>();

  constructor(private readonly context: SessionContext) {
    this.bridge = connectBridge({
      plugin: name,
      key: context.env.apple_bridge_key,
      port: context.env.apple_bridge_port,
      signal: context.signal,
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
    for (let attempt = 1; ; attempt += 1) {
      try {
        const library = await readLibrary(this.bridge);
        guardAccounts(
          this.context.state,
          library.accounts,
          this.context.env,
          name,
        );
        this.read = library;
        this.seen = undefined;
        this.notes.clear();
        this.folders.clear();
        this.accounts.clear();
        for (const one of library.notes) this.notes.set(one.id, one);
        for (const one of library.folders) this.folders.set(one.id, one);
        for (const one of library.accounts) this.accounts.set(one.id, one);
        return this.current();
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
    return { ...this.read, notes: [...this.notes.values()] };
  }

  // The folders and accounts an entry names, which a write leaves as they are.
  view(): View {
    this.seen ??= viewOf(this.current());
    return this.seen;
  }

  note(id: string): Note | undefined {
    return this.notes.get(id);
  }

  folder(id: string): Folder | undefined {
    return this.folders.get(id);
  }

  account(id: string | null): Account | undefined {
    return id === null ? undefined : this.accounts.get(id);
  }

  allFolders(): Folder[] {
    return [...this.folders.values()];
  }

  inFolder(id: string): number {
    let count = 0;
    for (const one of this.notes.values()) if (one.folder === id) count += 1;
    return count;
  }

  took(note: Note | null): void {
    if (note === null) return;
    this.notes.set(note.id, note);
  }

  drop(id: string): void {
    this.notes.delete(id);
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
