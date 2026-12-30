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
import { isJson } from "./json.js";
import { organizations, rowEntries, type RowEntry } from "./lists.js";
import type { Memory } from "./memory.js";

export interface Writing {
  readonly base: string;
  readonly options: GoogleOptions | undefined;
  readonly memory: Memory;
}

const againKey = "again";
const mainKey = "unanswered-main";
const keptKey = "kept";
const mostKept = 1_000;
const settleMs = 2_000;
const settleTries = 4;

// What one run knows of Google, shared by its reader and its writes.
class Seen {
  groups: Map<string, Group> | undefined;
  /** The groups with a row in Marfa that Google doesn't list, once looked for. */
  gone: ReadonlySet<string> | undefined;
  /** What a group made again in this run was before. */
  readonly remade = new Map<string, string>();
  /** The `updateTime` of each contact this run handed to the kit. */
  readonly handed = new Map<string, string>();
  /** The fields of a person that the owner's mapping has a place for, once a read asked. */
  written: ReadonlySet<string> | undefined;

  /**
   * `again` holds the contacts to read whatever the feed says, and `mains` for
   * each row the organization that an edit with no answer yet made Google's
   * main one.
   */
  constructor(
    readonly again: Set<string>,
    readonly mains: Map<string, RowEntry>,
    /** The contacts that a trash left in Google, the last one newest. */
    readonly kept: Set<string>,
  ) {}
}

export const idsIn = (kept: unknown): Set<string> =>
  new Set(Array.isArray(kept) ? (kept as string[]) : []);

function mainsIn(kept: unknown): Map<string, RowEntry> {
  if (!isJson(kept)) return new Map();
  return new Map(
    Object.entries(kept).flatMap(([row, entry]) =>
      rowEntries(organizations, [entry]).map((one) => [row, one] as const),
    ),
  );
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
    seen = new Seen(
      idsIn(context.state.get(againKey)),
      mainsIn(context.state.get(mainKey)),
      idsIn(context.state.get(keptKey)),
    );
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
  item: Pick<Item, "properties"> | undefined,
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
  return `"${letters.slice(0, 60).join("")}${letters.length > 60 ? "\u2026" : ""}" (${item.id})`;
}

/** To the last digit that both give, since Google's go past a millisecond. */
export function sameInstant(a: string, b: string): boolean {
  if (Date.parse(a) !== Date.parse(b)) return false;
  const [one = "", other = ""] = [a, b].map(
    (at) => /\.(\d+)/.exec(at)?.[1]?.replace(/0+$/, "") ?? "",
  );
  return one === other || Math.min(one.length, other.length) <= 3;
}

const readTimeOf = (item: Item): string | undefined =>
  textOf(item, "updated_in_google_at");

/** Whether the row says when Google last changed what it holds, which a mapping can leave out. */
export const hasReadTime = (item: Item): boolean =>
  readTimeOf(item) !== undefined;

/** Whether the row holds the contact as Google does now. */
export function isAsRead(item: Item, { updated }: Contact): boolean {
  const row = readTimeOf(item);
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

  // Noted before the edit is sent, and kept through a failed run, since its
  // answer can be lost; a killed run loses it, which `holdsOthers` covers.
  sendsMain(row: string, entry: RowEntry): void {
    this.seen.mains.set(row, entry);
    this.keepMains();
  }

  unansweredMain(row: string): RowEntry | undefined {
    return this.seen.mains.get(row);
  }

  /** Once the row has the answer, or no longer shows the organization twice. */
  answeredMain(row: string): void {
    if (this.seen.mains.delete(row)) this.keepMains();
  }

  private keepMains(): void {
    this.state.setFromRead(mainKey, Object.fromEntries(this.seen.mains));
  }

  /**
   * Notes whether a trash left the contact in Google. Once its row is purged,
   * nothing says any more which labels Marfa had for it.
   */
  keeps(id: string, isKept: boolean): void {
    const { kept } = this.seen;
    const had = kept.delete(id);
    if (!had && !isKept) return;
    if (isKept) kept.add(id);
    this.state.setFromRead(keptKey, [...kept].slice(-mostKept));
  }

  isKept(id: string): boolean {
    return this.seen.kept.has(id);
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
        (seen.written?.has("updated_in_google_at") === false &&
          seen.handed.get(id) === contact.updated))
    )
      return contact;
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

/** An edit to a row a read archived waits for its restore and raises nothing. */
export function noLongerHeld(item: Item): Declined | Unreachable {
  return item.state !== "active"
    ? new Declined(
        `Google Contacts no longer holds ${named(item)}, so what changed stays in Marfa`,
        { leave: true },
      )
    : new Unreachable(
        `Google Contacts no longer holds ${named(item)}, so the next read archives it`,
      );
}

export const pronounsKey = "google-contacts-pronouns:";

/** Says that the row's pronouns stay in Marfa, and answers what it said. */
export function sayPronounsWait(
  { id }: Item,
  { log }: Pick<WriteContext, "log">,
): string {
  const said = `The pronouns of ${id} are only in Marfa, because Google Contacts keeps pronouns only beside a gender. Set the gender in Marfa, or enter the pronouns in Google Contacts once it has one.`;
  log.condition(`${pronounsKey}${id}`, said);
  return said;
}

export function changedSince(item: Item): Unreachable {
  return new Unreachable(
    `${named(item)} changed in Google Contacts since it was read, so the next run reads it again`,
  );
}
