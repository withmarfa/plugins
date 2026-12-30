import { createHash } from "node:crypto";
import { NotConvertible } from "@withmarfa/connector/markdown";
import {
  Declined,
  isBackAfterTrash,
  isBackSince,
  isDeleteIntent,
  isUnansweredDelete,
  LinkTaken,
  Refused,
  sendDelete,
  settleDelete,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type WatchContext,
} from "@withmarfa/connector";
import {
  afterDelete,
  connectGoogle,
  didNothing,
  GoogleError,
  journaled,
  noteDelete,
  toChangeError,
  wasDeleted,
  type GoogleOptions,
} from "@withmarfa/google";
import { CalendarApi, isGone, isJson, object, text, type Json } from "./api.js";
import {
  calendarListScope,
  calendarType,
  childOf,
  eventType,
  settings,
  eventsScope,
  inCalendar,
  needs,
  deleteLimit,
} from "./config.js";
import {
  calendarOf,
  calledBy,
  counted,
  deletingOf,
  descriptionToGoogle,
  eventEntry,
  eventOf,
  linkOf,
  listed,
  makingOf,
  momentOf,
  owned,
  replacingOf,
  sameDescription,
  splitLink,
  startOf,
  timesOf as timesAtGoogle,
  uneditable,
  untitled,
  zoneOf,
  type CalendarInfo,
  type GoogleEvent,
  type Making,
  type Replacing,
} from "./events.js";
import {
  move as moveSeries,
  msOf,
  Repeating,
  type Moved,
  type Start,
} from "./move.js";
import { droppedMessage, droppedOf, lookAgain } from "./read.js";
import {
  cancellationOf,
  carried as beyond,
  datesIn,
  keyOf,
  sameRules,
  takenOut,
  withCancellations,
  withoutBack,
  type Cancellation,
  type Series,
} from "./recurrence.js";
import {
  daysAfter,
  daysBetween,
  dayStart,
  iso,
  localDate,
  nextDay,
  validZone,
} from "./time.js";

export type WriteContext = WatchContext<typeof settings>;

interface Session {
  readonly api: CalendarApi;
  readonly now: () => number;
  readonly account: string;
  readonly calendars: ReadonlyMap<string, CalendarInfo>;
  readonly primary: CalendarInfo | undefined;
  readonly asked: Map<string, CalendarInfo | undefined>;
}

export interface Writing {
  readonly options: GoogleOptions | undefined;
  readonly base: string;
}

const sessions = new WeakMap<object, Promise<Session>>();

function sessionFor(context: WriteContext, writing: Writing): Promise<Session> {
  let found = sessions.get(context);
  if (found === undefined) {
    found = open(context, writing);
    sessions.set(context, found);
    found.catch(() => sessions.delete(context));
  }
  return found;
}

async function open(context: WriteContext, writing: Writing): Promise<Session> {
  const google = connectGoogle(context, needs, writing.options);
  const access = await google.ready();
  for (const scope of [eventsScope, calendarListScope]) {
    if (!access.has(scope)) {
      throw new Unreachable(
        `The Google grant lacks ${scope}, so nothing is changed in Google Calendar until you sign in again with \`marfa plugins sign-in ${needs.plugin}\``,
        { scope: "google-calendar:scope" },
      );
    }
  }
  const api = new CalendarApi(google, writing.base);
  const calendars = new Map<string, CalendarInfo>();
  for (const item of (await api.calendars()).items) {
    const calendar = calendarOf(item);
    if (calendar !== undefined && item["deleted"] !== true) {
      calendars.set(calendar.id, calendar);
    }
  }
  return {
    api,
    now: writing.options?.now ?? Date.now,
    account: access.account,
    calendars,
    primary: [...calendars.values()].find((one) => one.primary),
    asked: new Map(),
  };
}

// One listing that leaves a calendar out does not prove it removed: only Google's answer that it is gone or deleted does.
async function calendarFor(
  session: Session,
  calendarId: string,
): Promise<CalendarInfo | undefined> {
  const listed = session.calendars.get(calendarId);
  if (listed !== undefined) return listed;
  if (session.asked.has(calendarId)) return session.asked.get(calendarId);
  let found: Json | "gone";
  try {
    found = await session.api.calendar(calendarId);
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    throw new Unreachable(
      `Its calendar is missing from the account's calendar list, and Google could not say whether it was removed (${error.message}), so nothing is changed on it until a later run`,
    );
  }
  const calendar =
    found === "gone" || found["deleted"] === true
      ? undefined
      : calendarOf(found);
  session.asked.set(calendarId, calendar);
  return calendar;
}

function textOf(item: Item, key: string): string | undefined {
  const value = item.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function linesOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((one): one is string => typeof one === "string")
    : [];
}

function named(item: Item): string {
  return `"${textOf(item, "title") ?? untitled}" (${item.id})`;
}

// The same id for every try, so a create sent again after a lost answer finds what the first made. Hex digits are base32hex ones, which Google takes.
export function eventIdFor(itemId: string): string {
  return createHash("sha256")
    .update(`marfa google-calendar event\u0000${itemId}`)
    .digest("hex");
}

const mostNamed = 5;

const reserved = new Set(["forbiddenForNonOrganizer", "requiredAccessLevel"]);

function answerFor(error: unknown, item: Item): unknown {
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (!(error instanceof GoogleError)) return error;
  if (error.status === 412) {
    return new Unreachable(
      `Google Calendar changed ${named(item)} since Marfa last read it, so the change waits for the next read, which decides field by field`,
    );
  }
  if (
    error.status === 403 &&
    error.reason !== undefined &&
    reserved.has(error.reason)
  ) {
    return new Declined(
      `Google Calendar does not let the account change ${named(item)} (${error.reason}), so the change is not carried`,
    );
  }
  return toChangeError(error) ?? error;
}

async function guarded<T>(item: Item, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw answerFor(error, item);
  }
}

function unknownWrite(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

function decline(item: Item, reason: string): Declined {
  return new Declined(
    `Marfa does not change ${named(item)} in Google Calendar: ${reason}`,
  );
}

export function carry(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  return guarded(change.item, () => carried(change, context, writing));
}

export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  return guarded(change.item, () => remade(change, context, writing));
}

async function carried(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const gone = kind === "trashed" || kind === "purged";
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    if (isDeleteIntent(held)) {
      const deleting = deletingOf(held.request);
      if (deleting === undefined) throw unknownWrite(item);
      return remove(change, deleting, context, writing);
    }
    return gone
      ? overtaken(held, context, writing)
      : settle(held, context, writing);
  }
  const link = textOf(item, "google_id");
  if (link === undefined) {
    // Every create that can make an event under the row's own id is
    // journaled first, so a trash with nothing held has nothing to delete.
    return gone ? undefined : create(change, context, writing);
  }
  const parts = splitLink(link);
  if (parts === undefined) {
    throw new Refused(`${named(item)} has a Google id that names no event`);
  }
  if (gone) return remove(change, parts, context, writing);
  if (
    change.changed.size === 0 &&
    change.connections?.[inCalendar] === undefined
  ) {
    return undefined;
  }
  return update(change, parts, context, writing);
}

async function calendarIn(
  session: Session,
  calendarId: string,
  item: Item,
): Promise<CalendarInfo> {
  const calendar = await calendarFor(session, calendarId);
  if (calendar === undefined) {
    throw new Refused(
      `The account no longer has the calendar of ${named(item)}, so it is not changed`,
    );
  }
  return calendar;
}

