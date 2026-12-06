import {
  BridgeSnapshotExpired,
  type Bridge,
  type BridgeAccount,
} from "@withmarfa/apple-bridge";

/** A date as the bridge serves and takes it: all-day, floating or timed in a zone. */
export interface Due {
  readonly date: string;
  readonly time: string | null;
  readonly timeZone: string | null;
}

export interface Account extends BridgeAccount {
  readonly name: string | null;
}

export interface Section {
  readonly id: string;
  readonly name: string | null;
}

export interface List {
  readonly id: string;
  readonly account: string | null;
  readonly kind: string;
  readonly name: string | null;
  readonly group: string | null;
  readonly shared: boolean;
  readonly readOnly: boolean | null;
  readonly color: string | null;
  readonly sections: readonly Section[];
  readonly etag: string;
}

export interface RepeatRule {
  readonly frequency: number | null;
  readonly interval: number | null;
  readonly occurrenceCount: number | null;
  readonly endDate: string | null;
  readonly daysOfTheWeek: readonly unknown[] | null;
  readonly daysOfTheMonth: readonly unknown[] | null;
  readonly daysOfTheYear: readonly unknown[] | null;
  readonly weeksOfTheYear: readonly unknown[] | null;
  readonly monthsOfTheYear: readonly unknown[] | null;
  readonly setPositions: readonly unknown[] | null;
}

export interface Repeat {
  readonly decoded: boolean;
  readonly rules: readonly RepeatRule[];
}

export interface Reminder {
  readonly id: string;
  readonly list: string;
  readonly account: string | null;
  readonly title: string | null;
  readonly notes: string | null;
  readonly completed: boolean;
  readonly completionDate: string | null;
  readonly due: Due | null;
  readonly priority: number;
  readonly flagged: boolean;
  readonly url: string | null;
  readonly urlSource: string | null;
  readonly tags: readonly string[];
  readonly parent: string | null;
  readonly section: string | null;
  readonly repeat: Repeat | null;
  readonly creationDate: string | null;
  readonly changedAt: string | null;
  readonly etag: string;
}

export interface Library {
  readonly accounts: readonly Account[];
  readonly lists: readonly List[];
  readonly defaultList: string | null;
  readonly timeZone: string;
  readonly revision: string;
  readonly reminders: readonly Reminder[];
}

/** An answer of the bridge that is not in the protocol's shape. */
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

function number(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Malformed(what);
  return value;
}

function maybeNumber(value: unknown, what: string): number | null {
  if (value === null || value === undefined) return null;
  return number(value, what);
}

function maybeArray(value: unknown, what: string): readonly unknown[] | null {
  if (value === null || value === undefined) return null;
  return array(value, what);
}

export function dueOf(value: unknown, what: string): Due | null {
  if (value === null || value === undefined) return null;
  const due = object(value, what);
  return {
    date: text(due["date"], what),
    time: maybeText(due["time"], what),
    timeZone: maybeText(due["timeZone"], what),
  };
}

export function accountOf(value: unknown): Account {
  const one = object(value, "an account");
  return {
    id: text(one["id"], "an account"),
    active: flag(one["active"], "an account"),
    name: maybeText(one["name"], "an account"),
  };
}

export function listOf(value: unknown): List {
  const one = object(value, "a list");
  return {
    id: text(one["id"], "a list"),
    account: maybeText(one["account"], "a list"),
    kind: text(one["kind"], "a list"),
    name: maybeText(one["name"], "a list"),
    group: maybeText(one["group"], "a list"),
    shared: flag(one["shared"], "a list"),
    readOnly:
      one["readOnly"] === null ? null : flag(one["readOnly"], "a list"),
    color: maybeText(one["color"], "a list"),
    sections: (maybeArray(one["sections"], "a list") ?? []).map((section) => {
      const read = object(section, "a section");
      return {
        id: text(read["id"], "a section"),
        name: maybeText(read["name"], "a section"),
      };
    }),
    etag: text(one["etag"], "a list"),
  };
}

