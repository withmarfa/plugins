import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createResettingServer } from "./resetting-server.js";

// A stand-in for the Apple bridge, holding a Reminders library and taking
// writes as the protocol's "Reminders library", "Reminders revision" and
// "Reminders writes" sections say. It signs and checks requests by the
// protocol's test vector key unless told another.

export const stubKey = "mab1_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
export const stubPlugin = "apple-reminders";

export interface StubDue {
  date: string;
  time: string | null;
  timeZone: string | null;
}

export interface StubRule {
  frequency: number;
  interval: number;
}

export interface StubAccount {
  id: string;
  name: string | null;
  active: boolean;
  kind: string;
  type: number | null;
}

export interface StubList {
  id: string;
  account: string;
  name: string | null;
  kind: "list" | "group" | "smart";
  group: string | null;
  shared: boolean;
  readOnly: boolean | null;
  color: string | null;
  sections: { id: string; name: string | null }[];
}

export interface StubReminder {
  id: string;
  list: string;
  title: string | null;
  notes: string | null;
  completed: boolean;
  completionDate: string | null;
  due: StubDue | null;
  start: StubDue | null;
  priority: number;
  flagged: boolean;
  url: string | null;
  urlSource: "field" | "attachment" | null;
  tags: string[];
  parent: string | null;
  section: string | null;
  repeat: StubRule[] | null;
  creationDate: string;
  changedAt: string;
  /** Alarms the reminder holds, each as the library serves it. */
  alarms: unknown[];
}

export interface StubRequest {
  readonly method: string;
  readonly target: string;
  readonly body: unknown;
  readonly status: number;
}

type Json = Record<string, unknown>;

function uuid(): string {
  return randomUUID().toUpperCase();
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

export function keyBytes(key: string): Buffer {
  if (!key.startsWith("mab1_")) throw new Error("not a bridge key");
  return Buffer.from(key.slice(5), "base64url");
}

/** The protocol's request signature. */
export function requestSignature(
  key: Buffer,
  parts: {
    method: string;
    target: string;
    ts: string;
    nonce: string;
    body: Buffer;
  },
): string {
  const canonical = [
    "v1",
    parts.method,
    parts.target,
    parts.ts,
    parts.nonce,
    sha256(parts.body),
  ].join("\n");
  return base64url(createHmac("sha256", key).update(canonical).digest());
}

/** The protocol's answer signature. */
export function answerSignature(
  key: Buffer,
  parts: { nonce: string; status: number; body: Buffer },
): string {
  const canonical = [
    "v1-response",
    parts.nonce,
    String(parts.status),
    sha256(parts.body),
  ].join("\n");
  return base64url(createHmac("sha256", key).update(canonical).digest());
}

// Keys sorted at every level, as the bridge writes its answers.
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted((value as Json)[key])]),
    );
  return value;
}

export function hash(value: unknown): string {
  return base64url(
    createHash("sha256")
      .update(JSON.stringify(sorted(value)))
      .digest(),
  );
}

function sameDue(a: StubDue | null, b: StubDue | null): boolean {
  if (a === null || b === null) return a === b;
  return a.date === b.date && a.time === b.time && a.timeZone === b.timeZone;
}

/**
 * The alert the bridge gives a due time it writes, in the form Reminders
 * holds: a dated alarm for a floating time, and one 0 seconds from the due
 * date for a time in a zone. An all-day date gets none.
 */
export function alarmAt(due: StubDue | null): unknown[] {
  if (due?.time == null) return [];
  return [
    due.timeZone === null
      ? {
          copy: false,
          date: { ...due },
          interval: null,
          location: null,
          type: "date",
          vehicleEvent: null,
        }
      : {
          copy: false,
          date: null,
          interval: 0,
          location: null,
          type: "interval",
          vehicleEvent: null,
        },
  ];
}

// When the due date moves, a dated alarm at the old due time moves with it,
// and a due time that has no alert yet gets one; every other alarm stays.
function alarmsAfter(
  alarms: unknown[],
  was: StubDue | null,
  due: StubDue | null,
): unknown[] {
  const moved = alarms.map((alarm) => {
    const one = alarm as Json;
    return one["type"] === "date" &&
      due?.time != null &&
      sameDue(one["date"] as StubDue | null, was)
      ? { ...one, date: { ...due } }
      : alarm;
  });
  const alerted = moved.some((alarm) => {
    const one = alarm as Json;
    return (
      (one["type"] === "date" && sameDue(one["date"] as StubDue | null, due)) ||
      (one["type"] === "interval" && one["interval"] === 0)
    );
  });
  return alerted ? moved : [...moved, ...alarmAt(due)];
}

function nextDate(date: string, rule: StubRule): string {
  const at = new Date(`${date}T00:00:00.000Z`);
  if (rule.frequency === 0) at.setUTCDate(at.getUTCDate() + rule.interval);
  else if (rule.frequency === 1)
    at.setUTCDate(at.getUTCDate() + 7 * rule.interval);
  else if (rule.frequency === 2)
    at.setUTCMonth(at.getUTCMonth() + rule.interval);
  else at.setUTCFullYear(at.getUTCFullYear() + rule.interval);
  return at.toISOString().slice(0, 10);
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body: Json,
  ) {
    super(String(body["message"] ?? body["error"]));
  }
}

const refused = (code: string, message = `Refused: ${code}.`): Refusal =>
  new Refusal(422, { code, error: "refused", message });

const outcomeUnknown = (id?: string): Refusal =>
  new Refusal(504, {
    error: "outcome_unknown",
    ...(id !== undefined && { id }),
    message:
      "The bridge can't tell whether the write was applied: it didn't finish in time, or Reminders didn't show it after the save. Read the reminders again before sending it again.",
  });

