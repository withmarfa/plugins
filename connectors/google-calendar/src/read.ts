import { createHash } from "node:crypto";
import type {
  Entry,
  Item,
  RunContext,
  ScopedRunContext,
  State,
} from "@withmarfa/connector";
import { GoogleError, type Access } from "@withmarfa/google";
import {
  CalendarApi,
  isJson,
  object,
  text,
  tokenExpired,
  type Json,
  type Listing,
} from "./api.js";
import {
  birthdays,
  calendarType,
  settings,
  eventsScope,
  eventType,
} from "./config.js";
import {
  appointment,
  calendarEntry,
  calledBy,
  calendarOf,
  counted,
  deletingOf,
  eventEntry,
  eventOf,
  linkOf,
  listed,
  makingOf,
  owned,
  replacingOf,
  splitLink,
  startOf,
  timesOf,
  untitled,
  zoneOf,
  type CalendarInfo,
  type GoogleEvent,
} from "./events.js";
import { msOf } from "./move.js";
import {
  carried,
  cancellationOf,
  keyOf,
  withCancellations,
  type Cancellation,
} from "./recurrence.js";
import { iso } from "./time.js";

export type Context = RunContext<typeof settings>;
type Scoped = ScopedRunContext<typeof settings>;

// Bumped when the way events are read changes, so every calendar is read whole once more.
const version = 3;
const day = 86_400_000;
const horizonYears = 5;

interface Progress {
  token?: string;
  shape: string;
  deferred?: string[];
}

type Calendars = Record<string, Progress>;

function progressOf(value: unknown): Calendars {
  const out: Calendars = {};
  if (!isJson(value)) return out;
  for (const [id, one] of Object.entries(value)) {
    if (!isJson(one) || typeof one["shape"] !== "string") continue;
    out[id] = {
      shape: one["shape"],
      ...(typeof one["token"] === "string" && { token: one["token"] }),
      ...(Array.isArray(one["deferred"]) && {
        deferred: one["deferred"].filter(
          (id): id is string => typeof id === "string",
        ),
      }),
    };
  }
  return out;
}

// Google's sync token lists an event once, so the next read is told to ask for it.
export function lookAgain(
  state: State,
  calendarId: string,
  eventId: string,
): void {
  const calendars = progressOf(state.get("calendars"));
  const kept = calendars[calendarId];
  if (kept === undefined) return;
  kept.deferred = [...new Set([...(kept.deferred ?? []), eventId])];
  state.setFromRead("calendars", calendars);
}

type HeldEvent = Pick<Item, "properties">;

function linkIn(item: HeldEvent): string | undefined {
  const link = item.properties["google_id"];
  return typeof link === "string" ? link : undefined;
}

const calendarIn = (item: HeldEvent): string | undefined =>
  splitLink(linkIn(item) ?? "")?.calendarId;

class Holdings {
  private rows: Promise<Map<string, HeldEvent[]>> | undefined;

  constructor(private readonly context: Context) {}

  async of(calendarId: string): Promise<readonly HeldEvent[]> {
    this.rows ??= this.context
      .held(eventType, { state: "active" })
      .then(({ rows: landed, waiting }) => {
        const byCalendar = new Map<string, HeldEvent[]>();
        for (const item of [...landed, ...waiting]) {
          const link = linkIn(item);
          const parts = link === undefined ? undefined : splitLink(link);
          if (parts === undefined) continue;
          const rows = byCalendar.get(parts.calendarId) ?? [];
          rows.push(item);
          byCalendar.set(parts.calendarId, rows);
        }
        return byCalendar;
      });
    return (await this.rows).get(calendarId) ?? [];
  }
}

export const calendarChecks = [
  "calendar-refused:",
  "calendar-unconfirmed:",
  "calendar-progress:",
  "events-skipped:",
  "events-deferred:",
  "read-only-calendar-unknown:",
] as const;

function unreachedCalendar(context: Pick<Context, "log">, id: string): void {
  context.log.unreached({
    keys: [
      `calendar-refused:${id}`,
      `events-skipped:${id}`,
      `events-deferred:${id}`,
      `calendar-progress:${id}`,
    ],
  });
}