function calendarIdOf(row: Item): string | undefined {
  const id = row.properties["calendar_id"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

type Fields = Readonly<Record<string, JsonValue>>;

function midnight(zone: string, ms: number): boolean {
  return dayStart(zone, localDate(zone, ms)) === ms;
}

interface Times {
  readonly start: Fields;
  readonly end: Fields;
  readonly allDay: boolean;
}

// An all-day event as its dates in the event's own zone; a timed one as instants with the zone beside them, which a series needs to expand.
// What the person didn't change is as Google has it now. An end that the row has no place for is the start plus Google's length: whole days for an all-day event, since a day can be 23 or 25 hours.
function timesOf(
  item: Item,
  calendar: CalendarInfo,
  changed: ReadonlySet<string>,
  event: GoogleEvent | undefined,
): Times {
  const google =
    event === undefined ? undefined : timesAtGoogle(event, calendar);
  const kept = (field: (typeof timeFields)[number]) =>
    changed.has(field) ? undefined : google;
  const starts =
    kept("starts_at")?.first ?? Date.parse(textOf(item, "starts_at") ?? "");
  if (!Number.isFinite(starts)) {
    throw new Refused(`${named(item)} has no start time Google can take`);
  }
  const length =
    textOf(item, "ends_at") === undefined ? kept("ends_at") : undefined;
  const parsed =
    length === undefined
      ? (kept("ends_at")?.last ?? Date.parse(textOf(item, "ends_at") ?? ""))
      : starts + length.last - length.first;
  const ends = Number.isFinite(parsed) ? parsed : starts;
  const allDay = kept("all_day")?.allDay ?? item.properties["all_day"] === true;
  const other = changed.has("starts_at") ? "ends_at" : "starts_at";
  const inRow = Date.parse(textOf(item, other) ?? "");
  const theirs = kept(other)?.[other === "ends_at" ? "last" : "first"];
  const isNews =
    theirs !== undefined && Number.isFinite(inRow) && theirs !== inRow;
  // An all-day event lasts a day at least, which would move the end.
  if (ends < starts || (allDay && isNews && ends === starts)) {
    throw new Refused(
      isNews
        ? `${named(item)} would end before it starts, since its ${other} is another in Google Calendar by now, so nothing is sent. Change its ${other} in Marfa too`
        : `${named(item)} ends before it starts`,
    );
  }
  const zone =
    kept("timezone")?.zone ?? zoneOf(textOf(item, "timezone"), calendar.zone);
  if (allDay) {
    // An all-day event has dates and no zone, so a midnight of Google's zone keeps its date when the row's zone is another.
    const zoneAt = (ms: number) =>
      google?.allDay === true && midnight(google.zone, ms) ? google.zone : zone;
    const first = localDate(zoneAt(starts), starts);
    // The end is the day after the last: a day the event only reaches into
    // is one of its days.
    const last = ends > starts ? localDate(zoneAt(ends), ends - 1) : first;
    const after =
      length?.allDay === true
        ? daysAfter(
            first,
            daysBetween(
              localDate(length.zone, length.first),
              localDate(length.zone, length.last),
            ),
          )
        : nextDay(last > first ? last : first);
    return {
      allDay: true,
      start: { date: first, timeZone: zone },
      end: { date: after, timeZone: zone },
    };
  }
  const own = kept("end_timezone");
  const endZone =
    own === undefined ? textOf(item, "end_timezone") : own.endZone;
  return {
    allDay: false,
    start: { dateTime: iso(starts), timeZone: zone },
    end: {
      dateTime: iso(ends),
      timeZone: endZone !== undefined && validZone(endZone) ? endZone : zone,
    },
  };
}

// The times of an event Google shows none of, in both shapes, since what it held is unknown. Those the row can't give are refused, never guessed.
function rowTimes(
  item: Item,
  calendar: CalendarInfo,
  changed: ReadonlySet<string>,
  mapped: ReadonlySet<string>,
): { start: Fields; end: Fields } {
  const times = timesOf(item, calendar, changed, undefined);
  const starts = Date.parse(textOf(item, "starts_at") ?? "");
  const ends = Date.parse(textOf(item, "ends_at") ?? "");
  const zone = zoneOf(textOf(item, "timezone"), calendar.zone);
  const unknown = !mapped.has("ends_at")
    ? "when it ends"
    : !mapped.has("all_day") && wholeDays(starts, ends)
      ? "whether it lasts all day"
      : times.allDay &&
          !midnight(zone, starts) &&
          !(
            mapped.has("timezone") &&
            (changed.has("starts_at") || changed.has("all_day"))
          )
        ? "the time zone of its dates"
        : undefined;
  if (unknown !== undefined) {
    throw new Refused(
      `Google Calendar no longer shows the deleted event ${named(item)}, and its row doesn't say ${unknown}, so it is not brought back; restore it in Google Calendar`,
    );
  }
  const other = times.allDay ? "dateTime" : "date";
  const sent = ({ timeZone = null, ...time }: Fields, known: boolean) => ({
    ...time,
    ...(known && { timeZone }),
    [other]: null,
  });
  const zoned = mapped.has("timezone");
  // Google requires both zones of a recurring event (Events reference, 2026-07-07).
  const ownEnd =
    !times.allDay && linesOf(item.properties["recurrence"]).length === 0;
  return {
    start: sent(times.start, zoned),
    end: sent(
      times.end,
      ownEnd
        ? mapped.has("end_timezone") &&
            (zoned || textOf(item, "end_timezone") !== undefined)
        : zoned,
    ),
  };
}

// A day the clocks change has 23 or 25 hours.
function wholeDays(starts: number, ends: number): boolean {
  const hours = (ends - starts) / 3_600_000;
  const days = Math.round(hours / 24);
  return days > 0 && Math.abs(hours - days * 24) <= 1;
}

const timeFields = [
  "starts_at",
  "ends_at",
  "all_day",
  "timezone",
  "end_timezone",
] as const;

function descriptionOf(item: Item): string | undefined {
  const markdown = textOf(item, "description");
  if (markdown === undefined) return undefined;
  try {
    return descriptionToGoogle(markdown);
  } catch (error) {
    if (error instanceof NotConvertible) {
      const why = {
        length: "is too long",
        elements: "has too many parts",
        depth: "is nested too deeply",
        complexity: "has too many emphasis marks in one paragraph",
        unreadable: "cannot be read",
      }[error.reason];
      throw new Refused(
        `${named(item)}'s description ${why} to send to Google Calendar`,
      );
    }
    throw error;
  }
}

function statusOf(item: Item): string {
  const status = textOf(item, "status");
  if (status === undefined || status === "confirmed") return "confirmed";
  if (status === "tentative") return "tentative";
  throw new Refused(
    `Google Calendar takes a status of tentative or confirmed, so ${named(item)}'s status ${status} is not carried; trash the row to delete the event`,
  );
}

// Anything but an authorized exact word is confirmed: a create and a cancelled event coming back still say so.
function sentStatus(item: Item, changed: ReadonlySet<string>): string {
  return changed.has("status") ? statusOf(item) : "confirmed";
}

function same(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

const textKeys = {
  title: "summary",
  description: "description",
  place: "location",
} as const;

type TextField = keyof typeof textKeys;

const textFields = Object.keys(textKeys) as TextField[];

function clearing(field: TextField): JsonValue {
  return field === "title" ? "" : null;
}

function rowText(item: Item, field: TextField): string | undefined {
  return field === "description" ? descriptionOf(item) : textOf(item, field);
}

// A cleared field is sent as `null`, which clears it in Google. With no `raw`, what Google holds is unknown and each change is sent.
function textPatch(
  changed: ReadonlySet<string>,
  item: Item,
  raw: Json | undefined,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const field of textFields) {
    if (!changed.has(field)) continue;
    const key = textKeys[field];
    const sent = rowText(item, field);
    const held = raw === undefined ? undefined : text(raw, key);
    const differs =
      field === "description" && sent !== undefined
        ? !sameDescription(sent, held)
        : sent !== held;
    if (raw === undefined || differs) out[key] = sent ?? clearing(field);
  }
  return out;
}

// What the row holds, unchanged, of the text Google shows none of.
function missingText(
  changed: ReadonlySet<string>,
  item: Item,
  raw: Json,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const field of textFields) {
    const key = textKeys[field];
    if (changed.has(field) || text(raw, key) !== undefined) continue;
    const held = rowText(item, field);
    // The read's own word for an event with no title.
    if (held === undefined || (field === "title" && held === untitled))
      continue;
    out[key] = held;
  }
  return out;
}

function patchOf(
  changed: ReadonlySet<string>,
  item: Item,
  event: GoogleEvent,
  calendar: CalendarInfo,
): Record<string, unknown> {
  const out: Record<string, unknown> = textPatch(changed, item, event.raw);
  if (changed.has("status")) {
    const status = statusOf(item);
    if (status !== event.status) out["status"] = status;
  }
  if (timeFields.some((field) => changed.has(field))) {
    Object.assign(out, timesPatch(changed, item, event, calendar));
  }
  return out;
}

// A switch between all day and timed clears the key Google held; where Google shows no times, the other key is cleared whatever it held.
function timesPatch(
  changed: ReadonlySet<string>,
  item: Item,
  event: GoogleEvent,
  calendar: CalendarInfo,
): { start: Fields; end: Fields } {
  const times = timesOf(item, calendar, changed, event);
  if (timesAtGoogle(event, calendar)?.allDay === times.allDay)
    return { start: times.start, end: times.end };
  const other = times.allDay ? "dateTime" : "date";
  return {
    start: { ...times.start, [other]: null },
    end: { ...times.end, [other]: null },
  };
}

function occurrencePatch(
  item: Item,
  event: GoogleEvent,
  calendar: CalendarInfo,
  changed: ReadonlySet<string>,
): Record<string, unknown> {
  const { raw } = event;
  const out: Record<string, unknown> = {};
  const title = textOf(item, "title");
  if (title !== undefined && title !== (text(raw, "summary") ?? "")) {
    out["summary"] = title;
  }
  const description = descriptionOf(item);
  if (
    description !== undefined &&
    !sameDescription(description, text(raw, "description"))
  ) {
    out["description"] = description;
  }
  const place = textOf(item, "place");
  if (place !== undefined && place !== text(raw, "location")) {
    out["location"] = place;
  }
  const held = text(raw, "status") ?? "confirmed";
  if (changed.has("status")) {
    const status = statusOf(item);
    if (status !== held) out["status"] = status;
  } else if (held === "cancelled") {
    out["status"] = "confirmed";
  }
  // A row made with a time of day is timed, even in an all-day series.
  const zone = zoneOf(textOf(item, "timezone"), calendar.zone);
  const timed = ["starts_at", "ends_at"].some((field) => {
    const at = Date.parse(textOf(item, field) ?? "");
    return Number.isFinite(at) && !midnight(zone, at);
  });
  return {
    ...out,
    ...timesPatch(
      timed ? new Set([...changed, "all_day"]) : changed,
      item,
      event,
      calendar,
    ),
  };
}

function entryOf(
  session: Session,
  calendar: CalendarInfo,
  raw: Json,
  cancelled?: readonly Cancellation[],
): Entry | undefined {
  const event = eventOf(raw);
  if (event === undefined) return undefined;
  const series = event.recurrence.length > 0;
  const zone = zoneOf(text(object(raw, "start"), "timeZone"), calendar.zone);
  const lines = series
    ? withCancellations(event.recurrence, cancelled ?? [], zone)
    : undefined;
  return eventEntry(session.account, calendar, event, lines)?.entry;
}

function heldCancellations(
  rowLines: readonly string[],
  googleLines: readonly string[],
  zone: string,
): Cancellation[] {
  return beyond(rowLines, googleLines, zone, {
    ms: Number.NEGATIVE_INFINITY,
    day: "",
  });
}

async function create(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item } = change;
  const session = await sessionFor(context, writing);
  const targets = calendarsNamed(change);
  const series = change.connections?.[childOf]?.added ?? [];
  if (series.length > 0) {
    return replaceOccurrence(change, series, targets, session, context);
  }
  if (targets.size > 1) {
    throw new Refused(
      `${named(item)} is on ${String(targets.size)} calendars; a Google Calendar event sits on one`,
    );
  }
  const [chosen] = targets;
  const calendar =
    chosen === undefined ? session.primary : await calendarFor(session, chosen);
  if (calendar === undefined) {
    throw new Refused(
      chosen === undefined
        ? `The account has no primary calendar to make ${named(item)} on`
        : `The account no longer has the calendar to make ${named(item)} on`,
    );
  }
  if (!owned.has(calendar.role)) {
    throw new Refused(
      `The account can only read ${calendarSaid(change, calendar)}, so ${named(item)} is not made there`,
    );
  }
  return make(
    change,
    makingFor(item, calendar, change.changed),
    context,
    writing,
  );
}