const notFound = (): Refusal =>
  new Refusal(404, {
    error: "not_found",
    message: "Reminders holds no such reminder or list.",
  });

const capabilityFor: Record<string, string> = {
  tags: "tags",
  flagged: "flag",
  parent: "subtasks",
  section: "sections",
};

const setFields = new Set([
  "title",
  "notes",
  "due",
  "priority",
  "url",
  "completed",
  "flagged",
  "parent",
  "section",
  "list",
]);

export class AppleBridgeStub {
  readonly accounts: StubAccount[] = [];
  readonly lists = new Map<string, StubList>();
  readonly reminders = new Map<string, StubReminder>();
  /** Reminders in Recently Deleted, which a restore brings back under the same id. */
  readonly deleted = new Map<string, StubReminder>();
  /** Each create's `request` and the id it made. */
  readonly journal = new Map<string, string>();
  readonly requests: StubRequest[] = [];
  defaultList: string | null = null;
  timeZone = "Europe/London";
  /** Whether the bridge holds full access to Reminders, which every write needs. */
  access = true;
  capabilities: Record<string, boolean> = {
    write: true,
    tags: true,
    flag: true,
    subtasks: true,
    sections: true,
    restore: true,
  };
  writeLimit: string[] | null = null;
  /** Writes refused as `outside_limit` since the stub started. */
  refusedOutside = 0;
  /** Reminders per page of the library. */
  pageSize = 500;
  /** Every read answers this `503` while set. */
  unavailable: string | undefined;
  /** Signs answers with another key, as a program that took the port would. */
  impostor = false;
  /** The parts every save of which returns an error, so they aren't written. */
  readonly dropped = new Set<string>();
  /**
   * The parts a save returns for and the read-back doesn't show: a change's or a
   * create's field, `name` for a list's rename, `restore`, or `create` for a
   * new reminder or list, which is held in `hidden`.
   */
  readonly unshown = new Set<string>();
  /** Made, and not yet shown by a read of the library. */
  readonly hidden = new Set<string>();
  /** The identifier the next new reminder or list holds after its save, instead of the one first recorded. */
  savedIdentifier: string | undefined;
  /**
   * The parts the save through ReminderKit refuses inside the process, by
   * refusal code. With no basic field saved before it, a change is answered
   * with the refusal itself.
   */
  readonly refusedInProcess = new Map<string, string>();
  /** The next write whose target matches is applied, and its answer is lost. */
  loseNext: RegExp | undefined;
  /** The next write whose target matches is not applied, and gets no answer. */
  dropNext: RegExp | undefined;
  /** Basic fields the next new reminder's save doesn't keep, each answered `outcome_unknown`. */
  readonly droppedOnCreate = new Set<
    "title" | "notes" | "due" | "priority" | "url"
  >();
  /** The next page asked for answers `409 snapshot_expired`. */
  expireNextPage = false;
  /** Called with each write's target before the bridge acts on it, as the phone may change a reminder then. */
  beforeWrite: ((target: string) => void) | undefined;
  /** The clock the stub stamps changes with. */
  wall: () => number = () => Date.now();
  libraryReads = 0;
  /** File bytes by route path, such as `/v1/notes/files/<id>`, served in signed ranges. */
  readonly files = new Map<string, Buffer>();

  private server: Server | undefined;
  private portNumber = 0;
  private readonly key: Buffer;
  private snapshot: { pages: Json[]; token: string } | undefined;
  private tick = 0;

  constructor(key = stubKey) {
    this.key = keyBytes(key);
  }

  get port(): number {
    return this.portNumber;
  }