interface Listed {
  readonly chosen: Map<string, CalendarInfo>;
  readonly onList: Set<string>;
}

function selection(
  items: readonly Json[],
  named: ReadonlySet<string>,
  context: Pick<Context, "log">,
): Listed {
  const listed: Listed = {
    chosen: new Map(),
    onList: new Set(),
  };
  let left = 0;
  for (const item of items) {
    const calendar = calendarOf(item);
    if (calendar === undefined) continue;
    if (item["deleted"] === true) continue;
    listed.onList.add(calendar.id);
    if (calendar.id === birthdays) continue;
    if (owned.has(calendar.role) || named.has(calendar.id)) {
      listed.chosen.set(calendar.id, calendar);
    } else left += 1;
  }
  for (const [at, id] of [...named].entries()) {
    if (!listed.onList.has(id)) {
      context.log.condition(
        `read-only-calendar-unknown:${id}`,
        `Calendar ${String(at + 1)} of the ${String(named.size)} that google_calendar_read_only_calendars names is not in the account's calendar list, so nothing is read for it.`,
      );
    }
  }
  if (left > 0) {
    context.log.info(
      `${String(left)} calendar${left === 1 ? " is" : "s are"} read only for this account and not named in google_calendar_read_only_calendars, so ${left === 1 ? "it is" : "they are"} not read`,
    );
  }
  return listed;
}

export interface Reading {
  readonly context: Context;
  readonly api: CalendarApi;
  readonly access: Access;
  readonly named: ReadonlySet<string>;
  readonly now: () => number;
}

interface Run extends Reading {
  readonly holdings: Holdings;
  readonly before: ReadonlySet<string>;
  readonly claimed: Set<string>;
  readonly called: (calendar: Pick<CalendarInfo, "id" | "title">) => string;
}

async function save(
  scoped: Scoped,
  context: Context,
  id: string,
  title: string,
  next: Progress | undefined,
): Promise<void> {
  // The kit takes no checkpoint on a run with hints, so the next scheduled
  // run reads from the same sync token again.
  if (context.hints !== undefined) return;
  const acknowledged = progressOf(scoped.state.get("calendars"));
  if (next === undefined) Reflect.deleteProperty(acknowledged, id);
  else acknowledged[id] = next;
  const result = await scoped.state.checkpoint("calendars", acknowledged);
  if (!result.committed) {
    context.log.condition(
      `calendar-progress:${id}`,
      `${title} was read but its progress could not be saved (${result.reason}), so it is read again on the next run.`,
    );
  }
}