function calendarsNamed(change: Change): Set<string> {
  return new Set(
    (change.connections?.[inCalendar]?.added ?? []).flatMap((row) => {
      const id = calendarIdOf(row);
      return id === undefined ? [] : [id];
    }),
  );
}

/** What to call a calendar that the change connects the row to. */
function calendarSaid(change: Change, calendar: CalendarInfo): string {
  const row = change.connections?.[inCalendar]?.added.find(
    (one) => calendarIdOf(one) === calendar.id,
  );
  return calledBy(calendar.title, row?.id);
}

async function replaceOccurrence(
  change: Change,
  parents: readonly Item[],
  targets: ReadonlySet<string>,
  session: Session,
  context: WriteContext,
): Promise<Entry | undefined> {
  const { item } = change;
  const [parent] = parents;
  if (parent === undefined || parents.length > 1) {
    throw new Refused(
      `${named(item)} is beneath ${String(parents.length)} series; a changed occurrence belongs to one`,
    );
  }
  const link = textOf(parent, "google_id");
  const parts = link === undefined ? undefined : splitLink(link);
  if (parts === undefined) {
    throw new Refused(
      `The series ${named(item)} is beneath has no Google id, so the occurrence it changes cannot be found`,
    );
  }
  const original = Date.parse(textOf(item, "original_starts_at") ?? "");
  if (!Number.isFinite(original)) {
    throw new Refused(
      `${named(item)} is beneath a series but names no start it replaces in original_starts_at`,
    );
  }
  if ([...targets].some((id) => id !== parts.calendarId)) {
    throw new Refused(
      `${named(item)} is drawn to another calendar than its series; an occurrence sits on its series' calendar`,
    );
  }
  if (typeof parent.read_only_reason === "string") {
    throw seriesRefused(named(parent), item, parent.read_only_reason);
  }
  const calendar = await calendarIn(session, parts.calendarId, item);
  const { event: found, zone } = await occurrenceFor(
    item,
    original,
    parts,
    named(parent),
    calendar,
    session,
  );
  // Decided before the journal, so a row the patch refuses keeps nothing.
  const fields = occurrencePatch(
    item,
    found,
    {
      ...calendar,
      zone,
    },
    change.changed,
  ) as Record<string, JsonValue>;
  const replacing: Replacing = {
    calendarId: calendar.id,
    seriesId: parts.eventId,
    eventId: found.id,
    fields,
    etag: text(found.raw, "etag") ?? null,
  };
  const held = await context.outbound.save(change, {
    request: replacing as unknown as JsonValue,
    baseline: Object.fromEntries(
      Object.keys(fields).map((key) => [key, heldValue(found.raw, key)]),
    ),
  });
  return replace(held, replacing, session, context, found.raw);
}

// A change sent again settles each field against what Google holds now: at the value sent has landed, still at the baseline is sent, changed since keeps Google's value.
async function replace(
  held: OutboundIntent,
  replacing: Replacing,
  session: Session,
  context: WriteContext,
  first?: Json,
): Promise<Entry | undefined> {
  if (held.acknowledged) return undefined;
  const { item } = held.change;
  const calendar = await calendarIn(session, replacing.calendarId, item);
  const target = linkOf(calendar.id, replacing.eventId);
  let instance = first;
  if (instance === undefined) {
    const { event: found } = await occurrenceFor(
      item,
      Date.parse(textOf(item, "original_starts_at") ?? ""),
      { calendarId: replacing.calendarId, eventId: replacing.seriesId },
      linkOf(replacing.calendarId, replacing.seriesId),
      calendar,
      session,
    );
    if (found.id !== replacing.eventId) {
      throw new Refused(
        `Google Calendar no longer has the occurrence ${target}, so ${named(item)} is not carried`,
      );
    }
    instance = found.raw;
  }
  try {
    await context.setLink(item, target, "id");
  } catch (error) {
    if (!(error instanceof LinkTaken)) throw error;
    throw new Refused(
      `Another row already holds the occurrence ${target}, so ${named(item)} does not replace it`,
    );
  }
  const before = isJson(held.baseline) ? held.baseline : {};
  const fields: Record<string, JsonValue> = {};
  let overruled = false;
  const requested = { ...replacing.fields };
  if (held.change.changed.has("status")) requested["status"] = statusOf(item);
  else if (instance["status"] === "cancelled")
    requested["status"] = "confirmed";
  else delete requested["status"];
  for (const [key, value] of Object.entries(requested)) {
    if (first !== undefined || holds(instance, key, before[key] ?? null)) {
      fields[key] = value;
    } else if (!holds(instance, key, value)) {
      overruled = true;
    }
  }
  let changed = instance;
  if (Object.keys(fields).length > 0) {
    await prepareRetry(held, context);
    changed = await journaled(
      session.api.patch(
        calendar.id,
        replacing.eventId,
        fields,
        text(instance, "etag"),
      ),
      session.now,
    );
  }
  // A field Google changed since keeps Google's value. Without an answer
  // the kit takes what was sent as Google's, so the read that follows
  // finds Google's value changed and brings it to the row.
  const entry = overruled ? undefined : entryOf(session, calendar, changed);
  await context.outbound.acknowledge(item.id, held.token, entry);
  return entry;
}

function heldValue(raw: Json, key: string): JsonValue {
  if (key === "status") return text(raw, "status") ?? "confirmed";
  if (key === "summary") return text(raw, "summary") ?? "";
  const value = raw[key];
  return value === undefined || value === "" ? null : (value as JsonValue);
}

function holds(raw: Json, key: string, value: JsonValue): boolean {
  const held = heldValue(raw, key);
  if (key !== "start" && key !== "end") return same(held, value);
  if (!isJson(held) || !isJson(value)) return same(held, value);
  const at = (time: Json): number | undefined => {
    const stamp = text(time, "dateTime");
    return stamp === undefined ? undefined : Date.parse(stamp);
  };
  return text(held, "date") === text(value, "date") && at(held) === at(value);
}

function seriesRefused(series: string, item: Item, reason: string): Refused {
  return new Refused(
    `Marfa does not change the series ${series} in Google Calendar (${reason}), so ${named(item)} is not carried`,
  );
}

async function occurrenceFor(
  item: Item,
  original: number,
  parts: { calendarId: string; eventId: string },
  series: string,
  calendar: CalendarInfo,
  session: Session,
): Promise<{ event: GoogleEvent; zone: string }> {
  const found = await session.api.event(parts.calendarId, parts.eventId);
  const event = found === "gone" ? undefined : eventOf(found);
  if (
    found === "gone" ||
    event === undefined ||
    event.status === "cancelled" ||
    event.recurrence.length === 0
  ) {
    throw new Refused(
      `Google Calendar no longer has the series ${series}, so ${named(item)} is not carried`,
    );
  }
  const reason = uneditable(event, calendar);
  if (reason !== undefined) throw seriesRefused(series, item, reason);
  const start = object(found, "start");
  const zone = zoneOf(text(start, "timeZone"), calendar.zone);
  const allDay = text(start, "date") !== undefined;
  const day = localDate(zone, original);
  if (allDay && !midnight(zone, original)) {
    throw new Refused(
      `${named(item)} names ${iso(original)} in original_starts_at, which is not the start of a day in ${zone}, the zone of the all-day series ${series}, so it names no occurrence`,
    );
  }
  const wanted: Cancellation = allDay
    ? { kind: "day", day }
    : { kind: "instant", ms: original };
  const instance = await occurrenceOf(session, parts, wanted);
  const occurrence = instance === undefined ? undefined : eventOf(instance);
  if (occurrence === undefined) {
    throw new Refused(
      `The series ${series} has no occurrence at ${startParam(wanted)} in Google Calendar, so ${named(item)} replaces none`,
    );
  }
  const own = uneditable(occurrence, calendar);
  if (own !== undefined) throw seriesRefused(series, item, own);
  return { event: occurrence, zone };
}

// `event` is what Google still shows of the event this one is made in place of.
function makingFor(
  item: Item,
  calendar: CalendarInfo,
  changed: ReadonlySet<string>,
  event?: GoogleEvent,
  lines = linesOf(item.properties["recurrence"]),
): Making {
  const raw = event?.raw ?? {};
  const shown = Object.values(textKeys).flatMap((key) => {
    const value = text(raw, key);
    return value === undefined ? [] : [[key, value] as const];
  });
  const { start, end } = timesOf(item, calendar, changed, event);
  return {
    calendarId: calendar.id,
    eventId: eventIdFor(item.id),
    body: {
      ...Object.fromEntries(shown),
      ...((event === undefined || bare(event, calendar)) &&
        missingText(changed, item, raw)),
      ...textPatch(changed, item, raw),
      status: sentStatus(item, changed),
      start,
      end,
      ...(lines.length > 0 && { recurrence: lines }),
    },
  };
}