function repeatOf(value: unknown): Repeat | null {
  if (value === null || value === undefined) return null;
  const read = object(value, "a repeat rule");
  return {
    decoded: flag(read["decoded"], "a repeat rule"),
    rules: array(read["rules"], "a repeat rule").map((rule) => {
      const one = object(rule, "a repeat rule");
      return {
        frequency: maybeNumber(one["frequency"], "a repeat rule"),
        interval: maybeNumber(one["interval"], "a repeat rule"),
        occurrenceCount: maybeNumber(one["occurrenceCount"], "a repeat rule"),
        endDate: maybeText(one["endDate"], "a repeat rule"),
        daysOfTheWeek: maybeArray(one["daysOfTheWeek"], "a repeat rule"),
        daysOfTheMonth: maybeArray(one["daysOfTheMonth"], "a repeat rule"),
        daysOfTheYear: maybeArray(one["daysOfTheYear"], "a repeat rule"),
        weeksOfTheYear: maybeArray(one["weeksOfTheYear"], "a repeat rule"),
        monthsOfTheYear: maybeArray(one["monthsOfTheYear"], "a repeat rule"),
        setPositions: maybeArray(one["setPositions"], "a repeat rule"),
      };
    }),
  };
}

export function reminderOf(value: unknown): Reminder {
  const one = object(value, "a reminder");
  const what = "a reminder";
  return {
    id: text(one["id"], what),
    list: text(one["list"], what),
    account: maybeText(one["account"], what),
    title: maybeText(one["title"], what),
    notes: maybeText(one["notes"], what),
    completed: flag(one["completed"], what),
    completionDate: maybeText(one["completionDate"], what),
    due: dueOf(one["due"], what),
    priority: number(one["priority"], what),
    flagged: flag(one["flagged"], what),
    url: maybeText(one["url"], what),
    urlSource: maybeText(one["urlSource"], what),
    tags: array(one["tags"], what).map((tag) => text(tag, what)),
    parent: maybeText(one["parent"], what),
    section: maybeText(one["section"], what),
    repeat: repeatOf(one["repeat"]),
    creationDate: maybeText(one["creationDate"], what),
    changedAt: maybeText(one["changedAt"], what),
    etag: text(one["etag"], what),
  };
}

const libraryRoute = "/v1/reminders/library";
// A snapshot lasts 120 seconds at the bridge; a library that outlasts it three
// times in a row fails the run rather than read for ever.
const tries = 3;

/** Every page of one snapshot of the library, or a thrown bridge error. */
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

async function pages(bridge: Bridge): Promise<Library> {
  const first = object(await bridge.get(libraryRoute), "the library");
  const reminders: Reminder[] = [];
  const revision = text(first["revision"], "the library");
  let page = first;
  for (;;) {
    if (text(page["revision"], "a page of the library") !== revision)
      throw new Malformed("pages of two libraries");
    for (const one of array(page["reminders"], "the library"))
      reminders.push(reminderOf(one));
    const next = maybeText(page["next"], "the library");
    if (next === null) break;
    // The client refuses a target holding `%`, so a page value is sent only
    // as characters a query takes unescaped.
    if (!/^[A-Za-z0-9._~-]{1,512}$/.test(next))
      throw new Malformed("a page value");
    page = object(
      await bridge.get(`${libraryRoute}?page=${next}`),
      "a page of the library",
    );
  }
  return {
    accounts: array(first["accounts"], "the library").map(accountOf),
    lists: array(first["lists"], "the library").map(listOf),
    defaultList: maybeText(first["defaultList"], "the library"),
    timeZone: text(first["timeZone"], "the library"),
    revision,
    reminders,
  };
}

export async function readRevision(bridge: Bridge): Promise<string> {
  return text(
    object(await bridge.get("/v1/reminders/revision"), "the revision")[
      "revision"
    ],
    "the revision",
  );
}
