import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createResettingServer } from "./resetting-server.js";

type Json = Record<string, unknown>;

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | undefined;
  readonly ifMatch: string | undefined;
  readonly body: Json | undefined;
}

const prefix = "/calendar/v3";
const splitPiece = /_R\d{8}(?:T\d{6}Z?)?$/;

interface Stored {
  event: Json;
  version: number;
  // What said which occurrence it was, until its series had no date for it.
  dropped?: Pick<Json, "recurringEventId" | "originalStartTime">;
}

interface Failure {
  readonly match: (call: Call) => boolean;
  readonly status: number;
  readonly body?: Json;
}

const epoch = Date.UTC(2026, 8, 1, 8);

export class CalendarStub {
  readonly calls: Call[] = [];
  calendars: Json[] = [];
  // On the account's list, though one listing leaves them out.
  unlisted: Json[] = [];
  pageSize = 2500;
  // Google may answer a `GET` for a cancelled event as cancelled, or `410`.
  getsCancelled = false;
  // Answers what is not the Calendar API's, such as a sign-in's token.
  other:
    | ((path: string, body: string) => { status: number; body: unknown })
    | undefined;
  private readonly stores = new Map<string, Map<string, Stored>>();
  private readonly expired = new Map<string, number>();
  private readonly failures: Failure[] = [];
  private readonly losing: ((call: Call) => boolean)[] = [];
  // No change is stamped before this time, such as Marfa's.
  wall: () => number = () => epoch;
  private clock = 0;
  private server!: Server;
  url = "";