export async function readCalendars(reading: Reading): Promise<void> {
  const { context, api, access } = reading;
  const { log } = context;
  const read = new Set<string | undefined>();
  context.unread(eventType, (row) => !read.has(calendarIn(row)));
  const listed = await api.calendars();
  const { chosen, onList } = selection(listed.items, reading.named, context);
  if (!access.has(eventsScope)) {
    log.unreached({
      prefixes: calendarChecks.filter(
        (one) => one !== "read-only-calendar-unknown:",
      ),
    });
    await context.upsert(
      calendarType,
      [...chosen.values()].map((one) => calendarEntry(access.account, one)),
    );
    return;
  }

  const heldCalendars = await context.held(calendarType, { state: "active" });
  const progress = progressOf(context.state.get("calendars"));
  const before = new Set<string>([
    ...[...heldCalendars.rows, ...heldCalendars.waiting].flatMap((row) => {
      const id = row.properties["calendar_id"];
      return typeof id === "string" ? [id] : [];
    }),
    ...Object.keys(progress),
  ]);
  const itemOf = new Map(
    heldCalendars.rows.map((row) => [row.properties["calendar_id"], row.id]),
  );
  const called: Run["called"] = ({ id, title }) =>
    calledBy(title, itemOf.get(id));
  const run: Run = {
    ...reading,
    called,
    holdings: new Holdings(context),
    before,
    claimed: new Set(),
  };

  // A run with hints may archive only what they name, so a calendar that
  // left the account waits for the schedule.
  for (const id of context.hints === undefined ? before : []) {
    if (chosen.has(id)) continue;
    if (!onList.has(id)) {
      // One listing that leaves a calendar out is not Google removing it.
      let found: Json | "gone";
      try {
        found = await api.calendar(id);
      } catch (error) {
        if (
          !(error instanceof GoogleError) ||
          !["refused", "passing", "quota"].includes(error.kind)
        ) {
          throw error;
        }
        log.condition(
          `calendar-unconfirmed:${id}`,
          `${called({ id, title: id })} is missing from the account's calendar list, and Google could not say whether it was removed (${error.message}), so it and its events are kept.`,
        );
        unreachedCalendar(context, id);
        continue;
      }
      if (found !== "gone" && found["deleted"] !== true) {
        log.info(
          `${called({ id, title: id })} is missing from the account's calendar list, but Google still has it there, so it and its events are kept`,
        );
        unreachedCalendar(context, id);
        continue;
      }
    }
    await leave(run, id);
  }

  for (const calendar of chosen.values()) {
    try {
      await syncCalendar(run, calendar, progress[calendar.id]);
      read.add(calendar.id);
    } catch (error) {
      if (!(error instanceof GoogleError) || error.kind !== "refused") {
        throw error;
      }
      log.condition(
        `calendar-refused:${calendar.id}`,
        `${called(calendar)} could not be read (${error.message}), so its rows are left as they are and the other calendars were read.`,
      );
      unreachedCalendar(context, calendar.id);
    }
  }
}

async function leave(run: Run, id: string): Promise<void> {
  const { context } = run;
  const scoped = context.forScope(`calendar:${id}`);
  const links = new Set(
    (await run.holdings.of(id)).flatMap((row) => {
      const link = linkIn(row);
      return link === undefined ? [] : [link];
    }),
  );
  await scoped.archive(eventType, [...links]);
  await scoped.archive(calendarType, [id]);
  const called = run.called({ id, title: id });
  await save(scoped, context, id, called, undefined);
  context.log.info(
    `${called} is no longer a calendar this connector reads, so it and its events are archived`,
  );
}

function shapeOf(context: Context, calendar: CalendarInfo): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        version,
        context.written(eventType),
        calendar.zone,
        calendar.role,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

interface Plan {
  readonly entries: Entry[];
  readonly ids: Map<string, string>;
  readonly archive: Set<string>;
  readonly skipped: string[];
}