// Kept in the journal before sending, so a write whose answer is lost is sent again as it was.
async function make(
  change: Change,
  making: Making,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const held = await context.outbound.save(change, {
    request: making as unknown as JsonValue,
    baseline: null,
  });
  return settle(held, context, writing);
}

// Last before a write, since a read that fails first leaves the last one unapplied.
async function prepareRetry(
  held: OutboundIntent,
  context: WriteContext,
): Promise<void> {
  if (held.requestNotApplied === true)
    await context.outbound.prepareRetry(held.change.item.id, held.token);
}

async function settle(
  held: OutboundIntent,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const replacing = replacingOf(held.request);
  if (replacing !== undefined) {
    return replace(
      held,
      replacing,
      await sessionFor(context, writing),
      context,
    );
  }
  const making = makingOf(held.request);
  if (making === undefined) {
    throw unknownWrite(held.change.item);
  }
  if (held.acknowledged) return undefined;
  const { item } = held.change;
  const session = await sessionFor(context, writing);
  const calendar = await calendarIn(session, making.calendarId, item);
  await prepareRetry(held, context);
  const made = await insertOnce(item, calendar, making, session, context);
  await context.setLink(item, linkOf(calendar.id, making.eventId), "id");
  const entry =
    made === undefined ? undefined : entryOf(session, calendar, made);
  await context.outbound.acknowledge(item.id, held.token, entry);
  return entry;
}

// Google already holding the id means an earlier try landed and its answer was lost; a deleted event comes back as the create was sent.
async function insertOnce(
  item: Item,
  calendar: CalendarInfo,
  { body, calendarId, eventId }: Making,
  session: Session,
  context: WriteContext,
): Promise<Json | undefined> {
  // Settle a recovered create against what it sent. The pull can then bring
  // back fields Google changed since, even if the create originally sent them.
  const recovered = (event: Json): Json | undefined =>
    Object.entries(body).every(([key, value]) =>
      key === "recurrence"
        ? JSON.stringify(event[key]) === JSON.stringify(value)
        : holds(event, key, value),
    )
      ? event
      : undefined;
  try {
    return await journaled(
      session.api.insert(calendarId, { id: eventId, ...body }),
      session.now,
    );
  } catch (error) {
    if (!(error instanceof GoogleError) || error.status !== 409) throw error;
  }
  // A 409 reserves this id even when Google omits its deleted event.
  const found = await session.api.event(calendarId, eventId);
  if (found !== "gone") {
    if (found["status"] !== "cancelled") return recovered(found);
    const event = eventOf(found);
    const reason =
      event === undefined ? undefined : uneditable(event, calendar);
    if (reason !== undefined) throw decline(item, reason);
  }
  return recovered(
    await session.api.patch(
      calendarId,
      eventId,
      reviving(body, found, new Set(context.written(eventType))),
      found === "gone" ? undefined : text(found, "etag"),
    ),
  );
}

// The event an earlier try made can hold what the person has cleared or switched since, and only a `null` takes that away. One Google answers as gone can hold any of it.
function reviving(
  body: Making["body"],
  held: Json | "gone",
  mapped: ReadonlySet<string>,
): Record<string, JsonValue> {
  const shows = (has: (raw: Json) => boolean) => held === "gone" || has(held);
  const out: Record<string, JsonValue> = { ...body };
  for (const field of textFields) {
    const key = textKeys[field];
    if (
      mapped.has(field) &&
      !(key in body) &&
      shows((raw) => text(raw, key) !== undefined)
    ) {
      out[key] = clearing(field);
    }
  }
  if (
    mapped.has("recurrence") &&
    !("recurrence" in body) &&
    shows((raw) => raw["recurrence"] !== undefined)
  ) {
    out["recurrence"] = null;
  }
  for (const key of ["start", "end"]) {
    const time = body[key];
    if (!isJson(time)) continue;
    const other = "date" in time ? "dateTime" : "date";
    if (shows((raw) => object(raw, key)?.[other] !== undefined)) {
      out[key] = { ...time, [other]: null };
    }
  }
  return out;
}

function startParam(one: Cancellation): string {
  return one.kind === "instant" ? iso(one.ms) : one.day;
}

async function occurrenceOf(
  session: Session,
  parts: { calendarId: string; eventId: string },
  wanted: Cancellation,
): Promise<Json | undefined> {
  const found = await session.api.occurrence(
    parts.calendarId,
    parts.eventId,
    startParam(wanted),
  );
  return found.find((raw) => {
    const event = eventOf(raw);
    const one = event === undefined ? undefined : cancellationOf(event);
    return one !== undefined && keyOf(one) === keyOf(wanted);
  });
}

async function update(
  change: Change,
  parts: { calendarId: string; eventId: string },
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item } = change;
  // The row's own word first, so an event Marfa may not change is never
  // asked about.
  if (typeof item.read_only_reason === "string") {
    throw decline(item, item.read_only_reason);
  }
  const session = await sessionFor(context, writing);
  let calendar = await calendarIn(session, parts.calendarId, item);
  const found = await session.api.event(parts.calendarId, parts.eventId);
  if (found === "gone" || found["status"] === "cancelled")
    throw new Refused(
      `Google Calendar no longer has ${named(item)}, so the change is not carried`,
    );
  const event = answered(item, found);
  const reason = uneditable(event, calendar);
  if (reason !== undefined) throw decline(item, reason);
  const read = textOf(item, "etag");
  const etag = text(found, "etag");
  if (read !== undefined && read !== etag) {
    // Google changed the event since Marfa read it: the next read brings
    // that change, and decides field by field against this one.
    throw new Unreachable(
      `Google Calendar changed ${named(item)} since Marfa last read it, so the change waits for the next read, which decides field by field`,
    );
  }
  const now =
    read === undefined ? entryOf(session, calendar, found) : undefined;
  if (now !== undefined) {
    // The event doesn't name the dates Google cancelled, which the row's
    // recurrence lists, so that field can't be compared.
    context.holdIfMoved(
      change,
      now,
      [...change.changed].filter((field) => field !== "recurrence"),
    );
  }

  const destination = destinationOf(change, parts.calendarId);
  let target: CalendarInfo | undefined;
  if (destination !== undefined) {
    if (event.recurringEventId !== undefined) {
      throw decline(
        item,
        "Google Calendar moves a whole series to another calendar, not one occurrence",
      );
    }
    target = await calendarFor(session, destination);
    if (target === undefined || !owned.has(target.role)) {
      throw decline(
        item,
        target === undefined
          ? "the account no longer has the calendar it is moved to"
          : `the account can only read ${calendarSaid(change, target)}`,
      );
    }
  }

  const from = calendar;
  calendar = target ?? calendar;
  const fields = patchOf(change.changed, item, event, from);
  const zone = zoneOf(text(object(found, "start"), "timeZone"), calendar.zone);
  let cancelled = heldCancellations(
    linesOf(item.properties["recurrence"]),
    event.recurrence,
    zone,
  );
  let plan: SeriesPlan | undefined;
  const move = moveOf(event, fields, zone);
  const isPlanned = move !== undefined || rulesChanged(change, event);
  const hasTexts = textsReplaced(event, fields).length > 0;
  // Every cancelled occurrence, in whatever year: the row no longer says
  // which dates it held, so a window would miss one removed beyond it.
  const inventory =
    isPlanned || hasTexts
      ? await session.api.inventory(parts.calendarId, hasTexts)
      : [];
  const replaced = await replacedMessage(
    item,
    event,
    fields,
    inventory.filter((raw) => raw["status"] !== "cancelled"),
    from,
    session,
    context,
  );
  if (isPlanned) {
    // Decided before anything is sent, so a declined change sends nothing.
    plan = planSeries(
      change,
      event,
      inventory,
      zone,
      session.now(),
      move && { ...move, calendar: from },
    );
    await checkSeries(item, plan, parts, from, session);
    if (plan.lines !== undefined) fields["recurrence"] = plan.lines;
    cancelled = plan.cancelled;
    const next = answered(item, {
      ...found,
      ...fields,
      recurrence: withCancellations(
        plan.lines ?? event.recurrence,
        cancelled,
        zone,
      ),
    });
    const dropped = await backAsPlain(
      item,
      [event, next],
      inventory,
      from,
      session,
      context,
    );
    plan = { ...plan, dropped };
  }

  let current: Json = found;
  let here = parts.calendarId;
  if (target !== undefined) {
    current = await session.api.move(
      parts.calendarId,
      parts.eventId,
      target.id,
      etag,
    );
    await context.setLink(item, linkOf(target.id, parts.eventId), "id");
    here = target.id;
  }
  if (plan?.first !== undefined) {
    current = await session.api.patch(
      here,
      parts.eventId,
      { recurrence: plan.first },
      text(current, "etag"),
    );
  }
  if (Object.keys(fields).length > 0) {
    current = await sendOver(
      item,
      { ...plan, replaced },
      () =>
        session.api.patch(here, parts.eventId, fields, text(current, "etag")),
      context,
    );
  }
  if (plan !== undefined) {
    await applySeries(plan, here, parts.eventId, calendar, session, context);
  }
  const entry = entryOf(session, calendar, current, cancelled);
  // Answered as Marfa sent it, so the next read brings the row what Google changed.
  return entry !== undefined && plan?.isNews === true
    ? {
        ...entry,
        properties: {
          ...entry.properties,
          recurrence: item.properties["recurrence"],
        },
      }
    : entry;
}

