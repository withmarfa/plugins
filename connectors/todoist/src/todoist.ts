import { recurrenceRules } from "./recurrence.js";
import { createHash } from "node:crypto";
import { SettingsRefused, type Entry } from "@withmarfa/connector";
import {
  guardedFetch,
  providerAddress,
  SandboxRefused,
  type ProviderAddress,
} from "@withmarfa/connector/fetch";
import { dayOf, instantOf as atClock } from "@withmarfa/connector/zones";

// The Sync API sends every item whole, a delta included, so a field an item leaves out is one the task does not have, and is cleared.
export interface TodoistItem {
  id: string;
  content: string;
  description?: string;
  project_id?: string | null;
  section_id?: string | null;
  parent_id?: string | null;
  labels?: string[] | null;
  priority?: number;
  due?: {
    date?: string | null;
    string?: string | null;
    lang?: string | null;
    is_recurring?: boolean;
    timezone?: string | null;
  } | null;
  deadline?: { date?: string | null } | null;
  duration?: { amount?: number; unit?: string } | null;
  child_order?: number;
  checked?: boolean;
  completed_at?: string | null;
  is_deleted?: boolean;
  added_at?: string;
  updated_at?: string;
}

export interface TodoistProject {
  id: string;
  name?: string;
  inbox_project?: boolean;
  is_archived?: boolean;
  is_deleted?: boolean;
}

export interface SyncAnswer {
  sync_token: string;
  // Todoist may answer a delta with every active task, deletions left out.
  full_sync?: boolean;
  items: TodoistItem[];
  projects?: TodoistProject[];
  user?: {
    id?: unknown;
    tz_info?: { timezone?: unknown };
    lang?: unknown;
    features?: { dateist_lang?: unknown } | null;
  };
}

export const firstSync = "*";
export const syncResources = ["items", "projects", "user"] as const;
export const defaultBase = "https://api.todoist.com";
const requestTimeoutMs = 60_000;
const longestWaitMs = 60_000;
const rateLimitWaits = 5;
const serverErrorRetries = 3;
const commandResends = 5;
/** Well inside Todoist's 1000 requests in 15 minutes. */
export const asksPerRun = 200;