  async start(): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const { pathname } = new URL(request.url ?? "/", "http://stub");
        if (this.other !== undefined && !pathname.startsWith(prefix)) {
          const { status, body } = this.other(pathname, text);
          send(response, status, body);
          return;
        }
        this.handle(
          request,
          text === "" ? undefined : (JSON.parse(text) as Json),
          response,
        );
      });
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this;
  }

  private handle(
    request: import("node:http").IncomingMessage,
    body: Json | undefined,
    response: import("node:http").ServerResponse,
  ): void {
    const url = new URL(request.url ?? "/", "http://stub");
    const ifMatch = request.headers["if-match"];
    const call: Call = {
      method: request.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.authorization,
      ifMatch: typeof ifMatch === "string" ? ifMatch : undefined,
      body,
    };
    this.calls.push(call);
    const failure = this.failures.findIndex((one) => one.match(call));
    if (failure !== -1) {
      const [one] = this.failures.splice(failure, 1);
      send(
        response,
        one?.status ?? 500,
        one?.body ?? {
          error: { code: one?.status, message: "scripted" },
        },
      );
      return;
    }
    const lost = this.losing.findIndex((one) => one(call));
    if (lost !== -1) {
      // The write lands and its answer is lost on the way back.
      this.losing.splice(lost, 1);
      this.answer(call);
      response.destroy();
      return;
    }
    const [status, answer] = this.answer(call);
    send(response, status, answer);
  }

  writes(): Call[] {
    return this.calls.filter((call) => call.method !== "GET");
  }

  /** The next write that matches lands, and its answer never arrives. */
  loseAnswer(match: (call: Call) => boolean): void {
    this.losing.push(match);
  }

  event(calendar: string, id: string): Json | undefined {
    return this.store(calendar).get(id)?.event;
  }

  /** When the occurrences of a series that go ahead were to start, up to a day. */
  ahead(calendar: string, series: string, until: string): string[] {
    const store = this.store(calendar);
    const master = store.get(series)?.event;
    if (master === undefined || master["status"] === "cancelled") return [];
    const cancelled = new Set(
      [...store.values()]
        .filter(
          ({ event }) =>
            event["recurringEventId"] === series &&
            event["status"] === "cancelled",
        )
        .map(({ event }) => original(event)),
    );
    return startsOf(master, Date.parse(until))
      .filter((at) => !leftOut(master).has(at) && !cancelled.has(at))
      .map((at) => startAt(master, at));
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  /** The next call that matches fails with this status. */
  failNext(match: (call: Call) => boolean, status: number, body?: Json): void {
    this.failures.push({ match, status, ...(body !== undefined && { body }) });
  }

  /** Google answers again whatever was still to fail. */
  recover(): void {
    this.failures.length = 0;
  }

  store(calendar: string): Map<string, Stored> {
    let found = this.stores.get(calendar);
    if (found === undefined) {
      found = new Map();
      this.stores.set(calendar, found);
    }
    return found;
  }

  // A change always gets a new etag and `updated`, as in Google, even when given the event's old ones.
  put(calendar: string, event: Json): void {
    this.tick();
    const store = this.store(calendar);
    const id = String(event["id"]);
    const fresh = {
      updated: this.updated(),
      etag: `"${String(this.clock)}"`,
    };
    store.set(id, {
      event: store.has(id)
        ? { status: "confirmed", ...event, ...fresh }
        : { ...fresh, status: "confirmed", ...event },
      version: this.clock,
    });
  }

  // Time passes in Google, so the next change is later than one made in Marfa meanwhile.
  advance(seconds: number): void {
    this.clock += seconds;
  }

  private tick(): void {
    this.clock = Math.max(
      this.clock + 1,
      Math.ceil((this.wall() - epoch) / 1000),
    );
  }

  private updated(): string {
    return new Date(epoch + this.clock * 1000).toISOString();
  }

  cancel(calendar: string, id: string, rest: Json = {}): void {
    this.tick();
    this.store(calendar).set(id, {
      event: { id, status: "cancelled", ...rest },
      version: this.clock,
    });
  }

  // As Google forgets a deletion old enough that no token reaches it.
  forget(calendar: string, id: string): void {
    this.store(calendar).delete(id);
  }

  // A token given before now is no longer held.
  expire(calendar: string): void {
    this.expired.set(calendar, this.clock);
    this.tick();
  }

  private answer(call: Call): [number, Json] {
    if (call.authorization === undefined) {
      return [401, { error: { code: 401, message: "no token" } }];
    }
    const path = call.path.slice(prefix.length);
    if (path === "/users/me/calendarList") {
      return [200, { items: this.calendars }];
    }
    if (call.method !== "GET") return this.change(call, path);
    const entry = /^\/users\/me\/calendarList\/([^/]+)$/.exec(path);
    if (entry !== null) {
      const id = decodeURIComponent(entry[1] ?? "");
      const found = [...this.calendars, ...this.unlisted].find(
        (one) => one["id"] === id,
      );
      return found === undefined
        ? [404, { error: { code: 404, message: "Not Found" } }]
        : [200, found];
    }
    const match =
      /^\/calendars\/([^/]+)\/events(?:\/([^/]+)(\/instances)?)?$/.exec(path);
    if (match === null) return [404, { error: { code: 404, message: path } }];
    const calendar = decodeURIComponent(match[1] ?? "");
    const id =
      match[2] === undefined ? undefined : decodeURIComponent(match[2]);
    const store = this.store(calendar);
    if (id === undefined) return this.listing(call, calendar, store);
    if (match[3] !== undefined && call.query["originalStart"] !== undefined) {
      return this.page(
        call,
        this.occurrences(store, id, call.query["originalStart"]),
        undefined,
        {},
      );
    }
    if (match[3] !== undefined) {
      const from = call.query["timeMin"];
      const to = call.query["timeMax"];
      const items = [...store.values()]
        .map((one) => one.event)
        .filter((event) => event["recurringEventId"] === id)
        .filter((event) => {
          const at = original(event);
          return (
            at === undefined ||
            ((from === undefined || at >= Date.parse(from)) &&
              (to === undefined || at <= Date.parse(to)))
          );
        });
      return this.page(call, items, undefined, {});
    }
    const found = store.get(id) ?? this.madeUp(store, id);
    if (found === undefined) {
      return [404, { error: { code: 404, message: "Not Found" } }];
    }
    if (
      found.event["status"] === "cancelled" &&
      call.query["showDeleted"] !== "true" &&
      !this.getsCancelled
    ) {
      return [
        410,
        { error: { code: 410, message: "Resource has been deleted" } },
      ];
    }
    return [200, found.event];
  }

  private change(call: Call, path: string): [number, Json] {
    const match = /^\/calendars\/([^/]+)\/events(?:\/([^/]+)(\/move)?)?$/.exec(
      path,
    );
    if (match === null) return [404, { error: { code: 404, message: path } }];
    const calendar = decodeURIComponent(match[1] ?? "");
    const id =
      match[2] === undefined ? undefined : decodeURIComponent(match[2]);
    const store = this.store(calendar);
    if (id === undefined) {
      if (call.method !== "POST") return refusal(405, "method");
      return this.insert(calendar, store, call.body ?? {});
    }
    const found =
      store.get(id) ??
      (call.method === "PATCH" ? this.madeUp(store, id) : undefined);
    if (found === undefined) return refusal(404, "Not Found");
    if (call.ifMatch !== undefined && call.ifMatch !== found.event["etag"]) {
      return call.method === "PATCH"
        ? refusal(412, "Precondition check failed.", "failedPrecondition")
        : refusal(412, "Precondition Failed", "conditionNotMet");
    }
    if (match[3] !== undefined) return this.moved(call, calendar, id, found);
    if (call.method === "DELETE") {
      if (found.event["status"] === "cancelled") {
        return refusal(410, "Resource has been deleted", "deleted");
      }
      this.write(store, { ...found.event, status: "cancelled" });
      for (const { event } of [...store.values()])
        if (event["recurringEventId"] === id)
          this.write(store, { ...event, status: "cancelled" });
      return [204, {}];
    }
    if (call.method !== "PATCH") return refusal(405, "method");
    if (found.dropped !== undefined)
      return refusal(400, "Bad Request", "badRequest");
    // Stands in for Google's refusal to restore a deleted split piece, which a live calendar has not shown.
    if (found.event["status"] === "cancelled" && splitPiece.test(id)) {
      return refusal(400, "Bad Request", "badRequest");
    }
    const next = merged(found.event, call.body ?? {});
    const { start, recurrence } = call.body ?? {};
    const isBack =
      found.event["status"] === "cancelled" && next["status"] !== "cancelled";
    if (Array.isArray(recurrence))
      next["recurrence"] = asGoogleWrites(next, this.zoneOf(calendar));
    const written = this.write(store, next);
    const isMoved = start !== undefined || recurrence !== undefined;
    if ((isMoved || isBack) && Array.isArray(next["recurrence"]))
      this.settle(store, written, isBack);
    this.spread(store, found.event, written);
    return [200, written];
  }

  // As a live calendar did on 2026-12-27. A changed title, place or description of a series goes over what an occurrence had of its own, and a changed title over its own description too.
  private spread(store: Map<string, Stored>, was: Json, series: Json): void {
    const changed = ["summary", "location", "description"].filter(
      (key) => was[key] !== series[key],
    );
    if (changed.includes("summary")) changed.push("description");
    if (changed.length === 0) return;
    for (const { event } of [...store.values()]) {
      if (event["recurringEventId"] !== series["id"]) continue;
      if (event["status"] === "cancelled") continue;
      const next = { ...event };
      for (const key of changed) {
        Reflect.deleteProperty(next, key);
        if (series[key] !== undefined) next[key] = series[key];
      }
      this.write(store, next);
    }
  }

  // As a live calendar did on 2026-12-26. An occurrence that its changed series has no date for, or that an `EXDATE` line
  // leaves out, is cancelled and no longer says which it was. One that the series has a date for again is as the series is. A series brought back brings back every one, those cancelled
  // by name too.
  private settle(
    store: Map<string, Stored>,
    series: Json,
    isBack: boolean,
  ): void {
    for (const [id, { event, dropped }] of store) {
      const was = dropped ?? event;
      const at = original(was);
      if (was.recurringEventId !== series["id"] || at === undefined) continue;
      const has = startsOf(series, at).includes(at) && !leftOut(series).has(at);
      if (has && isBack && dropped === undefined)
        this.write(store, {
          ...this.virtual(store, id),
          ...event,
          status: "confirmed",
        });
      if (has === (dropped === undefined)) continue;
      const { recurringEventId, originalStartTime, ...rest } = event;
      const next = has
        ? this.virtual(store, id)
        : { ...rest, status: "cancelled" };
      if (next === undefined) continue;
      this.write(store, next);
      const stored = store.get(id);
      if (!has && stored !== undefined)
        stored.dropped = { recurringEventId, originalStartTime };
    }
  }

  private insert(
    calendar: string,
    store: Map<string, Stored>,
    body: Json,
  ): [number, Json] {
    const id = body["id"];
    if (typeof id !== "string" || !/^[0-9a-v]{5,1024}$/.test(id)) {
      return refusal(400, "Invalid resource id value.", "invalid");
    }
    if (store.has(id)) {
      return refusal(
        409,
        "The requested identifier already exists.",
        "duplicate",
      );
    }
    if (!isObject(body["start"]) || !isObject(body["end"])) {
      return refusal(400, "Missing end time.", "required");
    }
    const made = this.write(store, {
      status: "confirmed",
      ...body,
      organizer: { email: calendar, self: true },
      creator: { email: calendar, self: true },
      htmlLink: `https://calendar.example.test/${id}`,
      iCalUID: `${id}@google.com`,
      eventType: "default",
    });
    return [200, made];
  }

  private moved(
    call: Call,
    calendar: string,
    id: string,
    found: Stored,
  ): [number, Json] {
    const destination = call.query["destination"];
    if (destination === undefined) return refusal(400, "Missing destination.");
    if ((found.event["eventType"] ?? "default") !== "default") {
      return refusal(
        400,
        "Cannot change the organizer of this event.",
        "eventTypeRestriction",
      );
    }
    this.write(this.store(calendar), {
      id,
      status: "cancelled",
      ...(found.event["recurringEventId"] !== undefined && {
        recurringEventId: found.event["recurringEventId"],
      }),
    });
    const there = this.write(this.store(destination), {
      ...found.event,
      organizer: { email: destination, self: true },
    });
    return [200, there];
  }

  private write(store: Map<string, Stored>, event: Json): Json {
    this.tick();
    const next = {
      ...event,
      etag: `"${String(this.clock)}"`,
      updated: this.updated(),
    };
    store.set(String(event["id"]), { event: next, version: this.clock });
    return next;
  }

  private occurrences(
    store: Map<string, Stored>,
    series: string,
    start: string,
  ): Json[] {
    const at = Date.parse(start);
    const held = [...store.values()]
      .map((one) => one.event)
      .filter(
        (event) =>
          event["recurringEventId"] === series && original(event) === at,
      );
    if (held.length > 0) return held;
    const master = store.get(series)?.event;
    if (master === undefined || !Number.isFinite(at)) return [];
    const suffix = /^\d{4}-\d{2}-\d{2}$/.test(start)
      ? start.replaceAll("-", "")
      : new Date(at)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z")
          .replace(/[-:]/g, "");
    const virtual = this.virtual(store, `${series}_${suffix}`);
    return virtual === undefined ? [] : [virtual];
  }

  private madeUp(store: Map<string, Stored>, id: string): Stored | undefined {
    const event = this.virtual(store, id);
    return event === undefined ? undefined : { event, version: 0 };
  }

  // Google makes up an occurrence from its series, which holds no instance until it is changed.
  private virtual(store: Map<string, Stored>, id: string): Json | undefined {
    const at = id.lastIndexOf("_");
    if (at <= 0) return undefined;
    const master = store.get(id.slice(0, at))?.event;
    if (master === undefined || !Array.isArray(master["recurrence"])) {
      return undefined;
    }
    const tail = id.slice(at + 1);
    const day = /^(\d{4})(\d{2})(\d{2})$/.exec(tail);
    const time = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(tail);
    const start = master["start"] as Json;
    const end = master["end"] as Json;
    const zone = start["timeZone"];
    const carried: Json = { ...master };
    for (const key of ["id", "etag", "recurrence", "start", "end"]) {
      Reflect.deleteProperty(carried, key);
    }
    if (day !== null) {
      const date = `${day[1] ?? ""}-${day[2] ?? ""}-${day[3] ?? ""}`;
      const next = new Date(Date.parse(date) + 86_400_000)
        .toISOString()
        .slice(0, 10);
      return {
        ...carried,
        id,
        status: "confirmed",
        recurringEventId: master["id"],
        originalStartTime: { date, timeZone: zone },
        start: { date, timeZone: zone },
        end: { date: next, timeZone: zone },
        etag: '"0"',
      };
    }
    if (time === null) return undefined;
    const ms = Date.UTC(
      Number(time[1]),
      Number(time[2]) - 1,
      Number(time[3]),
      Number(time[4]),
      Number(time[5]),
      Number(time[6]),
    );
    const length =
      Date.parse(String(end["dateTime"])) -
      Date.parse(String(start["dateTime"]));
    const instant = (value: number) =>
      new Date(value).toISOString().replace(/\.\d{3}Z$/, "Z");
    return {
      ...carried,
      id,
      status: "confirmed",
      recurringEventId: master["id"],
      originalStartTime: { dateTime: instant(ms), timeZone: zone },
      start: { dateTime: instant(ms), timeZone: zone },
      end: { dateTime: instant(ms + length), timeZone: zone },
      etag: '"0"',
    };
  }

  private listing(
    call: Call,
    calendar: string,
    store: Map<string, Stored>,
  ): [number, Json] {
    if (call.query["showDeleted"] !== "true") {
      return [
        400,
        { error: { code: 400, message: "showDeleted must be true" } },
      ];
    }
    if (call.query["singleEvents"] !== "false") {
      return [
        400,
        { error: { code: 400, message: "singleEvents must be false" } },
      ];
    }
    const token = call.query["syncToken"];
    let after = -1;
    if (token !== undefined) {
      after = Number(token.replace("sync-", ""));
      if ((this.expired.get(calendar) ?? -1) >= after) {
        return [
          410,
          { error: { code: 410, message: "Sync token is no longer valid" } },
        ];
      }
    }
    const items = [...store.values()]
      .filter((one) => one.version > after)
      .map((one) => one.event);
    return this.page(call, items, `sync-${String(this.clock)}`, {
      timeZone: this.zoneOf(calendar),
    });
  }

  private zoneOf(calendar: string): string {
    const found = this.calendars.find((one) => one["id"] === calendar);
    return typeof found?.["timeZone"] === "string" ? found["timeZone"] : "UTC";
  }

  private page(
    call: Call,
    items: Json[],
    syncToken: string | undefined,
    rest: Json,
  ): [number, Json] {
    const from = Number(
      (call.query["pageToken"] ?? "page-0").replace("page-", ""),
    );
    const slice = items.slice(from, from + this.pageSize);
    const more = from + this.pageSize < items.length;
    return [
      200,
      {
        ...rest,
        items: slice,
        ...(more && { nextPageToken: `page-${String(from + this.pageSize)}` }),
        ...(!more && syncToken !== undefined && { nextSyncToken: syncToken }),
      },
    ];
  }
}