// Nothing else in Marfa keeps what Google had of a series, so what goes is said wherever Google may have let go of it.
async function sendOver<T>(
  item: Item,
  plan:
    Pick<SeriesPlan, "overruled" | "lost" | "dropped" | "replaced"> | undefined,
  send: () => Promise<T>,
  context: WriteContext,
): Promise<T> {
  const say = (unsaid = ""): void => {
    if (plan?.overruled !== undefined)
      context.log.condition(
        `repeat-overruled:${item.id}`,
        `Marfa's change to how ${named(item)} repeats was sent over a different repeat in Google Calendar, which had ${plan.overruled.join(" ") || "none"}${unsaid}`,
      );
    if (plan?.lost !== undefined)
      context.log.condition(
        `dates-unmatched:${item.id}`,
        `"${textOf(item, "title") ?? untitled}" was moved, and no date of it is sure to take the place of ${plan.lost.about}. Check the series in Google Calendar, and cancel any date that shouldn't go ahead${unsaid}. ${plan.lost.dates}`,
      );
    if (plan?.dropped !== undefined)
      context.log.condition(`occurrences-dropped:${item.id}`, plan.dropped);
    if (plan?.replaced !== undefined)
      context.log.condition(
        `occurrences-replaced:${item.id}`,
        unsaid === ""
          ? plan.replaced
          : `Google Calendar hasn't said if it took the change. If it did, ${plan.replaced}`,
      );
  };
  try {
    const after = await send();
    say();
    return after;
  } catch (error) {
    if (!didNothing(error))
      say(". Google Calendar hasn't said whether it took the change");
    throw error;
  }
}

function destinationOf(change: Change, from: string): string | undefined {
  const ids = calendarsNamed(change);
  if (ids.size > 1) {
    throw decline(
      change.item,
      "a Google Calendar event sits on one calendar, and the row names several",
    );
  }
  const [to] = ids;
  return to === undefined || to === from ? undefined : to;
}

interface SeriesPlan {
  /** Google's own lines with dates it cancelled by name, for a request before the move, which would otherwise leave them cancelled. */
  readonly first?: string[] | undefined;
  readonly lines: string[] | undefined;
  readonly cancel: Cancellation[];
  readonly restore: Cancellation[];
  readonly cancelled: Cancellation[];
  /** Google's rule, where Marfa's goes over it and they never agreed on it. */
  readonly overruled?: readonly string[];
  /** The called-off dates that a moved series may bring back. */
  readonly lost?: { readonly about: string; readonly dates: string };
  /** What to say of the changed occurrences that come back as plain dates. */
  readonly dropped?: string | undefined;
  /** What to say of the occurrences whose own text goes. */
  readonly replaced?: string | undefined;
  /** Whether Google changed something of the series that the row doesn't show yet. */
  readonly isNews: boolean;
}

function isExdate(line: string): boolean {
  return /^EXDATE[;:]/i.test(line.trim());
}

function seriesOf(event: GoogleEvent, zone: string): Series {
  return {
    zone,
    allDay: text(object(event.raw, "start"), "date") !== undefined,
  };
}

interface Move {
  readonly from: Start;
  readonly to: Start;
}

// Google lets go of each cancelled date of a series whose start moves. Where only its zone changes, it does so for those past a clock change (live calendar, 2026-12-25).
function moveOf(
  event: GoogleEvent,
  fields: Json,
  zone: string,
): Move | undefined {
  if (event.recurrence.length === 0) return undefined;
  const from = startOf(object(event.raw, "start"), zone);
  const to = startOf(object(fields, "start"), zone);
  if (from === undefined || to === undefined) return undefined;
  return isMoved(from, to) ? { from, to } : undefined;
}

function isMoved(from: Start, to: Start): boolean {
  return (
    keyOf(from.start) !== keyOf(to.start) ||
    (!from.allDay && from.zone !== to.zone)
  );
}

function cancelledIn(
  inventory: readonly Json[],
  seriesId: string,
): Map<string, Cancellation> {
  const found = new Map<string, Cancellation>();
  for (const raw of inventory) {
    const one = eventOf(raw);
    if (one?.recurringEventId !== seriesId || one.status !== "cancelled") {
      continue;
    }
    const at = cancellationOf(one);
    if (at !== undefined) found.set(keyOf(at), at);
  }
  return found;
}

// The lines the two sides last agreed on, `undefined` where that isn't known. A
// trash that reached Google leaves no line agreed, so it keeps them.
function agreedOn(change: Change): string[] | undefined {
  const { agreed, beforeTrash, was } = change;
  const from =
    was === "trashed" && linesOf(agreed?.["recurrence"]).length === 0
      ? beforeTrash
      : agreed;
  if (!isJson(from) || !Object.hasOwn(from, "recurrence")) return;
  return linesOf(from["recurrence"]);
}

// Google brings every occurrence back with a restored series, those it had cancelled too (live calendar, 2026-12-26), so a restore has to know which.
async function keepSeries(
  { agreed, item }: Change,
  { id, raw, recurrence }: GoogleEvent,
  occurrences: readonly Json[],
  context: WriteContext,
): Promise<void> {
  if (recurrence.length === 0) return;
  const cancelled = [...cancelledIn(occurrences, id).values()];
  const google = {
    own: withCancellations(recurrence, cancelled, "UTC"),
    start: (raw["start"] ?? null) as JsonValue,
  };
  // The row's lines are an edit that the trash overtook, and never agreed.
  const lines =
    agreed === undefined ? linesOf(item.properties["recurrence"]) : [];
  const isKept = await context.keepBeforeTrash(item, {
    ...google,
    ...(lines.length > 0 && { recurrence: lines }),
  });
  // Without the agreed lines, a restore leaves out every date Google has cancelled.
  if (!isKept) await context.keepBeforeTrash(item, google);
}

function rulesIn(lines: readonly string[]): string[] {
  return lines.filter((line) => !isExdate(line));
}

function planSeries(
  change: Change,
  event: GoogleEvent,
  inventory: readonly Json[],
  zone: string,
  now: number,
  move?: Move & { readonly calendar: CalendarInfo },
): SeriesPlan {
  const { item } = change;
  const own = event.recurrence;
  const rowLines = linesOf(item.properties["recurrence"]);
  const rowRules = rulesIn(rowLines);
  const ownRules = rulesIn(own);
  const isEdited = change.changed.has("recurrence");
  if (isEdited && rowRules.length === 0 && own.length > 0) {
    throw new Refused(
      `${named(item)} would stop repeating; end a series in Google Calendar itself`,
    );
  }
  const series = seriesOf(event, zone);
  const agreed = agreedOn(change);
  // Google moves a series' `updated` when one of its dates is cancelled (live calendar, 2026-12-24), so what changed there is told from the lines and not from the time.
  const isApart = isEdited && !sameRules(ownRules, rowRules, series);
  const isAgreed = (rules: readonly string[]) =>
    agreed !== undefined && sameRules(rules, rulesIn(agreed), series);
  const isGoogles = isApart && !isAgreed(ownRules);
  const isMarfas = isApart && !isAgreed(rowRules);
  const overruled = isGoogles && isMarfas && { overruled: ownRules };
  const atGoogle = cancelledIn(inventory, event.id);
  if (move !== undefined) {
    const moved = moveSeries(
      new Repeating(move.from, ownRules),
      new Repeating(move.to, isMarfas ? rowRules : ownRules),
      own,
      [...atGoogle.values()],
      isEdited ? { agreed: agreed ?? [], row: rowLines } : undefined,
    );
    checkMove(item, event, moved, inventory, move.calendar, now);
    const lost = moved.lost.map((at) => ({ at, isOver: msOf(at) <= now }));
    return {
      first: moved.first,
      lines: isSameLines(moved.lines, own) ? undefined : moved.lines,
      ...(lost.length > 0 && {
        lost: {
          about: counted(lost.length, "called-off date"),
          dates: listed(lost, move.from.zone),
        },
      }),
      cancel: [],
      restore: [],
      cancelled: [],
      ...overruled,
      isNews: isEdited,
    };
  }
  const inRow = takenOut(rowLines, series);
  // Only what the two sides agreed on tells a date the person put back from one Google cancelled since.
  // With nothing agreed it stays cancelled: guests see one brought back by mistake, and one left out can still be put back.
  const before = agreed && takenOut(agreed, series);
  const isBack = (key: string) => before?.has(key) === true && !inRow.has(key);
  const left = own.flatMap((line) =>
    isExdate(line) ? withoutBack(line, series, isBack) : isMarfas ? [] : [line],
  );
  const lines = isMarfas ? [...rowRules, ...left] : left;
  const sent = takenOut(lines, series);
  const want = [...inRow].filter(([key]) => !sent.has(key));
  const missing = want.filter(([key]) => !atGoogle.has(key));
  return {
    lines: isSameLines(lines, own) ? undefined : lines,
    cancel: missing.flatMap(([key, one]) => (before?.has(key) ? [] : [one])),
    restore: [...atGoogle].flatMap(([key, one]) => (isBack(key) ? [one] : [])),
    cancelled: want.map(([, one]) => one),
    ...overruled,
    isNews:
      (isApart && !isMarfas) ||
      missing.some(([key]) => before?.has(key)) ||
      [...sent.keys(), ...atGoogle.keys()].some(
        (key) => !inRow.has(key) && !isBack(key),
      ),
  };
}