async function syncCalendar(
  run: Run,
  calendar: CalendarInfo,
  kept: Progress | undefined,
): Promise<void> {
  const { context, api, access } = run;
  const scoped = context.forScope(`calendar:${calendar.id}`);
  await scoped.upsert(calendarType, [calendarEntry(access.account, calendar)]);
  const shape = shapeOf(context, calendar);
  let token = kept?.shape === shape ? kept.token : undefined;
  let answer: Listing | undefined;
  if (token !== undefined) {
    try {
      answer = await api.events(calendar.id, token);
    } catch (error) {
      if (!tokenExpired(error)) throw error;
      token = undefined;
    }
  }
  if (answer === undefined) {
    try {
      answer = await api.events(calendar.id);
    } catch (error) {
      // A page token that lapsed in the middle of a read: once more.
      if (!tokenExpired(error)) throw error;
      answer = await api.events(calendar.id);
    }
  }
  const whole = token === undefined;
  const waiting = waitingOn(context, calendar.id);
  const items = [...answer.items];
  const asked = new Set(
    items.flatMap((item) =>
      typeof item["id"] === "string" ? [item["id"]] : [],
    ),
  );
  const gone = new Set<string>();
  // The listing and these individual reads can advance independently.
  // A single lookup answers every reason for checking an unlisted event.
  const again = new Set(kept?.deferred);
  const deferred = new Set(again);
  const lookups = new Set(deferred);
  if (whole) {
    // A whole read lists what Google still holds: a row it does not list is
    // asked about, since only a deleted event may be archived.
    for (const row of await run.holdings.of(calendar.id)) {
      const link = linkIn(row);
      const parts = link === undefined ? undefined : splitLink(link);
      if (link === undefined || parts === undefined) continue;
      if (asked.has(parts.eventId) || waiting.has(parts.eventId)) continue;
      lookups.add(parts.eventId);
    }
  }
  // A sync token never lists again an event whose row Marfa refused, so one the
  // kit could not keep is asked for.
  for (const { key, whole: isKept } of scoped.waiting(eventType)) {
    const parts = splitLink(key);
    if (!isKept && parts?.calendarId === calendar.id)
      lookups.add(parts.eventId);
  }
  // A run a change in Marfa started names the events it waits to send, and
  // the kit sends only what this run read, so each is read from Google.
  for (const link of context.hints?.get(eventType) ?? []) {
    const parts = splitLink(link);
    if (parts?.calendarId === calendar.id) lookups.add(parts.eventId);
  }
  const refused = new Set<string>();
  for (const id of lookups) {
    if (waiting.has(id)) continue;
    deferred.delete(id);
    if (asked.has(id)) continue;
    try {
      const found = await api.event(calendar.id, id);
      if (found === "gone") gone.add(linkOf(calendar.id, id));
      else items.push(found);
    } catch (error) {
      if (!(error instanceof GoogleError) || error.kind !== "refused") {
        throw error;
      }
      deferred.add(id);
      refused.add(id);
    }
  }
  const plan = await planEvents(
    run,
    scoped,
    calendar,
    items,
    whole,
    gone,
    waiting,
    refused,
    again,
  );
  await withMoves(run, scoped, calendar.id, plan);
  if (plan.entries.length > 0) await scoped.upsert(eventType, plan.entries);
  const named = context.hints?.get(eventType);
  const archive = [...plan.archive].filter(
    (link) => context.hints === undefined || named?.has(link) === true,
  );
  if (archive.length > 0) {
    // The write that asked for one to be read again has said why.
    const unsaid = items.filter(({ id }) => !again.has(id as string));
    await sayDropped(run, scoped, calendar, unsaid, new Set(archive));
    await scoped.archive(eventType, archive);
  }
  if (plan.skipped.length > 0) {
    context.log.condition(
      `events-skipped:${calendar.id}`,
      `${String(plan.skipped.length)} event${plan.skipped.length === 1 ? "" : "s"} of ${run.called(calendar)} could not be read, such as ${plan.skipped.slice(0, 3).join(", ")}, so the calendar is read whole again on the next run.`,
    );
  }
  for (const id of waiting) if (asked.has(id)) deferred.add(id);
  context.unread(
    eventType,
    [...deferred, ...plan.skipped].map((id) => linkOf(calendar.id, id)),
  );
  if (deferred.size > 0) {
    const reasons: string[] = [];
    if (refused.size > 0)
      reasons.push(
        `Google refused the read for ${[...refused].slice(0, 3).join(", ")}. The connector will retry on the next run.`,
      );
    if (deferred.size > refused.size)
      reasons.push(
        "The connector will read events with pending writes once those writes settle.",
      );
    context.log.condition(
      `events-deferred:${calendar.id}`,
      `${run.called(calendar)} has ${String(deferred.size)} deferred event ${deferred.size === 1 ? "read" : "reads"}. ${reasons.join(" ")}`,
    );
  }
  await save(scoped, context, calendar.id, run.called(calendar), {
    shape,
    ...(plan.skipped.length === 0 &&
      answer.syncToken !== undefined && { token: answer.syncToken }),
    ...(deferred.size > 0 && { deferred: [...deferred] }),
  });
}

async function rowsOf(
  scoped: Pick<Scoped, "inspect">,
  links: readonly string[],
): Promise<Map<string, Item>> {
  if (links.length === 0) return new Map();
  const { items } = await scoped.inspect(eventType, { links });
  return new Map(
    items.flatMap((item) => {
      const link = linkIn(item);
      return item.state === "active" && link !== undefined
        ? [[link, item] as const]
        : [];
    }),
  );
}