const dayLength = 86_400_000;
const weekdays = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const clocks = new Map<string, Intl.DateTimeFormat>();

function clockIn(zone: string, ms: number): number {
  const clock =
    clocks.get(zone) ??
    new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone,
      dateStyle: "short",
      timeStyle: "medium",
    });
  clocks.set(zone, clock);
  return Date.parse(`${clock.format(ms).replace(" ", "T")}Z`);
}

// A time that the clocks show twice is its first reading, and one that they skip is after the gap (live calendar, 2026-12-26).
function instantOf(zone: string, wall: number): number {
  const offsets = [wall - dayLength, wall + dayLength].map(
    (at) => clockIn(zone, at) - at,
  );
  const fits = offsets
    .map((offset) => wall - offset)
    .filter((at) => clockIn(zone, at) === wall);
  return fits.length > 0 ? Math.min(...fits) : wall - Math.min(...offsets);
}

function isAllDay(series: Json): boolean {
  return (series["start"] as Json)["date"] !== undefined;
}

function linesOf(series: Json, name: string): string[] {
  return (series["recurrence"] as string[]).filter((line) =>
    line.startsWith(name),
  );
}

// The starts of a series up to a time, its `EXDATE` lines aside. An all-day one is midnight of its date in UTC, as in `original`.
export function startsOf(series: Json, until: number): number[] {
  const start = series["start"] as Record<string, string>;
  const zone = isAllDay(series) ? "UTC" : (start["timeZone"] ?? "UTC");
  const first = clockIn(
    zone,
    Date.parse(start["dateTime"] ?? start["date"] ?? ""),
  );
  const found = new Set(valuesOf(series, "RDATE"));
  const rule = new Map(
    (linesOf(series, "RRULE")[0] ?? "")
      .replace("RRULE:", "")
      .split(";")
      .map((part) => part.split("=") as [string, string]),
  );
  const step = Number(rule.get("INTERVAL") ?? 1);
  const days = rule.get("BYDAY")?.split(",");
  const end = rule.get("UNTIL");
  const monday = (wall: number) =>
    Math.floor((Math.floor(wall / dayLength) + 3) / 7);
  let left = Number(rule.get("COUNT") ?? Number.POSITIVE_INFINITY);
  for (
    let wall = first;
    left > 0 && wall <= until + dayLength;
    wall += dayLength
  ) {
    const [date, from] = [new Date(wall), new Date(first)];
    const day = weekdays[date.getUTCDay()] ?? "";
    const nth = Math.ceil(date.getUTCDate() / 7);
    const isLast =
      new Date(wall + 7 * dayLength).getUTCMonth() !== date.getUTCMonth();
    const months =
      (date.getUTCFullYear() - from.getUTCFullYear()) * 12 +
      date.getUTCMonth() -
      from.getUTCMonth();
    const fits = {
      DAILY: ((wall - first) / dayLength) % step === 0,
      WEEKLY:
        (monday(wall) - monday(first)) % step === 0 &&
        (days ?? [weekdays[from.getUTCDay()]]).includes(day),
      MONTHLY:
        months % step === 0 &&
        (days?.some(
          (one) =>
            one === `${String(nth)}${day}` || (isLast && one === `-1${day}`),
        ) ??
          date.getUTCDate() === from.getUTCDate()),
    }[rule.get("FREQ") ?? ""];
    if (fits !== true && wall !== first) continue;
    const at = instantOf(zone, wall);
    if (end !== undefined && at > clockOf(end)) break;
    if (fits === true) left -= 1;
    found.add(at);
  }
  return [...found].filter((at) => at <= until).sort((a, b) => a - b);
}

