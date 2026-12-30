import {
  journaledDelete,
  withoutAddresses,
  type Entry,
  type JsonValue,
} from "@withmarfa/connector";
import {
  htmlToMarkdown,
  markdownToHtml,
  NotConvertible,
} from "@withmarfa/connector/markdown";
import { flag, isJson, list, object, text, type Json } from "./api.js";
import { calendarType, childOf, eventType, inCalendar } from "./config.js";
import { msOf, type Start } from "./move.js";
import type { Cancellation } from "./recurrence.js";
import { clockAt, dayStart, iso, nextDay, validZone } from "./time.js";

export interface CalendarInfo {
  readonly id: string;
  readonly title: string;
  readonly zone: string;
  readonly role: string;
  readonly description: string | undefined;
  readonly primary: boolean;
  readonly color: string | undefined;
}

function markdownOf(value: string): string | undefined {
  try {
    return htmlToMarkdown(value);
  } catch (error) {
    if (error instanceof NotConvertible) return undefined;
    throw error;
  }
}

// Google lets a description hold HTML; the row's body is Markdown, so HTML is converted.
export function descriptionOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const markdown = markdownOf(value);
  return markdown === undefined || markdown === "" ? undefined : markdown;
}

export function descriptionToGoogle(markdown: string): string {
  return markdownToHtml(markdown);
}

// Both are read back as Markdown, so formatting Google keeps differently, such as a line break, is no change and never rewrites the formatted description.
export function sameDescription(
  sent: string,
  held: string | undefined,
): boolean {
  const there = markdownOf(held ?? "");
  const here = markdownOf(sent);
  return there === undefined || here === undefined
    ? sent === (held ?? "")
    : here === there;
}

export const owned = new Set(["owner", "writer"]);

export function zoneOf(...names: (string | undefined)[]): string {
  for (const name of names) {
    if (name !== undefined && validZone(name)) return name;
  }
  return "UTC";
}

export function calendarOf(item: Json): CalendarInfo | undefined {
  const id = text(item, "id");
  if (id === undefined) return undefined;
  const title = text(item, "summaryOverride") ?? text(item, "summary") ?? id;
  return {
    id,
    title,
    zone: zoneOf(text(item, "timeZone")),
    role: text(item, "accessRole") ?? "reader",
    description: descriptionOf(text(item, "description")),
    primary: flag(item, "primary") === true,
    color: text(item, "backgroundColor"),
  };
}

/**
 * What a condition calls a calendar: by its item in Marfa where its title holds
 * an address, as that of a main calendar does.
 */
export function calledBy(title: string, itemId: string | undefined): string {
  if (withoutAddresses(title) === title) return title;
  return itemId === undefined
    ? "A calendar that Marfa has no item for"
    : `Calendar ${itemId}`;
}

export function calendarEntry(account: string, calendar: CalendarInfo): Entry {
  return {
    source_id: `${account}:${calendar.id}`,
    properties: {
      title: calendar.title,
      description: calendar.description,
      calendar_id: calendar.id,
      timezone: calendar.zone,
      access_role: calendar.role,
      primary: calendar.primary,
      color: calendar.color,
    },
  };
}

export const untitled = "(No title)";

// The calendar is part of the link: one event id can sit on two calendars.
export function linkOf(calendarId: string, eventId: string): string {
  return `${calendarId}/${eventId}`;
}

// Until answered the read leaves that event alone: the write links it, and a row read for it would be a second one.
export interface Making {
  readonly calendarId: string;
  readonly eventId: string;
  readonly body: Readonly<Record<string, JsonValue>>;
}

export function makingOf(request: JsonValue): Making | undefined {
  if (!isJson(request)) return undefined;
  const { calendarId, eventId, body } = request;
  if (
    typeof calendarId !== "string" ||
    typeof eventId !== "string" ||
    !isJson(body)
  ) {
    return undefined;
  }
  return request as unknown as Making;
}