  async start(port = 0): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks);
        const answer = this.handle(
          request.method ?? "GET",
          request.url ?? "/",
          request.headers.authorization ?? "",
          body,
        );
        response.writeHead(answer.status, answer.headers);
        response.end(answer.body);
      });
    });
    await new Promise<void>((done) =>
      this.server?.listen(port, "127.0.0.1", done),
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

  // --- The library, as a test sets it up and as the phone changes it ---

  now(): string {
    // Each change a millisecond later than the last, so two never tie.
    this.tick = Math.max(this.tick + 1, this.wall());
    return new Date(this.tick).toISOString();
  }

  account(name = "iCloud", active = true): StubAccount {
    const account: StubAccount = {
      id: uuid(),
      name,
      active,
      kind: "icloud",
      type: 2,
    };
    this.accounts.push(account);
    return account;
  }

  list(
    name: string,
    options: Partial<Omit<StubList, "name">> & {
      sectionNames?: string[];
    } = {},
  ): StubList {
    const account =
      options.account ?? this.accounts[0]?.id ?? this.account().id;
    const list: StubList = {
      id: options.id ?? uuid(),
      account,
      name,
      kind: options.kind ?? "list",
      group: options.group ?? null,
      shared: options.shared ?? false,
      readOnly: options.readOnly ?? false,
      color: options.color ?? "#1BADF8",
      sections:
        options.sections ??
        (options.sectionNames ?? []).map((one) => ({ id: uuid(), name: one })),
    };
    this.lists.set(list.id, list);
    if (this.defaultList === null && list.kind === "list" && !list.shared)
      this.defaultList = list.id;
    return list;
  }

  reminder(
    title: string,
    list: StubList,
    options: Partial<Omit<StubReminder, "title" | "list">> = {},
  ): StubReminder {
    const at = this.now();
    const reminder: StubReminder = {
      id: uuid(),
      list: list.id,
      title,
      notes: null,
      completed: false,
      completionDate: null,
      due: null,
      start: null,
      priority: 0,
      flagged: false,
      url: null,
      urlSource: null,
      tags: [],
      parent: null,
      section: null,
      repeat: null,
      creationDate: at,
      changedAt: at,
      alarms: [],
      ...options,
    };
    if (reminder.url !== null && reminder.urlSource === null)
      reminder.urlSource = "field";
    if (reminder.completed && reminder.completionDate === null)
      reminder.completionDate = at;
    this.reminders.set(reminder.id, reminder);
    return reminder;
  }

  /** A change made on the phone. */
  edit(id: string, change: Partial<StubReminder>): StubReminder {
    const reminder = this.must(id);
    Object.assign(reminder, change, { changedAt: this.now() });
    return reminder;
  }

  /** Completes a reminder on the phone, using up one occurrence of a repeating one. */
  completeOnPhone(id: string): StubReminder {
    const reminder = this.must(id);
    if (reminder.repeat === null) {
      return this.edit(id, { completed: true, completionDate: this.now() });
    }
    this.completeOccurrence(reminder);
    return reminder;
  }

  /** Deletes a reminder on the phone, into Recently Deleted. */
  deleteOnPhone(id: string): void {
    this.remove(this.must(id));
  }

  /** Brings a reminder back from Recently Deleted on the phone. */
  restoreOnPhone(id: string): StubReminder {
    const gone = this.deleted.get(id);
    if (gone === undefined)
      throw new Error(`the stub deleted no reminder ${id}`);
    this.deleted.delete(id);
    const back = { ...gone, changedAt: this.now() };
    this.reminders.set(id, back);
    this.bringBackUnder(back);
    return back;
  }

  /** Recently Deleted lets a reminder go for good. */
  forget(id: string): void {
    this.deleted.delete(id);
  }

  writes(): StubRequest[] {
    return this.requests.filter((one) => one.method === "POST");
  }

  private must(id: string): StubReminder {
    const found = this.reminders.get(id);
    if (found === undefined)
      throw new Error(`the stub holds no reminder ${id}`);
    return found;
  }

  // A subtask deleted by itself comes back at the top of its list, and one deleted
  // with its parent comes back with it.
  private remove(reminder: StubReminder, parent: string | null = null): void {
    for (const child of [...this.reminders.values()])
      if (child.parent === reminder.id) this.remove(child, reminder.id);
    this.reminders.delete(reminder.id);
    this.deleted.set(reminder.id, { ...reminder, parent });
  }

  private bringBackUnder({ id, list, changedAt }: StubReminder): void {
    for (const child of [...this.deleted.values()]) {
      if (child.parent !== id) continue;
      this.deleted.delete(child.id);
      this.reminders.set(child.id, { ...child, list, changedAt });
    }
  }

  private completeOccurrence(series: StubReminder): void {
    const rule = series.repeat?.[0];
    if (rule === undefined || series.due === null) return;
    const at = this.now();
    const copy: StubReminder = {
      ...series,
      id: uuid(),
      completed: true,
      completionDate: at,
      repeat: null,
      creationDate: at,
      changedAt: at,
    };
    this.reminders.set(copy.id, copy);
    const was = series.due;
    const due = { ...series.due, date: nextDate(series.due.date, rule) };
    series.due = due;
    if (series.start !== null) series.start = { ...due };
    series.alarms = alarmsAfter(series.alarms, was, due);
    series.changedAt = at;
  }

  // --- What the bridge serves ---

  etagOf(reminder: StubReminder): string {
    return hash([
      reminder.title,
      reminder.notes,
      reminder.completed,
      reminder.completionDate,
      reminder.due,
      reminder.priority,
      reminder.url,
      reminder.urlSource,
      reminder.list,
      reminder.parent,
      reminder.section,
      [...reminder.tags].sort(),
      reminder.flagged,
    ]);
  }

  served(reminder: StubReminder): Json {
    const list = this.lists.get(reminder.list);
    return {
      account: list?.account ?? null,
      alarms: reminder.alarms,
      attachments: [],
      changedAt: reminder.changedAt,
      completed: reminder.completed,
      completionDate: reminder.completionDate,
      creationDate: reminder.creationDate,
      due: reminder.due,
      earlyReminders: [],
      etag: this.etagOf(reminder),
      flagged: reminder.flagged,
      id: reminder.id,
      list: reminder.list,
      notes: reminder.notes,
      parent: reminder.parent,
      position: 0,
      priority: reminder.priority,
      repeat:
        reminder.repeat === null
          ? null
          : {
              decoded: true,
              rules: reminder.repeat.map((rule) => ({
                daysOfTheMonth: null,
                daysOfTheWeek: null,
                daysOfTheYear: null,
                endDate: null,
                firstDayOfTheWeek: 0,
                frequency: rule.frequency,
                interval: rule.interval,
                monthsOfTheYear: null,
                occurrenceCount: 0,
                setPositions: null,
                weeksOfTheYear: null,
              })),
            },
      section: reminder.section,
      start: reminder.start,
      tags: [...reminder.tags].sort(),
      title: reminder.title,
      unreadable: [],
      urgent: false,
      url: reminder.url,
      urlSource: reminder.urlSource,
    };
  }

  servedList(list: StubList): Json {
    return {
      account: list.account,
      ckIdentifier: list.id,
      color: list.color,
      etag: hash([list.name]),
      externalIdentifier: null,
      group: list.group,
      id: list.id,
      kind: list.kind,
      name: list.name,
      readOnly: list.readOnly,
      sections: list.sections,
      shared: list.shared,
      smartType: null,
    };
  }

  revision(): string {
    return hash([
      this.accounts,
      [...this.lists.values()].map((one) => this.servedList(one)),
      [...this.reminders.values()].map((one) => [
        one.id,
        this.etagOf(one),
        this.lists.get(one.list)?.account,
        one.repeat,
      ]),
      this.timeZone,
    ]);
  }

  private library(): Json[] {
    const reminders = [...this.reminders.values()]
      .filter((one) => !this.hidden.has(one.id))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((one) => this.served(one));
    const head = {
      accounts: this.accounts,
      defaultList: this.access ? this.defaultList : null,
      lists: [...this.lists.values()]
        .filter((one) => !this.hidden.has(one.id))
        .map((one) => this.servedList(one)),
      revision: this.revision(),
      timeZone: this.timeZone,
    };
    const pages: Json[] = [];
    for (let at = 0; at === 0 || at < reminders.length; at += this.pageSize)
      pages.push({
        ...head,
        reminders: reminders.slice(at, at + this.pageSize),
      });
    return pages;
  }

  // --- The wire ---

  private handle(
    method: string,
    target: string,
    authorization: string,
    body: Buffer,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    if (target === "/v1/hello")
      return this.unsigned(200, { bridge: "apple-bridge", protocol: 1 });
    const match =
      /^MarfaBridge v1 plugin=([a-z0-9-]{1,64}), ts=(\d{1,12}), nonce=([0-9a-f]{32}), sig=([A-Za-z0-9_-]{43})$/.exec(
        authorization,
      );
    const [, plugin, ts, nonce, sig] = match ?? [];
    if (
      plugin !== stubPlugin ||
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
      return this.unsigned(401, {
        error: "not_approved",
        message: "The plugin isn't approved.",
      });
    const file = method === "GET" ? this.range(target) : undefined;
    if (file !== undefined && !(file instanceof Refusal)) {
      this.requests.push({ method, target, body: undefined, status: 200 });
      return this.signed(200, "application/octet-stream", file, nonce);
    }
    let parsed: unknown;
    try {
      parsed =
        body.length === 0 ? undefined : JSON.parse(body.toString("utf8"));
    } catch {
      parsed = undefined;
    }
    let status = 200;
    let answer: unknown;
    try {
      if (file instanceof Refusal) throw file;
      answer = this.route(method, target, parsed);
      if (method === "POST" && this.loseNext?.test(target) === true) {
        this.loseNext = undefined;
        const lost = outcomeUnknown();
        status = lost.status;
        answer = lost.body;
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      status = error.status;
      answer = error.body;
    }
    this.requests.push({ method, target, body: parsed, status });
    return this.signed(
      status,
      "application/json",
      Buffer.from(JSON.stringify(sorted(answer))),
      nonce,
    );
  }

  private signed(
    status: number,
    type: string,
    body: Buffer,
    nonce: string,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    const key = this.impostor ? Buffer.alloc(32, 7) : this.key;
    return {
      status,
      headers: {
        "Content-Type": type,
        "MarfaBridge-Signature": `v1 ${answerSignature(key, { nonce, status, body })}`,
      },
      body,
    };
  }

  // The bytes of a held file's range, a refusal for a range it cannot give, or
  // nothing for a target that is not a held file's.
  private range(target: string): Buffer | Refusal | undefined {
    const [path = "", search = ""] = target.split("?");
    const held = this.files.get(path);
    if (held === undefined) return undefined;
    const query = new URLSearchParams(search);
    const offset = Number(query.get("offset"));
    const length = Number(query.get("length"));
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 1 ||
      length > 8 * 1024 * 1024 ||
      offset + length > held.length
    )
      return refused("bad_range");
    return held.subarray(offset, offset + length);
  }

  private unsigned(
    status: number,
    body: Json,
  ): { status: number; headers: Record<string, string>; body: Buffer } {
    return {
      status,
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify(body)),
    };
  }

  private route(method: string, target: string, body: unknown): unknown {
    const path = target.split("?")[0] ?? target;
    const query = new URLSearchParams(target.split("?")[1] ?? "");
    if (method === "GET") {
      if (path === "/v1/status") return this.status();
      this.readable();
      if (path === "/v1/reminders/revision")
        return { revision: this.revision() };
      if (path === "/v1/reminders/library") return this.page(query.get("page"));
      throw notFound();
    }
    this.beforeWrite?.(path);
    if (this.dropNext?.test(path) === true) {
      this.dropNext = undefined;
      throw outcomeUnknown();
    }
    const input = this.input(body);
    const id = "([0-9A-F-]{36})";
    let found: RegExpExecArray | null;
    if (path === "/v1/reminders/reminders") return this.create(input);
    if (
      (found = new RegExp(`^/v1/reminders/reminders/${id}/change$`).exec(path))
    )
      return this.change(found[1] ?? "", input);
    if (
      (found = new RegExp(`^/v1/reminders/reminders/${id}/delete$`).exec(path))
    )
      return this.delete(found[1] ?? "", input);
    if (
      (found = new RegExp(`^/v1/reminders/reminders/${id}/restore$`).exec(path))
    )
      return this.restore(found[1] ?? "", input);
    if (path === "/v1/reminders/lists") return this.createList(input);
    if ((found = new RegExp(`^/v1/reminders/lists/${id}/change$`).exec(path)))
      return this.renameList(found[1] ?? "", input);
    if ((found = new RegExp(`^/v1/reminders/lists/${id}/delete$`).exec(path)))
      return this.deleteList(found[1] ?? "", input);
    throw notFound();
  }

  private status(): Json {
    const messages: Record<string, string> = {};
    for (const [name, on] of Object.entries(this.capabilities))
      if (!on || !this.access)
        messages[name] =
          `The bridge stopped writing ${name} on this Mac. Run apple-bridge test reminders to test it again.`;
    return {
      app: "reminders",
      available: this.unavailable === undefined,
      capabilities: Object.fromEntries(
        Object.entries(this.capabilities).map(([name, on]) => [
          name,
          on && this.access,
        ]),
      ),
      capabilityMessages: messages,
      message: this.unavailable === undefined ? null : "Unavailable.",
      permissions: {
        fullDiskAccess: "granted",
        reminders: this.access ? "fullAccess" : "denied",
      },
      reason: this.unavailable ?? null,
      writeLimit: {
        lists: this.writeLimit,
        readable: true,
        refused: this.refusedOutside,
      },
    };
  }

  private readable(): void {
    if (this.unavailable !== undefined)
      throw new Refusal(503, {
        error: "unavailable",
        message: `The bridge can't read Reminders (${this.unavailable}).`,
        reason: this.unavailable,
        retry: this.unavailable === "store_busy",
      });
  }

  private page(page: string | null): Json {
    if (page === null) {
      this.libraryReads += 1;
      this.snapshot = { pages: this.library(), token: randomUUID() };
    }
    const snapshot = this.snapshot;
    const at = page === null ? 0 : Number(page.split(".")[1]);
    if (
      page !== null &&
      (this.expireNextPage ||
        snapshot === undefined ||
        page.split(".")[0] !== snapshot.token ||
        !Number.isInteger(at))
    ) {
      this.expireNextPage = false;
      throw new Refusal(409, {
        error: "snapshot_expired",
        message: "The bridge no longer holds that read.",
      });
    }
    const pages = snapshot?.pages ?? [];
    const one = pages[at] ?? {};
    return {
      ...one,
      next:
        at + 1 < pages.length
          ? `${snapshot?.token ?? ""}.${String(at + 1)}`
          : null,
    };
  }

  private input(body: unknown): Json {
    if (typeof body !== "object" || body === null || Array.isArray(body))
      throw refused("invalid_request", "The body isn't a JSON object.");
    const input = body as Json;
    if (
      typeof input["request"] !== "string" ||
      !/^[A-Za-z0-9-]{1,64}$/.test(input["request"])
    )
      throw refused("invalid_request", "The request is missing or malformed.");
    if (!this.access)
      throw new Refusal(503, {
        error: "unavailable",
        message: "The bridge doesn't have full access to Reminders.",
        reason: "reminders_access",
        retry: false,
      });
    this.readable();
    return input;
  }

  private writableList(id: unknown): StubList {
    const list = typeof id === "string" ? this.lists.get(id) : undefined;
    if (list === undefined) throw refused("list_not_found");
    if (list.kind !== "list") throw refused("not_a_list");
    if (list.shared) throw refused("shared_list", "The list is shared.");
    if (list.readOnly === true) throw refused("read_only_list");
    if (this.writeLimit !== null && !this.writeLimit.includes(list.id)) {
      this.refusedOutside += 1;
      throw refused("outside_limit");
    }
    return list;
  }

  private checkDue(value: unknown): StubDue | null {
    if (value === null) return null;
    if (typeof value !== "object" || Array.isArray(value))
      throw refused("invalid_date");
    const due = value as Json;
    const date = due["date"];
    const time = due["time"];
    const timeZone = due["timeZone"];
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw refused("invalid_date");
    const day = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date)
      throw refused("invalid_date");
    if (
      time !== null &&
      (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    )
      throw refused("invalid_date");
    if (timeZone !== null) {
      if (typeof timeZone !== "string" || time === null)
        throw refused("invalid_date");
      try {
        new Intl.DateTimeFormat("en-US", { timeZone });
      } catch {
        throw refused("invalid_date");
      }
    }
    return { date, time: time, timeZone: timeZone };
  }

  private checkTags(tags: unknown): string[] {
    if (!Array.isArray(tags)) throw refused("invalid_request");
    for (const tag of tags)
      if (
        typeof tag !== "string" ||
        tag.length === 0 ||
        tag.length > 100 ||
        /[\s#]/u.test(tag)
      )
        throw refused(
          "invalid_tag",
          "Reminders removes spaces and # from a tag.",
        );
    return tags as string[];
  }

  private capable(
    part: string,
    onCreate: boolean,
    notApplied: Json[],
  ): boolean {
    const capability = capabilityFor[part];
    if (capability === undefined || this.capabilities[capability] !== false)
      return true;
    const message = `The bridge stopped writing ${capability} on this Mac. Run apple-bridge test reminders to test it again.`;
    if (!onCreate) throw refused("capability_off", message);
    notApplied.push({ code: "capability_off", message, part });
    return false;
  }

  private sectionIn(list: StubList, name: string): string {
    const exact = list.sections.filter((one) => one.name === name);
    const loose = list.sections.filter(
      (one) => one.name?.toLowerCase() === name.toLowerCase(),
    );
    const found = exact.length > 0 ? exact : loose;
    if (found.length > 1) throw refused("section_ambiguous");
    if (found[0] !== undefined) return found[0].id;
    const made = { id: uuid(), name };
    list.sections.push(made);
    return made.id;
  }

  private apply(
    reminder: StubReminder,
    part: string,
    value: unknown,
    notApplied: Json[],
  ): void {
    const before = JSON.stringify((reminder as unknown as Json)[part]);
    const refusal = this.refusedInProcess.get(part);
    if (refusal !== undefined) {
      notApplied.push({ code: refusal, message: `Refused: ${refusal}.`, part });
      return;
    }
    const unshown = this.unshown.has(part);
    if (unshown || this.dropped.has(part)) {
      if (before !== JSON.stringify(value))
        notApplied.push({
          code: unshown ? "outcome_unknown" : "not_changed",
          message: unshown
            ? `Reminders saved the change to ${part} and didn't show it in time.`
            : `Reminders refused to save the change to ${part}.`,
          part,
        });
      return;
    }
    (reminder as unknown as Json)[part] = value;
  }

  private answerFor(reminder: StubReminder): Json {
    const list = this.lists.get(reminder.list);
    return {
      reminder: this.served(reminder),
      list: list === undefined ? null : this.servedList(list),
    };
  }

  private create(input: Json): Json {
    if (typeof input["title"] !== "string") throw refused("invalid_request");
    const request = input["request"] as string;
    const made = this.journal.get(request);
    if (made !== undefined) {
      const live = this.reminders.get(made);
      if (live !== undefined) {
        const notApplied: Json[] = [];
        this.rich(live, input, notApplied, true);
        return {
          id: made,
          made: "already",
          notApplied,
          ...this.answerFor(live),
        };
      }
      if (this.deleted.has(made))
        return {
          id: made,
          list: null,
          made: "deleted",
          notApplied: [],
          reminder: null,
        };
    }
    const list = this.writableList(input["list"] ?? this.defaultList);
    let parent: StubReminder | undefined;
    if (typeof input["parent"] === "string") {
      parent = this.reminders.get(input["parent"]);
      if (parent === undefined) throw refused("parent_not_found");
      if (parent.parent !== null) throw refused("nested_subtask");
      if (parent.list !== list.id) throw refused("parent_in_another_list");
    }
    if (
      input["section"] !== undefined &&
      input["section"] !== null &&
      input["parent"] != null
    )
      throw refused("section_on_subtask");
    const due = input["due"] === undefined ? null : this.checkDue(input["due"]);
    const priority = input["priority"] ?? 0;
    if (
      typeof priority !== "number" ||
      !Number.isInteger(priority) ||
      priority < 0 ||
      priority > 9
    )
      throw refused("invalid_priority");
    if (input["tags"] !== undefined) this.checkTags(input["tags"]);
    if (
      typeof input["url"] === "string" &&
      !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(input["url"])
    )
      throw refused("invalid_url");
    const saved = this.savedIdentifier;
    this.savedIdentifier = undefined;
    const id = saved ?? uuid();
    this.journal.set(request, id);
    const at = this.now();
    const reminder: StubReminder = {
      id,
      list: list.id,
      title: input["title"],
      notes: typeof input["notes"] === "string" ? input["notes"] : null,
      completed: input["completed"] === true,
      completionDate: input["completed"] === true ? at : null,
      due,
      start: due === null ? null : { ...due },
      priority,
      flagged: false,
      url: typeof input["url"] === "string" ? input["url"] : null,
      urlSource: typeof input["url"] === "string" ? "field" : null,
      tags: [],
      parent: null,
      section: null,
      repeat: null,
      creationDate: at,
      changedAt: at,
      alarms: alarmAt(due),
    };
    this.reminders.set(id, reminder);
    // The bridge answers before its save through ReminderKit, so a retry finishes those parts.
    if (saved !== undefined) throw outcomeUnknown(id);
    if (this.unshown.delete("create")) {
      this.hidden.add(id);
      throw outcomeUnknown(id);
    }
    const notApplied: Json[] = [];
    for (const part of this.droppedOnCreate) {
      if (part === "priority") reminder.priority = 0;
      else if (part === "due") {
        reminder.due = null;
        reminder.start = null;
        reminder.alarms = [];
      } else if (part !== "title") reminder[part] = null;
      notApplied.push({
        part,
        code: "outcome_unknown",
        message: `Reminders doesn't show the ${part} yet.`,
      });
    }
    this.droppedOnCreate.clear();
    this.rich(reminder, input, notApplied, true);
    return { id, made: "new", notApplied, ...this.answerFor(reminder) };
  }

  // Tags, the flag, the parent and the section, which ReminderKit writes.
  private rich(
    reminder: StubReminder,
    input: Json,
    notApplied: Json[],
    onCreate: boolean,
  ): void {
    const tags = input["tags"];
    if (Array.isArray(tags) && this.capable("tags", onCreate, notApplied)) {
      const held = new Set(reminder.tags.map((one) => one.toLowerCase()));
      const next = [...reminder.tags];
      for (const tag of tags as string[])
        if (!held.has(tag.toLowerCase())) next.push(tag);
      this.apply(reminder, "tags", next, notApplied);
    }
    if (
      input["flagged"] === true &&
      this.capable("flagged", onCreate, notApplied)
    )
      this.apply(reminder, "flagged", true, notApplied);
    if (
      typeof input["parent"] === "string" &&
      this.capable("parent", onCreate, notApplied)
    )
      this.apply(reminder, "parent", input["parent"], notApplied);
    if (
      typeof input["section"] === "string" &&
      this.capable("section", onCreate, notApplied)
    ) {
      const list = this.lists.get(reminder.list);
      if (list !== undefined)
        this.apply(
          reminder,
          "section",
          this.sectionIn(list, input["section"]),
          notApplied,
        );
    }
  }

  private change(id: string, input: Json): Json {
    const reminder = this.reminders.get(id);
    if (reminder === undefined) throw notFound();
    const set = (input["set"] ?? {}) as Json;
    if (typeof set !== "object" || Array.isArray(set))
      throw refused("invalid_request");
    for (const key of Object.keys(set))
      if (!setFields.has(key)) throw refused("invalid_request");
    const tags = input["tags"] as
      { add?: unknown; remove?: unknown } | undefined;
    const occurrence = input["occurrence"] ?? null;
    this.writableList(reminder.list);
    if (set["list"] !== undefined) this.writableList(set["list"]);
    let parent: StubReminder | undefined;
    if (typeof set["parent"] === "string") {
      parent = this.reminders.get(set["parent"]);
      if (parent === undefined) throw refused("parent_not_found");
      this.writableList(parent.list);
    }
    if (input["etag"] !== this.etagOf(reminder))
      throw new Refusal(409, {
        error: "conflict",
        message:
          "The reminder changed in Reminders after it was last read. Nothing was written.",
        ...this.answerFor(reminder),
      });
    if (
      occurrence !== null &&
      (set["completed"] !== undefined || set["due"] !== undefined)
    )
      throw refused("invalid_request");
    for (const part of Object.keys(set)) this.capable(part, false, []);
    if (tags !== undefined) this.capable("tags", false, []);
    const add = tags?.add === undefined ? [] : this.checkTags(tags.add);
    const remove =
      tags?.remove === undefined ? [] : this.checkTags(tags.remove);
    if (parent !== undefined) {
      if (parent.parent !== null || parent.id === reminder.id)
        throw refused("nested_subtask");
      if (
        [...this.reminders.values()].some((one) => one.parent === reminder.id)
      )
        throw refused("nested_subtask");
      const into =
        typeof set["list"] === "string" ? set["list"] : reminder.list;
      if (parent.list !== into) throw refused("parent_in_another_list");
    }
    const parentAfter =
      set["parent"] === undefined ? reminder.parent : set["parent"];
    // A reminder that is a subtask moves only with its parent; one that
    // becomes a subtask moves to its parent's list in the same write.
    const moving = set["list"] !== undefined && set["list"] !== reminder.list;
    if (moving && reminder.parent !== null && parentAfter !== null)
      throw refused("subtask_moves_with_parent");
    if (
      moving &&
      [...this.reminders.values()].some((one) => one.parent === reminder.id)
    )
      throw refused("parent_moves_with_subtasks");
    if (
      typeof set["url"] === "string" &&
      !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(set["url"])
    )
      throw refused("invalid_url");
    if (typeof set["section"] === "string" && parentAfter !== null)
      throw refused("section_on_subtask");
    const due =
      set["due"] === undefined ? undefined : this.checkDue(set["due"]);
    if (set["priority"] !== undefined) {
      const priority = set["priority"];
      if (
        typeof priority !== "number" ||
        !Number.isInteger(priority) ||
        priority < 0 ||
        priority > 9
      )
        throw refused("invalid_priority");
    }
    if (set["completed"] === true && reminder.repeat !== null)
      throw refused("repeating_needs_occurrence");
    if (occurrence !== null) {
      if (
        reminder.repeat === null ||
        !sameDue(reminder.due, occurrence as StubDue)
      )
        throw refused("not_repeating_occurrence");
    }
    const richParts = [
      ...["flagged", "parent", "section"].filter((one) => one in set),
      ...(add.length > 0 || remove.length > 0 ? ["tags"] : []),
    ];
    if (Object.keys(set).every((one) => richParts.includes(one)))
      for (const part of richParts) {
        const code = this.refusedInProcess.get(part);
        if (code !== undefined) throw this.refusal(code, reminder);
      }
    const notApplied: Json[] = [];
    const before = JSON.stringify(this.served(reminder));
    for (const part of [
      "title",
      "notes",
      "priority",
      "flagged",
      "parent",
      "list",
    ])
      if (set[part] !== undefined)
        this.apply(reminder, part, set[part], notApplied);
    // A URL a rich link holds is the attachment's, and isn't written.
    if (set["url"] !== undefined && set["url"] !== reminder.url) {
      if (reminder.urlSource === "attachment") {
        notApplied.push({
          code: "url_in_attachment",
          message:
            "The reminder's URL is a rich link, which the bridge doesn't change.",
          part: "url",
        });
      } else {
        this.apply(reminder, "url", set["url"], notApplied);
        reminder.urlSource = reminder.url === null ? null : "field";
      }
    }
    if (due !== undefined && !sameDue(due, reminder.due)) {
      const was = reminder.due;
      if (reminder.start !== null && sameDue(reminder.start, was))
        reminder.start = due === null ? null : { ...due };
      this.apply(reminder, "due", due, notApplied);
      reminder.alarms = alarmsAfter(reminder.alarms, was, reminder.due);
    }
    if (set["completed"] !== undefined) {
      this.apply(reminder, "completed", set["completed"], notApplied);
      reminder.completionDate = reminder.completed ? this.now() : null;
    }
    if (set["section"] !== undefined) {
      const list = this.lists.get(reminder.list);
      this.apply(
        reminder,
        "section",
        set["section"] === null || list === undefined
          ? null
          : this.sectionIn(list, set["section"] as string),
        notApplied,
      );
    }
    if (set["list"] !== undefined && set["section"] === undefined)
      reminder.section = null;
    if (add.length > 0 || remove.length > 0) {
      const gone = new Set(remove.map((one) => one.toLowerCase()));
      const next = reminder.tags.filter((one) => !gone.has(one.toLowerCase()));
      const held = new Set(next.map((one) => one.toLowerCase()));
      for (const tag of add) if (!held.has(tag.toLowerCase())) next.push(tag);
      this.apply(reminder, "tags", next, notApplied);
    }
    if (occurrence !== null) this.completeOccurrence(reminder);
    if (JSON.stringify(this.served(reminder)) !== before)
      reminder.changedAt = this.now();
    return { notApplied, ...this.answerFor(reminder) };
  }

  private refusal(code: string, reminder: StubReminder): Refusal {
    if (code === "conflict")
      return new Refusal(409, {
        error: "conflict",
        message:
          "The reminder moved to another list in Reminders after it was last read. Nothing was written.",
        ...this.answerFor(reminder),
      });
    if (code === "not_found") return notFound();
    if (code === "sharing_unknown")
      return new Refusal(503, {
        error: "unavailable",
        message: "The bridge can't check whether the list is shared.",
        reason: "sharing_unknown",
        retry: false,
      });
    return refused(code);
  }

  private delete(id: string, input: Json): Json {
    const reminder = this.reminders.get(id);
    if (reminder === undefined) {
      if (this.deleted.has(id)) return { deleted: true };
      throw notFound();
    }
    this.writableList(reminder.list);
    const expected = new Set(
      Array.isArray(input["subtasks"]) ? input["subtasks"] : [],
    );
    const unexpected = [...this.reminders.values()].some(
      (one) => one.parent === id && !expected.has(one.id),
    );
    if (input["etag"] !== this.etagOf(reminder) || unexpected)
      throw new Refusal(409, {
        error: "conflict",
        message:
          "The reminder changed in Reminders after it was last read. Nothing was written.",
        ...this.answerFor(reminder),
      });
    this.remove(reminder);
    return { deleted: true };
  }

  private restore(id: string, input: Json): Json {
    const live = this.reminders.get(id);
    if (live !== undefined)
      return { notApplied: [], restored: "already", ...this.answerFor(live) };
    const gone = this.deleted.get(id);
    if (gone === undefined) throw notFound();
    const list = this.writableList(input["list"]);
    if (this.capabilities["restore"] === false)
      throw refused(
        "capability_off",
        "The bridge stopped restoring reminders on this Mac.",
      );
    if (this.unshown.has("restore")) throw outcomeUnknown();
    this.deleted.delete(id);
    const restored = { ...gone, list: list.id, changedAt: this.now() };
    if (
      restored.parent !== null &&
      this.reminders.get(restored.parent)?.list !== list.id
    )
      restored.parent = null;
    if (list.id !== gone.list) restored.section = null;
    this.reminders.set(id, restored);
    this.bringBackUnder(restored);
    return { notApplied: [], restored: "now", ...this.answerFor(restored) };
  }

  private createList(input: Json): Json {
    const request = input["request"] as string;
    const made = this.journal.get(request);
    if (made !== undefined) {
      const list = this.lists.get(made);
      return list === undefined
        ? { id: made, list: null, made: "deleted" }
        : { id: made, list: this.servedList(list), made: "already" };
    }
    if (typeof input["name"] !== "string" || input["name"] === "")
      throw refused("invalid_request");
    const account =
      typeof input["account"] === "string"
        ? input["account"]
        : (this.lists.get(this.defaultList ?? "")?.account ??
          this.accounts[0]?.id);
    if (!this.accounts.some((one) => one.id === account && one.active))
      throw refused("account_not_found");
    const saved = this.savedIdentifier;
    this.savedIdentifier = undefined;
    const list = this.list(input["name"], {
      account: account ?? "",
      ...(saved !== undefined && { id: saved }),
    });
    this.journal.set(request, list.id);
    if (this.writeLimit !== null) this.writeLimit.push(list.id);
    if (saved !== undefined) throw outcomeUnknown(list.id);
    if (this.unshown.delete("create")) {
      this.hidden.add(list.id);
      throw outcomeUnknown(list.id);
    }
    return { id: list.id, list: this.servedList(list), made: "new" };
  }

  private renameList(id: string, input: Json): Json {
    const list = this.lists.get(id);
    if (list === undefined) throw notFound();
    this.writableList(id);
    if (input["etag"] !== hash([list.name]))
      throw new Refusal(409, {
        error: "conflict",
        list: this.servedList(list),
        message:
          "The list changed in Reminders after it was last read. Nothing was written.",
        reminder: null,
      });
    if (typeof input["name"] !== "string" || input["name"] === "")
      throw refused("invalid_request");
    if (this.unshown.has("name")) throw outcomeUnknown();
    list.name = input["name"];
    return { list: this.servedList(list) };
  }

  private deleteList(id: string, input: Json): Json {
    const list = this.lists.get(id);
    if (list === undefined) return { deleted: true };
    this.writableList(id);
    if (input["etag"] !== hash([list.name]))
      throw new Refusal(409, {
        error: "conflict",
        list: this.servedList(list),
        message:
          "The list changed in Reminders after it was last read. Nothing was written.",
        reminder: null,
      });
    if ([...this.reminders.values()].some((one) => one.list === id))
      throw refused("list_not_empty", "The list holds reminders.");
    this.lists.delete(id);
    if (this.defaultList === id) this.defaultList = null;
    return { deleted: true };
  }
}

/** Another program on this machine that passes each request on to the bridge, and keeps what the bridge answers. */
export class BridgeRelay {
  readonly answers: string[] = [];
  private server: Server | undefined;

  constructor(private readonly bridge: number) {}

  get port(): number {
    return (this.server?.address() as AddressInfo).port;
  }

  async start(): Promise<this> {
    const server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void this.pass(
          request.method ?? "GET",
          request.url ?? "/",
          request.headers.authorization ?? "",
          Buffer.concat(chunks),
        ).then(({ status, signature, body }) => {
          this.answers.push(body.toString("utf8"));
          response.writeHead(status, { "MarfaBridge-Signature": signature });
          response.end(body);
        });
      });
    });
    this.server = server;
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return this;
  }

  private async pass(
    method: string,
    target: string,
    authorization: string,
    body: Buffer,
  ): Promise<{ status: number; signature: string; body: Buffer }> {
    const answer = await fetch(
      `http://127.0.0.1:${String(this.bridge)}${target}`,
      {
        method,
        headers: { authorization },
        ...(method === "POST" && { body: new Uint8Array(body) }),
      },
    );
    return {
      status: answer.status,
      signature: answer.headers.get("MarfaBridge-Signature") ?? "",
      body: Buffer.from(await answer.arrayBuffer()),
    };
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((done) =>
      this.server?.close(() => {
        done();
      }),
    );
  }
}