function isSameLines(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// An occurrence with a guest of its own that is still to come is never deleted for a move. One that is over doesn't hold up the series.
function checkMove(
  item: Item,
  event: GoogleEvent,
  { to, lines }: Moved,
  inventory: readonly Json[],
  calendar: CalendarInfo,
  now: number,
): void {
  const skipped = takenOut(lines, to.series);
  const refused = inventory.flatMap((raw) => {
    const one = eventOf(raw);
    if (one?.recurringEventId !== event.id || one.status === "cancelled")
      return [];
    const at = cancellationOf(one);
    const reason = uneditable(one, calendar);
    if (at === undefined || reason === undefined) return [];
    const last = timesAtGoogle(one, calendar)?.last;
    const isOver = last !== undefined && last <= now;
    if (isOver || (to.keeps(at) && !skipped.has(keyOf(at)))) return [];
    return `moving the series would delete the changed occurrence at ${startParam(at)}, which Marfa may not change, since ${reason}`;
  });
  if (refused.length > 0) throw decline(item, refused.join("; "));
}

// Google drops a changed occurrence that its series has no date for, and makes a plain one once the series has the date again (live calendar, 2026-12-26).
async function backAsPlain(
  item: Item,
  [event, next]: readonly [GoogleEvent, GoogleEvent],
  inventory: readonly Json[],
  calendar: CalendarInfo,
  session: Session,
  context: WriteContext,
): Promise<string | undefined> {
  const start = startOf(object(next.raw, "start"), calendar.zone);
  if (start === undefined) return undefined;
  const to = new Repeating(start, rulesIn(next.recurrence));
  const skipped = takenOut(next.recurrence, start);
  const back = inventory.filter((raw) => {
    const one = eventOf(raw);
    const at = one && cancellationOf(one);
    return (
      at !== undefined &&
      one?.id.startsWith(`${event.id.replace(splitPiece, "")}_`) &&
      !skipped.has(keyOf(at)) &&
      (to.keeps(at) || to.has(at) === undefined)
    );
  });
  const time = ({ raw }: GoogleEvent, key: "start" | "end") => {
    const { dateTime, date } = momentOf(object(raw, key)) ?? {};
    return Date.parse(dateTime ?? date ?? "");
  };
  const looks = (one: GoogleEvent) =>
    JSON.stringify([
      time(one, "end") - time(one, "start"),
      text(one.raw, "summary"),
      text(one.raw, "location"),
    ]);
  const { description } =
    entryOf(session, calendar, event.raw)?.properties ?? {};
  const dropped = await droppedOf(context, calendar.id, back);
  const own = (dropped.get(event.id) ?? []).filter(({ event: one, row }) => {
    const at = cancellationOf(one);
    return (
      (at !== undefined && time(one, "start") !== msOf(at)) ||
      uneditable(one, calendar) !== undefined ||
      ![looks(event), looks(next)].includes(looks(one)) ||
      !same(row.properties["description"] ?? description, description)
    );
  });
  if (own.length === 0) return undefined;
  return droppedMessage(
    item.properties["title"],
    own,
    calendar,
    session.now(),
    "the series left their dates for a while. Make the changes again if you still need them. The earlier versions of each occurrence in Marfa show what they were",
  );
}

// What Google puts on every occurrence of a series whose title, description or place is changed, over what one had of its own (live calendar, 2026-12-27).
const alsoReplaced: Readonly<Record<string, readonly TextField[]>> = {
  summary: ["title", "description"],
  description: ["description"],
  location: ["place"],
};

function textsReplaced(event: GoogleEvent, fields: Json): TextField[] {
  if (event.recurrence.length === 0) return [];
  const all = Object.keys(fields).flatMap((key) => alsoReplaced[key] ?? []);
  return textFields.filter((field) => all.includes(field));
}

/** What to say of the occurrences whose own text a change to their series replaces. */
async function replacedMessage(
  item: Item,
  series: GoogleEvent,
  fields: Json,
  occurrences: readonly Json[],
  calendar: CalendarInfo,
  session: Session,
  context: WriteContext,
): Promise<string | undefined> {
  const texts = textsReplaced(series, fields);
  const isOwn = (raw: Json, field: TextField): boolean => {
    const own = text(raw, textKeys[field]);
    return (
      own !== undefined &&
      [series.raw, { ...series.raw, ...fields }].every((all) => {
        const shared = text(all, textKeys[field]);
        return field === "description"
          ? !sameDescription(own, shared)
          : own !== shared;
      })
    );
  };
  const lost = new Set<TextField>();
  const own = occurrences.flatMap((raw) => {
    const event = eventOf(raw);
    const found = texts.filter((field) => isOwn(raw, field));
    if (event?.recurringEventId !== series.id || found.length === 0) return [];
    for (const field of found) lost.add(field);
    return [event];
  });
  if (own.length === 0) return undefined;
  const { items } = await context.inspect(eventType, {
    links: own.map(({ id }) => linkOf(calendar.id, id)),
  });
  const ids = new Map(items.map((row) => [textOf(row, "google_id"), row.id]));
  const zone = zoneOf(
    text(object(series.raw, "start"), "timeZone"),
    calendar.zone,
  );
  const isOver = (event: GoogleEvent): boolean =>
    (timesAtGoogle(event, calendar)?.last ?? 0) <= session.now();
  const some = own
    .sort(
      (a, b) => Number(isOver(a)) - Number(isOver(b)) || (a.id < b.id ? -1 : 1),
    )
    .slice(0, mostNamed)
    .map((event) => {
      const at = startOf(object(event.raw, "start"), zone)?.start;
      const day = at?.kind === "day" ? at.day : at && localDate(zone, at.ms);
      const id = ids.get(linkOf(calendar.id, event.id));
      return [day, id && `(${id})`].filter(Boolean).join(" ");
    });
  const more = own.length - some.length;
  const unheld = [...lost].filter(
    (field) => !context.written(eventType).includes(field),
  );
  // The list is last, since the end of a long condition is cut.
  return `Google replaced the ${[...lost].join(" or ")} that ${counted(own.length, "occurrence")} had of ${own.length === 1 ? "its" : "their"} own. Where one has an item, an earlier version of it holds what Marfa last read there${unheld.length === 0 ? "" : `, but for the ${unheld.join(" and ")}, which your mapping leaves out`}. ${own.length === 1 ? "Occurrence" : "Occurrences"}: ${some.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
}

function rulesChanged(change: Change, event: GoogleEvent): boolean {
  return (
    change.changed.has("recurrence") && event.recurringEventId === undefined
  );
}

function stepsOf(
  plan: SeriesPlan,
): [Cancellation, "cancelled" | "confirmed"][] {
  return [
    ...plan.cancel.map((one) => [one, "cancelled"] as const),
    ...plan.restore.map((one) => [one, "confirmed"] as const),
  ] as [Cancellation, "cancelled" | "confirmed"][];
}

function stepRefused(
  found: Json,
  status: string,
  calendar: CalendarInfo,
): string | undefined {
  if (found["status"] === status) return undefined;
  const event = eventOf(found);
  return event === undefined ? undefined : uneditable(event, calendar);
}

async function checkSeries(
  item: Item,
  plan: SeriesPlan,
  parts: { calendarId: string; eventId: string },
  calendar: CalendarInfo,
  session: Session,
): Promise<void> {
  const refused: string[] = [];
  for (const [one, status] of stepsOf(plan)) {
    const found = await occurrenceOf(session, parts, one);
    if (found === undefined && status === "confirmed") {
      throw unfound(one);
    }
    const reason =
      found === undefined ? undefined : stepRefused(found, status, calendar);
    if (reason !== undefined) {
      refused.push(
        `the occurrence at ${startParam(one)} is not to be ${status === "cancelled" ? "cancelled" : "brought back"}, since ${reason}`,
      );
    }
  }
  if (refused.length > 0) throw decline(item, refused.join("; "));
}

function unfound(one: Cancellation): Unreachable {
  return new Unreachable(
    `Google Calendar lists a cancelled occurrence of the series at ${startParam(one)} but did not find it by its start, so bringing it back waits for a later run`,
  );
}

async function applySeries(
  plan: SeriesPlan,
  calendarId: string,
  seriesId: string,
  calendar: CalendarInfo,
  session: Session,
  context: WriteContext,
): Promise<void> {
  const parts = { calendarId, eventId: seriesId };
  if (plan.isNews) lookAgain(context.state, calendarId, seriesId);
  for (const [one, status] of stepsOf(plan)) {
    const found = await occurrenceOf(session, parts, one);
    if (found === undefined) {
      if (status === "confirmed") throw unfound(one);
      context.log.info(
        `Google Calendar holds no occurrence of the series ${seriesId} at ${startParam(one)}, so there is none to cancel`,
      );
      continue;
    }
    if (found["status"] === status) continue;
    const id = text(found, "id");
    if (id === undefined) continue;
    if (stepRefused(found, status, calendar) !== undefined) {
      // Changed in Google since `checkSeries`: the next run reads it and
      // declines the change there.
      throw new Unreachable(
        `Google Calendar changed the occurrence at ${startParam(one)} since Marfa checked it, so the change to its series waits for the next read`,
      );
    }
    await session.api.patch(calendarId, id, { status }, text(found, "etag"));
  }
}

// Deleting a series deletes its changed occurrences with it, so Marfa must be able to change each.
async function remove(
  change: Change,
  parts: { calendarId: string; eventId: string },
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  if (typeof item.read_only_reason === "string") {
    throw decline(item, item.read_only_reason);
  }
  const session = await sessionFor(context, writing);
  const deleted = await deleteEvent(change, parts, context, session);
  if (kind !== "trashed" || deleted === undefined)
    return settleDelete(change, context);
  noteDelete(item, context.state);
  const link = linkOf(parts.calendarId, parts.eventId);
  const updated = text(deleted.event, "updated");
  // Only the link: an event restored as it was still has to read as changed.
  return settleDelete(change, context, {
    source_id: `${session.account}:${link}`,
    ...(updated !== undefined && {
      changed_at: deleted.isBack === true ? updated : afterDelete(updated),
    }),
    properties: { google_id: link },
  });
}

const versionOf = (raw: Json): string =>
  text(raw, "etag") ?? text(raw, "updated") ?? "";

const wasRestored = ({ item, kind }: Change, context: WriteContext): boolean =>
  kind === "purged" && wasDeleted(item, context.state);

/**
 * The event as it was where Google has it deleted by the connector, or as it is
 * where it came back since the delete.
 */
async function deleteEvent(
  change: Change,
  parts: { calendarId: string; eventId: string },
  context: WriteContext,
  session: Session,
): Promise<{ event: Json; isBack?: true } | undefined> {
  const { item } = change;
  const held = context.outbound.get(item.id);
  const calendar = await calendarFor(session, parts.calendarId);
  if (calendar === undefined) return undefined;
  if (!owned.has(calendar.role)) {
    throw decline(item, "the account can only read this calendar");
  }
  const found = await session.api.lookUp(parts.calendarId, parts.eventId);
  if (found === "not found") return undefined;
  if (found === "deleted" || found["status"] === "cancelled") {
    // The delete that got no answer may be what deleted it.
    if (change.delivered !== true && !isUnansweredDelete(held))
      return undefined;
    return { event: found === "deleted" ? {} : found };
  }
  const version = versionOf(found);
  if (isBackSince(held, version)) {
    if (change.kind === "trashed") return { event: found, isBack: true };
    throw decline(
      item,
      "Google never answered whether it deleted it, and it was restored or changed there since. Delete it in Google Calendar if you don't want it.",
    );
  }
  if (isBackAfterTrash(change, text(found, "updated"))) {
    // The read that showed it went before this.
    lookAgain(context.state, parts.calendarId, parts.eventId);
    return { event: found, isBack: true };
  }
  if (wasRestored(change, context)) {
    throw decline(
      item,
      "it was deleted for good in Marfa, but restored in Google after Marfa deleted it there. Delete it in Google Calendar if you don't want it.",
    );
  }
  const event = eventOf(found);
  // The kit sends no delete of its own for a changed occurrence trashed with
  // its series, so the series' delete is the only place to check them.
  const changed =
    event === undefined || event.recurrence.length === 0
      ? []
      : (await session.api.inventory(parts.calendarId)).filter(
          (raw) => raw["recurringEventId"] === parts.eventId,
        );
  const reason =
    event === undefined ? undefined : deleteRefused(event, calendar, changed);
  if (reason !== undefined) throw decline(item, reason);
  if (change.kind === "trashed" && event !== undefined)
    await keepSeries(change, event, changed, context);
  const { calendarId, eventId } = parts;
  const took = await sendDelete(
    change,
    context,
    { version, calendarId, eventId },
    {
      send: () => session.api.remove(calendarId, eventId, text(found, "etag")),
      isRefused: didNothing,
    },
  );
  return took ? { event: found } : undefined;
}

function deleteRefused(
  event: GoogleEvent,
  calendar: CalendarInfo,
  changed: readonly Json[],
): string | undefined {
  const own = uneditable(event, calendar);
  if (own !== undefined) return own;
  for (const raw of changed) {
    const one = eventOf(raw);
    if (one === undefined || one.status === "cancelled") continue;
    const reason = uneditable(one, calendar);
    if (reason === undefined) continue;
    const at = cancellationOf(one);
    const which =
      at === undefined
        ? `the changed occurrence ${one.id}`
        : `the changed occurrence at ${startParam(at)}`;
    return `deleting the series would delete ${which}, which Marfa may not change, since ${reason}`;
  }
  return undefined;
}

// The event a landed create made is under the row's own id on the saved write's calendar, so it is deleted there and the write settled.
async function overtaken(
  held: OutboundIntent,
  context: WriteContext,
  writing: Writing,
): Promise<undefined> {
  const { item } = held.change;
  if (replacingOf(held.request) !== undefined) {
    if (!held.acknowledged) {
      await context.outbound.acknowledge(item.id, held.token);
    }
    return undefined;
  }
  const making = makingOf(held.request) ?? deletingOf(held.request);
  if (making?.eventId !== eventIdFor(item.id)) throw unknownWrite(item);
  if (held.acknowledged) return undefined;
  await deleteEvent(
    held.change,
    making,
    context,
    await sessionFor(context, writing),
  );
  await settleDelete(held.change, context);
  return undefined;
}

async function remade(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  const { item } = change;
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    await settle(held, context, writing);
    return true;
  }
  const link = textOf(item, "google_id");
  const parts = link === undefined ? undefined : splitLink(link);
  if (parts === undefined) return false;
  if (typeof item.read_only_reason === "string") {
    throw decline(item, item.read_only_reason);
  }
  const session = await sessionFor(context, writing);
  const calendar = await calendarFor(session, parts.calendarId);
  if (calendar === undefined || !owned.has(calendar.role)) {
    throw decline(
      item,
      calendar === undefined
        ? "the account no longer has its calendar"
        : "the account can only read this calendar",
    );
  }
  const found = await session.api.event(parts.calendarId, parts.eventId);
  if (found !== "gone" && found["status"] !== "cancelled") {
    // The row took nothing that Google listed while it was in the bin.
    lookAgain(context.state, parts.calendarId, parts.eventId);
    return false;
  }
  if (
    textOf(item, "recurring_event_id") !== undefined &&
    (await context.isRevived(item))
  ) {
    // Google restored its series without this occurrence, which only a read may archive.
    lookAgain(context.state, parts.calendarId, parts.eventId);
    return false;
  }
  const event = found === "gone" ? undefined : answered(item, found);
  if (event === undefined) {
    if (textOf(item, "recurring_event_id") !== undefined) {
      throw decline(item, "Google Calendar no longer has the occurrence");
    }
  } else {
    const reason = uneditable(event, calendar);
    if (reason !== undefined) throw decline(item, reason);
  }
  const shown =
    event === undefined || bare(event, calendar) ? undefined : event;
  const refused = await refusedLines(change, parts, calendar, session);
  const isAsItWas = refused.length > 0;
  const allowed = isAsItWas
    ? { ...change, changed: new Set<string>() }
    : change;
  const mapped = new Set(context.written(eventType));
  const fields =
    shown === undefined
      ? fromRow(change, event?.raw ?? {}, calendar, mapped, isAsItWas)
      : patchOf(allowed.changed, item, shown, calendar);
  const plan = planRestored(allowed, shown, fields, calendar, session.now());
  const replaced =
    shown &&
    (await replacedAsBack(
      item,
      shown,
      fields,
      plan,
      calendar,
      session,
      context,
    ));
  try {
    await sendOver(
      item,
      { ...plan, replaced },
      () =>
        // A restore is tried for an event Google answers as gone: do not skip it.
        session.api.patch(
          parts.calendarId,
          parts.eventId,
          {
            ...fields,
            ...(plan &&
              !isSameLines(plan.lines, shown?.recurrence ?? []) && {
                recurrence: plan.lines,
              }),
            status: sentStatus(item, allowed.changed),
          },
          event === undefined ? undefined : text(event.raw, "etag"),
        ),
      context,
    );
  } catch (error) {
    if (lostSplit(error, parts.eventId)) {
      return splitAgain(
        change,
        parts,
        calendar,
        plan,
        session,
        context,
        writing,
      );
    }
    if (
      event !== undefined &&
      cancellationOf(event) !== undefined &&
      error instanceof GoogleError &&
      error.status === 400
    ) {
      // Google answers so for an occurrence that its series let go of (live calendar, 2026-12-26). Only a read may archive the row.
      lookAgain(context.state, parts.calendarId, parts.eventId);
      throw decline(
        item,
        "Google Calendar let go of the occurrence when its series was moved or restored. If its date is called off too, take the date's EXDATE out of the recurrence of the series to have it again.",
      );
    }
    if (event !== undefined || !isGone(error)) throw error;
    // The id is gone for good, so the event is made anew under the row's.
    const making = makingFor(
      item,
      calendar,
      change.changed,
      undefined,
      plan?.lines,
    );
    await sendOver(
      item,
      plan,
      () => make(change, making, context, writing),
      context,
    );
    return true;
  }
  if (isAsItWas) throw decline(item, refused.join("; "));
  return true;
}

// A restored series brings back its changed occurrences, but for those called off.
async function replacedAsBack(
  item: Item,
  series: GoogleEvent,
  fields: Json,
  plan: Restored | undefined,
  calendar: CalendarInfo,
  session: Session,
  context: WriteContext,
): Promise<string | undefined> {
  if (textsReplaced(series, fields).length === 0) return undefined;
  const calledOff = new Set(
    datesIn(plan?.lines ?? [], calendar.zone).map(keyOf),
  );
  const back = (await session.api.inventory(calendar.id, true)).filter(
    (raw) => {
      const event = eventOf(raw);
      const at = event && cancellationOf(event);
      return at !== undefined && !calledOff.has(keyOf(at));
    },
  );
  return replacedMessage(
    item,
    series,
    fields,
    back,
    calendar,
    session,
    context,
  );
}

// Why a restored series comes back as it was: it would stop repeating, or Marfa may not change the occurrence of a date that the person put back.
async function refusedLines(
  change: Change,
  { calendarId, eventId }: { calendarId: string; eventId: string },
  calendar: CalendarInfo,
  session: Session,
): Promise<string[]> {
  const agreed = change.changed.has("recurrence") ? agreedOn(change) : [];
  const row = linesOf(change.item.properties["recurrence"]);
  if (rulesIn(row).length === 0 && rulesIn(agreed ?? []).length > 0)
    return ["it would stop repeating; end a series in Google Calendar itself"];
  const left = new Set(datesIn(row, calendar.zone).map(keyOf));
  const back = new Set(
    datesIn(agreed ?? [], calendar.zone)
      .map(keyOf)
      .filter((key) => !left.has(key)),
  );
  if (back.size === 0) return [];
  return (await session.api.inventory(calendarId)).flatMap((raw) => {
    const one = eventOf(raw);
    const at = one && cancellationOf(one);
    if (one?.recurringEventId !== eventId || at === undefined) return [];
    const reason = uneditable(one, calendar);
    return reason === undefined || !back.has(keyOf(at))
      ? []
      : `the occurrence at ${startParam(at)} is not to be brought back, since ${reason}`;
  });
}

type Restored = SeriesPlan & { readonly lines: string[] };

// The lines of a series as it was deleted, with what the person changed since. Every date it skips is among them, since Google brings back each one it had cancelled by name.
function planRestored(
  change: Change,
  shown: GoogleEvent | undefined,
  fields: Json,
  calendar: CalendarInfo,
  now: number,
): Restored | undefined {
  const { beforeTrash } = change;
  const kept = isJson(beforeTrash) ? beforeTrash : undefined;
  const held = linesOf(kept?.["own"]);
  const last =
    held.length > 0 ? held : linesOf(change.item.properties["recurrence"]);
  // A deleted series can be shown without the lines it had.
  const isUntold = shown === undefined || held.length > 0;
  const lines = shown?.recurrence ?? [];
  const known = lines.length === 0 && isUntold ? rulesIn(last) : lines;
  const own = known.length === 0 ? [] : [...known, ...last.filter(isExdate)];
  const start = object(shown?.raw, "start") ?? object(kept, "start");
  const to = startOf(object(fields, "start") ?? start, calendar.zone);
  const from = startOf(start, calendar.zone) ?? to;
  const event = eventOf({ id: "restored", start, recurrence: own });
  if (!from || !to || !event) return undefined;
  const plan = planSeries(change, event, [], from.zone, now, {
    from,
    to,
    calendar,
  });
  const { lost, ...rest } = plan;
  return {
    ...rest,
    ...(lost && isMoved(from, to) && { lost }),
    lines: plan.lines ?? own,
  };
}

function answered(item: Item, raw: Json): GoogleEvent {
  const event = eventOf(raw);
  if (event === undefined) {
    throw new Refused(`Google Calendar answered no event for ${named(item)}`);
  }
  return event;
}

// Only the id of a deleted event is sure to be there, though the organizer's calendar keeps its details (Events reference, 2026-07-07): one that still has its times shows the rest as it is.
function bare(event: GoogleEvent, calendar: CalendarInfo): boolean {
  return timesAtGoogle(event, calendar) === undefined;
}

// All the row holds goes with the status in one request: once the event is live, the next read takes what it lacks as cleared in Google.
// Where the change is to be declined, only what the person left alone goes.
function fromRow(
  { changed, item }: Change,
  raw: Json,
  calendar: CalendarInfo,
  mapped: ReadonlySet<string>,
  isDeclined: boolean,
): Record<string, unknown> {
  const text = missingText(changed, item, raw);
  const times = rowTimes(item, calendar, changed, mapped);
  if (isDeclined) {
    const moved = timeFields.some((field) => changed.has(field));
    return { ...text, ...(!moved && times) };
  }
  const lines = linesOf(item.properties["recurrence"]);
  return {
    ...text,
    ...textPatch(changed, item, undefined),
    ...times,
    ...(lines.length > 0 && { recurrence: lines }),
  };
}

// A refusal does not prove the restore never landed: the piece is made only while Google still holds it deleted, so the two are never both live.
async function splitAgain(
  change: Change,
  parts: { calendarId: string; eventId: string },
  calendar: CalendarInfo,
  plan: Restored | undefined,
  session: Session,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  const held = await session.api.event(parts.calendarId, parts.eventId);
  if (held !== "gone" && held["status"] !== "cancelled") return false;
  // Google's own lines leave out each occurrence it cancelled by name.
  if (
    linesOf(change.item.properties["recurrence"]).length === 0 &&
    !context.written(eventType).includes("recurrence")
  ) {
    throw decline(
      change.item,
      "Google does not bring back this part of a split series, and its row doesn't hold the dates it skips",
    );
  }
  const making = makingFor(
    change.item,
    calendar,
    change.changed,
    held === "gone" ? undefined : eventOf(held),
    plan?.lines,
  );
  await sendOver(
    change.item,
    plan,
    () => make(change, making, context, writing),
    context,
  );
  return true;
}

// Google's id for the later part of a split series: the first part's id, `_R` and when the split begins.
// An id given at a create takes no `_`, so no event this connector makes has one.
const splitPiece = /_R\d{8}(?:T\d{6}Z?)?$/;

// Narrow on purpose: a 400 for any other event is a refusal, since making it anew would drop what Google holds of it.
// No Google page names this 400 for a deleted `_R` piece, and a live calendar has not shown it (2026-12-05).
function lostSplit(error: unknown, eventId: string): boolean {
  return (
    error instanceof GoogleError &&
    error.status === 400 &&
    splitPiece.test(eventId)
  );
}

// --- The safety stop ----------------------------------------------------------

/** The events of one calendar a batch would delete, among those it holds. */
interface Deleting {
  readonly title: string;
  /** The events deleted, each as `<calendar id>/<event id>`, and whether a
   *  trash sends it. */
  readonly doomed: readonly { id: string; trashed: boolean }[];
  readonly live: number;
}

/**
 * The events a batch of changes would delete in Google, by calendar, every
 * calendar included, so a confirmation names the whole batch.
 *
 * A calendar with no more than `deleteLimit` deletes cannot be held, so it is
 * not read: its deletes are the rows named, and its size is their count.
 *
 * On a larger calendar, only a delete Marfa would send counts. None is sent for:
 * - a row Marfa may not change, or one on a calendar Google answers the
 *   account no longer has, or one it can only read;
 * - an event Google no longer holds, such as one a create that got no answer
 *   never made;
 * - an event `deleteEvent` would decline as Google holds it now, such as one
 *   that gained a guest since Marfa read it, or one restored there since its
 *   delete.
 *
 * A calendar one listing left out is counted while Google still has it, since
 * the delete is sent then. An event named by both a trash and a purge is one
 * delete.
 */
async function deleting(
  changes: readonly Change[],
  context: WriteContext,
  writing: Writing,
): Promise<Deleting[]> {
  const byCalendar = new Map<string, Map<string, Change>>();
  for (const change of changes) {
    const parts = deletedBy(change.item, context);
    if (parts === undefined) continue;
    const ids = byCalendar.get(parts.calendarId) ?? new Map<string, Change>();
    if (ids.get(parts.eventId)?.kind !== "trashed") {
      ids.set(parts.eventId, change);
    }
    byCalendar.set(parts.calendarId, ids);
  }
  const found: Deleting[] = [];
  const large: [string, Map<string, Change>][] = [];
  for (const [calendarId, ids] of byCalendar) {
    if (ids.size > deleteLimit) {
      large.push([calendarId, ids]);
      continue;
    }
    found.push({
      title: calendarId,
      doomed: [...ids].map(([id, { kind }]) => ({
        id: linkOf(calendarId, id),
        trashed: kind === "trashed",
      })),
      live: ids.size,
    });
  }
  if (large.length === 0) return found;
  const session = await sessionFor(context, writing);
  for (const [calendarId, ids] of large) {
    const calendar = await calendarFor(session, calendarId);
    if (calendar === undefined || !owned.has(calendar.role)) continue;
    const live = new Map<string, GoogleEvent>();
    const changed = new Map<string, Json[]>();
    for (const raw of await session.api.inventory(calendarId)) {
      const event = eventOf(raw);
      if (event === undefined) continue;
      if (event.status !== "cancelled") live.set(event.id, event);
      if (event.recurringEventId !== undefined) {
        const of = changed.get(event.recurringEventId) ?? [];
        of.push(raw);
        changed.set(event.recurringEventId, of);
      }
    }
    const doomed = [...ids].filter(([id, change]) => {
      const event = live.get(id);
      return (
        event !== undefined &&
        !wasRestored(change, context) &&
        !isBackSince(
          context.outbound.get(change.item.id),
          versionOf(event.raw),
        ) &&
        !isBackAfterTrash(change, text(event.raw, "updated")) &&
        deleteRefused(event, calendar, changed.get(id) ?? []) === undefined
      );
    });
    const { items } = await context.inspect(calendarType, {
      links: [calendarId],
    });
    found.push({
      title: calledBy(calendar.title, items[0]?.id),
      doomed: doomed.map(([id, { kind }]) => ({
        id: linkOf(calendarId, id),
        trashed: kind === "trashed",
      })),
      live: live.size,
    });
  }
  return found;
}

/** The event a row's trash or purge deletes: the one an unanswered create
 *  made under the row's own id, or the one the row is linked to. A changed
 *  occurrence whose change has not landed deletes none. */
function deletedBy(
  item: Item,
  context: WriteContext,
): { calendarId: string; eventId: string } | undefined {
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    return held.acknowledged
      ? undefined
      : (makingOf(held.request) ?? deletingOf(held.request));
  }
  if (typeof item.read_only_reason === "string") return undefined;
  const link = textOf(item, "google_id");
  return link === undefined ? undefined : splitLink(link);
}

/**
 * Holds a batch of trashes and purges that would delete more than
 * `deleteLimit` events of one calendar and more than a quarter of the events
 * it holds, or more than 100 of them, unless `google_calendar_confirm_deletes`
 * names that batch.
 */
export async function preflight(
  changes: readonly Change[],
  context: PreflightContext<typeof settings>,
  writing: Writing,
): Promise<void> {
  const found = await deleting(changes, context, writing);
  context.holdDeletes({
    vendor: "Google Calendar",
    things: "events",
    limit: deleteLimit,
    from: found.map((one) => ({
      where: `on ${one.title}`,
      size: one.live,
      deletes: one.doomed,
    })),
  });
}