export function deletingOf(
  request: JsonValue,
): Pick<Making, "calendarId" | "eventId"> | undefined {
  const sent = journaledDelete({ request });
  const [calendarId, eventId] = [sent?.["calendarId"], sent?.["eventId"]];
  return typeof calendarId === "string" && typeof eventId === "string"
    ? { calendarId, eventId }
    : undefined;
}

// Until it lands the read leaves the occurrence's row alone: Google still holds it as it was, possibly cancelled.
export interface Replacing {
  readonly calendarId: string;
  readonly seriesId: string;
  readonly eventId: string;
  readonly fields: Readonly<Record<string, JsonValue>>;
  readonly etag: string | null;
}

export function replacingOf(request: JsonValue): Replacing | undefined {
  if (!isJson(request)) return undefined;
  const { calendarId, seriesId, eventId, fields, etag } = request;
  if (
    typeof calendarId !== "string" ||
    typeof seriesId !== "string" ||
    typeof eventId !== "string" ||
    !isJson(fields) ||
    (etag !== null && typeof etag !== "string")
  ) {
    return undefined;
  }
  return request as unknown as Replacing;
}

export function splitLink(
  link: string,
): { calendarId: string; eventId: string } | undefined {
  const at = link.lastIndexOf("/");
  if (at <= 0 || at === link.length - 1) return undefined;
  return { calendarId: link.slice(0, at), eventId: link.slice(at + 1) };
}

export interface Moment {
  readonly date: string | undefined;
  readonly dateTime: string | undefined;
  readonly timeZone: string | undefined;
}

export function momentOf(value: Json | undefined): Moment | undefined {
  if (value === undefined) return undefined;
  const date = text(value, "date");
  const dateTime = text(value, "dateTime");
  if (date === undefined && dateTime === undefined) return undefined;
  return { date, dateTime, timeZone: text(value, "timeZone") };
}

export function startOf(
  value: Json | undefined,
  zone: string,
): Start | undefined {
  const { date, dateTime, timeZone } = momentOf(value) ?? {};
  const own = zoneOf(timeZone, zone);
  if (date !== undefined)
    return { zone: own, allDay: true, start: { kind: "day", day: date } };
  const ms = Date.parse(dateTime ?? "");
  return Number.isFinite(ms)
    ? { zone: own, allDay: false, start: { kind: "instant", ms } }
    : undefined;
}

export interface GoogleEvent {
  readonly raw: Json;
  readonly id: string;
  readonly status: string;
  readonly recurringEventId: string | undefined;
  readonly kind: string;
  readonly recurrence: readonly string[];
  readonly originalStartTime: Moment | undefined;
}

export function eventOf(raw: Json): GoogleEvent | undefined {
  const id = text(raw, "id");
  if (id === undefined) return undefined;
  return {
    raw,
    id,
    status: text(raw, "status") ?? "confirmed",
    recurringEventId: text(raw, "recurringEventId"),
    kind: text(raw, "eventType") ?? "default",
    recurrence: list(raw, "recurrence").filter(
      (one): one is string => typeof one === "string",
    ),
    originalStartTime: momentOf(object(raw, "originalStartTime")),
  };
}

export function appointment(event: GoogleEvent): boolean {
  return event.kind !== "workingLocation";
}

// An event with a guest other than the account is someone else's to agree to: Marfa leaves it alone even where Google would let the account change it.
export function uneditable(
  event: GoogleEvent,
  calendar: Pick<CalendarInfo, "role">,
): string | undefined {
  if (!owned.has(calendar.role))
    return "the account can only read this calendar";
  if (event.kind !== "default") return `Google reserves ${event.kind} events`;
  if (flag(event.raw, "locked") === true) return "the event is locked";
  const organizer = object(event.raw, "organizer");
  if (organizer !== undefined && flag(organizer, "self") !== true) {
    return "someone else organizes the event";
  }
  const others = list(event.raw, "attendees").some(
    (one) => !isJson(one) || flag(one, "self") !== true,
  );
  if (others) return "the event has guests other than the account";
  return undefined;
}