export class Unanswered extends Error {
  override name = "Unanswered";
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitOf(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const seconds = typeof value === "number" ? value : Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

export function endpoint(value: string): ProviderAddress {
  return providerAddress(value, "todoist_api_url", defaultBase);
}

async function request(
  base: string,
  token: string,
  path: string,
  init: {
    method: "GET" | "POST";
    body?: URLSearchParams;
    forbiddenIsAnswer?: boolean;
  },
  signal: AbortSignal,
): Promise<Response> {
  const address = endpoint(base);
  let serverErrors = 0;
  let waits = 0;
  for (;;) {
    let response: Response;
    try {
      response = await guardedFetch(new URL(path, address.url), {
        ...address.reach,
        method: init.method,
        ...(init.body !== undefined && { body: init.body }),
        headers: { Authorization: `Bearer ${token}` },
        signal,
        timeoutMs: requestTimeoutMs,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof SandboxRefused) {
        throw new Unanswered(`Todoist was not asked: ${error.message}`);
      }
      throw new Unanswered(
        `Todoist did not answer: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (
      response.status === 401 ||
      (response.status === 403 && init.forbiddenIsAnswer !== true)
    ) {
      throw new SettingsRefused(
        `Todoist refused todoist_api_token (HTTP ${String(response.status)}). Copy the token from Todoist again, and save it with \`marfa plugins secret todoist todoist_api_token\``,
      );
    }
    if (response.status === 429) {
      let wait = waitOf(response.headers.get("Retry-After"));
      if (wait === undefined) {
        try {
          const body = (await response.json()) as CommandError;
          wait = waitOf(body.error_extra?.retry_after);
        } catch {
          wait = undefined;
        }
      }
      if (wait === undefined || wait > longestWaitMs) {
        throw new Unanswered(
          `Todoist asked for a wait of ${wait === undefined ? "unknown length" : `${String(wait / 1000)}s`}, longer than a run holds`,
        );
      }
      if (waits === rateLimitWaits) {
        throw new Unanswered(
          `Todoist asked for a wait ${String(rateLimitWaits + 1)} times in a row`,
        );
      }
      waits += 1;
      await pause(wait, signal);
      continue;
    }
    if (response.status >= 500) {
      if (serverErrors === serverErrorRetries) {
        throw new Unanswered(
          `Todoist answered ${String(response.status)} to a request tried ${String(serverErrorRetries + 1)} times`,
        );
      }
      serverErrors += 1;
      await pause(1000 * 2 ** (serverErrors - 1), signal);
      continue;
    }
    return response;
  }
}

export async function sync(
  base: string,
  token: string,
  syncToken: string,
  signal: AbortSignal,
): Promise<SyncAnswer> {
  const response = await request(
    base,
    token,
    "/api/v1/sync",
    {
      method: "POST",
      body: new URLSearchParams({
        sync_token: syncToken,
        resource_types: JSON.stringify(syncResources),
      }),
    },
    signal,
  );
  if (!response.ok) {
    throw new Error(`Todoist's Sync API answered ${String(response.status)}`);
  }
  return (await response.json()) as SyncAnswer;
}

export async function projects(
  base: string,
  token: string,
  signal: AbortSignal,
): Promise<TodoistProject[] | undefined> {
  const response = await request(
    base,
    token,
    "/api/v1/sync",
    {
      method: "POST",
      body: new URLSearchParams({
        sync_token: firstSync,
        resource_types: JSON.stringify(["projects"]),
      }),
    },
    signal,
  );
  if (!response.ok) {
    throw new Error(`Todoist's Sync API answered ${String(response.status)}`);
  }
  return ((await response.json()) as SyncAnswer).projects;
}

export function inUse(
  list: readonly TodoistProject[] | undefined,
): Set<string> | undefined {
  if (list?.some((p) => p.inbox_project === true) !== true) {
    return undefined;
  }
  return new Set(list.filter((p) => !isGone(p)).map((p) => p.id));
}

export function isGone(project: TodoistProject): boolean {
  return project.is_archived === true || project.is_deleted === true;
}

export type ProjectAnswer = TodoistProject | "unknown" | "forbidden";

export async function getProject(
  base: string,
  token: string,
  id: string,
  signal: AbortSignal,
): Promise<ProjectAnswer> {
  const response = await request(
    base,
    token,
    `/api/v1/projects/${encodeURIComponent(id)}`,
    { method: "GET", forbiddenIsAnswer: true },
    signal,
  );
  if (response.status === 404) return "unknown";
  if (response.status === 403) return "forbidden";
  if (!response.ok) {
    throw new Error(
      `Todoist answered ${String(response.status)} for project ${id}`,
    );
  }
  return (await response.json()) as TodoistProject;
}

export async function user(
  base: string,
  token: string,
  signal: AbortSignal,
): Promise<SyncAnswer["user"]> {
  const response = await request(
    base,
    token,
    "/api/v1/sync",
    {
      method: "POST",
      body: new URLSearchParams({
        sync_token: firstSync,
        resource_types: JSON.stringify(["user"]),
      }),
    },
    signal,
  );
  if (!response.ok) {
    throw new Error(`Todoist's Sync API answered ${String(response.status)}`);
  }
  return ((await response.json()) as SyncAnswer).user;
}

// The completed-tasks endpoint takes a range of up to 3 months
// (developer.todoist.com/api/v1, read 2026-12-04); twelve weeks fits inside any three months.
const completedWindowMs = 84 * 86_400_000;

export async function completed(
  base: string,
  token: string,
  now: Date,
  signal: AbortSignal,
  projectId?: string,
): Promise<TodoistItem[] | "forbidden"> {
  const instant = (at: number): string =>
    new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
  const query = new URLSearchParams({
    since: instant(now.getTime() - completedWindowMs),
    until: instant(now.getTime()),
    limit: "200",
    ...(projectId !== undefined && { project_id: projectId }),
  });
  const items: TodoistItem[] = [];
  for (;;) {
    const response = await request(
      base,
      token,
      `/api/v1/tasks/completed/by_completion_date?${query.toString()}`,
      { method: "GET", forbiddenIsAnswer: true },
      signal,
    );
    if (response.status === 403) return "forbidden";
    if (!response.ok) {
      throw new Error(
        `Todoist answered ${String(response.status)} for the completed tasks`,
      );
    }
    const page = (await response.json()) as {
      items: TodoistItem[];
      next_cursor?: string | null;
    };
    items.push(...page.items);
    if (typeof page.next_cursor !== "string") return items;
    query.set("cursor", page.next_cursor);
  }
}

export interface Command {
  type: string;
  uuid: string;
  temp_id?: string;
  args: Record<string, unknown>;
}

export interface CommandError {
  error_code?: number;
  error?: string;
  error_tag?: string;
  http_code?: number;
  error_extra?: { retry_after?: number } & Record<string, unknown>;
}

export interface CommandAnswer {
  sync_status: Record<string, "ok" | CommandError>;
  temp_id_mapping?: Record<string, string>;
}

export function describeError(error: CommandError): string {
  const code =
    error.error_code === undefined ? "" : ` (${String(error.error_code)})`;
  return `${error.error ?? "an error without a message"}${code}`;
}

// A resent batch reuses its command uuids: do not give a resend fresh ones. Todoist skips a command whose
// uuid a successful one already used, and remembers it at least 14 days
// (developer.todoist.com/api/v1, Command UUID, read 2026-12-04).
export async function send(
  base: string,
  token: string,
  commands: readonly Command[],
  signal: AbortSignal,
): Promise<CommandAnswer> {
  let resends = 0;
  for (;;) {
    const response = await request(
      base,
      token,
      "/api/v1/sync",
      {
        method: "POST",
        body: new URLSearchParams({ commands: JSON.stringify(commands) }),
      },
      signal,
    );
    if (!response.ok) {
      throw new Error(
        `Todoist's Sync API answered ${String(response.status)} to a command`,
      );
    }
    const answer = (await response.json()) as CommandAnswer;
    // A wait on any other refusal rides a terminal answer, which Todoist says
    // not to resend.
    const waits = Object.values(answer.sync_status)
      .map((status) =>
        status === "ok" || status.http_code !== 429
          ? undefined
          : waitOf(status.error_extra?.retry_after),
      )
      .filter((wait): wait is number => wait !== undefined);
    if (waits.length === 0 || resends === commandResends) return answer;
    const wait = Math.max(...waits);
    if (wait > longestWaitMs) {
      throw new Unanswered(
        `Todoist asked for a wait of ${String(wait / 1000)}s on a command, longer than a run holds`,
      );
    }
    resends += 1;
    await pause(wait, signal);
  }
}

// The door answers a completed task (`checked`) and a deleted one
// (`is_deleted`) with 200, as well as an open one, though Todoist's reference
// calls it active-only (seen live in October 2026). A 404 is then an id the
// token cannot reach, never a deletion.
export type TaskAnswer = TodoistItem | "deleted" | "unknown" | "forbidden";

export async function getTask(
  base: string,
  token: string,
  id: string,
  signal: AbortSignal,
): Promise<TaskAnswer> {
  const response = await request(
    base,
    token,
    `/api/v1/tasks/${encodeURIComponent(id)}`,
    { method: "GET", forbiddenIsAnswer: true },
    signal,
  );
  if (response.status === 404) return "unknown";
  if (response.status === 403) return "forbidden";
  if (!response.ok) {
    throw new Error(
      `Todoist answered ${String(response.status)} for task ${id}`,
    );
  }
  const found = (await response.json()) as TodoistItem;
  return found.is_deleted === true ? "deleted" : found;
}

export function uuidFor(...parts: readonly string[]): string {
  const digest = createHash("sha1").update(parts.join("\u0000")).digest("hex");
  const variant = ((parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const hex = `${digest.slice(0, 12)}5${digest.slice(13, 16)}${variant}${digest.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function priorityFor(priority: unknown): number {
  const found = Object.entries(priorities).find(
    ([, name]) => name === priority,
  );
  return found === undefined ? 1 : Number(found[0]);
}

// A row that says no precision means a whole day by a date, or by an instant
// that starts a day by the task's own clock, as `dueOf` states one.
export function dueFor(
  row: Readonly<Record<string, unknown>>,
  timeZone: string,
  written: readonly string[],
): { date: string } | null {
  const { due_at: dueAt, precision, timezone } = row;
  if (typeof dueAt !== "string" || dueAt === "") return null;
  const time = () => ({
    date: new Date(dueAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  if (precision === "time" && dayOf(dueAt) !== dueAt) return time();
  // Where the mapping leaves the zone out, the row's days are the account's.
  const named = typeof timezone === "string" ? timezone : undefined;
  const zone = (written.includes("timezone") ? named : timeZone) ?? "UTC";
  const date = dayOf(dueAt, zone);
  return typeof precision === "string" ||
    date === dueAt ||
    atClock(date, "00:00", zone) === Date.parse(dueAt)
    ? { date }
    : time();
}

function wallTimeAt(at: number, timeZone: string): string {
  const read: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at)) {
    read[part.type] = part.value;
  }
  return `${read["year"] ?? ""}-${read["month"] ?? ""}-${read["day"] ?? ""}T${read["hour"] ?? ""}:${read["minute"] ?? ""}:${read["second"] ?? ""}`;
}

export function floatingTime(
  instant: string,
  timeZone: string,
): string | undefined {
  const at = Date.parse(instant);
  const wall = wallTimeAt(at, timeZone);
  const offset = (when: number): number =>
    Date.parse(`${wallTimeAt(when, timeZone)}Z`) - when;
  const shift = offset(at - dayMs) - offset(at + dayMs);
  if (
    shift !== 0 &&
    (wallTimeAt(at + shift, timeZone) === wall ||
      wallTimeAt(at - shift, timeZone) === wall)
  ) {
    return undefined;
  }
  return wall;
}

// From the Sync API's `user`, not an item's `user_id`, which names the task's owner, who in a shared project need not be this account.
export function accountOf(user: SyncAnswer["user"]): string | undefined {
  const id = user?.id;
  if (typeof id !== "string") return undefined;
  const account = id.trim();
  // A colon would make `<account>:<task>` read two ways.
  return account === "" || account.includes(":") ? undefined : account;
}

export function namedZoneOf(user: SyncAnswer["user"]): string | undefined {
  const zone = user?.tz_info?.timezone;
  return typeof zone === "string" && zone !== "" ? zone : undefined;
}

export function timezoneOf(user: SyncAnswer["user"]): string | undefined {
  return zoneNamed(namedZoneOf(user));
}

// Intl also takes a name in another case, and a numeric offset, which Marfa refuses as a task's `timezone`.
export function zoneNamed(name: unknown): string | undefined {
  if (typeof name !== "string" || !/^[A-Za-z]/.test(name)) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: name,
    }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

// The zone `dueOf` reads the due in: a time Todoist fixes is an instant, in the task's zone, and any other date is read in the account's.
export function zoneOfDue(
  due: TodoistItem["due"],
  timeZone: string,
): string | undefined {
  const read = timeOf(due?.date);
  if (read === undefined) return undefined;
  if (!read.utc) return zoneNamed(timeZone);
  return typeof due?.timezone === "string" && due.timezone !== ""
    ? zoneNamed(due.timezone)
    : "UTC";
}

// A due's `lang` is worded differently from the user's `lang` and
// `dateist_lang`: the three that carry a region lose it, and a due has no `tr`.
const dueLangs: ReadonlyMap<string, string> = new Map([
  ...[
    "da",
    "de",
    "en",
    "es",
    "fi",
    "fr",
    "it",
    "ja",
    "ko",
    "nl",
    "pl",
    "ru",
    "sv",
  ].map((lang): [string, string] => [lang, lang]),
  ["pt_BR", "pt"],
  ["zh_CN", "zh"],
  ["zh_TW", "tw"],
]);

export function langOf(user: SyncAnswer["user"]): string | undefined {
  const set = user?.features?.dateist_lang;
  const lang = typeof set === "string" && set !== "" ? set : user?.lang;
  return typeof lang === "string" ? dueLangs.get(lang) : undefined;
}

export function recurrenceTextOf(due: TodoistItem["due"]): string | undefined {
  return due?.is_recurring === true &&
    typeof due.string === "string" &&
    due.string !== ""
    ? due.string
    : undefined;
}

export function sourceId(account: string, taskId: string): string {
  return `${account}:${taskId}`;
}

function present<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

const priorities: Readonly<Record<number, string>> = {
  1: "low",
  2: "medium",
  3: "high",
  4: "urgent",
};

type Wall = [
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
];

const dayMs = 86_400_000;

// Temporal's "compatible" rule: a skipped time moves later by the skip, a
// repeated one is its first showing.
function inZone(
  [year, month, day, hour, minute, second]: Wall,
  timeZone: string,
): Date {
  const wall = utcOf([year, month, day, hour, minute, second]);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const offset = (at: number): number => {
    const read: Record<string, number> = {};
    for (const part of parts.formatToParts(at)) {
      read[part.type] = Number(part.value);
    }
    return (
      utcOf([
        read["year"] ?? 0,
        read["month"] ?? 1,
        read["day"] ?? 1,
        read["hour"] ?? 0,
        read["minute"] ?? 0,
        read["second"] ?? 0,
      ]) - at
    );
  };
  const before = offset(wall - dayMs);
  const after = offset(wall + dayMs);
  const shown = [before, after]
    .map((candidate) => wall - candidate)
    .filter((at) => at + offset(at) === wall)
    .sort((a, b) => a - b);
  return new Date(shown[0] ?? wall - before);
}

export function dueOf(
  due: TodoistItem["due"],
  timeZone: string,
): { due_at: string; precision: "day" | "time" } | undefined {
  const read = timeOf(due?.date);
  if (read === undefined) return undefined;
  const at =
    (read.utc ? utcOf(read.wall) : inZone(read.wall, timeZone).getTime()) +
    read.millis;
  return {
    due_at: new Date(at).toISOString(),
    precision: read.timed ? "time" : "day",
  };
}

function utcOf([year, month, day, hour, minute, second]: Wall): number {
  const at = new Date(Date.UTC(2000, month - 1, day, hour, minute, second));
  // Date.UTC reads a year below 100 as 19xx; the year is set apart.
  at.setUTCFullYear(year, month - 1, day);
  return at.getTime();
}

// `Date.parse` would roll 30 February into March.
function timeOf(
  text: unknown,
): { wall: Wall; millis: number; timed: boolean; utc: boolean } | undefined {
  if (typeof text !== "string") return undefined;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z)?)?$/.exec(
      text,
    );
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, fraction, zulu] = match;
  const wall: Wall = [
    Number(year),
    Number(month),
    Number(day),
    Number(hour ?? 0),
    Number(minute ?? 0),
    Number(second ?? 0),
  ];
  const [y, mo, d, h, mi, s] = wall;
  const read = new Date(utcOf(wall));
  if (
    read.getUTCFullYear() !== y ||
    read.getUTCMonth() !== mo - 1 ||
    read.getUTCDate() !== d ||
    read.getUTCHours() !== h ||
    read.getUTCMinutes() !== mi ||
    read.getUTCSeconds() !== s
  ) {
    return undefined;
  }
  return {
    wall,
    millis: Number(`${fraction ?? ""}000`.slice(0, 3)),
    timed: hour !== undefined,
    utc: zulu !== undefined,
  };
}

function instantOf(value: string | null | undefined): string | undefined {
  const read = timeOf(value);
  return read?.utc === true
    ? new Date(utcOf(read.wall) + read.millis).toISOString()
    : undefined;
}

export const taskFields = [
  "todoist_id",
  "title",
  "description",
  "priority",
  "due_at",
  "precision",
  "status",
  "completed_at",
  "url",
  "project_id",
  "section_id",
  "parent_id",
  "child_order",
  "timezone",
  "recurrence",
  "recurrence_text",
] as const;

// A run that reads or writes a new field or resource, or that first keeps the occurrence each task is at, syncs in full once and fills the rows it already holds.
export function readShape(written: readonly string[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        fields: written,
        resources: syncResources,
        occurrences: true,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

type Properties = Readonly<Record<string, unknown>>;

// The day or the time a due date shows on a clock in its own zone, which stays as it is when the account moves to another zone.
function shownAt({
  due_at: dueAt,
  precision,
  timezone,
}: Properties): string | undefined {
  if (typeof dueAt !== "string" || dueAt === "") return undefined;
  const zone = zoneNamed(timezone) ?? "UTC";
  try {
    return precision === "time" && dayOf(dueAt) !== dueAt
      ? wallTimeAt(Date.parse(dueAt), zone)
      : dayOf(dueAt, zone);
  } catch {
    // A date that no calendar has names no occurrence.
    return undefined;
  }
}

// Outbound sends a canceled task as open, since Todoist holds only open and completed. It sends a due date in the form a person or an app wrote it, and Todoist's is read as the instant it starts at.
export function finerFields(row: Properties, entry: Properties): string[] {
  const finer =
    entry["status"] === "not_started" &&
    (row["status"] === "in_progress" || row["status"] === "canceled")
      ? ["status"]
      : [];
  return isSameDate(row, entry) ? [...finer, "due_at"] : finer;
}

// The same day or instant in another form. The start of a day in the row's zone is not, as Todoist's moves with the account's.
function isSameDate(row: Properties, entry: Properties): boolean {
  const [mine, theirs] = [row["due_at"], entry["due_at"]];
  if (typeof mine !== "string" || typeof theirs !== "string") return false;
  if (Date.parse(mine) === Date.parse(theirs)) return true;
  if (
    entry["precision"] !== "day" ||
    // Todoist took the time away.
    (row["precision"] === "time" && dayOf(mine) !== mine) ||
    shownAt({ ...entry, due_at: mine }) !== shownAt(entry)
  )
    return false;
  const zone = zoneNamed(row["timezone"]);
  return (
    dayOf(mine) === mine ||
    (zone !== undefined &&
      !wallTimeAt(Date.parse(mine), zone).endsWith("T00:00:00"))
  );
}

export const occurrences = {
  of: (entry: Properties): string | undefined =>
    typeof entry["recurrence_text"] === "string" ? shownAt(entry) : undefined,
  isShown: (row: Properties, entry: Properties): boolean =>
    row["due_at"] === entry["due_at"] ||
    shownAt({
      due_at: row["due_at"],
      precision: row["precision"] ?? entry["precision"],
      timezone: row["timezone"] ?? entry["timezone"],
    }) === shownAt(entry),
  dates: ["due_at", "precision", "timezone"] as const,
  completedBy: (row: Properties): readonly string[] =>
    row["status"] === "completed" ? ["status", "completed_at"] : [],
};

export function entryOf(
  account: string,
  timeZone: string,
  item: TodoistItem,
): Entry {
  const due = dueOf(item.due, timeZone);
  const zone = zoneOfDue(item.due, timeZone);
  const completed = item.checked === true;
  return {
    source_id: sourceId(account, item.id),
    properties: {
      todoist_id: item.id,
      title: item.content,
      description: item.description === "" ? undefined : item.description,
      priority:
        item.priority === undefined ? undefined : priorities[item.priority],
      due_at: due?.due_at,
      precision: due?.precision,
      timezone: zone,
      status: completed ? "completed" : "not_started",
      completed_at: completed ? instantOf(item.completed_at) : undefined,
      url: `https://app.todoist.com/app/task/${encodeURIComponent(item.id)}`,
      project_id: present(item.project_id),
      section_id: present(item.section_id),
      parent_id: present(item.parent_id),
      child_order: item.child_order,
      recurrence: recurrenceRules(item.due, due?.due_at, zone),
      recurrence_text: recurrenceTextOf(item.due),
    },
    // A task's labels are its Marfa tags. A task Todoist sends with none
    // holds none; one it sends with no list leaves the row's tags alone.
    ...(Array.isArray(item.labels) && { tags: item.labels }),
    occurred_at: item.added_at,
    changed_at: instantOf(item.updated_at),
  };
}