async function maybeSeries(
  scoped: Scoped,
  links: readonly string[],
): Promise<boolean> {
  if (links.length === 0) return false;
  const { items, tombstones } = await scoped.inspect(eventType, { links });
  return (
    tombstones.length > 0 || items.some((item) => recurrenceOf(item).length > 0)
  );
}

function recurrenceOf(row: Item | undefined): string[] {
  const lines = row?.properties["recurrence"];
  return Array.isArray(lines)
    ? lines.filter((one): one is string => typeof one === "string")
    : [];
}

function waitingOn(context: Context, calendarId: string): Set<string> {
  const ids = new Set<string>();
  for (const intent of context.pendingOutbound()) {
    if (intent.acknowledged) continue;
    const target =
      makingOf(intent.request) ??
      replacingOf(intent.request) ??
      deletingOf(intent.request);
    if (target?.calendarId === calendarId) ids.add(target.eventId);
  }
  return ids;
}

interface Dropped {
  readonly event: GoogleEvent;
  readonly row: Item;
}

// Google lists an occurrence that its changed series has no date for as cancelled, and leaves out which series it was of (live calendar, 2026-12-26).
export async function droppedOf(
  scoped: Pick<Scoped, "inspect">,
  calendarId: string,
  items: readonly Json[],
): Promise<Map<string, Dropped[]>> {
  const link = (id: string) => linkOf(calendarId, id);
  const lone = items
    .flatMap((raw) => eventOf(raw) ?? [])
    .filter(
      (event) =>
        event.recurringEventId === undefined &&
        cancellationOf(event) !== undefined,
    );
  const rows = await rowsOf(
    scoped,
    lone.map(({ id }) => link(id)),
  );
  const dropped = new Map<string, Dropped[]>();
  for (const event of lone) {
    const row = rows.get(link(event.id));
    if (row === undefined) continue;
    const named = row.properties["recurring_event_id"];
    const series =
      typeof named === "string"
        ? named
        : event.id.slice(0, event.id.lastIndexOf("_"));
    dropped.set(series, [...(dropped.get(series) ?? []), { event, row }]);
  }
  return dropped;
}

async function sayDropped(
  { context, now }: Run,
  scoped: Scoped,
  calendar: CalendarInfo,
  items: readonly Json[],
  archive: ReadonlySet<string>,
): Promise<void> {
  const link = (id: string) => linkOf(calendar.id, id);
  const dropped = await droppedOf(scoped, calendar.id, items);
  const left = [...dropped.keys()].map(link).filter((one) => !archive.has(one));
  for (const [key, { id, properties }] of await rowsOf(scoped, left)) {
    const own = dropped.get(splitLink(key)?.eventId ?? "") ?? [];
    context.log.condition(
      `occurrences-dropped:${id}`,
      droppedMessage(
        properties["title"],
        own,
        calendar,
        now(),
        "the series no longer repeats then. Make the changes again on the new dates if you still need them",
      ),
    );
  }
}

export function droppedMessage(
  title: unknown,
  own: readonly Dropped[],
  calendar: CalendarInfo,
  now: number,
  why: string,
): string {
  const zone = zoneOf(
    ...own.map(({ event }) => text(object(event.raw, "start"), "timeZone")),
    calendar.zone,
  );
  const dates = own.flatMap(({ event }) => {
    const at =
      startOf(object(event.raw, "start"), zone)?.start ?? cancellationOf(event);
    if (at === undefined) return [];
    const last = timesOf(event, calendar)?.last ?? msOf(at);
    const title = text(event.raw, "summary") ?? untitled;
    return { at, title, isOver: last <= now };
  });
  return `Google Calendar dropped ${counted(own.length, "changed occurrence")} of "${typeof title === "string" ? title : untitled}", since ${why}. ${listed(dates, zone)}`;
}