function person(value: unknown): Json | undefined {
  if (!isJson(value)) return undefined;
  const email = text(value, "email");
  const name = text(value, "displayName");
  const flags = ["self", "organizer", "optional", "resource"] as const;
  const out: Record<string, unknown> = {};
  if (email !== undefined) out["email"] = email;
  if (name !== undefined) out["name"] = name;
  for (const one of flags) if (flag(value, one) === true) out[one] = true;
  return Object.keys(out).length === 0 ? undefined : out;
}

function guest(value: unknown): Json | undefined {
  const base = person(value);
  if (base === undefined || !isJson(value)) return undefined;
  const response = text(value, "responseStatus");
  return response === undefined ? base : { ...base, response };
}

const responses: ReadonlyMap<string, string> = new Map([
  ["needsAction", "needs_action"],
  ["accepted", "accepted"],
  ["declined", "declined"],
  ["tentative", "tentative"],
]);

// An address Marfa's `email` kind takes: one local part, one `@`, a dotted
// domain, no spaces. A guest's other address-like text is left out, not sent.
const address = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

function attendee(value: unknown): Json | undefined {
  if (!isJson(value)) return undefined;
  const email = text(value, "email");
  const name = text(value, "displayName");
  const response = responses.get(text(value, "responseStatus") ?? "");
  const out: Record<string, unknown> = {};
  if (name !== undefined && name !== "") out["name"] = name;
  if (email !== undefined && address.test(email)) out["email"] = email;
  if (Object.keys(out).length === 0) return undefined;
  if (response !== undefined) out["response"] = response;
  return out;
}

function httpsUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

// The first https video entry point, else hangoutLink; a phone, SIP or "more" entry point is not a link to join.
function conferenceUrlOf(raw: Json): string | undefined {
  for (const one of list(object(raw, "conferenceData"), "entryPoints")) {
    if (!isJson(one) || text(one, "entryPointType") !== "video") continue;
    const url = httpsUrl(text(one, "uri"));
    if (url !== undefined) return url;
  }
  return httpsUrl(text(raw, "hangoutLink"));
}

export function timesOf(event: GoogleEvent, calendar: CalendarInfo) {
  const start = momentOf(object(event.raw, "start"));
  const end = momentOf(object(event.raw, "end"));
  if (start === undefined) return undefined;
  if (start.date !== undefined) {
    const zone = zoneOf(start.timeZone, calendar.zone);
    const first = dayStart(zone, start.date);
    if (first === undefined) return undefined;
    const after =
      end?.date === undefined ? undefined : dayStart(zone, end.date);
    const last =
      after !== undefined && after > first
        ? after
        : dayStart(zone, nextDay(start.date));
    if (last === undefined) return undefined;
    return {
      allDay: true,
      zone,
      endZone: undefined,
      first,
      last,
    } as const;
  }
  if (start.dateTime === undefined) return undefined;
  const first = Date.parse(start.dateTime);
  if (!Number.isFinite(first)) return undefined;
  const zone = zoneOf(start.timeZone, calendar.zone);
  const parsed = end?.dateTime === undefined ? first : Date.parse(end.dateTime);
  const last = Number.isFinite(parsed) && parsed >= first ? parsed : first;
  const endsIn = zoneOf(end?.timeZone, zone);
  return {
    allDay: false,
    zone,
    endZone:
      end?.timeZone !== undefined && endsIn !== zone ? endsIn : undefined,
    first,
    last,
  } as const;
}

export interface Listed {
  readonly at: Cancellation;
  readonly title?: string;
  readonly isOver: boolean;
}

