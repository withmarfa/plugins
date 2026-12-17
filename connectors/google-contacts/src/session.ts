import {
  Declined,
  Unreachable,
  type Connector,
  type Item,
  type State,
} from "@withmarfa/connector";
import {
  connectGoogle,
  type GoogleContext,
  type GoogleOptions,
} from "@withmarfa/google";
import { isGone, PeopleApi, type Contact, type Group } from "./api.js";
import {
  contactsScope,
  groupType,
  name,
  needs,
  type Settings,
} from "./config.js";
import type { Memory } from "./memory.js";

export interface Writing {
  readonly base: string;
  readonly options: GoogleOptions | undefined;
  readonly memory: Memory;
}

const againKey = "again";
const settleMs = 2_000;
const settleTries = 4;

// What one run knows of Google, shared by its reader and its writes.
class Seen {
  groups: Map<string, Group> | undefined;
  /** The groups with a row in Marfa that Google says are gone, once looked for. */
  gone: ReadonlySet<string> | undefined;
  /** What a group made again in this run was before. */
  readonly remade = new Map<string, string>();
  /** The `updateTime` of each contact this run handed to the kit. */
  readonly handed = new Map<string, string>();
  /** The contacts this run's trashes and purges name. */
  readonly deleting = new Set<string>();
  /** The owner's mapping has no place for `updated_in_google_at`. */
  undated = false;

  /** `again` holds the contacts to read whatever the feed says. */
  constructor(readonly again: Set<string>) {}
}

const runs = new WeakMap<State, Seen>();

export type WriteContext = Parameters<
  NonNullable<Connector<Settings>["onChange"]>
>[1];

export async function sessionFor(
  context: GoogleContext & { readonly state: State },
  { base, memory, options }: Writing,
): Promise<Session> {
  const google = connectGoogle(context, needs, options);
  const access = await google.ready();
  if (!access.has(contactsScope))
    throw new Unreachable(
      `The Google grant lacks ${contactsScope}, so nothing is read from or changed in Google Contacts until you sign in again with \`marfa plugins sign-in ${name}\``,
      { scope: "google-contacts:scope" },
    );
  let seen = runs.get(context.state);
  if (seen === undefined) {
    const again = context.state.get(againKey);
    seen = new Seen(new Set(Array.isArray(again) ? (again as string[]) : []));
    runs.set(context.state, seen);
  }
  return new Session(
    new PeopleApi(google, base, memory.pace),
    access.account,
    context.state,
    context.signal,
    seen,
    memory,
    options?.now ?? Date.now,
  );
}

export function textOf(
  item: Item | undefined,
  key: string,
): string | undefined {
  const value = item?.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function linkOf(item: Item): string | undefined {
  return textOf(item, item.type === groupType ? "group_id" : "contact_id");
}

/** A row's name for a condition, cut where it is long. */
export function named(item: Item): string {
  const full = textOf(item, item.type === groupType ? "title" : "name");
  const letters = Array.from(full ?? item.id);
  return `"${letters.slice(0, 60).join("")}${letters.length > 60 ? "\u2026" : ""}"`;
}

/** To the last digit that both give, since Google's go past a millisecond. */
export function sameInstant(a: string, b: string): boolean {
  if (Date.parse(a) !== Date.parse(b)) return false;
  const [one = "", other = ""] = [a, b].map(
    (at) => /\.(\d+)/.exec(at)?.[1]?.replace(/0+$/, "") ?? "",
  );
  return one === other || Math.min(one.length, other.length) <= 3;
}

/** Whether the row holds the contact as Google does now. */
export function isAsRead(item: Item, { updated }: Contact): boolean {
  const row = textOf(item, "updated_in_google_at");
  return row !== undefined && sameInstant(row, updated);
}

export class Session {
  constructor(
    readonly api: PeopleApi,
    readonly account: string,
    private readonly state: State,
    private readonly signal: AbortSignal,
    readonly seen: Seen,
    readonly memory: Memory,
    readonly now: () => number,
  ) {}

  async relist(): Promise<Map<string, Group>> {
    this.seen.groups = new Map(
      (await this.api.groups()).map((one) => [one.id, one]),
    );
    return this.seen.groups;
  }

  async groups(): Promise<Map<string, Group>> {
    return this.seen.groups ?? this.relist();
  }

  /** The next run reads these contacts, whatever the feed says. */
  askAgain(...ids: readonly string[]): void {
    for (const id of ids) this.seen.again.add(id);
    this.state.setFromRead(againKey, [...this.seen.again]);
  }

  /** Kept where a row doesn't land, so a contact asked for again is until it does. */
  askedAgain(): void {
    this.state.set(againKey, []);
  }

  wrote(contact: Contact): Contact {
    this.memory.wrote(contact);
    return contact;
  }

  /**
   * The contact to change. One changed in Google since Marfa read it waits for
   * the next run to read it, so a change on both sides is settled by the kit
   * and not written over. That a run handed it over is proof only where the row
   * can't say, since Marfa may have refused the row.
   */
  async toChange(item: Item, id: string): Promise<Contact> {
    const { memory, seen } = this;
    const contact = await this.api.contact(id);
    if (
      contact !== undefined &&
      (isAsRead(item, contact) ||
        memory.wroteAt(id) === contact.updated ||
        (seen.undated && seen.handed.get(id) === contact.updated))
    )
      return contact;
    this.askAgain(id);
    throw contact === undefined ? noLongerHeld(item) : changedSince(item);
  }

  /** Whether Google has none, asked twice, since one answer can be out of date. */
  async isGone(ask: () => Promise<unknown>): Promise<boolean> {
    if ((await ask()) !== undefined) return false;
    await this.wait();
    return (await ask()) === undefined;
  }

  /**
   * For a write that names a group Google lists. For a second or so after the
   * group is made, Google can answer that there is none (People API, live check
   * 2026-12-17).
   */
  async settling<T>(work: () => Promise<T>): Promise<T> {
    for (let left = settleTries; ; left -= 1) {
      try {
        return await work();
      } catch (error) {
        if (!isGone(error)) throw error;
        if (left === 1)
          throw new Unreachable(
            "Google doesn't know one of the labels yet, so the next run tries again",
          );
        await this.wait();
      }
    }
  }

  private wait(): Promise<void> {
    return this.memory.sleep(settleMs, this.signal);
  }
}

/** An edit to a row a read archived waits, raising nothing, for its restore. */
export function noLongerHeld(item: Item): Declined | Unreachable {
  return item.state === "archived"
    ? new Declined(
        `Google Contacts no longer holds ${named(item)}, so what changed stays in Marfa`,
        { leave: true },
      )
    : new Unreachable(
        `Google Contacts no longer holds ${named(item)}, so the next read archives it`,
      );
}

export function changedSince(item: Item): Unreachable {
  return new Unreachable(
    `${named(item)} changed in Google Contacts since it was read, so the next run reads it again`,
  );
}