function cancellationsOf(items: readonly Json[], id: string): Cancellation[] {
  return items.flatMap((raw) => {
    const event = eventOf(raw);
    if (event?.status !== "cancelled" || event.recurringEventId !== id)
      return [];
    const one = cancellationOf(event);
    return one === undefined ? [] : [one];
  });
}

async function planEvents(
  run: Run,
  scoped: Scoped,
  calendar: CalendarInfo,
  items: readonly Json[],
  whole: boolean,
  gone: ReadonlySet<string>,
  waiting: ReadonlySet<string>,
  refusedReads: ReadonlySet<string>,
  again: ReadonlySet<string>,
): Promise<Plan> {
  const { api, access } = run;
  const account = access.account;
  const plan: Plan = {
    entries: [],
    ids: new Map(),
    archive: new Set(gone),
    skipped: [],
  };
  const byId = new Map<string, GoogleEvent>();
  for (const item of items) {
    const event = eventOf(item);
    if (event !== undefined) byId.set(event.id, event);
  }
  const masters = new Map<string, GoogleEvent>();
  const others: GoogleEvent[] = [];
  const cancelled = new Map<string, Cancellation[]>();
  const restored = new Map<string, Cancellation[]>();
  const vanished = new Set<string>();
  for (const row of (await rowsOf(scoped, [...gone])).values()) {
    const series = row.properties["recurring_event_id"];
    if (typeof series === "string") vanished.add(series);
  }
  const touched = new Set<string>(vanished);
  const dropped = new Set<string>();
  const add = (
    into: Map<string, Cancellation[]>,
    series: string,
    event: GoogleEvent,
  ): void => {
    const one = cancellationOf(event);
    if (one !== undefined) into.set(series, [...(into.get(series) ?? []), one]);
    touched.add(series);
  };

  for (const event of byId.values()) {
    if (waiting.has(event.id)) {
      // Its series still takes Google's word on the occurrence.
      if (event.recurringEventId !== undefined) {
        add(
          event.status === "cancelled" ? cancelled : restored,
          event.recurringEventId,
          event,
        );
      }
      continue;
    }
    if (!appointment(event)) {
      plan.archive.add(linkOf(calendar.id, event.id));
      continue;
    }
    if (event.status === "cancelled") {
      plan.archive.add(linkOf(calendar.id, event.id));
      if (event.recurringEventId !== undefined) {
        add(cancelled, event.recurringEventId, event);
      } else dropped.add(event.id);
      continue;
    }
    if (event.recurringEventId !== undefined) {
      add(restored, event.recurringEventId, event);
      others.push(event);
    } else if (event.recurrence.length > 0) {
      masters.set(event.id, event);
      touched.add(event.id);
    } else others.push(event);
  }

  const push = (event: GoogleEvent, recurrence?: readonly string[]): void => {
    const mapped = eventEntry(account, calendar, event, recurrence);
    if (mapped === undefined) {
      plan.skipped.push(event.id);
      return;
    }
    plan.entries.push(mapped.entry);
    plan.ids.set(linkOf(calendar.id, event.id), event.id);
  };

  const seriesRows = await rowsOf(
    scoped,
    whole
      ? [...vanished].map((id) => linkOf(calendar.id, id))
      : [...touched].map((id) => linkOf(calendar.id, id)),
  );
  let inventory: readonly Json[] | undefined;
  for (const id of touched) {
    if (refusedReads.has(id)) continue;
    let master = masters.get(id);
    if (master === undefined) {
      if (byId.get(id)?.status === "cancelled") continue;
      const found = await api.event(calendar.id, id);
      const event = found === "gone" ? undefined : eventOf(found);
      if (event === undefined || event.status === "cancelled") {
        dropped.add(id);
        continue;
      }
      if (!appointment(event)) {
        plan.archive.add(linkOf(calendar.id, id));
        continue;
      }
      if (event.recurrence.length === 0) {
        others.push(event);
        continue;
      }
      master = event;
    }
    const first = eventEntry(account, calendar, master);
    if (first === undefined) {
      plan.skipped.push(master.id);
      continue;
    }
    const seen = cancelled.get(id) ?? [];
    let all: Cancellation[] = seen;
    if (run.context.hints !== undefined || again.has(id)) {
      // The row may hold the edit this run sends, or lack a date Google cancelled, so no cancellation is carried over from it: Google is asked for those of every year, once per calendar.
      if (!whole) {
        inventory ??= await api.inventory(calendar.id);
        all = [...seen, ...cancellationsOf(inventory, id)];
      }
    } else if (!whole || vanished.has(id)) {
      const latest = Math.max(
        ...seen.flatMap((one) => (one.kind === "instant" ? [one.ms] : [])),
        0,
      );
      const horizon = Math.max(
        Math.max(run.now(), first.startMs) + horizonYears * 365 * day,
        latest + day,
      );
      const asked = await api.cancelled(
        calendar.id,
        id,
        iso(first.startMs - day),
        iso(horizon),
      );
      const fromGoogle = cancellationsOf(asked, id);
      const back = new Set((restored.get(id) ?? []).map(keyOf));
      const before = carried(
        recurrenceOf(seriesRows.get(linkOf(calendar.id, id))),
        master.recurrence,
        first.zone,
        { ms: horizon, day: new Date(horizon).toISOString().slice(0, 10) },
      ).filter((one) => !back.has(keyOf(one)));
      all = [...seen, ...fromGoogle, ...before];
    }
    const unique = new Map(all.map((one) => [keyOf(one), one]));
    push(
      master,
      withCancellations(master.recurrence, [...unique.values()], first.zone),
    );
  }
  for (const event of others) push(event);
  for (const id of dropped) plan.archive.add(linkOf(calendar.id, id));
  // A series that is gone takes its changed occurrences with it. Google's cancellation carries no rule, so the row says which was a series, in any state, or a purged row may have been.
  const droppedLinks = [...dropped].map((id) => linkOf(calendar.id, id));
  const refused = new Set(scoped.waiting(eventType).map(({ key }) => key));
  if (
    droppedLinks.some((link) => refused.has(link)) ||
    (await maybeSeries(scoped, droppedLinks))
  ) {
    for (const row of await run.holdings.of(calendar.id)) {
      const series = row.properties["recurring_event_id"];
      const link = linkIn(row);
      if (typeof series === "string" && dropped.has(series) && link) {
        plan.archive.add(link);
      }
    }
  }
  return plan;
}