/** Dates for a condition, those still to come first, since the kit cuts one at 500 characters. */
export function listed(dates: readonly Listed[], zone: string): string {
  const sorted = [...dates].sort((a, b) => msOf(a.at) - msOf(b.at));
  const some = (label: string, of: readonly Listed[]) => {
    const texts = of.map(({ at, title }) => {
      const date =
        at.kind === "day"
          ? at.day
          : iso(clockAt(zone, at.ms)).slice(0, 16).replace("T", " ");
      return title === undefined ? date : `"${title}" ${date}`;
    });
    return texts.length === 0 ? [] : [`${label}: ${texts.join(", ")}.`];
  };
  return [
    ...(dates.some(({ at }) => at.kind === "instant")
      ? [`Times are in ${zone}.`]
      : []),
    ...some(
      "Still to come",
      sorted.filter(({ isOver }) => !isOver),
    ),
    ...some("Past", sorted.filter(({ isOver }) => isOver).reverse()),
  ].join(" ");
}

export function counted(count: number, what: string): string {
  return `${String(count)} ${what}${count === 1 ? "" : "s"}`;
}

// A date-only original start of an all-day series is midnight of that date in the series' zone.
export function originalStartOf(
  event: GoogleEvent,
  zone: string,
): number | undefined {
  const original = event.originalStartTime;
  if (original === undefined) return undefined;
  if (original.dateTime !== undefined) {
    const ms = Date.parse(original.dateTime);
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (original.date === undefined) return undefined;
  return dayStart(zoneOf(original.timeZone, zone), original.date);
}

export interface Mapped {
  readonly entry: Entry;
  readonly startMs: number;
  readonly zone: string;
}

// An all-day event is the local midnights of its dates in the event's own or the calendar's zone, never this process's.
export function eventEntry(
  account: string,
  calendar: CalendarInfo,
  event: GoogleEvent,
  recurrence?: readonly string[],
): Mapped | undefined {
  const times = timesOf(event, calendar);
  if (times === undefined) return undefined;
  const link = linkOf(calendar.id, event.id);
  const raw = event.raw;
  const original =
    event.recurringEventId === undefined
      ? undefined
      : originalStartOf(event, calendar.zone);
  const guests = list(raw, "attendees")
    .map(guest)
    .filter((one): one is Json => one !== undefined);
  const attendees = list(raw, "attendees")
    .map(attendee)
    .filter((one): one is Json => one !== undefined);
  const status =
    text(raw, "status") === "tentative" ? "tentative" : "confirmed";
  const connections: Record<string, { type: string; id: string }[]> = {
    [inCalendar]: [{ type: calendarType, id: calendar.id }],
  };
  if (event.recurringEventId !== undefined) {
    connections[childOf] = [
      { type: eventType, id: linkOf(calendar.id, event.recurringEventId) },
    ];
  }
  return {
    startMs: times.first,
    zone: times.zone,
    entry: {
      source_id: `${account}:${link}`,
      properties: {
        title: text(raw, "summary") ?? untitled,
        description: descriptionOf(text(raw, "description")),
        starts_at: iso(times.first),
        ends_at: iso(times.last),
        all_day: times.allDay ? true : undefined,
        timezone: times.zone,
        end_timezone: times.endZone,
        recurrence:
          recurrence !== undefined && recurrence.length > 0
            ? [...recurrence]
            : undefined,
        original_starts_at: original === undefined ? undefined : iso(original),
        status,
        place: text(raw, "location"),
        url: text(raw, "htmlLink"),
        google_id: link,
        calendar_id: calendar.id,
        recurring_event_id: event.recurringEventId,
        organizer: person(object(raw, "organizer")),
        attendees: attendees.length === 0 ? undefined : attendees,
        guests: guests.length === 0 ? undefined : guests,
        event_kind: event.kind,
        visibility: text(raw, "visibility"),
        ical_uid: text(raw, "iCalUID"),
        etag: text(raw, "etag"),
        conference_url: conferenceUrlOf(raw),
      },
      readOnlyReason: uneditable(event, calendar),
      occurred_at: iso(times.first),
      changed_at: text(raw, "updated"),
      connections,
    },
  };
}