function clockOf(value: string): number {
  return Date.parse(
    value.replace(
      /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/,
      (_, y, m, d, h = "00", min = "00", s = "00") =>
        `${String(y)}-${String(m)}-${String(d)}T${String(h)}:${String(min)}:${String(s)}Z`,
    ),
  );
}

function valuesOf(series: Json, name: "EXDATE" | "RDATE"): number[] {
  return linesOf(series, name).flatMap((line) => {
    const zone = /TZID=([^:;]+)/.exec(line)?.[1] ?? "UTC";
    return line
      .slice(line.indexOf(":") + 1)
      .split(",")
      .flatMap((value) => {
        if (value.includes("T") === isAllDay(series)) return [];
        const wall = clockOf(value);
        return [value.endsWith("Z") ? wall : instantOf(zone, wall)];
      });
  });
}

function leftOut(series: Json): Set<number> {
  return new Set(valuesOf(series, "EXDATE"));
}

function startAt(series: Json, at: number): string {
  const text = new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
  return isAllDay(series) ? text.slice(0, 10) : text;
}

// A live calendar, 2026-12-26: the `EXDATE` lines come back as one of each kind, in the calendar's zone, sorted and before the rule.
function asGoogleWrites(series: Json, zone: string): string[] {
  const timed = new Set<string>();
  const days = new Set<string>();
  for (const line of linesOf(series, "EXDATE")) {
    const own = /TZID=([^:;]+)/.exec(line)?.[1] ?? "UTC";
    for (const value of line.slice(line.indexOf(":") + 1).split(",")) {
      if (!value.includes("T")) {
        days.add(value);
        continue;
      }
      const at = value.endsWith("Z")
        ? clockOf(value)
        : instantOf(own, clockOf(value));
      const text = new Date(clockIn(zone, at)).toISOString().slice(0, 19);
      timed.add(text.replace(/[-:]/g, ""));
    }
  }
  const joined = (head: string, values: ReadonlySet<string>) =>
    values.size === 0 ? [] : [`${head}:${[...values].sort().join(",")}`];
  return [
    ...joined(`EXDATE;TZID=${zone}`, timed),
    ...joined("EXDATE;VALUE=DATE", days),
    ...(series["recurrence"] as string[]).filter(
      (line) => !line.startsWith("EXDATE"),
    ),
  ];
}

function original(event: Json): number | undefined {
  const time = event["originalStartTime"] as
    { dateTime?: string; date?: string } | undefined;
  const text = time?.dateTime ?? time?.date;
  return text === undefined ? undefined : Date.parse(text);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refusal(
  status: number,
  message: string,
  reason?: string,
): [number, Json] {
  return [
    status,
    {
      error: {
        code: status,
        message,
        ...(reason !== undefined && { errors: [{ reason, message }] }),
      },
    },
  ];
}

// As Google takes a patch: a nested object is merged, an array replaces, `null` clears.
function merged(held: Json, patch: Json): Json {
  const out: Json = { ...held };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) Reflect.deleteProperty(out, key);
    else if (isObject(value) && isObject(out[key])) {
      out[key] = merged(out[key], value);
    } else out[key] = value;
  }
  return out;
}

function send(
  response: import("node:http").ServerResponse,
  status: number,
  body: unknown,
): void {
  if (status === 204) {
    response.writeHead(204);
    response.end();
    return;
  }
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}