async function withMoves(
  run: Run,
  scoped: Scoped,
  calendarId: string,
  plan: Plan,
): Promise<void> {
  const others = [...run.before].filter((one) => one !== calendarId);
  if (others.length === 0 || plan.entries.length === 0) return;
  const links = [...plan.ids.keys()];
  const own = await scoped.known(eventType, links);
  const fresh = links.filter((link) => !own.has(link));
  if (fresh.length === 0) return;
  const candidates = fresh.flatMap((link) =>
    others.map((other) => linkOf(other, plan.ids.get(link) ?? "")),
  );
  const refused = new Set(scoped.waiting(eventType).map(({ key }) => key));
  const known = await scoped.known(eventType, candidates);
  const held = new Set(
    candidates.filter((link) => known.has(link) || refused.has(link)),
  );
  const moved = new Map<string, string>();
  for (const link of fresh) {
    const eventId = plan.ids.get(link) ?? "";
    for (const other of others) {
      const from = linkOf(other, eventId);
      if (!held.has(from) || run.claimed.has(from)) continue;
      let found: Json | "gone";
      try {
        found = await run.api.event(other, eventId);
      } catch (error) {
        if (error instanceof GoogleError && error.kind === "refused") continue;
        throw error;
      }
      if (found === "gone" || found["status"] === "cancelled") {
        run.claimed.add(from);
        moved.set(link, from);
        break;
      }
    }
  }
  if (moved.size === 0) return;
  plan.entries.splice(
    0,
    plan.entries.length,
    ...plan.entries.map((entry) => {
      const link = entry.properties["google_id"];
      const from = typeof link === "string" ? moved.get(link) : undefined;
      return from === undefined ? entry : { ...entry, movedFrom: [from] };
    }),
  );
}
