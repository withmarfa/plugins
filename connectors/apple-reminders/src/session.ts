import {
  connectBridge,
  guardAccounts,
  type Bridge,
} from "@withmarfa/apple-bridge";
import type { SettingValues, State } from "@withmarfa/connector";
import {
  readLibrary,
  type Library,
  type List,
  type Reminder,
} from "./library.js";
import { takeUp, type Memory } from "./memory.js";
import { name, type Settings } from "./settings.js";

interface SessionContext {
  readonly env: SettingValues<Settings>;
  readonly signal: AbortSignal;
  readonly state: State;
}

// One run's view of Reminders: the library as last read, with each write's
// answer taken in, so a later write in the run sends the `etag` the bridge
// gave the one before.
export class Session {
  readonly bridge: Bridge;
  private read: Library | undefined;
  private reading: Promise<Library> | undefined;
  private readonly reminders = new Map<string, Reminder>();
  private readonly lists = new Map<string, List>();
  private readonly made = new Set<string>();

  constructor(
    private readonly context: SessionContext,
    readonly memory: Memory,
  ) {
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
    const library = await readLibrary(this.bridge);
    guardAccounts(this.context.state, library.accounts, this.context.env, name);
    this.read = library;
    this.reminders.clear();
    this.lists.clear();
    for (const one of library.reminders) this.reminders.set(one.id, one);
    for (const one of library.lists) this.lists.set(one.id, one);
    return this.current();
  }

  private current(): Library {
    if (this.read === undefined) throw new Error("the library is not read");
    return {
      ...this.read,
      lists: [...this.lists.values()],
      reminders: [...this.reminders.values()],
    };
  }

  reminder(id: string): Reminder | undefined {
    return this.reminders.get(id);
  }

  list(id: string): List | undefined {
    return this.lists.get(id);
  }

  took(answer: { reminder?: Reminder | null; list?: List | null }): void {
    if (answer.reminder !== undefined && answer.reminder !== null)
      this.reminders.set(answer.reminder.id, answer.reminder);
    if (answer.list !== undefined && answer.list !== null)
      this.lists.set(answer.list.id, answer.list);
  }

  // A reminder or list a create's `504` named: this run read the library before it.
  named(id: string): void {
    this.made.add(id);
  }

  awaits(id: string): boolean {
    return this.made.has(id) && !this.reminders.has(id) && !this.lists.has(id);
  }

  dropReminder(id: string): void {
    this.reminders.delete(id);
  }

  dropList(id: string): void {
    this.lists.delete(id);
  }

  subtasksOf(id: string): string[] {
    return [...this.reminders.values()]
      .filter((one) => one.parent === id)
      .map((one) => one.id);
  }

  inList(id: string): Reminder[] {
    return [...this.reminders.values()].filter((one) => one.list === id);
  }
}

// The reader's context and the one preflight and the outbound callbacks share
// hold the same state object for a run, so a run reads the library once
// before its first carry and keeps it for every carry after.
const sessions = new WeakMap<State, Session>();

export function sessionFor(context: SessionContext, memory: Memory): Session {
  const found = sessions.get(context.state);
  if (found !== undefined) return found;
  takeUp(memory, context.state);
  const session = new Session(context, memory);
  sessions.set(context.state, session);
  return session;
}
