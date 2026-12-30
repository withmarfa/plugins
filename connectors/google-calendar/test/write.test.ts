import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The built kit, the same one the connector imports, so the errors it throws are the classes the run checks for.
import { mark } from "../../../kit/src/agreement.js";
import { start } from "../../../kit/dist/main.js";
import { withoutAddresses as shown } from "../../../kit/src/log.js";
import { Harness } from "../../../kit/test/harness.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import {
  clientSettings,
  GoogleStub,
} from "../../../shared/google/test/stub.js";
import {
  calendarListScope,
  calendarType,
  eventsScope,
  eventType,
  inCalendar,
} from "../src/config.js";
import { connector } from "../src/definition.js";
import {
  calledBy,
  descriptionToGoogle,
  sameDescription,
} from "../src/events.js";
import { eventIdFor } from "../src/write.js";
import {
  CalendarStub,
  type Call,
} from "../../../scripts/proof/google-calendar-stub.js";

const me = "me@example.com";
const team = "team-calendar@example.com";
const holidays = "holidays@example.com";
const london = "Europe/London";
const la = "America/Los_Angeles";
const sub = "sub-1111111111";

let server: ScriptedServer;
let harness: Harness;
let google: GoogleStub;
let calendar: CalendarStub;
let now: number | undefined;

beforeEach(async () => {
  now = undefined;
  server = await new ScriptedServer("google-calendar", {
    types: [calendarType, eventType],
    edges: [inCalendar, "parent-of"],
  }).start();
  harness = new Harness(server);
  google = await new GoogleStub().start();
  server.accessToken = () => google.door();
  // Near its end, so each run asks Marfa again and sees a changed account or scope.
  google.expiresIn = 30;
  google.scope = `openid ${eventsScope} ${calendarListScope}`;
  calendar = await new CalendarStub().start();
  calendar.wall = () => server.time;
  calendar.calendars = [
    {
      id: me,
      summary: "Me",
      timeZone: london,
      accessRole: "owner",
      primary: true,
    },
    { id: team, summary: "Team", timeZone: la, accessRole: "writer" },
    {
      id: holidays,
      summary: "Holidays",
      timeZone: london,
      accessRole: "reader",
    },
  ];
});

afterEach(async () => {
  // Whatever a test does, Google never emails anyone and no guest is sent.
  for (const call of calendar.writes()) {
    expect(call.query["sendUpdates"], `${call.method} ${call.path}`).toBe(
      "none",
    );
    expect(JSON.stringify(call.body ?? {})).not.toContain("attendees");
  }
  // Nor does a condition or the log show the address in a calendar's ID.
  expect(
    JSON.stringify([harness.lines, harness.problems(), server.runs]),
  ).not.toMatch(/(?:@|%40)example/);
  await server.stop();
  await google.stop();
  await calendar.stop();
});

async function once(settings: Record<string, unknown> = {}): Promise<number> {
  const built = connector({
    endpoints: { ...google.endpoints, api: calendar.url },
    now: () => now ?? Date.now(),
  });
  // The plugin's types are installed, as the kit never registers them.
  server.install(built);
  return start(
    built,
    harness.runtime(["--once"], {
      ...clientSettings,
      google_calendar_read_only_calendars: holidays,
      ...settings,
    }),
  );
}

async function looked(...changes: (() => void)[]): Promise<void> {
  const built = connector({
    endpoints: { ...google.endpoints, api: calendar.url },
    now: () => now ?? Date.now(),
  });
  const exit = start(
    built,
    harness.runtime(["--every", "1h", "--look-every", "5s"], {
      ...clientSettings,
      google_calendar_read_only_calendars: holidays,
    }),
  );
  for (const change of changes) {
    await harness.clock.sleeping(5000);
    const runs = server.runs.length;
    change();
    await harness.clock.wake(5000);
    // A failed run waits for the schedule instead of looking again, so what
    // is awaited is the report.
    await vi.waitFor(() => {
      expect(server.runs.at(runs)?.outcome).toBeDefined();
    }, 10_000);
    expect(harness.lastRun(), JSON.stringify(harness.lastRun())).toMatchObject({
      outcome: "succeeded",
    });
  }
  harness.stop();
  expect(await exit).toBe(0);
}

async function landed(settings: Record<string, unknown> = {}): Promise<void> {
  const code = await once(settings);
  expect(code, JSON.stringify(harness.lastRun())).toBe(0);
}

function timed(
  id: string,
  summary: string,
  from: string,
  to: string,
  rest: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    summary,
    start: { dateTime: from, timeZone: london },
    end: { dateTime: to, timeZone: london },
    organizer: { email: me, self: true },
    ...rest,
  };
}

function row(link: string): Row {
  const found = server.rows.find(
    (one) => one.type === eventType && one.properties["google_id"] === link,
  );
  if (found === undefined) throw new Error(`no event row ${link}`);
  return found;
}

function calendarRow(id: string): Row {
  const found = server.rows.find(
    (one) => one.type === calendarType && one.properties["calendar_id"] === id,
  );
  if (found === undefined) throw new Error(`no calendar row ${id}`);
  return found;
}

function placesOf(id: string): string[] {
  return server
    .targetsOf(id, inCalendar)
    .map((one) => String(server.byId(one).properties["calendar_id"]));
}

function made(properties: Record<string, unknown>, on?: string): Row {
  const one = server.insert(undefined, properties, eventType, "person");
  if (on !== undefined) server.drawEdge(one.id, calendarRow(on).id, inCalendar);
  return one;
}

function eventRows(): string[] {
  return server.rows
    .filter((one) => one.type === eventType && one.state === "active")
    .map((one) => one.id);
}

function writes(method?: string): Call[] {
  return calendar
    .writes()
    .filter((call) => method === undefined || call.method === method);
}

function eventPath(calendarId: string, id?: string): string {
  const events = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  return id === undefined ? events : `${events}/${encodeURIComponent(id)}`;
}

function conditions(): Record<string, string> {
  return harness.problems();
}

function confirmation(): string {
  const held = conditions()["deletes-held"] ?? "";
  const value = /google_calendar_confirm_deletes=(\S+) for one run/.exec(
    held,
  )?.[1];
  if (value === undefined) throw new Error(`no confirmation in: ${held}`);
  return value;
}

const planning = {
  title: "Planning",
  starts_at: "2026-11-02T09:00:00Z",
  ends_at: "2026-11-02T10:00:00Z",
  timezone: london,
};

describe("a sign-in that Google no longer accepts", () => {
  const refuse = (times: number, method: string): void => {
    for (let left = times; left > 0; left -= 1)
      calendar.failNext((call) => call.method === method, 401, {
        error: {
          code: 401,
          message: "Invalid Credentials",
          errors: [{ reason: "authError" }],
        },
      });
  };

  it.each(["GET", "POST"])(
    "holds a create refused on its %s until Google accepts it again",
    async (method) => {
      await landed();
      const one = made(planning);
      refuse(2, method);
      await once();
      expect(calendar.event(me, eventIdFor(one.id))).toBeUndefined();
      expect(conditions()["unreachable-in:google:access"]).toContain(
        "marfa plugins sign-in google-calendar",
      );
      expect(JSON.stringify(conditions())).not.toContain("refused");
      expect(server.connectorState?.["outbound"] ?? []).toEqual(
        method === "GET"
          ? []
          : [expect.objectContaining({ requestNotApplied: true })],
      );
      calendar.recover();

      await landed();

      expect(calendar.event(me, eventIdFor(one.id))).toMatchObject({
        summary: "Planning",
      });
      expect(conditions()).toEqual({});
    },
  );

  it("holds a restore until Google accepts it again", async () => {
    calendar.put(
      me,
      timed("one", "One", "2026-10-05T10:00:00Z", "2026-10-05T11:00:00Z"),
    );
    await landed();
    const { id } = row(`${me}/one`);
    server.trash(id);
    await landed();
    expect(calendar.event(me, "one")?.["status"]).toBe("cancelled");
    server.restore(id);
    refuse(2, "PATCH");
    await once();
    expect(calendar.event(me, "one")?.["status"]).toBe("cancelled");
    expect(JSON.stringify(conditions())).not.toContain("refused");

    await landed();

    expect(calendar.event(me, "one")?.["status"]).toBe("confirmed");
    expect(conditions()).toEqual({});
  });
});

describe("what an event was made without, and a person set before Google's was read", () => {
  const untimed = {
    title: "Planning",
    starts_at: "2026-11-02T09:00:00Z",
    ends_at: "2026-11-02T10:00:00Z",
  };
  // One clock, so a time of Google's says whether the create made the event.
  beforeEach(() => {
    harness.clock.now = () => new Date(server.time);
  });
  const insert = (call: Call): boolean => call.method === "POST";
  const inGoogle = (id: string): unknown[] => {
    const event = calendar.event(me, eventIdFor(id));
    const start = event?.["start"] as { timeZone?: string } | undefined;
    return [event?.["status"], start?.timeZone];
  };
  const inMarfa = (id: string): unknown[] => {
    const { status, timezone } = server.byId(id).properties;
    return [status, timezone];
  };

  it.each(
    [
      { edit: { status: "tentative" }, ends: ["tentative", london] },
      { edit: { timezone: la }, ends: ["confirmed", la] },
    ].flatMap((one) =>
      (["waited", "got no answer", "was under way"] as const).map((when) => ({
        ...one,
        when,
      })),
    ),
  )(
    "reaches Google where its create $when: $edit",
    async ({ edit, ends, when }) => {
      await landed();
      const { id } = made(untimed);
      if (when === "waited") {
        calendar.failNext(insert, 503);
        await once();
      } else if (when === "got no answer") {
        calendar.loseAnswer(insert);
        await landed();
      }
      if (when === "was under way")
        calendar.failNext((call) => {
          if (insert(call) && writes("POST").length === 1) {
            server.edit(id, edit);
            // What Google fills in as it makes the event is later than the edit.
            server.advance(1000);
          }
          return false;
        }, 503);
      else server.edit(id, edit);
      for (let run = 0; run < 3; run += 1) await landed();
      expect([inGoogle(id), inMarfa(id)]).toEqual([ends, ends]);
      expect(conditions()).toEqual({});
      const count = writes().length;
      await landed();
      expect(writes()).toHaveLength(count);
    },
  );

  it.each([
    { order: ["google", "marfa"], ends: "From Marfa", said: "conflict-kept" },
    { order: ["marfa", "google"], ends: "From Google", said: "conflict-lost" },
  ] as const)(
    "gives way to what somebody set in Google after a create with no answer, where that is the later: $order",
    async ({ order, ends, said }) => {
      await landed();
      const { id } = made(planning);
      const event = eventIdFor(id);
      calendar.loseAnswer(insert);
      await landed();
      const sets = {
        google: () => {
          calendar.put(me, {
            ...calendar.event(me, event),
            description: "From Google",
          });
        },
        marfa: () => {
          server.edit(id, { description: "From Marfa" });
        },
      };
      for (const side of order) {
        server.advance(3_600_000);
        sets[side]();
      }
      server.advance(60_000);
      await landed();
      expect(Object.keys(conditions())).toEqual([`${said}:${id}`]);
      await landed();
      await landed();
      expect(conditions()).toEqual({});
      expect(calendar.event(me, event)?.["description"]).toBe(ends);
      expect(server.byId(id).properties["description"]).toBe(ends);
    },
  );
});

describe("an event made in Marfa", () => {
  it("never asks Google for a call, whatever conference_url holds", async () => {
    await landed();
    made({
      ...planning,
      conference_url: "https://meet.example.test/aaa-bbbb-ccc",
    });

    await landed();

    expect(writes("POST")).toHaveLength(1);
    expect(Object.keys(writes("POST")[0]?.body ?? {}).sort()).toEqual([
      "end",
      "id",
      "start",
      "status",
      "summary",
    ]);
  });

  it.each([
    {
      googleStatus: "tentative",
      withdraw: false,
      expected: "confirmed",
      then: ["confirmed"],
    },
    {
      googleStatus: "tentative",
      withdraw: true,
      expected: "tentative",
      then: [],
    },
    {
      // Both hold it by then, so going back is an edit of its own.
      googleStatus: "confirmed",
      withdraw: true,
      expected: "tentative",
      then: ["tentative"],
    },
  ])(
    "settles a rejected patch when Google holds $googleStatus and the owner withdraws is $withdraw",
    async ({ googleStatus, withdraw, expected, then }) => {
      await landed();
      const one = made({ ...planning, status: "tentative" });
      const id = eventIdFor(one.id);
      calendar.loseAnswer((call) => call.method === "POST");
      await landed();
      server.edit(one.id, { status: "confirmed" });
      // Settles the create as it was sent.
      await landed();
      const firstEtag = calendar.event(me, id)?.["etag"];
      calendar.failNext((call) => {
        if (call.method === "PATCH" && call.ifMatch === firstEtag) {
          calendar.put(me, {
            ...calendar.event(me, id),
            id,
            summary: "Vendor title",
            status: googleStatus,
          });
        }
        return false;
      }, 500);
      await once();
      const changed = calendar.event(me, id);
      expect(changed).toMatchObject({
        status: googleStatus,
        summary: "Vendor title",
      });
      expect(writes("PATCH")[0]?.ifMatch).toBe(firstEtag);
      expect(changed?.["etag"]).not.toBe(firstEtag);
      if (withdraw) server.edit(one.id, { status: "tentative" });
      await landed();
      await landed();
      expect(calendar.event(me, id)).toMatchObject({
        status: expected,
        summary: "Vendor title",
      });
      expect(server.byId(one.id).properties).toMatchObject({
        status: expected,
        title: "Vendor title",
      });
      expect(writes("PATCH").map((call) => [call.ifMatch, call.body])).toEqual([
        [firstEtag, { status: "confirmed" }],
        ...then.map((status) => [changed?.["etag"], { status }]),
      ]);
      const count = writes().length;
      await landed();
      expect(writes()).toHaveLength(count);
    },
  );

  it("keeps Google's later status after a create and the edit after it each landed without an answer", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const id = eventIdFor(one.id);
    calendar.loseAnswer((call) => call.method === "POST");
    await landed();
    server.edit(one.id, { status: "confirmed" });
    await landed();
    calendar.loseAnswer((call) => call.method === "PATCH");
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    // Reads the event as the edit left it.
    await landed();
    calendar.put(me, {
      ...calendar.event(me, id),
      id,
      status: "tentative",
      summary: "Vendor title",
    });
    await landed();
    await landed();
    expect(server.byId(one.id).properties).toMatchObject({
      status: "tentative",
      title: "Vendor title",
    });
    expect(writes("PATCH").map((call) => call.body)).toEqual([
      { status: "confirmed" },
    ]);
    expect(calendar.event(me, id)?.["status"]).toBe("tentative");
  });

  it("carries the latest edit after a create that failed and then landed without an answer", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const id = eventIdFor(one.id);
    calendar.failNext((call) => call.method === "POST", 503, {
      error: { code: 503, message: "try again" },
    });
    await once();
    expect(calendar.event(me, id)).toBeUndefined();
    server.edit(one.id, { status: "confirmed" });
    calendar.loseAnswer((call) => call.method === "POST");
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("tentative");
    server.edit(one.id, { title: "Renamed" });
    await landed();
    await landed();
    expect(
      writes("POST").map((call) => [call.body?.["id"], call.body?.["status"]]),
    ).toEqual([
      [id, "tentative"],
      [id, "tentative"],
      [id, "tentative"],
    ]);
    expect(writes("PATCH").map((call) => call.body)).toEqual([
      { summary: "Renamed", status: "confirmed" },
    ]);
    expect(writes("PATCH")[0]?.ifMatch).toBeDefined();
    const count = writes().length;
    await landed();
    expect(writes()).toHaveLength(count);
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    expect(server.byId(one.id).properties["status"]).toBe("confirmed");
    expect(eventRows()).toEqual([one.id]);
  });

  it("keeps a Google edit made after a create landed without an answer", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const id = eventIdFor(one.id);
    calendar.loseAnswer((call) => call.method === "POST");
    await landed();
    calendar.put(me, {
      ...calendar.event(me, id),
      id,
      status: "confirmed",
      summary: "Google title",
    });
    await landed();
    await landed();
    expect(writes("PATCH")).toEqual([]);
    expect(server.byId(one.id).properties).toMatchObject({
      status: "confirmed",
      title: "Google title",
    });
    expect(eventRows()).toEqual([one.id]);
  });

  it("recovers a lost answer to the edit of the status after a create", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const id = eventIdFor(one.id);
    calendar.loseAnswer((call) => call.method === "POST");
    await landed();
    server.edit(one.id, { status: "confirmed" });
    await landed();
    calendar.loseAnswer((call) => call.method === "PATCH");
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    server.edit(one.id, { status: "tentative" });
    await landed();
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("tentative");
    expect(server.byId(one.id).properties["status"]).toBe("tentative");
    expect(writes("POST")).toHaveLength(2);
    expect(writes("PATCH").map((call) => call.body)).toEqual([
      { status: "confirmed" },
      { status: "tentative" },
    ]);
  });
  it("carries a status that changes while the create is being saved", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    let edited = false;
    server.beforeAnswer = (request) => {
      if (
        !edited &&
        request.method === "PUT" &&
        request.path.endsWith("/state") &&
        JSON.stringify(request.body).includes('"status":"tentative"')
      ) {
        edited = true;
        server.edit(one.id, { status: "confirmed" });
      }
    };
    await landed();
    expect(edited).toBe(true);
    expect(writes("POST")).toHaveLength(1);
    await landed();
    expect(calendar.event(me, eventIdFor(one.id))?.["status"]).toBe(
      "confirmed",
    );
  });

  it("carries a later status when the first create landed but its answer was lost", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const id = eventIdFor(one.id);
    calendar.loseAnswer((call) => call.method === "POST");
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("tentative");
    server.edit(one.id, { status: "confirmed" });
    await landed();
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    expect(writes("PATCH").at(-1)?.body).toEqual({ status: "confirmed" });
  });

  it("a retried create is followed by the status set since", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    calendar.failNext((call) => call.method === "POST", 503, {
      error: { code: 503, message: "try again" },
    });
    await once();
    expect(writes("POST").at(-1)?.body?.["status"]).toBe("tentative");
    expect(calendar.event(me, eventIdFor(one.id))).toBeUndefined();
    server.edit(one.id, { status: "confirmed" });
    await landed();
    await landed();
    expect(calendar.event(me, eventIdFor(one.id))?.["status"]).toBe(
      "confirmed",
    );
  });
  it("is made on the primary calendar under the row's own id, and the row is linked to it", async () => {
    await landed();
    const one = made(planning);

    await landed();

    const id = eventIdFor(one.id);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const [insert, ...others] = writes();
    expect(others).toEqual([]);
    expect(insert).toMatchObject({
      method: "POST",
      path: eventPath(me),
      body: {
        id,
        summary: "Planning",
        status: "confirmed",
        start: { dateTime: "2026-11-02T09:00:00Z", timeZone: london },
        end: { dateTime: "2026-11-02T10:00:00Z", timeZone: london },
      },
    });
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${me}/${id}`,
      calendar_id: me,
      etag: calendar.event(me, id)?.["etag"],
    });
    expect(server.byId(one.id).read_only_reason ?? null).toBeNull();
    expect(placesOf(one.id)).toEqual([me]);

    await landed();
    expect(writes()).toHaveLength(1);
    expect(server.byId(one.id).state).toBe("active");
  });

  it("is made on the calendar it is drawn to", async () => {
    await landed();
    const one = made(planning, team);

    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({ method: "POST", path: eventPath(team) }),
    ]);
    expect(server.byId(one.id).properties["google_id"]).toBe(
      `${team}/${eventIdFor(one.id)}`,
    );
    expect(placesOf(one.id)).toEqual([team]);
  });

  it("is not made on a calendar the account can only read", async () => {
    await landed();
    const one = made(planning, holidays);

    await landed();

    expect(writes()).toEqual([]);
    expect(server.byId(one.id).properties["google_id"]).toBeUndefined();
    expect(Object.values(conditions()).join(" ")).toContain(
      "can only read Holidays",
    );
  });

  it.each(["made on", "moved to"])(
    "names by its item a calendar titled with an address that an event is %s and the account can only read",
    async (how) => {
      calendar.calendars = calendar.calendars.map((one) =>
        one["id"] === holidays ? { ...one, summary: "bob@example.com" } : one,
      );
      await landed();
      const { id } = made(planning, how === "made on" ? holidays : me);
      await landed();
      if (how === "moved to") {
        for (const edge of server.edges.filter(
          (one) => one.edge_type === inCalendar && one.from_id === id,
        ))
          server.removeEdge(edge.id);
        server.drawEdge(id, calendarRow(holidays).id, inCalendar);
        await landed();
      }

      expect(Object.values(conditions()).join(" ")).toContain(
        `can only read Calendar ${calendarRow(holidays).id}`,
      );
    },
  );

  it("calls a calendar by its title, unless that holds an address", () => {
    expect(calledBy("Me @ work", "1")).toBe("Me @ work");
    expect(calledBy("bob@example.com", "1")).toBe("Calendar 1");
    expect(calledBy("bob@example.com", undefined)).toBe(
      "A calendar that Marfa has no item for",
    );
  });

  it("is made once when the answer to the create is lost, and no second row is read for it", async () => {
    await landed();
    const one = made(planning);
    const id = eventIdFor(one.id);
    calendar.loseAnswer((call) => call.method === "POST");

    await landed();
    expect(calendar.event(me, id)?.["summary"]).toBe("Planning");
    expect(server.byId(one.id).properties["google_id"]).toBeUndefined();
    expect(eventRows()).toEqual([one.id]);

    server.edit(one.id, { title: "Planning, renamed" });
    await landed();
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/${id}`);
    expect(writes()).toHaveLength(2);
    expect(eventRows()).toEqual([one.id]);

    // The kit settles the create as it was sent before it carries the edit.
    await landed();
    expect(writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      `POST ${eventPath(me)}`,
      `POST ${eventPath(me)}`,
      `PATCH ${eventPath(me, id)}`,
    ]);
    // The stub answers 412 to an etag that is not the event's.
    expect(writes("PATCH")[0]?.ifMatch).toMatch(/^"\d+"$/);
    expect(writes("PATCH")[0]?.body).toEqual({ summary: "Planning, renamed" });
    expect(calendar.event(me, id)?.["summary"]).toBe("Planning, renamed");
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/${id}`);
    expect(eventRows()).toEqual([one.id]);

    await landed();
    expect(eventRows()).toEqual([one.id]);
    expect(writes()).toHaveLength(3);
  });

  it("brings back a deleted event that holds the row's id, with the row's values", async () => {
    await landed();
    const one = made(planning);
    const id = eventIdFor(one.id);
    calendar.cancel(me, id, {
      summary: "Old",
      start: { dateTime: "2026-10-01T09:00:00Z" },
      end: { dateTime: "2026-10-01T10:00:00Z" },
    });

    await landed();

    expect(calendar.event(me, id)).toMatchObject({
      status: "confirmed",
      summary: "Planning",
      start: { dateTime: "2026-11-02T09:00:00Z", timeZone: london },
    });
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/${id}`);
  });

  it("sends tentative when that status is still to send", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    await landed();
    expect(writes("POST")[0]?.body).toMatchObject({ status: "tentative" });
    expect(calendar.event(me, eventIdFor(one.id))?.["status"]).toBe(
      "tentative",
    );
  });

  it("sends confirmed, not a row literal, when status is excluded", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const agreed = mark("tentative");
    server.agreements.set(one.id, {
      waiting: false,
      updated_at: one.updated_at,
      record: {
        vendor: { status: agreed },
        marfa: { status: agreed },
        state: "active",
      },
    });
    await landed();
    expect(writes("POST")[0]?.body).toMatchObject({ status: "confirmed" });
    expect(calendar.event(me, eventIdFor(one.id))?.["status"]).toBe(
      "confirmed",
    );
  });

  it("brings a cancelled event back as confirmed when status is excluded", async () => {
    await landed();
    const one = made({ ...planning, status: "tentative" });
    const id = eventIdFor(one.id);
    const agreed = mark("tentative");
    server.agreements.set(one.id, {
      waiting: false,
      updated_at: one.updated_at,
      record: {
        vendor: { status: agreed },
        marfa: { status: agreed },
        state: "active",
      },
    });
    calendar.cancel(me, id, {
      summary: "Old",
      start: { dateTime: "2026-10-01T09:00:00Z" },
      end: { dateTime: "2026-10-01T10:00:00Z" },
    });
    await landed();
    const patch = writes("PATCH").find((call) => call.path.endsWith(`/${id}`));
    expect(patch?.body).toMatchObject({ status: "confirmed" });
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
  });

  it("writes an all-day event as its dates in its own zone, across a clock change", async () => {
    await landed();
    const pacific = made(
      {
        title: "Offsite",
        all_day: true,
        timezone: la,
        starts_at: "2026-10-26T07:00:00Z",
        ends_at: "2026-10-27T07:00:00Z",
      },
      team,
    );
    const changeover = made({
      title: "Clocks go back",
      all_day: true,
      timezone: london,
      starts_at: "2026-10-24T23:00:00Z",
      ends_at: "2026-10-26T00:00:00Z",
    });

    await landed();

    const body = (id: string) =>
      writes("POST").find((call) => call.body?.["id"] === eventIdFor(id))?.body;
    expect(body(pacific.id)).toMatchObject({
      start: { date: "2026-10-26", timeZone: la },
      end: { date: "2026-10-27", timeZone: la },
    });
    expect(body(changeover.id)).toMatchObject({
      start: { date: "2026-10-25", timeZone: london },
      end: { date: "2026-10-26", timeZone: london },
    });
    expect(server.byId(changeover.id).properties).toMatchObject({
      starts_at: "2026-10-24T23:00:00Z",
      ends_at: "2026-10-26T00:00:00Z",
    });
  });
});

describe("an edit made in Marfa", () => {
  async function read(
    event: Record<string, unknown> = timed(
      "e1",
      "Lunch",
      "2026-11-02T12:00:00Z",
      "2026-11-02T13:00:00Z",
      { description: "Upstairs", location: "Canteen" },
    ),
    on = me,
  ): Promise<Row> {
    calendar.put(on, event);
    await landed();
    return row(`${on}/${String(event["id"])}`);
  }

  it("sends only the changed field, held to the etag Marfa last read", async () => {
    const one = await read();
    const etag = String(one.properties["etag"]);

    server.edit(one.id, { title: "Long lunch" });
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, "e1"),
        ifMatch: etag,
        body: { summary: "Long lunch" },
      }),
    ]);
    expect(calendar.event(me, "e1")).toMatchObject({
      summary: "Long lunch",
      description: "Upstairs",
    });
    expect(server.byId(one.id).properties["etag"]).toBe(
      calendar.event(me, "e1")?.["etag"],
    );
  });

  it("never sends or removes a call, and puts back a change to conference_url", async () => {
    const call = {
      hangoutLink: "https://meet.example.test/aaa-bbbb-ccc",
      conferenceData: {
        conferenceId: "aaa-bbbb-ccc",
        entryPoints: [
          {
            entryPointType: "video",
            uri: "https://meet.example.test/aaa-bbbb-ccc",
          },
        ],
      },
    };
    const one = await read(
      timed(
        "e1",
        "Lunch",
        "2026-11-02T12:00:00Z",
        "2026-11-02T13:00:00Z",
        call,
      ),
    );
    expect(one.properties["conference_url"]).toBe(call.hangoutLink);

    server.edit(one.id, {
      title: "Long lunch",
      starts_at: "2026-11-02T12:30:00Z",
      conference_url: "https://elsewhere.example.test/room",
    });
    await landed();

    expect(writes()).toHaveLength(1);
    const body = writes("PATCH")[0]?.body ?? {};
    expect(Object.keys(body).sort()).toEqual(["end", "start", "summary"]);
    expect(JSON.stringify(body)).not.toMatch(/conference|hangout/i);
    expect(calendar.event(me, "e1")).toMatchObject(call);
    expect(server.byId(one.id).properties["conference_url"]).toBe(
      call.hangoutLink,
    );
  });

  it("reaches Google within a look, which succeeds and keeps no read progress", async () => {
    const one = await read();
    const progress = (): string =>
      JSON.stringify(server.states.get("google-calendar")?.["state"]);
    const before = progress();

    await looked(() => {
      // Something new at Google, so a saved token would differ.
      calendar.put(
        me,
        timed("e2", "Later", "2026-11-03T12:00:00Z", "2026-11-03T13:00:00Z"),
      );
      server.edit(one.id, { title: "Long lunch" });
    });

    expect(calendar.event(me, "e1")?.["summary"]).toBe("Long lunch");
    expect(progress()).toBe(before);
  });

  it("archives nothing it was not asked about within a look, and says nothing of it", async () => {
    calendar.put(
      me,
      timed("e2", "Later", "2026-11-03T12:00:00Z", "2026-11-03T13:00:00Z"),
    );
    calendar.put(
      team,
      timed("t1", "Standup", "2026-11-03T12:00:00Z", "2026-11-03T13:00:00Z"),
    );
    const one = await read();
    const gone = row(`${me}/e2`);
    const theirs = row(`${team}/t1`);

    await looked(() => {
      calendar.cancel(me, "e2");
      calendar.calendars = calendar.calendars.filter((c) => c["id"] !== team);
      server.edit(one.id, { title: "Long lunch" });
    });

    expect(calendar.event(me, "e1")?.["summary"]).toBe("Long lunch");
    expect(conditions()).toEqual({});
    expect(server.byId(gone.id).state).toBe("active");
    expect(server.byId(theirs.id).state).toBe("active");
    await landed();
    expect(server.byId(gone.id).state).toBe("archived");
    expect(server.byId(theirs.id).state).toBe("archived");
  });

  it("sends a description written in Markdown as the HTML Google shows, and settles on what Google holds", async () => {
    const one = await read();
    const markdown = [
      "Agenda",
      "",
      "1. Welcome and **apologies**",
      "2. The [budget](https://example.org/budget?a=1&b=2)",
      "   - revenue",
      "",
      "Notes by *Alex* & Sam, 5 < 6.",
    ].join("\n");

    server.edit(one.id, { description: markdown });
    await landed();

    const sent = String(writes("PATCH")[0]?.body?.["description"]);
    expect(sent).toBe(
      'Agenda<ol><li>Welcome and <b>apologies</b></li><li>The <a href="https://example.org/budget?a=1&amp;b=2">budget</a><ul><li>revenue</li></ul></li></ol>Notes by <i>Alex</i> &amp; Sam, 5 &lt; 6.',
    );
    expect(calendar.event(me, "e1")?.["description"]).toBe(sent);

    const count = writes().length;
    await landed();
    server.edit(one.id, { title: "Long lunch" });
    await landed();
    expect(writes().slice(count)).toEqual([
      expect.objectContaining({ body: { summary: "Long lunch" } }),
    ]);
    expect(server.byId(one.id).properties["description"]).toBe(markdown);
  });

  it("keeps HTML typed into a description as text, on the way out and on the way back", async () => {
    const one = await read();

    server.edit(one.id, { description: "Use the <br> tag\n**bold**" });
    await landed();
    await landed();

    expect(writes("PATCH")[0]?.body).toEqual({
      description: "Use the &lt;br&gt; tag<br><b>bold</b>",
    });
    expect(server.byId(one.id).properties["description"]).toBe(
      "Use the <br> tag\n**bold**",
    );
    const count = writes().length;
    await landed();
    expect(writes()).toHaveLength(count);
  });

  it("sends an edit to a description too large to convert back, whether Google holds none or another large one", async () => {
    const one = await read();
    const first = "a\n".repeat(26_000);

    server.edit(one.id, { description: first });
    await landed();
    expect(writes("PATCH")).toHaveLength(1);
    expect(String(writes("PATCH")[0]?.body?.["description"])).toMatch(
      /^a<br>a<br>/,
    );

    server.edit(one.id, { description: "b\n".repeat(26_000) });
    await landed();
    expect(writes("PATCH")).toHaveLength(2);
    expect(String(writes("PATCH")[1]?.body?.["description"])).toMatch(
      /^b<br>b<br>/,
    );
    expect(String(calendar.event(me, "e1")?.["description"])).toMatch(
      /^b<br>b<br>/,
    );
  });

  it("compares a description too large to convert as the text it is", () => {
    const sent = descriptionToGoogle("a\n".repeat(26_000));
    expect(sameDescription(sent, undefined)).toBe(false);
    expect(
      sameDescription(sent, descriptionToGoogle("b\n".repeat(26_000))),
    ).toBe(false);
    expect(sameDescription(sent, sent)).toBe(true);
    expect(sameDescription("Plain", "Plain")).toBe(true);
    expect(sameDescription("Plain", undefined)).toBe(false);
  });

  it.each([
    ["nested too deeply", "> ".repeat(3000) + "x", "is nested too deeply"],
    ["too long", "a".repeat(100_001), "is too long"],
    [
      "full of emphasis marks",
      "*a **b ".repeat(10_000),
      "has too many emphasis marks in one paragraph",
    ],
  ])(
    "refuses a description that is %s, keeps running, and sends nothing for it",
    async (_name, description, said) => {
      const one = await read();

      server.edit(one.id, { description });
      await landed();
      await landed();

      expect(writes("PATCH")).toEqual([]);
      expect(Object.values(conditions()).join(" ")).toContain(said);
      expect(server.byId(one.id).properties["description"]).toBe(description);
    },
  );

  it("sends nothing for a description that only differs from Google's in how Google holds it", async () => {
    const one = await read(
      timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z", {
        description: "Agenda<br><b>Items</b><br><ul><li>one</li></ul>",
      }),
    );
    const markdown = String(one.properties["description"]);

    server.edit(one.id, { description: markdown.replace("  \n", "\n") });
    await landed();

    expect(writes()).toEqual([]);
  });

  it("clears a field cleared in Marfa", async () => {
    const one = await read();

    server.edit(one.id, { description: undefined });
    await landed();

    expect(writes("PATCH")[0]?.body).toEqual({ description: null });
    expect(calendar.event(me, "e1")?.["description"]).toBeUndefined();
  });

  it("keeps both sides' changes field by field when Google changed the event too", async () => {
    const one = await read();
    server.edit(one.id, { title: "Long lunch" });
    calendar.put(me, {
      ...calendar.event(me, "e1"),
      description: "Downstairs",
    });

    await landed();

    expect(writes("PATCH")).toHaveLength(1);
    expect(writes("PATCH")[0]?.body).toEqual({ summary: "Long lunch" });
    expect(calendar.event(me, "e1")).toMatchObject({
      summary: "Long lunch",
      description: "Downstairs",
    });
    expect(server.byId(one.id).properties).toMatchObject({
      title: "Long lunch",
      description: "Downstairs",
    });
  });

  it("waits for the next read when Google answers that the event changed since", async () => {
    const one = await read();
    server.edit(one.id, { title: "Long lunch" });
    calendar.failNext((call) => call.method === "PATCH", 412, {
      error: {
        code: 412,
        message: "Precondition check failed.",
        errors: [
          {
            domain: "global",
            reason: "failedPrecondition",
            message: "Precondition check failed.",
          },
        ],
        status: "FAILED_PRECONDITION",
      },
    });

    await landed();
    expect(calendar.event(me, "e1")?.["summary"]).toBe("Lunch");
    expect(server.byId(one.id).properties["title"]).toBe("Long lunch");
    expect(Object.values(conditions()).join(" ")).toContain(
      'changed "Long lunch"',
    );

    await landed();
    expect(calendar.event(me, "e1")?.["summary"]).toBe("Long lunch");
    expect(writes("PATCH")).toHaveLength(2);
  });

  it("sends nothing again when an edit's answer was lost and Google changed the event since", async () => {
    const one = await read();
    server.edit(one.id, { title: "Long lunch", place: "Roof" });
    calendar.loseAnswer((call) => call.method === "PATCH");

    await once();
    expect(calendar.event(me, "e1")).toMatchObject({
      summary: "Long lunch",
      location: "Roof",
    });
    calendar.advance(60 * 86_400);
    calendar.put(me, { ...calendar.event(me, "e1"), location: "Garden" });

    await landed();
    await landed();

    expect(writes("PATCH")).toHaveLength(1);
    expect(calendar.event(me, "e1")).toMatchObject({
      summary: "Long lunch",
      location: "Garden",
    });
    expect(server.byId(one.id).properties).toMatchObject({
      title: "Long lunch",
      place: "Garden",
      etag: calendar.event(me, "e1")?.["etag"],
    });
    expect(conditions()).toEqual({});
  });

  it.each([
    ["2026-11-03T12:00:00.000Z", "2026-11-03T13:00:00.000Z"],
    ["2026-11-03T13:00:00+01:00", "2026-11-03T14:00:00+01:00"],
  ])(
    "takes %s for the time that Google gives back once an answer was lost",
    async (starts_at, ends_at) => {
      const one = await read();
      server.edit(one.id, { starts_at, ends_at });
      calendar.loseAnswer((call) => call.method === "PATCH");
      calendar.advance(60 * 86_400);
      await once();
      await landed();
      expect(conditions()).toEqual({});
      await landed();
      expect(writes("PATCH")).toHaveLength(1);
      expect(calendar.event(me, "e1")?.["start"]).toMatchObject({
        dateTime: "2026-11-03T12:00:00Z",
      });
      expect(server.byId(one.id).properties).toMatchObject({
        starts_at,
        ends_at,
      });
    },
  );

  it("switches an event between timed and all day, clearing the key Google held", async () => {
    const one = await read();

    server.edit(one.id, {
      all_day: true,
      starts_at: "2026-11-02T00:00:00Z",
      ends_at: "2026-11-03T00:00:00Z",
    });
    await landed();
    expect(writes("PATCH")[0]?.body).toEqual({
      start: { date: "2026-11-02", timeZone: london, dateTime: null },
      end: { date: "2026-11-03", timeZone: london, dateTime: null },
    });
    expect(calendar.event(me, "e1")?.["start"]).toEqual({
      date: "2026-11-02",
      timeZone: london,
    });

    await landed();
    server.edit(one.id, {
      all_day: undefined,
      starts_at: "2026-11-02T15:00:00Z",
      ends_at: "2026-11-02T16:00:00Z",
    });
    await landed();
    expect(writes("PATCH").at(-1)?.body).toEqual({
      start: { dateTime: "2026-11-02T15:00:00Z", timeZone: london, date: null },
      end: { dateTime: "2026-11-02T16:00:00Z", timeZone: london, date: null },
    });
    expect(calendar.event(me, "e1")?.["start"]).toEqual({
      dateTime: "2026-11-02T15:00:00Z",
      timeZone: london,
    });
  });

  it("moves the event to the calendar it is drawn to, and keeps the row", async () => {
    const one = await read();
    const etag = one.properties["etag"];
    const edge = server.edges.find(
      (e) => e.from_id === one.id && e.edge_type === inCalendar,
    );
    if (edge === undefined) throw new Error("no edge");

    server.removeEdge(edge.id);
    server.drawEdge(one.id, calendarRow(team).id, inCalendar);
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: `${eventPath(me, "e1")}/move`,
        query: { destination: team, sendUpdates: "none" },
        ifMatch: etag,
      }),
    ]);
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${team}/e1`,
      calendar_id: team,
    });
    expect(placesOf(one.id)).toEqual([team]);

    await landed();
    expect(server.byId(one.id).state).toBe("active");
    expect(
      server.rows.filter((r) => r.type === eventType && r.state === "active"),
    ).toHaveLength(1);
  });

  it("moves the event when its edge is moved to another calendar", async () => {
    const one = await read();
    const etag = one.properties["etag"];
    const edge = server.edges.find(
      (e) => e.from_id === one.id && e.edge_type === inCalendar,
    );
    if (edge === undefined) throw new Error("no edge");
    await landed();
    expect(writes()).toEqual([]);

    server.updateEdge(edge.id, { to_id: calendarRow(team).id });
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: `${eventPath(me, "e1")}/move`,
        query: { destination: team, sendUpdates: "none" },
        ifMatch: etag,
      }),
    ]);
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${team}/e1`,
      calendar_id: team,
    });
    expect(placesOf(one.id)).toEqual([team]);
  });

  it("keeps an event taken out of its calendar there, and says so", async () => {
    const one = await read();
    const edge = server.edges.find(
      (e) => e.from_id === one.id && e.edge_type === inCalendar,
    );
    server.removeEdge(edge?.id ?? "");
    await landed();
    expect(harness.problems()).toEqual({
      [`one-place:${one.id}:${inCalendar}`]: expect.stringContaining(
        calendarRow(me).id,
      ) as string,
    });
    expect(writes()).toEqual([]);
    expect(placesOf(one.id)).toEqual([me]);
  });

  it("moves the event back where a move got no answer and the person undid it", async () => {
    const one = await read();
    const place = (to: string): void => {
      const edge = server.edges.find(
        (e) => e.from_id === one.id && e.edge_type === inCalendar,
      );
      server.updateEdge(edge?.id ?? "", { to_id: calendarRow(to).id });
    };
    place(team);
    calendar.loseAnswer(({ path }) => path.endsWith("/move"));
    await landed();
    expect(calendar.event(team, "e1")?.["status"]).toBe("confirmed");
    place(me);
    await landed();
    await landed();
    expect(calendar.event(me, "e1")?.["status"]).toBe("confirmed");
    expect(placesOf(one.id)).toEqual([me]);
  });

  it("does not move an event that Google changed after the connector checked it", async () => {
    const one = await read();
    const etag = one.properties["etag"];
    const edge = server.edges.find(
      (e) => e.from_id === one.id && e.edge_type === inCalendar,
    );
    if (edge === undefined) throw new Error("no edge");
    server.removeEdge(edge.id);
    server.drawEdge(one.id, calendarRow(team).id, inCalendar);
    // A guest is added between the connector's check and its move.
    calendar.failNext((call) => {
      if (call.method !== "POST" || !call.path.endsWith("/move")) {
        return false;
      }
      calendar.put(me, {
        ...calendar.event(me, "e1"),
        attendees: [
          { email: me, self: true, organizer: true },
          { email: "kim@example.com" },
        ],
      });
      return false;
    }, 500);

    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: `${eventPath(me, "e1")}/move`,
        ifMatch: etag,
      }),
    ]);
    expect(calendar.event(me, "e1")?.["status"]).toBe("confirmed");
    expect(calendar.event(team, "e1")).toBeUndefined();
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/e1`);
    expect(Object.values(conditions()).join(" ")).toContain('changed "Lunch"');

    await landed();
    expect(writes()).toHaveLength(1);
    expect(calendar.event(team, "e1")).toBeUndefined();
    expect(conditions()[`declined:${one.id}`]).toContain("guests");
  });

  it("is carried again after Google limits the rate or fails", async () => {
    const one = await read();
    server.edit(one.id, { title: "Long lunch" });
    const failures: [number, Record<string, unknown> | undefined][] = [
      [429, undefined],
      [500, undefined],
      [
        403,
        {
          error: {
            code: 403,
            message: "Rate Limit Exceeded",
            errors: [{ reason: "rateLimitExceeded" }],
          },
        },
      ],
    ];
    for (const [status, body] of failures) {
      calendar.failNext((call) => call.method === "PATCH", status, body);
      await landed();
      expect(calendar.event(me, "e1")?.["summary"]).toBe("Lunch");
      expect(server.byId(one.id).properties["title"]).toBe("Long lunch");
      expect(Object.keys(conditions()).length).toBeGreaterThan(0);
    }
    await landed();
    expect(calendar.event(me, "e1")?.["summary"]).toBe("Long lunch");
  });
});

describe("an event Marfa may not change", () => {
  const cases: [string, string, Record<string, unknown>, string][] = [
    ["reader", holidays, {}, "the account can only read this calendar"],
    [
      "theirs",
      me,
      { organizer: { email: "kim@example.com" }, guestsCanModify: true },
      "someone else organizes the event",
    ],
    [
      "guests",
      me,
      {
        attendees: [
          { email: me, self: true, organizer: true },
          { email: "kim@example.com" },
        ],
      },
      "the event has guests",
    ],
    ["locked", me, { locked: true }, "the event is locked"],
    [
      "focus",
      me,
      { eventType: "focusTime" },
      "Google reserves focusTime events",
    ],
  ];

  for (const [id, on, rest, reason] of cases) {
    it(`is left alone, and the edit put back: ${reason}`, async () => {
      calendar.put(
        on,
        timed(
          id,
          "Fixed",
          "2026-11-02T12:00:00Z",
          "2026-11-02T13:00:00Z",
          rest,
        ),
      );
      await landed();
      const one = row(`${on}/${id}`);
      expect(one.read_only_reason).toContain(reason);
      const before = calendar.calls.length;

      server.edit(one.id, { title: "Changed" });
      await landed();

      expect(writes()).toEqual([]);
      expect(
        calendar.calls
          .slice(before)
          .filter((call) => call.path === eventPath(on, id)),
      ).toEqual([]);
      expect(server.byId(one.id).properties["title"]).toBe("Fixed");
      expect(conditions()[`declined:${one.id}`]).toContain(reason);
    });
  }

  it("is not deleted when its row is trashed", async () => {
    calendar.put(
      me,
      timed("locked", "Fixed", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z", {
        locked: true,
      }),
    );
    await landed();
    const one = row(`${me}/locked`);

    server.trash(one.id);
    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, "locked")?.["status"]).toBe("confirmed");
    expect(conditions()[`declined:${one.id}`]).toContain("locked");
  });

  it("leaves its row in the bin when a guest answers", async () => {
    const answer = (responseStatus: string) =>
      timed("guests", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z", {
        attendees: [
          { email: me, self: true, organizer: true },
          { email: "kim@example.com", responseStatus },
        ],
      });
    calendar.put(me, answer("needsAction"));
    await landed();
    const one = row(`${me}/guests`);
    server.trash(one.id);
    await landed();
    expect(conditions()[`declined:${one.id}`]).toContain("guests");
    calendar.put(me, answer("accepted"));
    await landed();
    expect(server.byId(one.id).state).toBe("trashed");
  });
});

describe("a trash, restore and purge", () => {
  it("deletes on trash, brings back on restore, and sends nothing on the purge after", async () => {
    calendar.put(
      me,
      timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
    );
    await landed();
    const one = row(`${me}/e1`);
    const etag = String(one.properties["etag"]);

    server.trash(one.id);
    await landed();
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "DELETE",
        path: eventPath(me, "e1"),
        ifMatch: etag,
      }),
    ]);
    expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
    expect(server.agreements.get(one.id)?.record).not.toHaveProperty(
      "beforeTrash",
    );

    server.restore(one.id);
    await landed();
    expect(writes().at(-1)).toMatchObject({
      method: "PATCH",
      path: eventPath(me, "e1"),
      body: { status: "confirmed" },
    });
    expect(calendar.event(me, "e1")).toMatchObject({
      status: "confirmed",
      summary: "Lunch",
    });
    expect(server.byId(one.id).state).toBe("active");

    server.trash(one.id);
    await landed();
    const sent = writes().length;
    server.purgeById(one.id);
    await landed();
    expect(writes()).toHaveLength(sent);
  });

  it("brings an event back at the start that Google had just before the trash, with the end that the person set", async () => {
    calendar.getsCancelled = true;
    const time = (at: string) => `2026-10-01T${at}:00Z`;
    calendar.put(me, timed("e1", "One", time("09:00"), time("10:00")));
    await landed();
    const { id } = row(`${me}/e1`);
    calendar.put(me, timed("e1", "One", time("08:00"), time("10:00")));
    server.trash(id);
    await landed();
    expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");

    server.restore(id);
    server.edit(id, { ends_at: time("11:00") });
    await landed();
    await landed();
    expect(calendar.event(me, "e1")).toMatchObject({
      status: "confirmed",
      start: { dateTime: time("08:00") },
      end: { dateTime: time("11:00") },
    });
    expect(server.byId(id).properties).toMatchObject({
      starts_at: time("08:00"),
      ends_at: time("11:00"),
    });
    expect(conditions()).toEqual({});
  });

  describe("of an event restored in Google", () => {
    let id: string;
    const restore = (changes = {}) => {
      calendar.put(me, {
        ...calendar.event(me, "e1"),
        status: "confirmed",
        ...changes,
      });
    };
    beforeEach(async () => {
      for (const one of ["e1", "e2"]) {
        calendar.put(
          me,
          timed(one, "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
        );
      }
      await landed();
      ({ id } = row(`${me}/e1`));
      server.trash(id);
      server.trash(row(`${me}/e2`).id);
      await landed();
    });

    it("does not delete it when Marfa's bin empties", async () => {
      restore();
      await landed();
      if (server.byId(id).state === "trashed") server.purgeById(id);
      await landed();
      expect(calendar.event(me, "e1")?.["status"]).toBe("confirmed");
    });

    it.each(["its changes", "the whole calendar"])(
      "brings back its row alone, and says so, when Google gives %s",
      async (given) => {
        await landed();
        const sent = writes().length;
        restore();
        if (given === "the whole calendar") calendar.expire(me);
        await landed();
        expect(row(`${me}/e1`)).toMatchObject({ id, state: "active" });
        expect(row(`${me}/e2`).state).toBe("trashed");
        expect(conditions()[`revived:${id}`]).toContain(
          "so it was brought back",
        );
        await landed();
        expect(writes()).toHaveLength(sent);
        expect(conditions()).toEqual({});
      },
    );

    it("keeps it when its row was purged before a run saw it", async () => {
      const sent = writes().length;
      restore();
      server.purgeById(id);
      await landed();
      expect(Object.values(conditions()).join()).toContain(
        "restored in Google",
      );
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(calendar.event(me, "e1")?.["status"]).toBe("confirmed");
    });

    it.each([true, false])(
      "keeps it when a second trash of its row found it still deleted (%s: Google still shows a cancelled event)",
      async (getsCancelled) => {
        calendar.getsCancelled = getsCancelled;
        server.restore(id);
        server.trash(id);
        await landed();
        restore();
        server.purgeById(id);
        await landed();
        expect(calendar.event(me, "e1")?.["status"]).toBe("confirmed");
      },
    );

    it("leaves its row in the bin, and a purge deletes it, when its calendar was missing for a second trash made after that", async () => {
      restore();
      const [mine, ...rest] = calendar.calendars;
      calendar.calendars = rest;
      server.restore(id);
      server.trash(id);
      await landed();
      calendar.calendars = [mine ?? {}, ...rest];
      calendar.expire(me);
      await landed();
      expect(server.byId(id).state).toBe("trashed");
      server.purgeById(id);
      await landed();
      expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
    });

    it("leaves its row in the bin, and a purge deletes it, when Google didn't find it for a second trash made after that", async () => {
      restore();
      server.restore(id);
      server.trash(id);
      calendar.failNext(
        (call) => call.method === "GET" && call.path === eventPath(me, "e1"),
        404,
      );
      await landed();
      calendar.put(me, { ...calendar.event(me, "e1"), summary: "Dinner" });
      await landed();
      expect(server.byId(id).state).toBe("trashed");
      server.purgeById(id);
      await landed();
      expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
    });
  });

  describe("of an event binned again after its delete", () => {
    let id: string;
    const down = { status: 503, json: {} };
    const failing = (path: string) => (): void => {
      for (let times = 0; times < 20; times += 1)
        calendar.failNext(
          (call) => call.method === "GET" && call.path === path,
          503,
        );
    };
    const status = (): unknown => calendar.event(me, "e1")?.["status"];

    beforeEach(async () => {
      calendar.put(
        me,
        timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
      );
      await landed();
      ({ id } = row(`${me}/e1`));
      server.trash(id);
      await landed();
      await landed();
      expect(status()).toBe("cancelled");
      server.restore(id);
      server.trash(id);
    });

    it("stays deleted, with no run that failed", async () => {
      await landed();
      await landed();
      expect([status(), server.byId(id).state]).toEqual([
        "cancelled",
        "trashed",
      ]);
    });

    const restoredInGoogle = (): void => {
      server.advance(3_600_000);
      calendar.put(me, { ...calendar.event(me, "e1"), status: "confirmed" });
    };

    it("stays where somebody restores it in Google after that, and leaves the bin", async () => {
      restoredInGoogle();
      await landed();
      await landed();
      expect([status(), server.byId(id).state]).toEqual([
        "confirmed",
        "active",
      ]);
      await landed();
      expect(conditions()).toEqual({});
    });

    it("goes where somebody restored it in Google before that", async () => {
      await landed();
      restoredInGoogle();
      server.advance(3_600_000);
      server.restore(id);
      server.trash(id);
      await landed();
      await landed();
      expect([status(), server.byId(id).state]).toEqual([
        "cancelled",
        "trashed",
      ]);
      expect(conditions()).toEqual({});
    });

    it.each(
      [
        ["the account", () => (google.onUserinfo = () => down)] as const,
        [
          "the calendars",
          failing("/calendar/v3/users/me/calendarList"),
        ] as const,
        ["the events", failing(eventPath(me))] as const,
      ].flatMap((one) => [1, 2].map((runs) => [...one, runs] as const)),
    )(
      "comes back when it's restored after a run that couldn't read %s",
      async (_what, fail, runs) => {
        for (let run = 0; run < runs; run += 1) {
          fail();
          await once();
          google.onUserinfo = () => undefined;
          calendar.recover();
          expect(harness.lastRun().outcome).toBe("failed");
          expect(status()).toBe("cancelled");
        }
        server.restore(id);
        await landed();
        await landed();
        expect([status(), server.byId(id).state]).toEqual([
          "confirmed",
          "active",
        ]);
      },
    );
  });

  describe("of an event the connector did not delete", () => {
    const lunch = () =>
      timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z");
    let id: string;
    beforeEach(async () => {
      calendar.put(me, lunch());
      await landed();
      ({ id } = row(`${me}/e1`));
    });

    it("leaves its row in the bin, and a purge deletes it, when Google didn't find it for the delete", async () => {
      server.trash(id);
      calendar.failNext((call) => call.method === "DELETE", 404);
      await landed();
      calendar.put(me, { ...calendar.event(me, "e1"), summary: "Dinner" });
      await landed();
      expect(server.byId(id).state).toBe("trashed");
      server.purgeById(id);
      await landed();
      expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
    });

    it("leaves its row in the bin when it was moved to another calendar in Google", async () => {
      calendar.getsCancelled = true;
      calendar.cancel(me, "e1");
      calendar.put(team, lunch());
      server.trash(id);
      await landed();
      calendar.put(team, { ...calendar.event(team, "e1"), summary: "Dinner" });
      await landed();
      expect(server.byId(id).state).toBe("trashed");
      expect(calendar.event(team, "e1")?.["status"]).toBe("confirmed");
    });

    it("leaves its row in the bin when its calendar was missing and is listed again", async () => {
      const [mine, ...rest] = calendar.calendars;
      calendar.calendars = rest;
      server.trash(id);
      await landed();
      calendar.calendars = [mine ?? {}, ...rest];
      calendar.put(me, { ...calendar.event(me, "e1"), summary: "Dinner" });
      await landed();
      expect(server.byId(id).state).toBe("trashed");
    });

    it("leaves its row in the bin when Google still lists it as it was before the delete", async () => {
      const before = calendar.event(me, "e1") ?? {};
      server.trash(id);
      await landed();
      const deleted = calendar.event(me, "e1") ?? {};
      calendar.put(me, before);
      Object.assign(calendar.event(me, "e1") ?? {}, before);
      await landed();
      expect(server.byId(id).state).toBe("trashed");
      calendar.put(me, deleted);
      await landed();
      expect(server.byId(id).state).toBe("trashed");
    });

    it("deletes it when its row was edited, binned and purged before a run, though Google's time for it moved since", async () => {
      server.edit(id, { title: "Dinner" });
      server.advance(1000);
      calendar.put(me, lunch());
      server.trash(id);
      server.purgeById(id);
      await landed();
      expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
    });
  });

  describe("of an event whose delete got no answer", () => {
    const isDelete = (call: Call): boolean => call.method === "DELETE";
    const deletes = (): number => writes("DELETE").length;
    const status = (): unknown => calendar.event(me, "e1")?.["status"];
    const restore = (): void => {
      calendar.put(me, { ...calendar.event(me, "e1"), status: "confirmed" });
    };
    const pending = (): unknown => server.connectorState?.["outbound"];
    let id: string;
    beforeEach(async () => {
      calendar.put(
        me,
        timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
      );
      await landed();
      ({ id } = row(`${me}/e1`));
    });
    const lose = async (): Promise<void> => {
      server.trash(id);
      calendar.loseAnswer(isDelete);
      await landed();
      expect([status(), deletes()]).toEqual(["cancelled", 1]);
      expect(pending()).toHaveLength(1);
    };

    it.each([false, true])(
      "stays once restored, and its row leaves the bin (a run that could not read it in between: %s)",
      async (unread) => {
        await lose();
        restore();
        if (unread) {
          calendar.failNext(
            (call) =>
              call.method === "GET" && call.path === eventPath(me, "e1"),
            503,
          );
          await landed();
          expect(pending()).toHaveLength(1);
          expect(server.byId(id).state).toBe("trashed");
        }
        await landed();
        expect([status(), deletes()]).toEqual(["confirmed", 1]);
        expect(server.byId(id).state).toBe("active");
        expect(conditions()[`revived:${id}`]).toContain("brought back");
        await landed();
        expect(conditions()).toEqual({});
        expect(pending()).toBeUndefined();
        // Binned and purged after that, it goes as any other.
        server.trash(id);
        server.purgeById(id);
        await landed();
        expect([status(), deletes()]).toEqual(["cancelled", 2]);
      },
    );

    // Restored in Marfa and binned again, with no run in between that could read Google.
    const binnedAgain = async (): Promise<void> => {
      server.advance(3_600_000);
      server.restore(id);
      google.onUserinfo = () => ({ status: 503, json: {} });
      await once();
      google.onUserinfo = () => undefined;
      server.advance(3_600_000);
      server.trash(id);
    };

    it.each(["before the next run", "after it"] as const)(
      "stays where its row is restored and binned again, and somebody then restores it in Google %s",
      async (when) => {
        await lose();
        await binnedAgain();
        if (when === "after it") await landed();
        server.advance(3_600_000);
        restore();
        await landed();
        await landed();
        expect([status(), server.byId(id).state]).toEqual([
          "confirmed",
          "active",
        ]);
        await landed();
        expect(conditions()).toEqual({});
      },
    );

    it("stays where somebody restored it in Google before its row was restored and binned again", async () => {
      await lose();
      restore();
      server.advance(3_600_000);
      server.restore(id);
      server.trash(id);
      await landed();
      await landed();
      expect([status(), deletes()]).toEqual(["confirmed", 1]);
      expect(server.byId(id).state).toBe("active");
    });

    it("goes once binned again where Google said that it deleted nothing, though edited there since", async () => {
      server.trash(id);
      calendar.failNext(isDelete, 429);
      await landed();
      expect(status()).toBe("confirmed");
      await binnedAgain();
      server.advance(3_600_000);
      calendar.put(me, { ...calendar.event(me, "e1"), summary: "Dinner" });
      await landed();
      await landed();
      expect([status(), server.byId(id).state]).toEqual([
        "cancelled",
        "trashed",
      ]);
      expect(conditions()).toEqual({});
    });

    it("stays once restored where its row was purged, and a condition names it", async () => {
      await lose();
      restore();
      server.purgeById(id);
      await landed();
      expect(Object.values(conditions()).join()).toContain("restored");
      await landed();
      expect([status(), deletes()]).toEqual(["confirmed", 1]);
      expect(pending()).toBeUndefined();
    });

    it("stays once restored where its purge got no answer", async () => {
      server.trash(id);
      server.purgeById(id);
      calendar.loseAnswer(isDelete);
      await landed();
      restore();
      await landed();
      await landed();
      expect([status(), deletes()]).toEqual(["confirmed", 1]);
    });

    it.each([
      ["a kind mapped onto another type", "e1"],
      ["a series", "weekly"],
      ["one changed occurrence", "weekly_20261102T100000Z"],
    ])("stays once restored, of %s", async (what, event) => {
      if (event === "e1") {
        server.installType({
          id: "owner.dated",
          label: "Dated",
          fields: {
            title: { type: "string" },
            starts_at: { type: "datetime" },
          },
        });
        server.mapping.version = 1;
        server.mapping.kinds["event"] = {
          enabled: true,
          target_type: "owner.dated",
          tier: "feed",
        };
        calendar.put(me, {
          ...calendar.event(me, "e1"),
          id: "mapped",
          summary: what,
        });
      } else {
        const weekly = (id: string, on: string, rest = {}) =>
          timed(id, what, `${on}T10:00:00Z`, `${on}T11:00:00Z`, rest);
        calendar.put(
          me,
          weekly("weekly", "2026-10-26", {
            recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
          }),
        );
        calendar.put(
          me,
          weekly("weekly_20261102T100000Z", "2026-11-02", {
            recurringEventId: "weekly",
            originalStartTime: {
              dateTime: "2026-11-02T10:00:00Z",
              timeZone: london,
            },
          }),
        );
      }
      await landed();
      const on = event === "e1" ? "mapped" : event;
      const found = (): Row => {
        const one = server.rows.find(
          ({ properties }) => properties["google_id"] === `${me}/${on}`,
        );
        if (one === undefined) throw new Error(`no row of ${on}`);
        return one;
      };
      if (event === "e1") expect(found().type).toBe("owner.dated");
      server.trash(found().id);
      calendar.loseAnswer(isDelete);
      await landed();
      expect(calendar.event(me, on)?.["status"]).toBe("cancelled");
      calendar.put(me, { ...calendar.event(me, on), status: "confirmed" });
      await landed();
      await landed();
      expect([calendar.event(me, on)?.["status"], deletes()]).toEqual([
        "confirmed",
        1,
      ]);
      expect(found().state).toBe("active");
    });

    it("is not deleted twice where nobody restored it, and comes back where someone does later", async () => {
      await lose();
      await landed();
      expect([status(), deletes()]).toEqual(["cancelled", 1]);
      expect(server.byId(id).state).toBe("trashed");
      expect(pending()).toBeUndefined();
      restore();
      await landed();
      expect([status(), deletes()]).toEqual(["confirmed", 1]);
      expect(server.byId(id).state).toBe("active");
    });

    it("is deleted once more where the delete never reached Google, an edit just before it included", async () => {
      calendar.put(me, { ...calendar.event(me, "e1"), summary: "Dinner" });
      server.trash(id);
      calendar.failNext(isDelete, 503);
      await landed();
      expect(status()).toBe("confirmed");
      await landed();
      expect([status(), deletes()]).toEqual(["cancelled", 2]);
      await landed();
      expect([status(), deletes()]).toEqual(["cancelled", 2]);
      expect(server.byId(id).state).toBe("trashed");
    });

    it("is deleted by the next run where it was edited between the read and the delete", async () => {
      server.trash(id);
      calendar.failNext((call) => {
        if (isDelete(call) && deletes() === 1)
          calendar.put(me, { ...calendar.event(me, "e1"), summary: "Dinner" });
        return false;
      }, 500);
      await landed();
      expect(status()).toBe("confirmed");
      await landed();
      expect([status(), deletes()]).toEqual(["cancelled", 2]);
      expect(server.byId(id).state).toBe("trashed");
    });

    it("stays where it was restored after the run that deleted it was killed", async () => {
      server.trash(id);
      let sent = false;
      calendar.failNext((call) => {
        if (isDelete(call)) sent = true;
        return false;
      }, 500);
      // Nothing after the delete is saved.
      for (const route of [
        "PUT /connectors/connector-1/state",
        "POST /connectors/connector-1/agreements",
      ])
        server.refuseWhere(route, () => sent, 503, "unavailable");
      await once();
      expect([status(), deletes()]).toEqual(["cancelled", 1]);
      server.stopRefusing();
      restore();
      await landed();
      await landed();
      expect([status(), deletes()]).toEqual(["confirmed", 1]);
      expect(server.byId(id).state).toBe("active");
    });
  });

  it("says nothing of an edit that its trash overtook, and sends it with the restore", async () => {
    calendar.put(
      me,
      timed("one", "One", "2026-10-05T10:00:00Z", "2026-10-05T11:00:00Z"),
    );
    await landed();
    const { id } = row(`${me}/one`);
    server.edit(id, { title: "Mine" });
    server.trash(id);
    for (let runs = 3; runs > 0; runs -= 1) {
      await landed();
      expect(conditions()).toEqual({});
    }
    expect(writes().map(({ method }) => method)).toEqual(["DELETE"]);
    server.restore(id);
    await landed();
    await landed();
    expect(calendar.event(me, "one")).toMatchObject({
      status: "confirmed",
      summary: "Mine",
    });
    expect(row(`${me}/one`).properties["title"]).toBe("Mine");
    expect(conditions()).toEqual({});
  });

  it.each([
    ["failed", 503],
    ["Google refused", 403],
  ])(
    "brings what Google changed just before a trash that %s once the row is restored",
    async (_, status) => {
      const event = (summary: string) =>
        timed("one", summary, "2026-10-05T10:00:00Z", "2026-10-05T11:00:00Z");
      calendar.put(me, event("One"));
      await landed();
      const { id } = row(`${me}/one`);
      calendar.put(me, event("Theirs"));
      server.trash(id);
      calendar.failNext(({ method }) => method === "DELETE", status);
      await landed();
      server.restore(id);
      await landed();
      expect(row(`${me}/one`).properties["title"]).toBe("Theirs");
      expect(calendar.event(me, "one")?.["summary"]).toBe("Theirs");
      expect(conditions()).toEqual({});
    },
  );

  it("brings an event back without sending its call", async () => {
    const call = {
      hangoutLink: "https://meet.example.test/aaa-bbbb-ccc",
      conferenceData: {
        entryPoints: [
          {
            entryPointType: "video",
            uri: "https://meet.example.test/aaa-bbbb-ccc",
          },
        ],
      },
    };
    calendar.put(
      me,
      timed(
        "e1",
        "Lunch",
        "2026-11-02T12:00:00Z",
        "2026-11-02T13:00:00Z",
        call,
      ),
    );
    await landed();
    const one = row(`${me}/e1`);
    expect(one.properties["conference_url"]).toBe(call.hangoutLink);

    server.trash(one.id);
    await landed();
    server.restore(one.id);
    await landed();

    expect(Object.keys(writes("PATCH").at(-1)?.body ?? {}).sort()).toEqual([
      "end",
      "start",
      "status",
      "summary",
    ]);
    expect(calendar.event(me, "e1")).toMatchObject(call);
  });

  it.each([
    ["answers it as cancelled", true],
    ["answers it as deleted", false],
  ])(
    "switches a restored event between timed and all day, clearing the key Google held, when Google %s",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      calendar.put(
        me,
        timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
      );
      calendar.put(me, {
        id: "e2",
        summary: "Away",
        start: { date: "2026-11-04", timeZone: london },
        end: { date: "2026-11-05", timeZone: london },
        organizer: { email: me, self: true },
      });
      await landed();
      const lunch = row(`${me}/e1`);
      const away = row(`${me}/e2`);
      server.trash(lunch.id);
      server.trash(away.id);
      await landed();

      server.restore(lunch.id);
      server.edit(lunch.id, {
        all_day: true,
        starts_at: "2026-11-02T00:00:00Z",
        ends_at: "2026-11-03T00:00:00Z",
      });
      server.restore(away.id);
      server.edit(away.id, {
        all_day: undefined,
        starts_at: "2026-11-04T15:00:00Z",
        ends_at: "2026-11-04T16:00:00Z",
      });
      await landed();

      expect(calendar.event(me, "e1")).toMatchObject({
        status: "confirmed",
        start: { date: "2026-11-02", timeZone: london },
        end: { date: "2026-11-03", timeZone: london },
      });
      expect(calendar.event(me, "e1")?.["start"]).not.toHaveProperty(
        "dateTime",
      );
      expect(calendar.event(me, "e1")?.["end"]).not.toHaveProperty("dateTime");
      expect(calendar.event(me, "e2")).toMatchObject({
        status: "confirmed",
        start: { dateTime: "2026-11-04T15:00:00Z", timeZone: london },
        end: { dateTime: "2026-11-04T16:00:00Z", timeZone: london },
      });
      expect(calendar.event(me, "e2")?.["start"]).not.toHaveProperty("date");
      expect(calendar.event(me, "e2")?.["end"]).not.toHaveProperty("date");
      expect(conditions()).toEqual({});
    },
  );

  it("makes the event again under the row's own id when Google has forgotten it", async () => {
    calendar.put(
      me,
      timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
    );
    await landed();
    const one = row(`${me}/e1`);
    server.trash(one.id);
    await landed();
    calendar.forget(me, "e1");

    server.restore(one.id);
    await landed();

    const id = eventIdFor(one.id);
    expect(writes().slice(1)).toEqual([
      expect.objectContaining({ method: "PATCH", path: eventPath(me, "e1") }),
      expect.objectContaining({ method: "POST", path: eventPath(me) }),
    ]);
    expect(calendar.event(me, id)).toMatchObject({
      summary: "Lunch",
      status: "confirmed",
    });
    expect(server.byId(one.id)).toMatchObject({
      state: "active",
      properties: { google_id: `${me}/${id}` },
    });

    await landed();
    expect(eventRows()).toEqual([one.id]);
    expect(writes()).toHaveLength(3);
  });

  it("deletes on a purge the trash before it never carried", async () => {
    calendar.put(
      me,
      timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
    );
    await landed();

    server.purge(`${sub}:${me}/e1`);
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({ method: "DELETE", path: eventPath(me, "e1") }),
    ]);
  });

  function unlistTeam(): void {
    const entry = calendar.calendars.find((one) => one["id"] === team);
    if (entry === undefined) throw new Error("no team calendar");
    calendar.calendars = calendar.calendars.filter((one) => one !== entry);
    calendar.unlisted = [entry];
  }

  function calendarEntryPath(id: string): string {
    return `/calendar/v3/users/me/calendarList/${encodeURIComponent(id)}`;
  }

  it.each(["trash", "purge"] as const)(
    "deletes on a %s the event of a calendar one listing leaves out while Google still has it",
    async (how) => {
      calendar.put(
        team,
        timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
      );
      await landed();
      const one = row(`${team}/e1`);
      unlistTeam();

      if (how === "trash") server.trash(one.id);
      else server.purge(`${sub}:${team}/e1`);
      await landed();

      expect(writes()).toEqual([
        expect.objectContaining({
          method: "DELETE",
          path: eventPath(team, "e1"),
        }),
      ]);
      expect(calendar.event(team, "e1")?.["status"]).toBe("cancelled");
    },
  );

  it.each(["trash", "purge"] as const)(
    "keeps a %s for a later run while Google can't say whether a calendar one listing leaves out is still there",
    async (how) => {
      calendar.put(
        team,
        timed("e1", "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
      );
      await landed();
      const one = row(`${team}/e1`);
      unlistTeam();
      const asked = (call: Call) =>
        call.method === "GET" && call.path === calendarEntryPath(team);
      // Both the read and the delete ask about the calendar.
      calendar.failNext(asked, 503);
      calendar.failNext(asked, 503);

      if (how === "trash") server.trash(one.id);
      else server.purge(`${sub}:${team}/e1`);
      await landed();

      expect(writes()).toEqual([]);
      expect(
        calendar.calls.filter(asked).length,
        "the delete asked Google about the calendar",
      ).toBe(2);
      expect(Object.values(conditions()).join(" ")).toContain(
        "Its calendar is missing",
      );

      await landed();
      expect(writes()).toEqual([
        expect.objectContaining({
          method: "DELETE",
          path: eventPath(team, "e1"),
        }),
      ]);
    },
  );
});

describe("an item Marfa answers without read_only_reason, as one stored before 0.0.145", () => {
  async function read(id = "e1"): Promise<Row> {
    calendar.put(
      me,
      timed(id, "Lunch", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
    );
    await landed();
    server.readOnlyReasonField = false;
    return row(`${me}/${id}`);
  }

  it("carries an edit, a trash and a restore", async () => {
    const one = await read();

    server.edit(one.id, { title: "Long lunch" });
    await landed();
    server.trash(one.id);
    await landed();
    server.restore(one.id);
    await landed();

    expect(writes().map((call) => call.method)).toEqual([
      "PATCH",
      "DELETE",
      "PATCH",
    ]);
    expect(calendar.event(me, "e1")).toMatchObject({
      summary: "Long lunch",
      status: "confirmed",
    });
  });

  it("deletes on a purge the trash before it never carried", async () => {
    await read();

    server.purge(`${sub}:${me}/e1`);
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({ method: "DELETE", path: eventPath(me, "e1") }),
    ]);
  });

  it("cancels an occurrence of a series", async () => {
    calendar.put(me, {
      id: "weekly",
      summary: "Planning",
      start: { dateTime: "2026-10-19T09:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-19T10:00:00Z", timeZone: london },
      organizer: { email: me, self: true },
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
    });
    await landed();
    server.readOnlyReasonField = false;
    const one = row(`${me}/weekly`);

    server.edit(one.id, {
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261026T100000Z"],
    });
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, "weekly_20261026T100000Z"),
        body: { status: "cancelled" },
      }),
    ]);
  });
});

describe("a trash or purge before a lost create is settled", () => {
  async function lost(): Promise<{ one: Row; id: string }> {
    await landed();
    const one = made(planning);
    const id = eventIdFor(one.id);
    calendar.loseAnswer((call) => call.method === "POST");
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    expect(server.connectorState?.["outbound"]).toHaveLength(1);
    return { one, id };
  }

  async function failed(): Promise<{ one: Row; id: string }> {
    await landed();
    const one = made(planning);
    const id = eventIdFor(one.id);
    calendar.failNext((call) => call.method === "POST", 500);
    await landed();
    expect(calendar.event(me, id)).toBeUndefined();
    expect(server.connectorState?.["outbound"]).toHaveLength(1);
    return { one, id };
  }

  it("deletes the event the create made, once, when the row is trashed", async () => {
    const { one, id } = await lost();
    const etag = calendar.event(me, id)?.["etag"];

    server.trash(one.id);
    await landed();

    expect(writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      `POST ${eventPath(me)}`,
      `DELETE ${eventPath(me, id)}`,
    ]);
    expect(writes("DELETE")[0]?.ifMatch).toBe(etag);
    expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    expect(server.byId(one.id).state).toBe("trashed");
    expect(server.byId(one.id).properties["google_id"]).toBeUndefined();
    expect(conditions()).toEqual({});

    await landed();
    expect(writes()).toHaveLength(2);
    expect(eventRows()).toEqual([]);
  });

  it.each(["trashed", "purged"] as const)(
    "keeps the event the create made where it was restored after its delete got no answer (%s)",
    async (how) => {
      const { one, id } = await lost();
      if (how === "trashed") server.trash(one.id);
      else server.purgeById(one.id);
      calendar.loseAnswer((call) => call.method === "DELETE");
      await landed();
      expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
      calendar.put(me, { ...calendar.event(me, id), status: "confirmed" });
      await landed();
      expect(Object.values(conditions()).join()).toContain("restored");
      await landed();
      expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
      expect(writes("DELETE")).toHaveLength(1);
      expect(server.connectorState?.["outbound"]).toBeUndefined();
      expect(row(`${me}/${id}`)).toMatchObject({ state: "active" });
      expect(row(`${me}/${id}`).id).not.toBe(one.id);
    },
  );

  it("sends nothing when the row is trashed and the create never reached Google", async () => {
    const { one } = await failed();

    server.trash(one.id);
    await landed();

    expect(writes().map((call) => call.method)).toEqual(["POST"]);
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    expect(conditions()).toEqual({});
    await landed();
    expect(writes()).toHaveLength(1);
    expect(eventRows()).toEqual([]);
  });

  it("deletes the event the create made, once, when the row is purged, and stops holding its id", async () => {
    const { one, id } = await lost();

    server.purgeById(one.id);
    await landed();

    expect(writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      `POST ${eventPath(me)}`,
      `DELETE ${eventPath(me, id)}`,
    ]);
    expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    await landed();
    expect(writes()).toHaveLength(2);
    expect(eventRows()).toEqual([]);
  });

  it("sends nothing when the row is purged and the create never reached Google, and stops holding its id", async () => {
    const { one, id } = await failed();

    server.purgeById(one.id);
    await landed();

    expect(writes().map((call) => call.method)).toEqual(["POST"]);
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    expect(conditions()).toEqual({});

    // The read takes an event under that id as any other once nothing is making it.
    calendar.put(
      me,
      timed(
        id,
        "Made in Google",
        "2026-11-03T09:00:00Z",
        "2026-11-03T10:00:00Z",
      ),
    );
    await landed();
    expect(row(`${me}/${id}`).properties["title"]).toBe("Made in Google");
    expect(writes()).toHaveLength(1);
  });

  it("links the restored row to the event the create made, with no twin", async () => {
    const { one, id } = await lost();
    server.trash(one.id);
    server.restore(one.id);

    await landed();

    expect(writes("DELETE")).toEqual([]);
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    expect(server.byId(one.id)).toMatchObject({
      state: "active",
      properties: { google_id: `${me}/${id}` },
    });
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    await landed();
    expect(eventRows()).toEqual([one.id]);
  });

  it("brings the event back, linked, when the row is restored after a delete whose answer was lost", async () => {
    const { one, id } = await lost();
    server.trash(one.id);
    calendar.loseAnswer((call) => call.method === "DELETE");
    await landed();
    expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
    expect(server.connectorState?.["outbound"]).toHaveLength(1);
    expect(eventRows()).toEqual([]);

    server.restore(one.id);
    await landed();

    expect(writes("DELETE")).toHaveLength(1);
    expect(calendar.event(me, id)).toMatchObject({
      status: "confirmed",
      summary: "Planning",
    });
    expect(server.byId(one.id)).toMatchObject({
      state: "active",
      properties: { google_id: `${me}/${id}` },
    });
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    await landed();
    expect(eventRows()).toEqual([one.id]);
  });

  it.each([
    ["answers it as cancelled", true],
    ["answers it as deleted", false],
  ])(
    "clears in the revived event what the person cleared once it was restored when Google %s",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      await landed();
      const one = made({
        ...planning,
        description: "Bring slides",
        place: "Canteen",
        recurrence: ["RRULE:FREQ=WEEKLY;COUNT=3"],
      });
      const id = eventIdFor(one.id);
      calendar.loseAnswer((call) => call.method === "POST");
      await landed();
      server.trash(one.id);
      await landed();
      expect(calendar.event(me, id)).toMatchObject({
        status: "cancelled",
        location: "Canteen",
      });

      server.restore(one.id);
      server.edit(one.id, {
        description: undefined,
        place: undefined,
        recurrence: undefined,
        all_day: true,
        starts_at: "2026-11-02T00:00:00Z",
        ends_at: "2026-11-03T00:00:00Z",
      });
      await landed();
      await landed();

      const event = calendar.event(me, id);
      expect(event).toMatchObject({ status: "confirmed", summary: "Planning" });
      expect(event).not.toHaveProperty("description");
      expect(event).not.toHaveProperty("location");
      expect(event).not.toHaveProperty("recurrence");
      expect(event?.["start"]).toEqual({
        date: "2026-11-02",
        timeZone: london,
      });
      expect(event?.["end"]).toEqual({ date: "2026-11-03", timeZone: london });
      expect(server.byId(one.id).properties).not.toHaveProperty("place");
    },
  );

  it.each([
    ["answers it as cancelled", true],
    ["answers it as deleted", false],
  ])(
    "leaves in the revived event what the mapping leaves out or fixes when Google %s",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      server.mapping.version = 1;
      server.mapping.kinds["event"] = {
        enabled: true,
        target_type: eventType,
        tier: "feed",
        fields: {
          ...Object.fromEntries(
            ["title", "starts_at", "ends_at", "timezone", "google_id"].map(
              (field) => [field, { from: field }],
            ),
          ),
          description: { fixed: "Fixed" },
        },
      };
      server.saveMapping();
      const { one, id } = await lost();
      calendar.put(me, {
        ...calendar.event(me, id),
        id,
        description: "Bring slides",
        location: "Canteen",
        recurrence: ["RRULE:FREQ=WEEKLY;COUNT=3"],
      });
      server.trash(one.id);
      await landed();
      expect(calendar.event(me, id)?.["status"]).toBe("cancelled");

      server.restore(one.id);
      await landed();

      expect(calendar.event(me, id)).toMatchObject({
        status: "confirmed",
        description: "Bring slides",
        location: "Canteen",
        recurrence: ["RRULE:FREQ=WEEKLY;COUNT=3"],
      });
    },
  );

  it("settles a trash whose delete's answer was lost without deleting again", async () => {
    const { one, id } = await lost();
    server.trash(one.id);
    calendar.loseAnswer((call) => call.method === "DELETE");
    await landed();
    expect(server.connectorState?.["outbound"]).toHaveLength(1);

    await landed();

    expect(writes("DELETE")).toHaveLength(1);
    expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    expect(server.byId(one.id).state).toBe("trashed");
    await landed();
    expect(eventRows()).toEqual([]);
  });

  it("sends nothing when a row whose create was refused before it was sent is trashed", async () => {
    await landed();
    const one = made(planning, holidays);
    await landed();
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    // Nothing can hold the row's id, as no create was sent; one put there
    // shows that the trash does not look for it.
    const id = eventIdFor(one.id);
    calendar.put(
      me,
      timed(id, "Planning", planning.starts_at, planning.ends_at),
    );

    server.trash(one.id);
    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
  });

  it("settles the trash of a row whose create Google refused, and makes the event when the row is restored", async () => {
    await landed();
    const one = made(planning);
    const id = eventIdFor(one.id);
    calendar.failNext((call) => call.method === "POST", 400);
    await landed();
    expect(server.connectorState?.["outbound"]).toHaveLength(1);

    server.trash(one.id);
    await landed();

    expect(writes().map((call) => call.method)).toEqual(["POST"]);
    expect(server.connectorState?.["outbound"]).toBeUndefined();
    expect(conditions()).toEqual({});

    server.restore(one.id);
    await landed();
    expect(writes().map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/${id}`);
    await landed();
    expect(eventRows()).toEqual([one.id]);
  });

  it("counts the events those trashes would delete in the safety stop, and only those", async () => {
    await landed();
    const rows = Array.from({ length: 11 }, (_, n) =>
      made({ ...planning, title: `Planning ${String(n)}` }),
    );
    rows.forEach(() => {
      calendar.loseAnswer((call) => call.method === "POST");
    });
    await landed();
    expect(server.connectorState?.["outbound"]).toHaveLength(11);
    for (const one of rows) server.trash(one.id);

    expect(await once()).toBe(1);
    expect(writes("DELETE")).toEqual([]);
    expect(conditions()["deletes-held"]).toContain("11 of the 11 events on Me");

    await landed({ google_calendar_confirm_deletes: confirmation() });
    expect(writes("DELETE")).toHaveLength(11);
    expect(server.connectorState?.["outbound"]).toBeUndefined();
  });

  it("does not count trashes whose creates never reached Google", async () => {
    await landed();
    const rows = Array.from({ length: 11 }, (_, n) =>
      made({ ...planning, title: `Planning ${String(n)}` }),
    );
    rows.forEach(() => {
      calendar.failNext((call) => call.method === "POST", 500);
    });
    await landed();
    expect(server.connectorState?.["outbound"]).toHaveLength(11);
    for (const one of rows) server.trash(one.id);

    await landed();

    expect(writes("DELETE")).toEqual([]);
    expect(conditions()["deletes-held"]).toBeUndefined();
    expect(server.connectorState?.["outbound"]).toBeUndefined();
  });
});

describe("a series", () => {
  const series = {
    id: "weekly",
    summary: "Planning",
    start: { dateTime: "2026-10-19T09:00:00Z", timeZone: london },
    end: { dateTime: "2026-10-19T10:00:00Z", timeZone: london },
    organizer: { email: me, self: true },
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
  };

  function occurrence(at: string, rest: Record<string, unknown> = {}) {
    return {
      id: `weekly_${at.replace(/[-:]/g, "")}`,
      recurringEventId: "weekly",
      originalStartTime: { dateTime: at, timeZone: london },
      ...rest,
    };
  }

  it("sends a changed rule with Google's own lines, never the line Marfa adds for a cancelled occurrence", async () => {
    calendar.put(me, series);
    const { id, ...rest } = occurrence("2026-11-02T10:00:00Z");
    calendar.cancel(me, id, rest);
    await landed();
    const one = row(`${me}/weekly`);
    expect(one.properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE:20261102T100000Z",
    ]);

    server.edit(one.id, {
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE:20261102T100000Z"],
    });
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, "weekly"),
        body: { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] },
      }),
    ]);
  });

  describe("whose occurrences have text of their own", () => {
    const [titled, placed, described, plain] = [
      "2026-10-26T09:00:00Z",
      "2026-11-02T09:00:00Z",
      "2026-11-09T09:00:00Z",
      "2026-11-16T09:00:00Z",
    ] as const;
    const idOf = (at: string) => `weekly_${at.replace(/[-:]/g, "")}`;
    const rowOf = (at: string) => row(`${me}/${idOf(at)}`);
    const own = (at: string, rest: Record<string, unknown> = {}): void => {
      calendar.put(me, {
        ...series,
        recurrence: undefined,
        start: { dateTime: at, timeZone: london },
        end: { dateTime: at.replace("T09", "T11"), timeZone: london },
        ...occurrence(at, { summary: "Planning", ...rest }),
      });
    };
    const said = () =>
      conditions()[`occurrences-replaced:${row(`${me}/weekly`).id}`];
    const inventories = () =>
      calendar.calls.filter(
        ({ path, query }) =>
          path === eventPath(me) && query["fields"] !== undefined,
      );

    beforeEach(async () => {
      now = Date.parse("2026-10-20T00:00:00Z");
      calendar.put(me, { ...series, recurrence: ["RRULE:FREQ=WEEKLY"] });
      own(titled, { summary: "Budget" });
      own(placed, { location: "Attic" });
      own(described, { description: "Bring slides" });
      own(plain);
      await landed();
    });

    it.each([
      [{ title: "Review" }, [titled, described], "title or description"],
      [{ place: "Hall" }, [placed], "place"],
      [{ description: "Agenda" }, [described], "description"],
    ])(
      "names those that %o of the series goes over",
      async (edit, gone, what) => {
        server.edit(row(`${me}/weekly`).id, edit);
        await landed();
        expect(said()).toContain(`Google replaced the ${what} that`);
        expect(said()).toContain(
          "an earlier version of it holds what Marfa last read there",
        );
        expect(
          [titled, placed, described, plain].filter((at) =>
            said()?.includes(`${at.slice(0, 10)} (${rowOf(at).id})`),
          ),
        ).toEqual(gone);

        await landed();
        for (const at of [titled, placed, described, plain])
          expect(rowOf(at).properties).toMatchObject(edit);
        expect(conditions()).toEqual({});
      },
    );

    it("names five of many, and says so too where Google never answered", async () => {
      for (const day of ["01-04", "01-11", "01-18", "01-25", "02-01"])
        own(`2027-${day}T09:00:00Z`, { summary: "Budget" });
      await landed();
      server.edit(row(`${me}/weekly`).id, { title: "Review" });
      calendar.loseAnswer(({ method }) => method === "PATCH");
      await landed();
      expect(said()?.match(/\([0-9a-f-]{36}\)/g)).toHaveLength(5);
      expect(said()).toContain("and 2 more");
      expect(said()).toContain(
        "Google Calendar hasn't said if it took the change. If it did, Google replaced",
      );
    });

    it("names those of a series that is restored with another title", async () => {
      calendar.getsCancelled = true;
      const { id } = row(`${me}/weekly`);
      server.trash(id);
      await landed();
      server.restore(id);
      server.edit(id, { title: "Review" });
      await landed();
      expect(said()).toContain("2 occurrences had of their own");
    });

    it("asks Google for nothing more where the edit replaces no text", async () => {
      server.edit(row(`${me}/weekly`).id, { status: "tentative" });
      await landed();
      expect(writes("PATCH")).toHaveLength(1);
      expect(inventories()).toEqual([]);
      expect(conditions()).toEqual({});

      server.edit(row(`${me}/weekly`).id, { title: "Review" });
      await landed();
      expect(inventories()).toHaveLength(1);
    });
  });

  it("cancels an occurrence whose date is added in Marfa, and brings it back when the date goes", async () => {
    calendar.put(me, series);
    await landed();
    const one = row(`${me}/weekly`);

    server.edit(one.id, {
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261026T100000Z"],
    });
    await landed();
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, "weekly_20261026T100000Z"),
        body: { status: "cancelled" },
      }),
    ]);
    expect(
      calendar.calls.find((call) => call.query["originalStart"] !== undefined)
        ?.query["originalStart"],
    ).toBe("2026-10-26T10:00:00Z");

    await landed();
    expect(row(`${me}/weekly`).properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE:20261026T100000Z",
    ]);

    server.edit(one.id, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
    await landed();
    expect(writes().at(-1)).toMatchObject({
      method: "PATCH",
      path: eventPath(me, "weekly_20261026T100000Z"),
      body: { status: "confirmed" },
    });
    expect(calendar.event(me, "weekly_20261026T100000Z")?.["status"]).toBe(
      "confirmed",
    );
    expect(
      writes().filter((call) => call.path === eventPath(me, "weekly")),
    ).toEqual([]);
  });

  describe("whose rule is changed in Marfa and whose dates changed in Google since the last read", () => {
    const weekly = "RRULE:FREQ=WEEKLY;BYDAY=MO";
    const twenty = `${weekly};COUNT=20`;
    const cancelled = (at: string): boolean =>
      calendar.event(me, occurrence(at).id)?.["status"] === "cancelled";
    const cancel = (at: string): void => {
      const { id, ...rest } = occurrence(at);
      const time = { dateTime: at, timeZone: london };
      calendar.cancel(me, id, { ...rest, start: time, end: time });
    };
    const lines = (): unknown => row(`${me}/weekly`).properties["recurrence"];
    const overruled = (): string | undefined =>
      conditions()[`repeat-overruled:${row(`${me}/weekly`).id}`];
    const edit = (...recurrence: string[]): void => {
      server.edit(row(`${me}/weekly`).id, { recurrence });
    };
    // The rule reached Google, and nothing more is sent once both agree.
    const settled = async (...recurrence: string[]): Promise<void> => {
      await landed();
      await landed();
      expect(lines()).toEqual(recurrence);
      const sent = writes().length;
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(conditions()).toEqual({});
    };

    it.each([
      ["leaves the series' etag as it was", false, 0],
      ["changes the series' etag", true, 0],
      ["is later than the edit", true, 60 * 86_400],
    ])(
      "keeps a date cancelled in Google cancelled where that %s",
      async (_, touches, later) => {
        calendar.put(me, series);
        await landed();
        calendar.advance(later);
        cancel("2026-10-26T10:00:00Z");
        if (touches) calendar.put(me, series);
        edit(twenty);

        await landed();

        expect(cancelled("2026-10-26T10:00:00Z")).toBe(true);
        expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([twenty]);
        expect(conditions()).toEqual({});
        await settled(twenty, "EXDATE:20261026T100000Z");
        expect(cancelled("2026-10-26T10:00:00Z")).toBe(true);
      },
    );

    it("takes a date out of the series with the rule Google has now", async () => {
      calendar.put(me, series);
      await landed();
      calendar.advance(60 * 86_400);
      calendar.put(me, { ...series, recurrence: [twenty] });
      edit(weekly, "EXDATE:20261026T100000Z");
      await landed();
      expect(cancelled("2026-10-26T10:00:00Z")).toBe(true);
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([twenty]);
      await settled(twenty, "EXDATE:20261026T100000Z");
    });

    it("sends the rule changed in Marfa over one changed in Google, and says what Google had", async () => {
      calendar.put(me, series);
      await landed();
      calendar.put(me, { ...series, recurrence: [twenty] });
      cancel("2026-10-26T10:00:00Z");
      const tuesdays = "RRULE:FREQ=WEEKLY;BYDAY=TU";
      edit(tuesdays);
      await landed();
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([tuesdays]);
      expect(overruled()).toContain(`which had ${twenty}`);
      await settled(tuesdays);
    });

    it.each([
      ["refused", 400],
      ["failed", 503],
    ])(
      "says that Google's rule went only where Google may have taken Marfa's, where it %s the change",
      async (_, status) => {
        calendar.put(me, series);
        await landed();
        calendar.put(me, { ...series, recurrence: [twenty] });
        edit("RRULE:FREQ=WEEKLY;BYDAY=TU");
        calendar.failNext((call) => call.method === "PATCH", status);
        await landed();
        expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([twenty]);
        if (status === 400) expect(overruled()).toBeUndefined();
        else
          expect(overruled()).toContain(
            `which had ${twenty}. Google Calendar hasn't said whether it took the change`,
          );
      },
    );

    it("says what Google had where Marfa no longer holds what was agreed", async () => {
      calendar.put(me, series);
      await landed();
      calendar.put(me, { ...series, recurrence: [twenty] });
      const tuesdays = "RRULE:FREQ=WEEKLY;BYDAY=TU";
      edit(tuesdays);
      server.snapshots.delete(row(`${me}/weekly`).id);
      await landed();
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([tuesdays]);
      expect(overruled()).toContain(`which had ${twenty}`);
    });

    it("keeps the rule changed in Google while a trash didn't reach it, with a date taken out after the restore", async () => {
      calendar.put(me, series);
      await landed();
      const { id } = row(`${me}/weekly`);
      server.trash(id);
      calendar.failNext((call) => call.method === "DELETE", 503);
      await landed();
      expect(calendar.event(me, "weekly")?.["status"]).toBe("confirmed");
      calendar.put(me, { ...series, recurrence: [twenty] });
      server.restore(id);
      edit(weekly, "EXDATE:20261026T100000Z");
      await landed();
      expect(cancelled("2026-10-26T10:00:00Z")).toBe(true);
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([twenty]);
      await settled(twenty, "EXDATE:20261026T100000Z");
    });

    it.each(["before", "after"])(
      "keeps the rule changed in Google %s it deleted the series",
      async (when) => {
        calendar.getsCancelled = when === "after";
        calendar.put(me, series);
        await landed();
        const { id } = row(`${me}/weekly`);
        const change = (): void => {
          calendar.put(me, {
            ...series,
            status: calendar.event(me, "weekly")?.["status"],
            recurrence: [twenty],
          });
        };
        server.trash(id);
        if (when === "before") change();
        await landed();
        if (when === "after") change();
        server.restore(id);
        edit(weekly, "EXDATE:20261026T100000Z");
        await landed();
        expect(overruled()).toBeUndefined();
        await settled("EXDATE;TZID=Europe/London:20261026T100000", twenty);
      },
    );

    it("sends the edit that a trash overtook once the series is restored, and brings back no date cancelled in Google", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      const { id } = row(`${me}/weekly`);
      edit(twenty, "EXDATE:20261102T100000Z");
      server.trash(id);
      await landed();
      expect(calendar.event(me, "weekly")?.["status"]).toBe("cancelled");
      expect(conditions()).toEqual({});
      server.restore(id);
      await landed();
      const both = [
        "EXDATE;TZID=Europe/London:20261026T100000,20261102T100000",
        twenty,
      ];
      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        recurrence: both,
      });
      await settled(...both);
    });

    it("sends an extra date over none of Google's where Google only writes it in another form", async () => {
      calendar.put(me, series);
      await landed();
      edit(weekly, "RDATE:20270317T120000Z,20270324T120000Z");
      await landed();
      // As a live calendar writes it back.
      const extra = "RDATE;TZID=Europe/London:20270324T120000,20270317T120000";
      calendar.put(me, { ...series, recurrence: [weekly, extra] });
      edit(twenty, "RDATE:20270317T120000Z,20270324T120000Z");
      await landed();
      expect(overruled()).toBeUndefined();
      await settled(twenty, "RDATE:20270317T120000Z,20270324T120000Z");
    });

    it("keeps one cancelled past the five years a read looks ahead", async () => {
      calendar.put(me, series);
      await landed();
      cancel("2033-10-31T10:00:00Z");
      const twiceWeekly = "RRULE:FREQ=WEEKLY;BYDAY=MO,TH";
      edit(twiceWeekly);
      await landed();
      expect(cancelled("2033-10-31T10:00:00Z")).toBe(true);
      await settled(twiceWeekly, "EXDATE:20331031T100000Z");
    });

    it("brings back the date taken out in Marfa and not the one cancelled in Google since", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      cancel("2026-11-02T10:00:00Z");
      edit(weekly);
      await landed();
      expect(cancelled("2026-10-26T10:00:00Z")).toBe(false);
      expect(cancelled("2026-11-02T10:00:00Z")).toBe(true);
      await settled(weekly, "EXDATE:20261102T100000Z");
    });

    it("keeps the dates another app took out in the series' own lines, and brings back the one of them taken out in Marfa", async () => {
      const own = "EXDATE;TZID=Europe/London:20261026T100000,20261102T100000";
      calendar.put(me, { ...series, recurrence: [weekly, own] });
      await landed();
      calendar.put(me, {
        ...series,
        recurrence: [weekly, own, "EXDATE:20261109T100000Z"],
      });
      edit(twenty, "EXDATE:20261102T100000Z");
      await landed();
      const left = [
        "EXDATE;TZID=Europe/London:20261102T100000,20261109T100000",
        twenty,
      ];
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual(left);
      await settled(...left);
    });

    it("sends nothing for a date written in another form", async () => {
      calendar.put(me, {
        ...series,
        recurrence: [
          weekly,
          "RDATE;TZID=Europe/London:20261028T100000",
          "EXDATE;TZID=Europe/London:20261026T100000",
        ],
      });
      cancel("2026-10-28T10:00:00Z");
      await landed();
      edit(
        weekly,
        "RDATE;TZID=Europe/London:20261028T100000",
        "EXDATE:20261026T100000Z",
        "EXDATE;TZID=America/New_York:20261028T060000",
      );
      await landed();
      expect(writes()).toEqual([]);
      expect(cancelled("2026-10-28T10:00:00Z")).toBe(true);
    });

    it("leaves a date brought back in Google as it is", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.put(me, {
        id,
        ...rest,
        summary: "Planning",
        start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
        end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
        organizer: { email: me, self: true },
      });
      edit(twenty, "EXDATE:20261026T100000Z");
      await landed();
      expect(calendar.event(me, id)).toMatchObject({
        status: "confirmed",
        start: { dateTime: "2026-10-26T14:00:00Z" },
      });
      await settled(twenty);
    });

    it("leaves an occurrence moved in Google where it was moved", async () => {
      calendar.put(me, series);
      await landed();
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.put(me, {
        id,
        ...rest,
        summary: "Planning",
        start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
        end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
        organizer: { email: me, self: true },
      });
      edit(twenty);
      await landed();
      expect(writes().map(({ path }) => path)).toEqual([
        eventPath(me, "weekly"),
      ]);
      await settled(twenty);
      expect(row(`${me}/${id}`).properties["starts_at"]).toBe(
        "2026-10-26T14:00:00Z",
      );
    });

    it("keeps the date of an all-day series, however the row writes the one it has", async () => {
      calendar.put(me, {
        ...series,
        start: { date: "2026-10-19", timeZone: la },
        end: { date: "2026-10-20", timeZone: la },
      });
      const off = (day: string): void => {
        calendar.cancel(me, `weekly_${day.replaceAll("-", "")}`, {
          recurringEventId: "weekly",
          originalStartTime: { date: day },
        });
      };
      off("2026-10-26");
      await landed();
      expect(lines()).toEqual([weekly, "EXDATE;VALUE=DATE:20261026"]);
      off("2026-11-02");
      edit(twenty, "EXDATE:20261026T070000Z");
      await landed();
      expect(calendar.event(me, "weekly_20261026")?.["status"]).toBe(
        "cancelled",
      );
      expect(calendar.event(me, "weekly_20261102")?.["status"]).toBe(
        "cancelled",
      );
      await settled(twenty, "EXDATE;VALUE=DATE:20261026,20261102");
    });

    it("keeps every date cancelled where Marfa no longer holds what was agreed", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      edit(twenty);
      server.snapshots.delete(row(`${me}/weekly`).id);
      await landed();
      expect(cancelled("2026-10-26T10:00:00Z")).toBe(true);
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual([twenty]);
      await settled(twenty, "EXDATE:20261026T100000Z");
    });

    it("brings a trashed series back with the date taken out in Marfa, and not the one cancelled in Google just before", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      cancel("2026-11-02T10:00:00Z");
      const { id } = row(`${me}/weekly`);
      server.trash(id);
      await landed();
      server.restore(id);
      edit(twenty);
      await landed();
      const left = ["EXDATE;TZID=Europe/London:20261102T100000", twenty];
      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        recurrence: left,
      });
      await settled(...left);
    });
  });

  describe("restored in Marfa after dates of it were cancelled in Google", () => {
    const weekly = "RRULE:FREQ=WEEKLY;BYDAY=MO";
    const cancel = (at: string): void => {
      const { id, ...rest } = occurrence(at);
      calendar.cancel(me, id, rest);
    };
    const ahead = (id = "weekly") => calendar.ahead(me, id, "2026-11-10");
    const quiet = async (): Promise<void> => {
      const sent = writes().length;
      await landed();
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(conditions()).toEqual({});
    };
    const trashed = async (): Promise<Row> => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      cancel("2026-11-02T10:00:00Z");
      const one = row(`${me}/weekly`);
      server.trash(one.id);
      await landed();
      expect(calendar.event(me, "weekly")?.["status"]).toBe("cancelled");
      return one;
    };
    const answers = [
      ["as cancelled", true],
      ["as deleted", false],
    ] as const;

    it.each(answers)(
      "comes back without them, in one request, when Google answers it %s",
      async (_, getsCancelled) => {
        calendar.getsCancelled = getsCancelled;
        const one = await trashed();
        const sent = writes().length;
        server.restore(one.id);
        await landed();
        expect(writes()).toHaveLength(sent + 1);
        expect(ahead()).toEqual([
          "2026-10-19T09:00:00Z",
          "2026-11-09T10:00:00Z",
        ]);
        await landed();
        expect(server.byId(one.id).properties["recurrence"]).toEqual([
          "EXDATE;TZID=Europe/London:20261026T100000,20261102T100000",
          weekly,
        ]);
        await quiet();
      },
    );

    it.each(answers)(
      "keeps them cancelled when it is moved in the bin and Google answers it %s",
      async (_, getsCancelled) => {
        calendar.getsCancelled = getsCancelled;
        const one = await trashed();
        server.restore(one.id);
        server.edit(one.id, {
          starts_at: "2026-10-19T11:00:00Z",
          ends_at: "2026-10-19T12:00:00Z",
        });
        await landed();
        expect(ahead()).toEqual([
          "2026-10-19T11:00:00Z",
          "2026-11-09T12:00:00Z",
        ]);
        await landed();
        expect(server.byId(one.id).properties).toMatchObject({
          starts_at: "2026-10-19T11:00:00Z",
          recurrence: [
            "EXDATE;TZID=Europe/London:20261026T120000,20261102T120000",
            weekly,
          ],
        });
        await quiet();
      },
    );

    it("comes back without the dates its row lists where its trash kept nothing else", async () => {
      calendar.getsCancelled = true;
      const one = await trashed();
      const agreement = server.agreements.get(one.id)?.record;
      const { recurrence } = agreement?.["beforeTrash"] as {
        recurrence: string[];
      };
      Object.assign(agreement ?? {}, { beforeTrash: { recurrence } });
      server.restore(one.id);
      await landed();
      expect(ahead()).toEqual([
        "2026-10-19T09:00:00Z",
        "2026-11-02T10:00:00Z",
        "2026-11-09T10:00:00Z",
      ]);
    });

    it("keeps them cancelled when Google has forgotten it and it was moved in the bin", async () => {
      const one = await trashed();
      calendar.forget(me, "weekly");
      server.restore(one.id);
      server.edit(one.id, {
        starts_at: "2026-10-19T11:00:00Z",
        ends_at: "2026-10-19T12:00:00Z",
      });
      await landed();
      expect(ahead(eventIdFor(one.id))).toEqual([
        "2026-10-19T11:00:00Z",
        "2026-11-09T12:00:00Z",
      ]);
      await landed();
      await quiet();
    });

    const budget = async (): Promise<Row> => {
      calendar.getsCancelled = true;
      calendar.put(me, series);
      calendar.put(me, {
        ...occurrence("2026-10-26T10:00:00Z"),
        summary: "Budget",
        start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
        end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
        organizer: { email: me, self: true },
      });
      await landed();
      return row(`${me}/weekly_20261026T100000Z`);
    };
    const letGo = async ({ id }: Row): Promise<void> => {
      expect(ahead()).not.toContain("2026-10-26T10:00:00Z");
      expect(conditions()).toEqual({
        [`declined:${id}`]: expect.stringContaining(
          "If its date is called off too, take the date's EXDATE out of the recurrence of the series to have it again.",
        ) as string,
      });
      expect(server.byId(id).state).toBe("archived");
      await quiet();
      server.edit(row(`${me}/weekly`).id, { recurrence: [weekly] });
      await landed();
      expect(ahead()).toContain("2026-10-26T10:00:00Z");
    };

    it("leaves out an occurrence that was put in the bin on its own, and says how to have its date again once it is restored", async () => {
      const other = await budget();
      server.trash(other.id);
      await landed();
      const { id } = row(`${me}/weekly`);
      server.trash(id);
      await landed();
      server.restore(id);
      await landed();
      await landed();
      expect(ahead()).not.toContain("2026-10-26T10:00:00Z");
      expect(server.byId(other.id).state).toBe("trashed");
      expect(conditions()).toEqual({});

      server.restore(other.id);
      await landed();
      await letGo(other);
    });

    it.each([
      ["and a run archived its row", true],
      ["just before the series was deleted", false],
    ])(
      "says so for an occurrence that Google cancelled %s, where its row comes back with the series",
      async (_, isRead) => {
        const other = await budget();
        cancel("2026-10-26T10:00:00Z");
        if (isRead) await landed();
        const { id } = row(`${me}/weekly`);
        server.trash(id);
        await landed();
        server.restore(id);
        await landed();
        await letGo(other);
      },
    );

    it("names the dates that a rule changed in the bin has no place for, where it moves too", async () => {
      now = Date.parse("2026-10-01T09:00:00Z");
      const one = await trashed();
      server.restore(one.id);
      server.edit(one.id, {
        starts_at: "2026-10-16T09:00:00Z",
        ends_at: "2026-10-16T10:00:00Z",
        recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=3FR", "EXDATE:20261026T100000Z"],
      });
      await landed();
      expect(conditions()[`dates-unmatched:${one.id}`]).toContain(
        "Still to come: 2026-10-26 10:00, 2026-11-02 10:00.",
      );
    });

    it("says nothing of a date that a rule changed in the bin has no place for, where the start stays", async () => {
      const one = await trashed();
      server.restore(one.id);
      server.edit(one.id, {
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE:20261026T100000Z"],
      });
      await landed();
      expect(ahead()).toEqual([
        "2026-10-19T09:00:00Z",
        "2026-10-20T09:00:00Z",
        "2026-10-27T10:00:00Z",
        "2026-11-03T10:00:00Z",
      ]);
      expect(conditions()).toEqual({});
      await landed();
      await quiet();
    });

    it("brings back the date taken out in the bin while its delete was sent again", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      cancel("2026-11-02T10:00:00Z");
      await landed();
      const { id } = row(`${me}/weekly`);
      server.trash(id);
      calendar.failNext((call) => call.method === "DELETE", 503);
      await landed();
      server.edit(id, { recurrence: [weekly, "EXDATE:20261102T100000Z"] });
      await landed();
      expect(calendar.event(me, "weekly")?.["status"]).toBe("cancelled");
      server.restore(id);
      await landed();
      expect(ahead()).toEqual([
        "2026-10-19T09:00:00Z",
        "2026-10-26T10:00:00Z",
        "2026-11-09T10:00:00Z",
      ]);
    });

    it("brings back a date beside one whose occurrence has a guest", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      const { id, ...rest } = occurrence("2026-11-02T10:00:00Z");
      calendar.cancel(me, id, {
        ...rest,
        organizer: { email: me, self: true },
        attendees: [{ email: "kim@example.com" }],
      });
      await landed();
      const one = row(`${me}/weekly`);
      server.trash(one.id);
      await landed();
      server.restore(one.id);
      server.edit(one.id, { recurrence: [weekly, "EXDATE:20261102T100000Z"] });
      await landed();
      expect(conditions()).toEqual({});
      expect(ahead()).toEqual([
        "2026-10-19T09:00:00Z",
        "2026-10-26T10:00:00Z",
        "2026-11-09T10:00:00Z",
      ]);
    });

    it("keeps its rule where Google shows it deleted without its lines", async () => {
      calendar.getsCancelled = true;
      const one = await trashed();
      calendar.put(me, {
        ...calendar.event(me, "weekly"),
        recurrence: undefined,
      });
      server.restore(one.id);
      await landed();
      expect(ahead()).toEqual(["2026-10-19T09:00:00Z", "2026-11-09T10:00:00Z"]);
    });

    it.each([true, false])(
      "repeats once restored where an event was made a series in the bin, and stays one where Google made it one (%s)",
      async (isMarfas) => {
        calendar.getsCancelled = true;
        const { recurrence, ...single } = series;
        const lines = [weekly, "EXDATE:20261026T100000Z"];
        calendar.put(me, isMarfas ? single : { ...single, recurrence: lines });
        await landed();
        const { id } = row(`${me}/weekly`);
        if (!isMarfas) calendar.put(me, single);
        server.trash(id);
        await landed();
        server.restore(id);
        if (isMarfas) server.edit(id, { recurrence });
        await landed();
        expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual(
          isMarfas ? recurrence : undefined,
        );
        await landed();
        await quiet();
      },
    );

    it("comes back once, without them, where the answer to its restore is lost", async () => {
      const one = await trashed();
      const sent = writes().length;
      server.restore(one.id);
      calendar.loseAnswer((call) => call.method === "PATCH");
      await landed();
      await landed();
      expect(writes()).toHaveLength(sent + 1);
      expect(ahead()).toEqual(["2026-10-19T09:00:00Z", "2026-11-09T10:00:00Z"]);
      await quiet();
    });

    it("comes back without them where there is no room for the lines agreed", async () => {
      const dates = Array.from({ length: 250 }, (_, week) =>
        new Date(Date.UTC(2026, 10, 9 + 7 * week, 10)).toISOString(),
      );
      const own = `EXDATE:${dates.map((at) => at.replace(/[-:]|\.000/g, "")).join(",")}`;
      calendar.put(me, { ...series, recurrence: [weekly, own] });
      await landed();
      cancel("2026-11-02T10:00:00Z");
      const { id } = row(`${me}/weekly`);
      server.trash(id);
      await landed();
      server.restore(id);
      await landed();
      expect(ahead()).toEqual(["2026-10-19T09:00:00Z", "2026-10-26T10:00:00Z"]);
    });
  });

  describe("moved in Marfa", () => {
    const weekly = "RRULE:FREQ=WEEKLY;BYDAY=MO";
    const until = "2026-11-24";
    beforeEach(() => {
      now = Date.parse("2026-10-01T09:00:00Z");
    });
    const inLondon = (dateTime: string) => ({ dateTime, timeZone: london });
    const cancel = (at: string): void => {
      const { id, ...rest } = occurrence(at);
      calendar.cancel(me, id, { ...rest, start: rest.originalStartTime });
    };
    const change = (at: string, rest: Record<string, unknown>): void => {
      calendar.put(me, {
        ...occurrence(at),
        summary: "Planning",
        start: inLondon(at),
        end: inLondon(at.replace("T10", "T11")),
        organizer: { email: me, self: true },
        ...rest,
      });
    };
    const one = () => row(`${me}/weekly`);
    const lines = (): unknown => one().properties["recurrence"];
    const ahead = () => calendar.ahead(me, "weekly", until);
    const edit = (from: string, to: string, rest = {}): void => {
      server.edit(one().id, { starts_at: from, ends_at: to, ...rest });
    };
    const later = (rest = {}) => {
      edit("2026-10-19T11:00:00Z", "2026-10-19T12:00:00Z", rest);
    };
    const patches = () => writes().map(({ method, body }) => [method, body]);
    // Both sides agree: nothing more is sent, and a read changes no field.
    const quiet = async (): Promise<void> => {
      const sent = writes().length;
      const held = server.rows.map(({ properties }) => ({ ...properties }));
      await landed();
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(server.rows.map(({ properties }) => properties)).toEqual(held);
      expect(conditions()).toEqual({});
    };

    it("keeps every cancelled date cancelled at the new time, in the request that moves it", async () => {
      calendar.put(me, {
        ...series,
        recurrence: ["EXDATE;TZID=Europe/London:20261109T100000", weekly],
      });
      cancel("2026-10-26T10:00:00Z");
      await landed();
      cancel("2026-11-02T10:00:00Z");
      later();

      await landed();

      expect(patches()).toEqual([
        [
          "PATCH",
          {
            start: inLondon("2026-10-19T11:00:00Z"),
            end: inLondon("2026-10-19T12:00:00Z"),
            recurrence: [
              weekly,
              "EXDATE:20261026T120000Z,20261102T120000Z,20261109T120000Z",
            ],
          },
        ],
      ]);
      expect(ahead()).toEqual([
        "2026-10-19T11:00:00Z",
        "2026-11-16T12:00:00Z",
        "2026-11-23T12:00:00Z",
      ]);
      expect(lines()).toEqual([
        "EXDATE;TZID=Europe/London:20261026T120000,20261102T120000,20261109T120000",
        weekly,
      ]);
      expect(conditions()).toEqual({});
      await quiet();
    });

    it.each([
      [
        "another day of the week",
        {
          starts_at: "2026-10-20T09:00:00Z",
          ends_at: "2026-10-20T10:00:00Z",
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE:20261026T100000Z"],
        },
        ["2026-10-20T09:00:00Z", "2026-11-03T10:00:00Z"],
      ],
      [
        "another day of the week, by an app that moves the dates too",
        {
          starts_at: "2026-10-20T09:00:00Z",
          ends_at: "2026-10-20T10:00:00Z",
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE:20261027T100000Z"],
        },
        ["2026-10-20T09:00:00Z", "2026-11-03T10:00:00Z"],
      ],
      [
        "another time zone",
        {
          starts_at: "2026-10-19T14:00:00Z",
          ends_at: "2026-10-19T15:00:00Z",
          timezone: "America/New_York",
        },
        ["2026-10-19T14:00:00Z", "2026-11-02T15:00:00Z"],
      ],
      [
        "all day",
        {
          starts_at: "2026-10-18T23:00:00Z",
          ends_at: "2026-10-19T23:00:00Z",
          all_day: true,
        },
        ["2026-10-19", "2026-11-02"],
      ],
      [
        "a week later",
        {
          starts_at: "2026-10-26T10:00:00Z",
          ends_at: "2026-10-26T11:00:00Z",
        },
        ["2026-11-02T10:00:00Z"],
      ],
      [
        "a week and two hours later",
        {
          starts_at: "2026-10-26T12:00:00Z",
          ends_at: "2026-10-26T13:00:00Z",
        },
        ["2026-11-02T12:00:00Z"],
      ],
      [
        "its zone alone, which moves the dates past a clock change",
        { timezone: "UTC" },
        ["2026-10-19T09:00:00Z", "2026-11-02T09:00:00Z"],
      ],
    ])(
      "keeps a cancelled date cancelled when it is moved to %s",
      async (_, edits, first) => {
        calendar.put(me, series);
        cancel("2026-10-26T10:00:00Z");
        await landed();
        server.edit(one().id, edits);

        await landed();

        expect(writes()).toHaveLength(1);
        expect(ahead().filter((at) => at < "2026-11-04")).toEqual(first);
        await landed();
        await quiet();
      },
    );

    it("moves the dates of a daily series over midnight", async () => {
      calendar.put(me, {
        ...series,
        start: inLondon("2026-10-19T22:00:00Z"),
        end: inLondon("2026-10-19T22:30:00Z"),
        recurrence: ["RRULE:FREQ=DAILY;COUNT=5"],
      });
      cancel("2026-10-21T22:00:00Z");
      await landed();
      edit("2026-10-20T00:00:00Z", "2026-10-20T00:30:00Z");
      await landed();
      expect(ahead()).toEqual(
        ["20", "21", "23", "24"].map((day) => `2026-10-${day}T00:00:00Z`),
      );
      await quiet();
    });

    it("takes a date the person calls off and one they put back in the same edit", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      cancel("2026-11-02T10:00:00Z");
      await landed();
      later({
        recurrence: [weekly, "EXDATE:20261102T100000Z,20261116T100000Z"],
      });
      await landed();
      expect(writes()).toHaveLength(1);
      expect(ahead()).toEqual([
        "2026-10-19T11:00:00Z",
        "2026-10-26T12:00:00Z",
        "2026-11-09T12:00:00Z",
        "2026-11-23T12:00:00Z",
      ]);
      await landed();
      expect(lines()).toEqual([
        "EXDATE;TZID=Europe/London:20261102T120000,20261116T120000",
        weekly,
      ]);
      await quiet();
    });

    it("leaves a date live that Google brought back since the last read, though another is called off", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      change("2026-10-26T10:00:00Z", {});
      later({
        recurrence: [weekly, "EXDATE:20261026T100000Z,20261102T100000Z"],
      });
      await landed();
      expect(ahead().slice(0, 3)).toEqual([
        "2026-10-19T11:00:00Z",
        "2026-10-26T12:00:00Z",
        "2026-11-09T12:00:00Z",
      ]);
    });

    it("leaves a date live that Google brought back since the last read", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      cancel("2026-11-02T10:00:00Z");
      await landed();
      change("2026-10-26T10:00:00Z", {});
      later();
      await landed();
      expect(ahead()).toContain("2026-10-26T12:00:00Z");
      expect(ahead()).not.toContain("2026-11-02T12:00:00Z");
      await quiet();
    });

    it.each([
      [
        "landed",
        (match: (call: Call) => boolean) => {
          calendar.loseAnswer(match);
        },
      ],
      [
        "was lost",
        (match: (call: Call) => boolean) => {
          calendar.failNext(match, 503);
        },
      ],
    ])("settles a move that %s without an answer", async (_, lose) => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      await landed();
      later();
      lose((call) => call.method === "PATCH");
      await landed();
      await landed();
      expect(ahead()).toEqual(
        [
          "2026-10-19T11",
          "2026-11-02T12",
          "2026-11-09T12",
          "2026-11-16T12",
          "2026-11-23T12",
        ].map((at) => `${at}:00:00Z`),
      );
      expect(one().properties["starts_at"]).toBe("2026-10-19T11:00:00Z");
      expect(lines()).toEqual([
        "EXDATE;TZID=Europe/London:20261026T120000",
        weekly,
      ]);
      await quiet();
    });

    it.each([true, false])(
      "undoes a move before the next run, answered: %s",
      async (isAnswered) => {
        calendar.put(me, series);
        cancel("2026-10-26T10:00:00Z");
        await landed();
        later();
        if (!isAnswered) calendar.loseAnswer((call) => call.method === "PATCH");
        await landed();
        edit("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z");
        await landed();
        await landed();
        expect(ahead()).toEqual(
          [
            "2026-10-19T09",
            "2026-11-02T10",
            "2026-11-09T10",
            "2026-11-16T10",
            "2026-11-23T10",
          ].map((at) => `${at}:00:00Z`),
        );
        expect(lines()).toEqual([
          "EXDATE;TZID=Europe/London:20261026T100000",
          weekly,
        ]);
        await quiet();
      },
    );

    const guest = {
      attendees: [{ email: me, self: true }, { email: "kim@example.com" }],
    };
    const dropped = () => conditions()[`occurrences-dropped:${one().id}`];

    it("names the changed occurrences that Google dropped as it archives them, and makes none of them again", async () => {
      now = Date.parse("2026-10-30T09:00:00Z");
      calendar.put(me, series);
      cancel("2026-11-09T10:00:00Z");
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      change("2026-11-02T10:00:00Z", {
        start: inLondon("2026-11-03T15:00:00Z"),
        end: inLondon("2026-11-03T16:00:00Z"),
      });
      await landed();
      const { id } = row(`${me}/weekly_20261026T100000Z`);
      later();
      await landed();
      expect(writes()).toHaveLength(1);
      await landed();
      expect(dropped()).toBe(
        'Google Calendar dropped 2 changed occurrences of "Planning", since the series no longer repeats then. Make the changes again on the new dates if you still need them. Times are in Europe/London. Still to come: "Planning" 2026-11-03 15:00. Past: "Budget" 2026-10-26 10:00.',
      );
      expect(server.byId(id).state).toBe("archived");
      expect(eventRows()).toEqual([one().id]);
      await quiet();
      calendar.expire(me);
      await quiet();
      expect(lines()).toEqual([
        "EXDATE;TZID=Europe/London:20261109T120000",
        weekly,
      ]);
    });

    it("names them where the run ends right after it sent the move", async () => {
      calendar.put(me, series);
      cancel("2026-11-09T10:00:00Z");
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await landed();
      later();
      const held = [server.states, server.problems, server.agreements] as const;
      let kept: (readonly [unknown, unknown])[][] = [];
      calendar.loseAnswer((call) => {
        if (call.method !== "PATCH") return false;
        kept = held.map((map) => structuredClone([...map]));
        return true;
      });
      await once();
      for (const [at, map] of held.entries()) {
        map.clear();
        for (const [key, value] of kept[at] ?? [])
          (map as Map<unknown, unknown>).set(key, value);
      }
      expect(conditions()).toEqual({});
      await landed();
      expect(dropped()).toContain('"Budget" 2026-10-26 10:00');
      expect(ahead()).not.toContain("2026-11-09T12:00:00Z");
      expect(lines()).toEqual([
        "EXDATE;TZID=Europe/London:20261109T120000",
        weekly,
      ]);
      await quiet();
    });

    it.each([
      [
        "the last of a counted series that starts a week earlier",
        { recurrence: [`${weekly};COUNT=4`] },
        "2026-11-09T10:00:00Z",
        ["2026-10-12T09:00:00Z", "2026-10-12T10:00:00Z"],
      ],
      [
        "one before a start two weeks later",
        {},
        "2026-10-26T10:00:00Z",
        ["2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z"],
      ],
    ])("names %s", async (_, rest, at, [from = "", to = ""]) => {
      calendar.put(me, { ...series, ...rest });
      change(at, {
        start: inLondon("2026-11-12T10:00:00Z"),
        end: inLondon("2026-11-12T11:00:00Z"),
      });
      await landed();
      edit(from, to);
      await landed();
      await landed();
      expect(dropped()).toContain('"Planning" 2026-11-12 10:00');
    });

    it("names one of the later part of a split series, whose ID is as the first part's", async () => {
      const id = "weekly_R20261019T090000";
      calendar.put(me, { ...series, id });
      calendar.put(me, {
        ...occurrence("2026-10-26T10:00:00Z"),
        recurringEventId: id,
        summary: "Budget",
        start: inLondon("2026-10-26T10:00:00Z"),
        end: inLondon("2026-10-26T11:00:00Z"),
      });
      await landed();
      const { id: itemId } = row(`${me}/${id}`);
      server.edit(itemId, {
        starts_at: "2026-10-19T11:00:00Z",
        ends_at: "2026-10-19T12:00:00Z",
      });
      await landed();
      await landed();
      expect(conditions()[`occurrences-dropped:${itemId}`]).toContain("Budget");
    });

    it("says nothing of one that is cancelled in Google, or whose series is deleted there since", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      change("2026-11-02T10:00:00Z", { summary: "Board" });
      await landed();
      cancel("2026-10-26T10:00:00Z");
      await landed();
      expect(eventRows()).toHaveLength(2);
      expect(conditions()).toEqual({});
      later();
      await landed();
      calendar.cancel(me, "weekly");
      await landed();
      expect(eventRows()).toEqual([]);
      expect(conditions()).toEqual({});
    });

    it("names them in the scheduled run that archives them, not in a look before it", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await looked(later, () => {
        server.edit(one().id, { title: "Plans" });
      });
      expect(ahead()).toContain("2026-10-26T12:00:00Z");
      expect(conditions()).toEqual({});
      expect(eventRows()).toHaveLength(2);
      await landed();
      expect(dropped()).toContain('of "Plans"');
    });

    const back = (): void => {
      edit("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z");
    };

    it("names the changed occurrences that a move lost, once it's taken back before a scheduled run", async () => {
      calendar.put(me, series);
      cancel("2026-11-09T10:00:00Z");
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      change("2026-11-02T10:00:00Z", {
        start: inLondon("2026-11-03T15:00:00Z"),
        end: inLondon("2026-11-03T16:00:00Z"),
      });
      change("2026-11-16T10:00:00Z", {});
      await looked(later, back);
      expect(ahead()).toEqual([
        "2026-10-19T09:00:00Z",
        "2026-10-26T10:00:00Z",
        "2026-11-02T10:00:00Z",
        "2026-11-16T10:00:00Z",
        "2026-11-23T10:00:00Z",
      ]);
      expect(conditions()).toEqual({
        [`occurrences-dropped:${one().id}`]:
          'Google Calendar dropped 2 changed occurrences of "Planning", since the series left their dates for a while. Make the changes again if you still need them. The earlier versions of each occurrence in Marfa show what they were. Times are in Europe/London. Still to come: "Budget" 2026-10-26 10:00, "Planning" 2026-11-03 15:00.',
      });
      await landed();
      await quiet();
    });

    it("names a changed occurrence that comes back as a plain date in the move, and one that doesn't in the scheduled run", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      change("2026-11-09T10:00:00Z", { summary: "Board" });
      await looked(later, () => {
        edit("2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z");
      });
      expect(dropped()).toContain(
        'show what they were. Times are in Europe/London. Still to come: "Board" 2026-11-09 10:00.',
      );
      await landed();
      expect(dropped()).toContain('1 changed occurrence of "Planning"');
      expect(dropped()).toContain('"Budget" 2026-10-26 10:00');
      await quiet();
    });

    it("names no changed occurrence again that a scheduled run named before the move was taken back", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await landed();
      later();
      await landed();
      await landed();
      expect(dropped()).toContain("Budget");
      back();
      await landed();
      expect(ahead()).toContain("2026-10-26T10:00:00Z");
      expect(conditions()).toEqual({});
      await landed();
      await quiet();
    });

    it.each([
      ["description", { description: "Bring the plan" }],
      ["place", { location: "The hall" }],
      ["length", { end: inLondon("2026-10-26T12:00:00Z") }],
      ["day", { start: { date: "2026-10-26" }, end: { date: "2026-10-27" } }],
    ])(
      "names a changed occurrence with a %s of its own once the move is taken back",
      async (_, own) => {
        calendar.put(me, series);
        change("2026-10-26T10:00:00Z", own);
        await looked(later, back);
        expect(dropped()).toContain('"Planning" 2026-10-26');
      },
    );

    it.each([
      ["names", []],
      [
        "leaves out one called off meanwhile and names",
        ["EXDATE:20261102T100000Z"],
      ],
    ])(
      "%s the changed occurrences that a change of the rule lost, once it's taken back",
      async (_, off) => {
        calendar.put(me, series);
        change("2026-10-26T10:00:00Z", { summary: "Budget" });
        change("2026-11-02T10:00:00Z", { summary: "Board" });
        const repeat = (recurrence: string[]) => () => {
          server.edit(one().id, { recurrence });
        };
        await looked(
          repeat(["RRULE:FREQ=WEEKLY;BYDAY=TU"]),
          repeat([weekly, ...off]),
        );
        expect(ahead()).toContain("2026-10-26T10:00:00Z");
        expect(ahead().includes("2026-11-02T10:00:00Z")).toBe(off.length === 0);
        expect(dropped()).toContain('"Budget" 2026-10-26 10:00');
        expect(dropped()?.includes("Board")).toBe(off.length === 0);
      },
    );

    it("names a changed occurrence of a rule it can't compare", async () => {
      calendar.put(me, { ...series, recurrence: [`${weekly};BYSETPOS=1`] });
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await looked(later, back);
      expect(ahead()).toContain("2026-10-26T10:00:00Z");
      expect(dropped()).toContain('"Budget" 2026-10-26 10:00');
    });

    it("names an occurrence that is over and had a guest of its own", async () => {
      now = Date.parse("2026-10-30T09:00:00Z");
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", guest);
      await looked(later, back);
      expect(dropped()).toContain('Past: "Planning" 2026-10-26 10:00.');
    });

    it("asks Marfa for no occurrence that another series lost at the time it moves to", async () => {
      calendar.put(me, series);
      calendar.cancel(me, "choir_20261026T120000Z", { summary: "Choir" });
      await landed();
      const asked = server.requests.length;
      await looked(later);
      expect(ahead()).toContain("2026-10-26T12:00:00Z");
      expect(JSON.stringify(server.requests.slice(asked))).not.toContain(
        "choir_",
      );
    });

    it("names no occurrence whose date is called off as the move is taken back", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await looked(later, () => {
        edit("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z", {
          recurrence: [weekly, "EXDATE:20261026T100000Z"],
        });
      });
      expect(ahead()).not.toContain("2026-10-26T10:00:00Z");
      expect(conditions()).toEqual({});
      await landed();
      expect(dropped()).toContain("Budget");
    });

    it("names no plain occurrence where the series is renamed as the move is taken back", async () => {
      calendar.put(me, { ...series, description: "Bring the plan" });
      change("2026-10-26T10:00:00Z", { description: "Bring the plan" });
      await looked(later, () => {
        edit("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z", {
          title: "Plans",
          description: "Bring the plans",
        });
      });
      expect(ahead()).toContain("2026-10-26T10:00:00Z");
      expect(conditions()).toEqual({});
    });

    it("names no plain occurrence of a series that is renamed and all day meanwhile", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", {});
      await looked(
        () => {
          edit("2026-10-18T23:00:00Z", "2026-10-19T23:00:00Z", {
            all_day: true,
            title: "Plans",
          });
        },
        () => {
          edit("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z", {
            all_day: false,
            title: "Planning",
          });
        },
      );
      expect(ahead()).toContain("2026-10-26T10:00:00Z");
      expect(conditions()).toEqual({});
    });

    it.each(["weekly", "weekly_R20261019T090000"])(
      "names a changed occurrence of a split series only as the part it's of is moved and moved back (%s)",
      async (part) => {
        const id = "weekly_R20261019T090000";
        calendar.put(me, { ...series, id });
        change("2026-10-26T10:00:00Z", {
          recurringEventId: part,
          summary: "Budget",
        });
        const move = (from: string, to: string) => () => {
          server.edit(row(`${me}/${id}`).id, { starts_at: from, ends_at: to });
        };
        await looked(
          () => {
            calendar.cancel(me, "weekly_20261026T100000Z", {
              summary: "Budget",
              start: inLondon("2026-10-26T10:00:00Z"),
              end: inLondon("2026-10-26T11:00:00Z"),
            });
            move("2026-10-19T11:00:00Z", "2026-10-19T12:00:00Z")();
          },
          move("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z"),
        );
        const said =
          conditions()[`occurrences-dropped:${row(`${me}/${id}`).id}`];
        if (part === id) expect(said).toContain("Budget");
        else expect(said).toBeUndefined();
      },
    );

    it("names the changed occurrences where the move is taken back on another calendar", async () => {
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await looked(later, () => {
        const [edge] = server.edges.filter(
          (held) =>
            held.to_id === calendarRow(me).id && held.from_id === one().id,
        );
        if (edge !== undefined) server.removeEdge(edge.id);
        server.drawEdge(one().id, calendarRow(team).id, inCalendar);
        back();
      });
      const { id } = row(`${team}/weekly`);
      expect(conditions()[`occurrences-dropped:${id}`]).toContain("Budget");
    });

    it.each(["landed", "was lost"])(
      "names them once where the request that takes the move back %s without an answer",
      async (how) => {
        calendar.put(me, series);
        change("2026-10-26T10:00:00Z", { summary: "Budget" });
        await looked(later, () => {
          back();
          const match = (call: Call) => call.method === "PATCH";
          if (how === "landed") calendar.loseAnswer(match);
          else calendar.failNext(match, 503);
        });
        expect(dropped()).toContain("Budget");
        await landed();
        if (how === "landed") expect(dropped()).toBeUndefined();
        else expect(dropped()).toContain("no longer repeats then");
        await landed();
        await quiet();
      },
    );

    it("names a changed occurrence on the date that a called-off one moves to", async () => {
      const twice = "RRULE:FREQ=WEEKLY;BYDAY=MO,WE";
      calendar.put(me, { ...series, recurrence: [twice] });
      cancel("2026-10-26T10:00:00Z");
      change("2026-10-28T10:00:00Z", { summary: "Budget" });
      await landed();
      edit("2026-10-21T09:00:00Z", "2026-10-21T10:00:00Z", {
        recurrence: [
          "RRULE:FREQ=WEEKLY;BYDAY=WE,FR",
          "EXDATE:20261026T100000Z",
        ],
      });
      await landed();
      expect(ahead().slice(0, 4)).toEqual([
        "2026-10-21T09:00:00Z",
        "2026-10-23T09:00:00Z",
        "2026-10-30T10:00:00Z",
        "2026-11-04T10:00:00Z",
      ]);
      await landed();
      expect(dropped()).toContain('"Budget" 2026-10-28 10:00');
    });

    it("holds a date before a later start, for when the move is taken back", async () => {
      calendar.put(me, series);
      cancel("2026-10-26T10:00:00Z");
      cancel("2026-11-09T10:00:00Z");
      await landed();
      edit("2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z");
      await landed();
      expect(ahead()).toEqual([
        "2026-11-02T10:00:00Z",
        "2026-11-16T10:00:00Z",
        "2026-11-23T10:00:00Z",
      ]);
      edit("2026-10-19T09:00:00Z", "2026-10-19T10:00:00Z");
      await landed();
      expect(ahead()).toEqual([
        "2026-10-19T09:00:00Z",
        "2026-11-02T10:00:00Z",
        "2026-11-16T10:00:00Z",
        "2026-11-23T10:00:00Z",
      ]);
      await landed();
      await quiet();
    });

    it("calls off no date that Google would keep cancelled for another", async () => {
      const twice = "RRULE:FREQ=WEEKLY;BYDAY=MO,WE";
      calendar.put(me, { ...series, recurrence: [twice] });
      cancel("2026-10-28T10:00:00Z");
      await landed();
      edit("2026-10-21T09:00:00Z", "2026-10-21T10:00:00Z", {
        recurrence: [
          "RRULE:FREQ=WEEKLY;BYDAY=WE,FR",
          "EXDATE:20261028T100000Z",
        ],
      });
      await landed();
      expect(patches()[0]).toEqual([
        "PATCH",
        { recurrence: [twice, "EXDATE:20261028T100000Z"] },
      ]);
      expect(ahead().slice(0, 4)).toEqual([
        "2026-10-21T09:00:00Z",
        "2026-10-23T09:00:00Z",
        "2026-10-28T10:00:00Z",
        "2026-11-04T10:00:00Z",
      ]);
      await landed();
      await quiet();
    });

    it("takes no change of an all-day series' zone alone for a move", async () => {
      calendar.put(me, {
        ...series,
        start: { date: "2026-10-19" },
        end: { date: "2026-10-20" },
        recurrence: ["EXDATE;VALUE=DATE:20261026", weekly],
      });
      await landed();
      server.edit(one().id, { timezone: "America/New_York" });
      await landed();
      expect(Object.keys(writes()[0]?.body ?? {})).toEqual(["start", "end"]);
    });

    it("keeps the last date of a series that ends at its start", async () => {
      calendar.put(me, {
        ...series,
        recurrence: [`${weekly};UNTIL=20261102T100000Z`],
      });
      await landed();
      later();
      await landed();
      expect(ahead()).toEqual([
        "2026-10-19T11:00:00Z",
        "2026-10-26T12:00:00Z",
        "2026-11-02T12:00:00Z",
      ]);
      expect(lines()).toEqual([`${weekly};UNTIL=20261102T120000Z`]);
      await quiet();
    });

    it.each([
      ["another hour", ["2026-10-19T11:00:00Z", "2026-10-19T12:00:00Z"]],
      ["a start after it", ["2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z"]],
    ])(
      "isn't moved to %s where that would delete an occurrence still to come with a guest of its own",
      async (_, [from = "", to = ""]) => {
        calendar.put(me, series);
        change("2026-10-26T10:00:00Z", guest);
        await landed();
        edit(from, to);
        await landed();
        expect(writes()).toEqual([]);
        const said = conditions()[`declined:${one().id}`];
        expect(said).toContain("2026-10-26T10:00:00Z");
        expect(said).toContain("guests other than the account");
        expect(one().properties["starts_at"]).toBe("2026-10-19T09:00:00Z");
      },
    );

    it("isn't moved where a called-off date would take the place of an occurrence with a guest", async () => {
      calendar.put(me, {
        ...series,
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"],
      });
      cancel("2026-10-26T10:00:00Z");
      change("2026-10-28T10:00:00Z", guest);
      await landed();
      edit("2026-10-21T09:00:00Z", "2026-10-21T10:00:00Z", {
        recurrence: [
          "RRULE:FREQ=WEEKLY;BYDAY=WE,FR",
          "EXDATE:20261026T100000Z",
        ],
      });
      await landed();
      expect(writes()).toEqual([]);
      expect(conditions()[`declined:${one().id}`]).toContain(
        "2026-10-28T10:00:00Z",
      );
    });

    it("is moved where Google keeps the occurrence that has a guest", async () => {
      calendar.put(me, series);
      change("2026-11-09T10:00:00Z", guest);
      await landed();
      edit("2026-10-26T10:00:00Z", "2026-10-26T11:00:00Z");
      await landed();
      expect(Object.keys(writes()[0]?.body ?? {})).toEqual(["start", "end"]);
      expect(writes()).toHaveLength(1);
      await landed();
      expect(eventRows()).toHaveLength(2);
      await quiet();
    });

    it("is moved past an occurrence with a guest that is over, and names it", async () => {
      now = Date.parse("2026-10-26T11:00:00Z");
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { ...guest, summary: "Budget" });
      await landed();
      later();
      await landed();
      expect(writes()).toHaveLength(1);
      await landed();
      expect(dropped()).toContain('Past: "Budget" 2026-10-26 10:00.');
    });

    it("says what to do where an occurrence is restored that its series let go of", async () => {
      calendar.getsCancelled = true;
      calendar.put(me, series);
      change("2026-10-26T10:00:00Z", { summary: "Budget" });
      await landed();
      const { id } = row(`${me}/weekly_20261026T100000Z`);
      server.trash(id);
      await landed();
      later();
      await landed();
      await landed();
      expect(ahead()).not.toContain("2026-10-26T12:00:00Z");
      server.restore(id);
      await landed();
      expect(Object.keys(conditions())).toEqual([`declined:${id}`]);
      expect(conditions()[`declined:${id}`]).toContain(
        "take the date's EXDATE out of the recurrence of the series",
      );
      await landed();
      expect(server.byId(id).state).toBe("archived");
      server.edit(one().id, { recurrence: [weekly] });
      await landed();
      expect(ahead()).toContain("2026-10-26T12:00:00Z");
    });

    it("names in full what fits a condition, the latest of the past dates first", async () => {
      now = Date.parse("2026-12-30T09:00:00Z");
      calendar.put(me, series);
      for (let week = 1; week <= 9; week += 1) {
        const at = new Date(Date.UTC(2026, 9, 26 + 7 * week, 10)).toISOString();
        change(at.replace(".000", ""), { summary: `Week ${String(week)}` });
      }
      await landed();
      later();
      await landed();
      await landed();
      const said = dropped() ?? "";
      expect(said).toMatch(/^Google Calendar dropped 9 changed occurrences/);
      expect(said).toContain(
        'Times are in Europe/London. Past: "Week 9" 2026-12-28 10:00, "Week 8"',
      );
      expect(said.length).toBeLessThanOrEqual(500);
    });
  });

  describe("moved in Marfa, where more than its time changes", () => {
    beforeEach(() => {
      now = Date.parse("2026-10-01T09:00:00Z");
    });
    const monthly = {
      ...series,
      id: "monthly",
      start: { dateTime: "2026-10-05T09:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-05T10:00:00Z", timeZone: london },
      recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=1MO"],
    };
    const cancelMonth = (at: string): void => {
      calendar.cancel(me, `monthly_${at.replace(/[-:]/g, "")}`, {
        recurringEventId: "monthly",
        originalStartTime: { dateTime: at, timeZone: london },
      });
    };

    it("names a cancelled date that the new repeat has no date for", async () => {
      calendar.put(me, monthly);
      cancelMonth("2026-11-02T10:00:00Z");
      cancelMonth("2026-12-07T10:00:00Z");
      await landed();
      const one = row(`${me}/monthly`);
      server.edit(one.id, {
        starts_at: "2026-10-13T09:00:00Z",
        ends_at: "2026-10-13T10:00:00Z",
        recurrence: [
          "RRULE:FREQ=MONTHLY;BYDAY=2TU",
          "EXDATE:20261102T100000Z,20261207T100000Z",
        ],
      });

      await landed();

      // 2 November moves by eight days to the second Tuesday. 7 December doesn't: that is a week earlier.
      expect(calendar.ahead(me, "monthly", "2026-12-31")).toEqual([
        "2026-10-13T09:00:00Z",
        "2026-12-08T10:00:00Z",
      ]);
      expect(conditions()).toEqual({
        [`dates-unmatched:${one.id}`]:
          '"Planning" was moved, and no date of it is sure to take the place of 1 called-off date. Check the series in Google Calendar, and cancel any date that shouldn\'t go ahead. Times are in Europe/London. Still to come: 2026-12-07 10:00.',
      });
      const sent = writes().length;
      await landed();
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(conditions()).toEqual({});
    });

    it("names it where Google doesn't answer", async () => {
      calendar.put(me, monthly);
      cancelMonth("2026-12-07T10:00:00Z");
      await landed();
      const one = row(`${me}/monthly`);
      server.edit(one.id, {
        starts_at: "2026-10-13T09:00:00Z",
        ends_at: "2026-10-13T10:00:00Z",
        recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=2TU", "EXDATE:20261207T100000Z"],
      });
      calendar.loseAnswer((call) => call.method === "PATCH");
      await landed();
      expect(conditions()[`dates-unmatched:${one.id}`]).toContain(
        "shouldn't go ahead. Google Calendar hasn't said whether it took the change. Times are in Europe/London. Still to come: 2026-12-07 10:00.",
      );
    });

    it("keeps its dates cancelled on another calendar at another time", async () => {
      calendar.put(me, series);
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.cancel(me, id, rest);
      await landed();
      const one = row(`${me}/weekly`);
      const edge = server.edges.find(
        (e) => e.from_id === one.id && e.edge_type === inCalendar,
      );
      if (edge === undefined) throw new Error("no edge");
      server.updateEdge(edge.id, { to_id: calendarRow(team).id });
      server.edit(one.id, {
        starts_at: "2026-10-19T11:00:00Z",
        ends_at: "2026-10-19T12:00:00Z",
      });
      await landed();
      expect(calendar.ahead(team, "weekly", "2026-11-04")).toEqual([
        "2026-10-19T11:00:00Z",
        "2026-11-02T12:00:00Z",
      ]);
      expect(server.byId(one.id).properties["recurrence"]).toEqual([
        "EXDATE;TZID=America/Los_Angeles:20261026T050000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
      ]);
      const sent = writes().length;
      await landed();
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(eventRows()).toEqual([one.id]);
      expect(conditions()).toEqual({});
    });
  });

  const guests = {
    attendees: [
      { email: me, self: true, organizer: true },
      { email: "kim@example.com" },
    ],
  };

  it("declines to cancel an occurrence Marfa may not change, and puts its date back", async () => {
    calendar.put(me, series);
    calendar.put(me, {
      ...occurrence("2026-10-26T10:00:00Z"),
      summary: "Planning with Kim",
      start: { dateTime: "2026-10-26T10:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T11:00:00Z", timeZone: london },
      organizer: { email: me, self: true },
      ...guests,
    });
    await landed();
    const one = row(`${me}/weekly`);

    server.edit(one.id, {
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261026T100000Z"],
    });
    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, "weekly_20261026T100000Z")?.["status"]).toBe(
      "confirmed",
    );
    const said = conditions()[`declined:${one.id}`];
    expect(said).toContain("2026-10-26T10:00:00Z");
    expect(said).toContain("guests other than the account");
    expect(server.byId(one.id).properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
    ]);
  });

  it("declines to bring back a cancelled occurrence Marfa may not change, and keeps its date", async () => {
    calendar.put(me, series);
    const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
    calendar.cancel(me, id, {
      ...rest,
      organizer: { email: me, self: true },
      ...guests,
    });
    await landed();
    const one = row(`${me}/weekly`);
    const lines = ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261026T100000Z"];
    expect(one.properties["recurrence"]).toEqual(lines);

    server.edit(one.id, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
    expect(conditions()[`declined:${one.id}`]).toContain(
      "guests other than the account",
    );
    expect(server.byId(one.id).properties["recurrence"]).toEqual(lines);
  });

  it("makes a series Google forgot again with every date it skips, Google's own and those it cancelled by name", async () => {
    calendar.put(me, {
      ...series,
      recurrence: [
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
        "EXDATE;TZID=Europe/London:20261026T100000",
      ],
    });
    const { id, ...rest } = occurrence("2026-11-02T10:00:00Z");
    calendar.cancel(me, id, rest);
    await landed();
    const one = row(`${me}/weekly`);
    const lines = [
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE;TZID=Europe/London:20261026T100000",
      "EXDATE:20261102T100000Z",
    ];
    expect(one.properties["recurrence"]).toEqual(lines);
    server.trash(one.id);
    await landed();
    calendar.forget(me, "weekly");

    server.restore(one.id);
    await landed();

    const made = writes("POST").at(-1);
    expect(made?.body?.["id"]).toBe(eventIdFor(one.id));
    expect(made?.body?.["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE:20261026T100000Z,20261102T100000Z",
    ]);
  });

  it("makes an all-day series Google forgot again with the dates it cancelled by name", async () => {
    calendar.put(me, {
      ...series,
      id: "daily",
      start: { date: "2026-10-19" },
      end: { date: "2026-10-20" },
      recurrence: ["RRULE:FREQ=DAILY;COUNT=30"],
    });
    calendar.cancel(me, "daily_20261102", {
      recurringEventId: "daily",
      originalStartTime: { date: "2026-11-02" },
    });
    await landed();
    const one = row(`${me}/daily`);
    const lines = ["RRULE:FREQ=DAILY;COUNT=30", "EXDATE;VALUE=DATE:20261102"];
    expect(one.properties["recurrence"]).toEqual(lines);
    server.trash(one.id);
    await landed();
    calendar.forget(me, "daily");

    server.restore(one.id);
    await landed();

    expect(writes("POST").at(-1)?.body).toMatchObject({
      id: eventIdFor(one.id),
      start: { date: "2026-10-19" },
      recurrence: lines,
    });
  });

  // Google names the later part of a series split by a "this and following"
  // change after the first, and refuses to bring that part back once deleted.
  const split = {
    ...series,
    id: "weekly_R20261124T090000",
    start: { dateTime: "2026-11-24T09:00:00Z", timeZone: london },
    end: { dateTime: "2026-11-24T10:00:00Z", timeZone: london },
    recurrence: [
      "RRULE:FREQ=WEEKLY;BYDAY=TU",
      "EXDATE;TZID=Europe/London:20261201T090000",
    ],
  };

  async function trashedSplit(
    piece: Record<string, unknown> = split,
  ): Promise<Row> {
    calendar.put(me, piece);
    await landed();
    const one = row(`${me}/${split.id}`);
    server.trash(one.id);
    await landed();
    expect(calendar.event(me, split.id)?.["status"]).toBe("cancelled");
    return one;
  }

  it.each([
    ["answers it as cancelled", true],
    ["answers it as deleted", false],
  ])(
    "makes a restored split series again under the row's own id when Google %s and refuses to bring it back",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      const one = await trashedSplit();

      server.restore(one.id);
      await landed();

      const id = eventIdFor(one.id);
      expect(writes().slice(1)).toEqual([
        expect.objectContaining({
          method: "PATCH",
          path: eventPath(me, split.id),
        }),
        expect.objectContaining({ method: "POST", path: eventPath(me) }),
      ]);
      expect(writes("POST")[0]?.body).toMatchObject({
        id,
        summary: "Planning",
        start: split.start,
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE:20261201T090000Z"],
      });
      expect(calendar.event(me, split.id)?.["status"]).toBe("cancelled");
      expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
      expect(server.byId(one.id)).toMatchObject({
        state: "active",
        properties: { google_id: `${me}/${id}` },
      });
      expect(conditions()).toEqual({});

      await landed();
      expect(eventRows()).toEqual([one.id]);
      expect(writes()).toHaveLength(3);
    },
  );

  it("makes a restored split piece that no longer repeats again", async () => {
    calendar.getsCancelled = true;
    const one = await trashedSplit({ ...split, recurrence: undefined });

    server.restore(one.id);
    await landed();

    expect(writes("POST")).toHaveLength(1);
    expect(writes("POST")[0]?.body).not.toHaveProperty("recurrence");
    expect(server.byId(one.id).state).toBe("active");
    expect(conditions()).toEqual({});
  });

  it("makes a restored split series once when the answer to the create is lost", async () => {
    calendar.getsCancelled = true;
    const one = await trashedSplit();
    calendar.loseAnswer((call) => call.method === "POST");

    server.restore(one.id);
    await once();
    await landed();

    const id = eventIdFor(one.id);
    expect(writes("POST")).toHaveLength(2);
    expect(writes("POST").map((call) => call.body?.["id"])).toEqual([id, id]);
    expect(calendar.event(me, split.id)?.["status"]).toBe("cancelled");
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/${id}`);
    expect(eventRows()).toEqual([one.id]);
  });

  it("makes nothing when Google refuses to bring back a split series but brought it back all the same", async () => {
    calendar.getsCancelled = true;
    const one = await trashedSplit();
    calendar.failNext((call) => {
      if (call.method !== "PATCH" || call.path !== eventPath(me, split.id)) {
        return false;
      }
      calendar.put(me, split);
      return true;
    }, 400);

    server.restore(one.id);
    await landed();

    expect(writes("POST")).toEqual([]);
    expect(calendar.event(me, split.id)?.["status"]).toBe("confirmed");
    expect(server.byId(one.id)).toMatchObject({
      state: "active",
      properties: { google_id: `${me}/${split.id}` },
    });
  });

  it("keeps the refusal, and makes nothing, when Google refuses to bring back a series it did not split", async () => {
    calendar.getsCancelled = true;
    calendar.put(me, series);
    await landed();
    const one = row(`${me}/weekly`);
    server.trash(one.id);
    await landed();
    calendar.failNext(
      (call) =>
        call.method === "PATCH" && call.path === eventPath(me, "weekly"),
      400,
    );

    server.restore(one.id);
    await landed();

    expect(writes("POST")).toEqual([]);
    expect(calendar.event(me, "weekly")?.["status"]).toBe("cancelled");
    expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/weekly`);
    expect(conditions()[`change-refused:${one.id}`]).toContain("400");
  });

  const answers = [
    ["answers it as cancelled", true],
    ["answers it as deleted", false],
  ] as const;

  async function restoredWith(
    getsCancelled: boolean,
    lines: string[],
    other: Record<string, unknown> = {},
  ): Promise<Row> {
    calendar.getsCancelled = getsCancelled;
    await landed();
    const one = row(`${me}/weekly`);
    server.trash(one.id);
    await landed();
    expect(calendar.event(me, "weekly")?.["status"]).toBe("cancelled");
    server.restore(one.id);
    server.edit(one.id, { ...other, recurrence: lines });
    await landed();
    return one;
  }

  it.each(answers)(
    "brings back a restored series with the rule changed in Marfa when Google %s",
    async (_, getsCancelled) => {
      calendar.put(me, series);
      const lines = ["RRULE:FREQ=WEEKLY;BYDAY=TU"];
      const one = await restoredWith(getsCancelled, lines);

      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        recurrence: lines,
      });
      expect(conditions()).toEqual({});

      const sent = writes().length;
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(calendar.event(me, "weekly")?.["recurrence"]).toEqual(lines);
      expect(server.byId(one.id).properties["recurrence"]).toEqual(lines);
    },
  );

  it.each(answers)(
    "cancels the occurrence whose date is added in Marfa to a restored series when Google %s",
    async (_, getsCancelled) => {
      calendar.put(me, series);
      const one = await restoredWith(getsCancelled, [
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
        "EXDATE:20261026T100000Z",
      ]);
      const lines = [
        "EXDATE;TZID=Europe/London:20261026T100000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
      ];
      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        recurrence: lines,
      });
      expect(conditions()).toEqual({});

      await landed();
      expect(server.byId(one.id).properties["recurrence"]).toEqual(lines);
    },
  );

  it.each(answers)(
    "brings back a restored series that would stop repeating as it was when Google %s",
    async (_, getsCancelled) => {
      calendar.put(me, series);
      const lines = series.recurrence;
      const one = await restoredWith(getsCancelled, []);

      const isBack = (): void => {
        expect(calendar.event(me, "weekly")).toMatchObject({
          status: "confirmed",
          recurrence: lines,
        });
        expect(server.byId(one.id)).toMatchObject({
          state: "active",
          properties: { recurrence: lines },
        });
      };
      isBack();
      expect(conditions()[`declined:${one.id}`]).toContain(
        "end a series in Google Calendar itself",
      );
      await landed();
      isBack();
    },
  );

  it.each(answers)(
    "brings back a restored series but declines to bring back a cancelled occurrence Marfa may not change when Google %s",
    async (_, getsCancelled) => {
      calendar.put(me, series);
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.cancel(me, id, {
        ...rest,
        organizer: { email: me, self: true },
        ...guests,
      });
      const lines = [
        "EXDATE;TZID=Europe/London:20261026T100000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
      ];
      const one = await restoredWith(getsCancelled, [
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
      ]);

      expect(calendar.event(me, "weekly")?.["status"]).toBe("confirmed");
      expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
      expect(conditions()[`declined:${one.id}`]).toContain(
        "guests other than the account",
      );
      expect(server.byId(one.id)).toMatchObject({
        state: "active",
        properties: { recurrence: lines },
      });

      await landed();
      expect(calendar.event(me, "weekly")?.["status"]).toBe("confirmed");
      expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
      expect(server.byId(one.id)).toMatchObject({
        state: "active",
        properties: { recurrence: lines },
      });
    },
  );

  it.each(answers)(
    "sends none of a restored series' changed fields when it declines its recurrence change when Google %s",
    async (_, getsCancelled) => {
      calendar.put(me, series);
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.cancel(me, id, {
        ...rest,
        organizer: { email: me, self: true },
        ...guests,
      });
      const lines = [
        "EXDATE;TZID=Europe/London:20261026T100000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
      ];
      const one = await restoredWith(
        getsCancelled,
        ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
        { title: "Renamed" },
      );

      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        summary: "Planning",
      });
      expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
      expect(conditions()[`declined:${one.id}`]).toContain(
        "guests other than the account",
      );
      expect(server.byId(one.id)).toMatchObject({
        state: "active",
        properties: { title: "Planning", recurrence: lines },
      });

      await landed();
      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        summary: "Planning",
      });
      expect(server.byId(one.id)).toMatchObject({
        state: "active",
        properties: { title: "Planning", recurrence: lines },
      });
    },
  );

  it.each(answers)(
    "brings back a restored series with its rule and other fields changed in Marfa when Google %s",
    async (_, getsCancelled) => {
      calendar.put(me, {
        ...series,
        start: { date: "2026-10-19" },
        end: { date: "2026-10-20" },
      });
      const lines = ["RRULE:FREQ=WEEKLY;BYDAY=TU"];
      const one = await restoredWith(getsCancelled, lines, {
        title: "Renamed",
        all_day: undefined,
        starts_at: "2026-10-20T09:00:00Z",
        ends_at: "2026-10-20T10:00:00Z",
      });

      const back = calendar.event(me, "weekly");
      expect(back).toMatchObject({
        status: "confirmed",
        summary: "Renamed",
        recurrence: lines,
        start: { dateTime: "2026-10-20T09:00:00Z" },
        end: { dateTime: "2026-10-20T10:00:00Z" },
      });
      expect(back?.["start"]).not.toHaveProperty("date");
      expect(back?.["end"]).not.toHaveProperty("date");
      expect(conditions()).toEqual({});

      const sent = writes().length;
      await landed();
      expect(writes()).toHaveLength(sent);
      expect(server.byId(one.id).properties).toMatchObject({
        title: "Renamed",
        recurrence: lines,
      });
    },
  );

  function madeUnder(parent: Row, properties: Record<string, unknown>): Row {
    const one = server.insert(undefined, properties, eventType, "person");
    server.drawEdge(parent.id, one.id, "parent-of");
    return one;
  }

  const moved = {
    title: "Planning, later",
    starts_at: "2026-10-26T14:00:00Z",
    ends_at: "2026-10-26T15:00:00Z",
    timezone: london,
    original_starts_at: "2026-10-26T10:00:00Z",
  };

  it("changes the occurrence it replaces when a changed occurrence is made in Marfa", async () => {
    calendar.put(me, series);
    await landed();
    const parent = row(`${me}/weekly`);
    const one = madeUnder(parent, moved);

    await landed();

    const instance = "weekly_20261026T100000Z";
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, instance),
        body: expect.objectContaining({
          summary: "Planning, later",
          start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
          end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
        }) as unknown,
      }),
    ]);
    expect(writes()[0]?.ifMatch).toMatch(/^"\d+"$/);
    expect(calendar.event(me, instance)).toMatchObject({
      summary: "Planning, later",
      recurringEventId: "weekly",
    });
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${me}/${instance}`,
      original_starts_at: "2026-10-26T10:00:00Z",
      recurring_event_id: "weekly",
    });

    await landed();
    expect(writes()).toHaveLength(1);
    expect(eventRows().sort()).toEqual([parent.id, one.id].sort());
  });

  it("never sends a call when an occurrence read from Google is edited in Marfa", async () => {
    const call = {
      hangoutLink: "https://meet.example.test/aaa-bbbb-ccc",
      conferenceData: {
        entryPoints: [
          {
            entryPointType: "video",
            uri: "https://meet.example.test/aaa-bbbb-ccc",
          },
        ],
      },
    };
    calendar.put(me, series);
    calendar.put(
      me,
      occurrence("2026-10-26T10:00:00Z", {
        summary: "Planning",
        start: { dateTime: "2026-10-26T10:00:00Z", timeZone: london },
        end: { dateTime: "2026-10-26T11:00:00Z", timeZone: london },
        organizer: { email: me, self: true },
        ...call,
      }),
    );
    await landed();
    const instance = "weekly_20261026T100000Z";
    const one = row(`${me}/${instance}`);
    expect(one.properties["conference_url"]).toBe(call.hangoutLink);

    server.edit(one.id, {
      title: "Planning, renamed",
      conference_url: "https://elsewhere.example.test/room",
    });
    await landed();

    expect(writes()).toHaveLength(1);
    const body = writes("PATCH")[0]?.body ?? {};
    expect(Object.keys(body).sort()).toEqual(["summary"]);
    expect(calendar.event(me, instance)).toMatchObject(call);
    expect(server.byId(one.id).properties["conference_url"]).toBe(
      call.hangoutLink,
    );
  });

  it("changes the occurrence on the next run when Google fails the first change", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    calendar.failNext((call) => call.method === "PATCH", 503, {
      error: { code: 503, message: "Backend Error" },
    });

    await landed();
    const instance = "weekly_20261026T100000Z";
    expect(calendar.event(me, instance)?.["summary"]).not.toBe(
      "Planning, later",
    );
    expect(Object.keys(conditions()).length).toBeGreaterThan(0);

    await landed();
    expect(calendar.event(me, instance)).toMatchObject({
      summary: "Planning, later",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
    });
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${me}/${instance}`,
      title: "Planning, later",
    });
    expect(writes("POST")).toEqual([]);
  });

  it("settles a changed occurrence whose change landed though its answer was lost, sending nothing again", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    const instance = "weekly_20261026T100000Z";
    calendar.loseAnswer(
      (call) =>
        call.method === "PATCH" && call.path === eventPath(me, instance),
    );

    await once();
    expect(calendar.event(me, instance)?.["summary"]).toBe("Planning, later");

    await landed();
    await landed();
    expect(writes("PATCH")).toHaveLength(1);
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${me}/${instance}`,
      title: "Planning, later",
      etag: calendar.event(me, instance)?.["etag"],
    });
    expect(conditions()).toEqual({});
  });

  it("does not send a changed occurrence again over a change made in Google after its answer was lost", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    const instance = "weekly_20261026T100000Z";
    calendar.loseAnswer(
      (call) =>
        call.method === "PATCH" && call.path === eventPath(me, instance),
    );
    await once();
    calendar.advance(60 * 86_400);
    calendar.put(me, {
      ...calendar.event(me, instance),
      summary: "Planning, with Kim",
    });

    await landed();
    await landed();

    expect(writes("PATCH")).toHaveLength(1);
    expect(calendar.event(me, instance)).toMatchObject({
      summary: "Planning, with Kim",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
    });
    expect(server.byId(one.id).properties).toMatchObject({
      google_id: `${me}/${instance}`,
      title: "Planning, with Kim",
      starts_at: "2026-10-26T14:00:00Z",
      etag: calendar.event(me, instance)?.["etag"],
    });
    expect(conditions()).toEqual({});
  });

  it("sends a changed occurrence that never landed only where Google kept the value it was made against", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    const instance = "weekly_20261026T100000Z";
    failPatch();
    await landed();
    const first = writes("PATCH")[0];
    calendar.advance(60 * 86_400);
    calendar.put(
      me,
      occurrence("2026-10-26T10:00:00Z", {
        summary: "Planning, with Kim",
        description: "Agenda: hiring",
        start: { dateTime: "2026-10-26T10:00:00Z", timeZone: london },
        end: { dateTime: "2026-10-26T11:00:00Z", timeZone: london },
        organizer: { email: me, self: true },
      }),
    );

    await landed();
    await landed();

    expect(first?.body).toMatchObject({ summary: "Planning, later" });
    expect(writes("PATCH").slice(1)).toEqual([
      expect.objectContaining({
        path: eventPath(me, instance),
        ifMatch: expect.any(String) as unknown,
        body: {
          start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
          end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
        },
      }),
    ]);
    expect(calendar.event(me, instance)).toMatchObject({
      summary: "Planning, with Kim",
      description: "Agenda: hiring",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
    });
    expect(server.byId(one.id).properties).toMatchObject({
      title: "Planning, with Kim",
      description: "Agenda: hiring",
      starts_at: "2026-10-26T14:00:00Z",
    });
    expect(conditions()).toEqual({});
  });

  function failPatch(): void {
    calendar.failNext((call) => call.method === "PATCH", 503, {
      error: { code: 503, message: "Backend Error" },
    });
  }

  it.each([
    ["gone", false],
    ["cancelled", true],
  ])(
    "brings back a cancelled occurrence on the next run when Google fails the first change, then carries an edit made since, with the occurrence answered as %s",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      calendar.put(me, series);
      const instance = "weekly_20261026T100000Z";
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.cancel(me, id, rest);
      await landed();
      const one = madeUnder(row(`${me}/weekly`), moved);
      failPatch();

      await landed();
      expect(calendar.event(me, instance)?.["status"]).toBe("cancelled");
      expect(server.byId(one.id).properties["google_id"]).toBe(
        `${me}/${instance}`,
      );

      server.edit(one.id, { title: "Planning, much later" });
      await landed();
      expect(calendar.event(me, instance)).toMatchObject({
        status: "confirmed",
        summary: "Planning, later",
        start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
        end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
      });
      expect(conditions()).toEqual({});
      expect(server.byId(one.id).state).toBe("active");
      expect(server.byId(one.id).properties["title"]).toBe(
        "Planning, much later",
      );

      await landed();
      expect(writes().at(-1)).toMatchObject({
        method: "PATCH",
        path: eventPath(me, instance),
        body: { summary: "Planning, much later" },
      });
      expect(calendar.event(me, instance)).toMatchObject({
        status: "confirmed",
        summary: "Planning, much later",
      });
      expect(conditions()).toEqual({});
      expect(server.byId(one.id).properties["etag"]).toBe(
        calendar.event(me, instance)?.["etag"],
      );

      const sent = writes().length;
      await landed();
      expect(writes()).toHaveLength(sent);
    },
  );

  function wholeReads(): number {
    return calendar.calls.filter(
      (call) =>
        call.method === "GET" &&
        call.path === eventPath(me) &&
        call.query["syncToken"] === undefined &&
        call.query["pageToken"] === undefined,
    ).length;
  }

  it.each([
    ["gone", false],
    ["cancelled", true],
  ])(
    "keeps a changed occurrence made in Marfa through a whole read before its change to a cancelled occurrence lands, with the occurrence answered as %s",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      calendar.put(me, series);
      const instance = "weekly_20261026T100000Z";
      const exdate = "EXDATE:20261026T100000Z";
      const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
      calendar.cancel(me, id, rest);
      await landed();
      const parent = row(`${me}/weekly`);
      expect(parent.properties["recurrence"]).toContain(exdate);
      const one = madeUnder(parent, moved);

      failPatch();
      await landed();
      expect(calendar.event(me, instance)?.["status"]).toBe("cancelled");
      expect(server.byId(one.id).properties["google_id"]).toBe(
        `${me}/${instance}`,
      );

      failPatch();
      calendar.expire(me);
      const before = wholeReads();
      await landed();
      expect(wholeReads()).toBe(before + 1);
      expect(calendar.event(me, instance)?.["status"]).toBe("cancelled");
      expect(server.byId(one.id).state).toBe("active");
      expect(server.byId(one.id).properties).toMatchObject({
        google_id: `${me}/${instance}`,
        title: "Planning, later",
      });
      // Google still holds the occurrence cancelled, so the series says so.
      expect(row(`${me}/weekly`).properties["recurrence"]).toContain(exdate);

      await landed();
      expect(calendar.event(me, instance)).toMatchObject({
        status: "confirmed",
        summary: "Planning, later",
      });
      expect(server.byId(one.id).state).toBe("active");
      expect(conditions()).toEqual({});
      expect(row(`${me}/weekly`).properties["recurrence"]).not.toContain(
        exdate,
      );
      expect(eventRows().sort()).toEqual([parent.id, one.id].sort());
    },
  );

  it("archives a changed occurrence made in Marfa on a whole read once its change landed and Google then cancelled it", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    await landed();
    const instance = "weekly_20261026T100000Z";
    expect(calendar.event(me, instance)?.["summary"]).toBe("Planning, later");

    const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
    calendar.cancel(me, id, rest);
    calendar.expire(me);
    const before = wholeReads();
    await landed();

    expect(wholeReads()).toBe(before + 1);
    expect(server.byId(one.id).state).toBe("archived");
    expect(row(`${me}/weekly`).properties["recurrence"]).toContain(
      "EXDATE:20261026T100000Z",
    );
  });

  it("sends nothing when a changed occurrence made in Marfa is trashed before its change lands", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    failPatch();
    await landed();
    const instance = "weekly_20261026T100000Z";
    const sent = writes().length;

    server.trash(one.id);
    await landed();

    expect(writes()).toHaveLength(sent);
    expect(writes().map((call) => call.method)).toEqual(["PATCH"]);
    expect(calendar.event(me, instance)).toBeUndefined();
    expect(conditions()).toEqual({});
    expect(server.byId(one.id).state).toBe("trashed");
  });

  it("does not bring back an occurrence read from Google and then cancelled there", async () => {
    calendar.put(me, series);
    const instance = "weekly_20261026T100000Z";
    calendar.put(me, {
      ...occurrence("2026-10-26T10:00:00Z"),
      summary: "Planning, later",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
      organizer: { email: me, self: true },
    });
    await landed();
    const exception = row(`${me}/${instance}`);
    expect(exception.properties["etag"]).toBeDefined();

    const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
    calendar.cancel(me, id, rest);
    server.edit(exception.id, { title: "Planning, much later" });
    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, instance)?.["status"]).toBe("cancelled");
  });

  it("does not bring back an occurrence made in Marfa once it landed and Google then cancelled it", async () => {
    calendar.put(me, series);
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);
    await landed();
    const instance = "weekly_20261026T100000Z";
    expect(server.byId(one.id).properties["etag"]).toBeDefined();

    const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
    calendar.cancel(me, id, rest);
    server.edit(one.id, { title: "Planning, much later" });
    await landed();

    expect(writes()).toHaveLength(1);
    expect(calendar.event(me, instance)?.["status"]).toBe("cancelled");
  });

  const agenda = {
    description: "Agenda: the roadmap",
    location: "https://meet.example.com/planning",
  };

  it("keeps the occurrence's fields that a changed occurrence made in Marfa does not hold", async () => {
    calendar.put(me, { ...series, ...agenda });
    await landed();
    madeUnder(row(`${me}/weekly`), moved);

    await landed();

    const instance = "weekly_20261026T100000Z";
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, instance),
        body: {
          summary: "Planning, later",
          start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
          end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
        },
      }),
    ]);
    expect(calendar.event(me, instance)).toMatchObject({
      ...agenda,
      summary: "Planning, later",
    });
  });

  it("keeps the occurrence's title when a changed occurrence made in Marfa has none", async () => {
    calendar.put(me, { ...series, ...agenda });
    await landed();
    const untitled: Record<string, unknown> = { ...moved };
    delete untitled["title"];
    madeUnder(row(`${me}/weekly`), untitled);

    await landed();

    const instance = "weekly_20261026T100000Z";
    expect(writes()[0]?.body).toEqual({
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
    });
    expect(calendar.event(me, instance)).toMatchObject({
      ...agenda,
      summary: "Planning",
    });
  });

  it("keeps an occurrence's formatted agenda when a changed occurrence made in Marfa holds the same text", async () => {
    calendar.put(me, {
      ...series,
      description: "Agenda<br><b>Hiring</b><ul><li>roles</li></ul>",
    });
    await landed();
    const parent = row(`${me}/weekly`);
    madeUnder(parent, {
      ...moved,
      description: String(parent.properties["description"]),
    });

    await landed();

    expect(writes()[0]?.body).toEqual({
      summary: "Planning, later",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
    });
    expect(calendar.event(me, "weekly_20261026T100000Z")?.["description"]).toBe(
      "Agenda<br><b>Hiring</b><ul><li>roles</li></ul>",
    );
  });

  it("sends the fields a changed occurrence made in Marfa sets that differ from the occurrence", async () => {
    calendar.put(me, { ...series, ...agenda });
    await landed();
    madeUnder(row(`${me}/weekly`), {
      ...moved,
      title: "Planning",
      description: "Agenda: hiring",
      place: agenda.location,
    });

    await landed();

    const instance = "weekly_20261026T100000Z";
    expect(writes()[0]?.body).toEqual({
      description: "Agenda: hiring",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
    });
    expect(calendar.event(me, instance)).toMatchObject({
      summary: "Planning",
      description: "Agenda: hiring",
      location: agenda.location,
    });
  });

  const daily = {
    ...series,
    id: "daily",
    start: { date: "2026-10-26", timeZone: la },
    end: { date: "2026-10-27", timeZone: la },
    recurrence: ["RRULE:FREQ=DAILY;COUNT=30"],
  };

  it("refuses a changed occurrence of an all-day series whose original start is not midnight in the series' zone", async () => {
    calendar.put(team, daily);
    await landed();
    // Midnight in UTC is 4 or 5 p.m. the day before in Los Angeles.
    const one = madeUnder(row(`${team}/daily`), {
      title: "Offsite",
      starts_at: "2026-11-02T08:00:00Z",
      ends_at: "2026-11-03T08:00:00Z",
      all_day: true,
      timezone: la,
      original_starts_at: "2026-11-02T00:00:00Z",
    });

    await landed();

    expect(writes()).toEqual([]);
    expect(server.byId(one.id).properties["google_id"]).toBeUndefined();
    const said = Object.values(conditions()).join(" ");
    expect(said).toContain('"Offsite"');
    expect(said).toContain("2026-11-02T00:00:00Z");
    expect(said).toContain(la);
  });

  it("changes the occurrence of an all-day series whose original start is midnight in the series' zone", async () => {
    calendar.put(team, daily);
    await landed();
    const one = madeUnder(row(`${team}/daily`), {
      title: "Offsite",
      starts_at: "2026-11-02T08:00:00Z",
      ends_at: "2026-11-03T08:00:00Z",
      all_day: true,
      timezone: la,
      original_starts_at: "2026-11-02T08:00:00Z",
    });

    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(team, "daily_20261102"),
      }),
    ]);
    expect(server.byId(one.id).properties["google_id"]).toBe(
      `${team}/daily_20261102`,
    );
  });

  it("writes a changed occurrence with no zone of its own in its all-day series' zone, not the calendar's", async () => {
    const tokyo = "Asia/Tokyo";
    calendar.put(me, {
      ...daily,
      start: { date: "2026-10-26", timeZone: tokyo },
      end: { date: "2026-10-27", timeZone: tokyo },
    });
    await landed();
    // Midnight of 2 November in Tokyo, which is still 1 November in London.
    madeUnder(row(`${me}/daily`), {
      title: "Offsite",
      starts_at: "2026-11-01T15:00:00Z",
      ends_at: "2026-11-02T15:00:00Z",
      all_day: true,
      original_starts_at: "2026-11-01T15:00:00Z",
    });

    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, "daily_20261102"),
        body: {
          summary: "Offsite",
          start: { date: "2026-11-02", timeZone: tokyo },
          end: { date: "2026-11-03", timeZone: tokyo },
        },
      }),
    ]);
  });

  it.each([
    [
      "a day of its own keeps its length and stays all day",
      "2026-11-03T08:00:00Z",
      {
        start: { date: "2026-11-03", timeZone: la },
        end: { date: "2026-11-04", timeZone: la },
      },
    ],
    [
      "a time of day is timed",
      "2026-11-02T17:00:00Z",
      {
        start: { dateTime: "2026-11-02T17:00:00Z", timeZone: la, date: null },
        end: { dateTime: "2026-11-03T17:00:00Z", timeZone: la, date: null },
      },
    ],
  ])(
    "an occurrence of an all-day series made in Marfa with no end and %s",
    async (_, starts_at, times) => {
      calendar.put(team, daily);
      await landed();
      madeUnder(row(`${team}/daily`), {
        starts_at,
        timezone: la,
        original_starts_at: "2026-11-02T08:00:00Z",
      });

      await landed();

      expect(writes().map((call) => call.body)).toEqual([times]);
    },
  );

  it("writes a changed occurrence of an all-day series from midnight to one as timed", async () => {
    calendar.put(team, daily);
    await landed();
    madeUnder(row(`${team}/daily`), {
      starts_at: "2026-11-02T08:00:00Z",
      ends_at: "2026-11-02T09:00:00Z",
      timezone: la,
      original_starts_at: "2026-11-02T08:00:00Z",
    });

    await landed();

    expect(writes().map((call) => call.body)).toEqual([
      {
        start: { dateTime: "2026-11-02T08:00:00Z", timeZone: la, date: null },
        end: { dateTime: "2026-11-02T09:00:00Z", timeZone: la, date: null },
      },
    ]);
  });

  it("refuses a changed occurrence of a series Marfa may not change", async () => {
    calendar.put(me, { ...series, locked: true });
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);

    await landed();

    expect(writes()).toEqual([]);
    expect(server.byId(one.id).properties["google_id"]).toBeUndefined();
    expect(Object.values(conditions()).join(" ")).toContain("locked");
  });

  it("refuses a changed occurrence for a slot another row already holds, and leaves that occurrence alone", async () => {
    calendar.put(me, series);
    calendar.put(me, {
      ...occurrence("2026-10-26T10:00:00Z"),
      summary: "Planning, earlier",
      start: { dateTime: "2026-10-26T08:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T09:00:00Z", timeZone: london },
      organizer: { email: me, self: true },
    });
    await landed();
    const one = madeUnder(row(`${me}/weekly`), moved);

    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, "weekly_20261026T100000Z")?.["summary"]).toBe(
      "Planning, earlier",
    );
    expect(server.byId(one.id).properties["google_id"]).toBeUndefined();
    expect(Object.values(conditions()).join(" ")).toContain(
      "weekly_20261026T100000Z",
    );
  });

  it("edits a changed occurrence on its own", async () => {
    calendar.put(me, series);
    calendar.put(me, {
      ...occurrence("2026-10-26T10:00:00Z"),
      summary: "Planning, later",
      start: { dateTime: "2026-10-26T14:00:00Z", timeZone: london },
      end: { dateTime: "2026-10-26T15:00:00Z", timeZone: london },
      organizer: { email: me, self: true },
    });
    await landed();
    const exception = row(`${me}/weekly_20261026T100000Z`);

    server.edit(exception.id, { title: "Planning, much later" });
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, "weekly_20261026T100000Z"),
        body: { summary: "Planning, much later" },
      }),
    ]);
  });

  it("deletes the series once when it is trashed, and not the changed occurrences the trash took with it", async () => {
    calendar.put(me, series);
    for (const at of ["2026-10-26T10:00:00Z", "2026-11-02T10:00:00Z"]) {
      calendar.put(me, {
        ...occurrence(at),
        summary: "Planning, changed",
        start: { dateTime: at, timeZone: london },
        end: { dateTime: at.replace("T10", "T11"), timeZone: london },
        organizer: { email: me, self: true },
      });
    }
    await landed();
    const parent = row(`${me}/weekly`);

    server.trash(parent.id);
    expect(
      server.rows.filter((r) => r.type === eventType && r.state === "trashed"),
    ).toHaveLength(3);
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "DELETE",
        path: eventPath(me, "weekly"),
      }),
    ]);
  });

  it.each([
    ["before", true],
    ["before", false],
    ["after", true],
    ["after", false],
  ])(
    "comes back when Google restores it, without the occurrence cancelled there %s that (%s: Google still shows a cancelled event)",
    async (when, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      const changed = (day: string) =>
        occurrence(`${day}T10:00:00Z`, {
          summary: "Planning, changed",
          start: { dateTime: `${day}T11:00:00Z`, timeZone: london },
          end: { dateTime: `${day}T12:00:00Z`, timeZone: london },
          organizer: { email: me, self: true },
        });
      const gone = changed("2026-10-26");
      const kept = changed("2026-11-02");
      for (const one of [series, gone, kept]) calendar.put(me, one);
      await landed();
      server.trash(row(`${me}/weekly`).id);
      await landed();
      const sent = writes().length;
      const cancel = () => {
        calendar.put(me, { ...gone, status: "cancelled" });
      };
      if (when === "before") {
        cancel();
        await landed();
      }
      calendar.put(me, {
        ...calendar.event(me, "weekly"),
        status: "confirmed",
      });
      calendar.put(me, kept);
      if (when === "after") cancel();
      await landed();
      await landed();
      expect(
        ["weekly", kept.id, gone.id].map((id) => row(`${me}/${id}`).state),
      ).toEqual(["active", "active", "archived"]);
      expect(calendar.event(me, gone.id)?.["status"]).toBe("cancelled");
      expect(writes()).toHaveLength(sent);
    },
  );

  it("declines to delete a series whose changed occurrence Marfa may not change, as Google holds it now", async () => {
    calendar.put(me, series);
    await landed();
    const parent = row(`${me}/weekly`);
    // Changed in Google after the read, so no row in Marfa says so.
    calendar.put(me, {
      ...occurrence("2033-10-31T10:00:00Z"),
      summary: "Planning with Kim",
      start: { dateTime: "2033-10-31T10:00:00Z", timeZone: london },
      end: { dateTime: "2033-10-31T11:00:00Z", timeZone: london },
      organizer: { email: me, self: true },
      ...guests,
    });

    server.trash(parent.id);
    await landed();

    expect(writes()).toEqual([]);
    expect(calendar.event(me, "weekly")?.["status"]).toBe("confirmed");
    const said = conditions()[`declined:${parent.id}`];
    expect(said).toContain("2033-10-31T10:00:00Z");
    expect(said).toContain("guests other than the account");
  });

  it("deletes a series whose occurrence with other guests Google already holds cancelled", async () => {
    calendar.put(me, series);
    const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
    calendar.cancel(me, id, {
      ...rest,
      organizer: { email: me, self: true },
      ...guests,
    });
    await landed();

    server.trash(row(`${me}/weekly`).id);
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "DELETE",
        path: eventPath(me, "weekly"),
      }),
    ]);
  });

  it("cancels an occurrence past the five years a read looks ahead, and brings it back when the date goes", async () => {
    calendar.put(me, series);
    await landed();
    const one = row(`${me}/weekly`);
    const far = "weekly_20331031T100000Z";

    server.edit(one.id, {
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20331031T100000Z"],
    });
    await landed();
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, far),
        body: { status: "cancelled" },
      }),
    ]);
    await landed();
    expect(row(`${me}/weekly`).properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE:20331031T100000Z",
    ]);

    server.edit(one.id, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
    await landed();
    expect(writes().at(-1)).toMatchObject({
      method: "PATCH",
      path: eventPath(me, far),
      body: { status: "confirmed" },
    });
    expect(calendar.event(me, far)?.["status"]).toBe("confirmed");
  });

  it("brings back an occurrence Google cancelled past the five years a read looks ahead", async () => {
    calendar.put(me, series);
    const { id, ...rest } = occurrence("2033-10-31T10:00:00Z");
    calendar.cancel(me, id, rest);
    await landed();
    const one = row(`${me}/weekly`);
    expect(one.properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "EXDATE:20331031T100000Z",
    ]);

    server.edit(one.id, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
    await landed();

    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, id),
        body: { status: "confirmed" },
      }),
    ]);
    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
    await landed();
    expect(row(`${me}/weekly`).properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
    ]);
  });

  it("cancels an occurrence past the five years within a look", async () => {
    calendar.put(me, series);
    await landed();
    const one = row(`${me}/weekly`);

    await looked(() => {
      server.edit(one.id, {
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20331031T100000Z"],
      });
    });

    expect(calendar.event(me, "weekly_20331031T100000Z")?.["status"]).toBe(
      "cancelled",
    );
  });

  it("lists the calendar once within a look, however many series changed", async () => {
    calendar.put(me, series);
    const others = ["daily", "monthly"].map((id) => ({ ...series, id }));
    for (const other of others) calendar.put(me, other);
    await landed();
    const one = row(`${me}/weekly`);
    const listings = (): number =>
      calendar.calls.filter((call) => call.query["fields"]?.includes("locked"))
        .length;
    let before = 0;

    await looked(() => {
      for (const other of others)
        calendar.put(me, { ...other, location: "Room 2" });
      server.edit(one.id, { status: "tentative" });
      before = listings();
    });

    expect(calendar.event(me, "weekly")?.["status"]).toBe("tentative");
    expect(listings() - before).toBe(1);
  });

  it("brings back an occurrence past the five years within a look", async () => {
    calendar.put(me, series);
    const { id, ...rest } = occurrence("2033-10-31T10:00:00Z");
    calendar.cancel(me, id, rest);
    await landed();
    const one = row(`${me}/weekly`);

    await looked(() => {
      server.edit(one.id, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
    });

    expect(calendar.event(me, id)?.["status"]).toBe("confirmed");
  });

  it("waits rather than settle a restore when Google can't find the cancelled occurrence", async () => {
    calendar.put(me, series);
    const { id, ...rest } = occurrence("2026-10-26T10:00:00Z");
    calendar.cancel(me, id, rest);
    await landed();
    const one = row(`${me}/weekly`);

    server.edit(one.id, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
    let lookups = 0;
    calendar.failNext(
      (call) =>
        call.query["originalStart"] !== undefined && (lookups += 1) === 2,
      200,
      { items: [] },
    );
    await once();

    expect(writes()).toEqual([]);
    expect(server.byId(one.id).properties["recurrence"]).toEqual([
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
    ]);
    await landed();
    expect(writes()).toEqual([
      expect.objectContaining({
        method: "PATCH",
        path: eventPath(me, id),
        body: { status: "confirmed" },
      }),
    ]);
  });
});

describe("what the mapping leaves out, fixes or fills from a template", () => {
  const whole = {
    title: "string",
    description: "string",
    place: "string",
    starts_at: "datetime",
    ends_at: "datetime",
    all_day: "boolean",
    timezone: "string",
    recurrence: "array",
    end_timezone: "string",
  };

  function mapTo(
    fields: Record<
      string,
      { from: string } | { fixed: unknown } | { template: string }
    >,
  ): void {
    server.kindTypes = { calendar: calendarType, event: eventType };
    server.types.set("owner.dated", {
      id: "owner.dated",
      fields: Object.fromEntries(
        Object.entries(whole).map(([field, type]) => [
          field,
          { type, ...(type === "array" && { items_type: "string" }) },
        ]),
      ),
    });
    server.mapping.version = 1;
    server.mapping.kinds["event"] = {
      enabled: true,
      target_type: "owner.dated",
      tier: "feed",
      fields,
    };
    server.saveMapping();
  }

  // The mapped type is not one the connection to the calendar takes.
  const unwritten = `mapping-connection:event:${inCalendar}`;

  const from = (...fields: string[]) =>
    Object.fromEntries(fields.map((field) => [field, { from: field }]));

  function dated(id: string): Row {
    const found = server.rows.find(
      (one) =>
        one.type === "owner.dated" &&
        String(one.source_id).endsWith(`${me}/${id}`),
    );
    if (found === undefined) throw new Error(`no row of ${id}`);
    return found;
  }

  const self = { organizer: { email: me, self: true } };
  const at = (dateTime: string) => ({ dateTime, timeZone: london });
  const on = (date: string) => ({ date, timeZone: london });

  const weekly = {
    recurrence: ["RRULE:FREQ=WEEKLY;COUNT=20"],
  };
  // Of a series that stays where it is, since Google drops the occurrences of one that moves.
  const occurrence = "other_20261001T090000Z";
  const other = {
    id: "other",
    ...self,
    summary: "Other",
    start: at("2026-10-01T09:00:00Z"),
    end: at("2026-10-01T10:00:00Z"),
    ...weekly,
  };
  const replaced = {
    recurringEventId: "other",
    originalStartTime: at("2026-10-01T09:00:00Z"),
  };

  // One event of each kind, with the same details.
  function putThree(details: Record<string, unknown>): string[] {
    calendar.put(me, { id: "e1", ...self, ...details });
    calendar.put(me, { id: "weekly", ...self, ...details, ...weekly });
    calendar.put(me, other);
    calendar.put(me, { id: occurrence, ...self, ...details, ...replaced });
    return ["e1", "weekly", occurrence];
  }

  async function binned(...ids: string[]): Promise<void> {
    // Deleted one by one: a series in the bin takes its occurrences along.
    for (const id of ids) server.trash(dated(id).id);
    await landed();
    for (const id of ids) {
      expect(calendar.event(me, id)?.["status"]).toBe("cancelled");
    }
  }

  it("names only a changed occurrence that a move and its undoing lost, though the mapping leaves out the description", async () => {
    mapTo(from("title", "starts_at", "ends_at", "timezone", "recurrence"));
    now = Date.parse("2026-09-24T09:00:00Z");
    calendar.put(me, { ...other, description: "Bring the plan" });
    for (const [start, summary] of [
      ["2026-10-08T09:00:00Z", "Other"],
      ["2026-10-15T09:00:00Z", "Budget"],
    ] as const)
      calendar.put(me, {
        ...replaced,
        id: `other_${start.replace(/[-:]/g, "")}`,
        ...self,
        summary,
        description: "Bring the plan",
        originalStartTime: at(start),
        start: at(start),
        end: at(start.replace("T09", "T10")),
      });
    const move = (start: string, end: string) => () => {
      server.edit(dated("other").id, { starts_at: start, ends_at: end });
    };
    await looked(
      move("2026-10-01T11:00:00Z", "2026-10-01T12:00:00Z"),
      move("2026-10-01T09:00:00Z", "2026-10-01T10:00:00Z"),
    );
    expect(conditions()[`occurrences-dropped:${dated("other").id}`]).toMatch(
      /^Google Calendar dropped 1 changed occurrence of "Other".* Still to come: "Budget" 2026-10-15 10:00\.$/,
    );
  });

  it("sends no edit over a later change in a calendar Google refuses to list, though the mapping leaves out the etag", async () => {
    mapTo(
      from("title", "place", "starts_at", "ends_at", "timezone", "recurrence"),
    );
    const event = (id: string, more: Record<string, unknown> = {}) => {
      calendar.put(me, {
        id,
        ...self,
        summary: "First",
        location: "Here",
        start: at("2026-10-24T09:00:00Z"),
        end: at("2026-10-24T10:00:00Z"),
        ...more,
      });
    };
    event("both");
    event("other");
    event("alone");
    event("weekly", weekly);
    await landed();
    server.edit(dated("both").id, { title: "From Marfa" });
    server.edit(dated("other").id, { title: "From Marfa" });
    server.edit(dated("alone").id, { starts_at: "2026-10-24T09:30:00Z" });
    server.edit(dated("weekly").id, {
      title: "From Marfa",
      recurrence: [...weekly.recurrence, "EXDATE:20261031T090000Z"],
    });
    calendar.advance(60 * 86_400);
    calendar.put(me, { ...calendar.event(me, "both"), summary: "Later" });
    calendar.put(me, { ...calendar.event(me, "other"), location: "There" });
    calendar.failNext(({ path }) => path === eventPath(me), 403, {
      error: { errors: [{ reason: "forbidden" }] },
    });

    await landed();

    expect(calendar.event(me, "both")).toMatchObject({ summary: "Later" });
    expect(calendar.event(me, "other")).toMatchObject({
      summary: "From Marfa",
      location: "There",
    });
    expect(calendar.event(me, "alone")).toMatchObject({
      start: at("2026-10-24T09:30:00Z"),
    });
    expect(calendar.event(me, "weekly")).toMatchObject({
      summary: "From Marfa",
    });
    expect(dated("both").properties["title"]).toBe("Later");
    expect(
      Object.keys(conditions()).filter((key) => key.startsWith("unreachable:")),
    ).toEqual([]);
  });

  it("keeps the elapsed length of an event moved past its old end and a clock change when the end is left out", async () => {
    mapTo(from("title", "starts_at"));
    const ids = putThree({
      summary: "One",
      start: at("2026-10-24T09:00:00Z"),
      end: { dateTime: "2026-10-24T10:30:00Z", timeZone: "Europe/Paris" },
    });
    await landed();

    for (const id of ids) {
      server.edit(dated(id).id, { starts_at: "2026-10-26T09:00:00Z" });
    }
    await landed();

    for (const id of ids) {
      expect(calendar.event(me, id), id).toMatchObject({
        start: at("2026-10-26T09:00:00Z"),
        end: { dateTime: "2026-10-26T10:30:00Z", timeZone: "Europe/Paris" },
      });
    }
    expect(Object.keys(conditions())).toEqual([unwritten]);
  });

  it("keeps the cancelled dates of a moved series cancelled when the mapping leaves out how it repeats", async () => {
    mapTo(from("title", "starts_at", "ends_at"));
    calendar.put(me, other);
    calendar.cancel(me, "other_20261008T090000Z", {
      recurringEventId: "other",
      originalStartTime: at("2026-10-08T09:00:00Z"),
    });
    await landed();
    server.edit(dated("other").id, {
      starts_at: "2026-10-02T11:00:00Z",
      ends_at: "2026-10-02T12:00:00Z",
    });
    await landed();
    expect(calendar.ahead(me, "other", "2026-10-20")).toEqual([
      "2026-10-02T11:00:00Z",
      "2026-10-16T11:00:00Z",
    ]);
    expect(Object.keys(conditions())).toEqual([unwritten]);
  });

  it.each([
    ["", "09"],
    [", and it was moved in the bin", "11"],
  ])(
    "restores a series without its cancelled dates when the mapping leaves out how it repeats%s",
    async (_, hour) => {
      mapTo(from("title", "starts_at", "ends_at"));
      calendar.put(me, other);
      calendar.cancel(me, "other_20261008T090000Z", {
        recurringEventId: "other",
        originalStartTime: at("2026-10-08T09:00:00Z"),
      });
      await landed();
      const one = dated("other");
      server.trash(one.id);
      await landed();
      server.restore(one.id);
      server.edit(one.id, {
        starts_at: `2026-10-01T${hour}:00:00Z`,
        ends_at: `2026-10-01T${hour}:30:00Z`,
      });
      await landed();
      expect(calendar.ahead(me, "other", "2026-10-16")).toEqual([
        `2026-10-01T${hour}:00:00Z`,
        `2026-10-15T${hour}:00:00Z`,
      ]);
    },
  );

  it("leaves a date live that Google brings back while its series is moved", async () => {
    mapTo(from("title", "starts_at", "ends_at", "recurrence"));
    calendar.put(me, other);
    const week = {
      recurringEventId: "other",
      originalStartTime: at("2026-10-08T09:00:00Z"),
    };
    calendar.cancel(me, "other_20261008T090000Z", week);
    await landed();
    server.edit(dated("other").id, {
      starts_at: "2026-10-01T11:00:00Z",
      ends_at: "2026-10-01T12:00:00Z",
    });
    calendar.failNext((call) => {
      if (call.path.endsWith("/other"))
        calendar.put(me, {
          ...other,
          ...week,
          id: "other_20261008T090000Z",
          recurrence: undefined,
        });
      return false;
    }, 500);
    await landed();
    expect(calendar.ahead(me, "other", "2026-10-10")).toEqual([
      "2026-10-01T11:00:00Z",
      "2026-10-08T11:00:00Z",
    ]);
  });

  it("keeps the days of an all-day event moved into a clock change when only its start is mapped", async () => {
    mapTo(from("title", "starts_at"));
    const ids = putThree({
      summary: "Away",
      start: on("2027-03-01"),
      end: on("2027-03-03"),
    });
    await landed();

    // 28 March has 23 hours in London.
    for (const id of ids) {
      server.edit(dated(id).id, { starts_at: "2027-03-28T00:00:00Z" });
    }
    await landed();

    for (const id of ids) {
      expect(calendar.event(me, id), id).toMatchObject({
        start: on("2027-03-28"),
        end: on("2027-03-30"),
      });
      expect(calendar.event(me, id)?.["start"]).not.toHaveProperty("dateTime");
    }
  });

  it("keeps an all-day event all day when all but `all_day` is mapped", async () => {
    mapTo(from("title", "starts_at", "ends_at", "timezone"));
    const ids = putThree({
      summary: "Away",
      start: on("2026-10-01"),
      end: on("2026-10-02"),
    });
    await landed();

    for (const id of ids) {
      server.edit(dated(id).id, {
        starts_at: "2026-10-04T23:00:00Z",
        ends_at: "2026-10-06T23:00:00Z",
      });
    }
    await landed();

    for (const id of ids) {
      expect(calendar.event(me, id), id).toMatchObject({
        start: on("2026-10-05"),
        end: on("2026-10-07"),
      });
      expect(calendar.event(me, id)?.["end"]).not.toHaveProperty("dateTime");
    }
  });

  it("moves only the end when the start is left out, and refuses one before Google's start", async () => {
    mapTo(from("title", "ends_at"));
    calendar.put(
      me,
      timed("e1", "One", "2026-10-01T09:00:00Z", "2026-10-01T10:00:00Z"),
    );
    await landed();
    const one = dated("e1");

    server.edit(one.id, { ends_at: "2026-10-01T12:00:00Z" });
    await landed();
    expect(calendar.event(me, "e1")).toMatchObject({
      start: at("2026-10-01T09:00:00Z"),
      end: at("2026-10-01T12:00:00Z"),
    });

    const sent = writes().length;
    server.edit(one.id, { ends_at: "2026-10-01T08:00:00Z" });
    await landed();
    expect(writes()).toHaveLength(sent);
    expect(conditions()[`change-refused:${one.id}`]).toContain(
      "ends before it starts",
    );
  });

  describe("of the start and end that changed in Google after the read", () => {
    const day = "2026-10-01";
    const hour = (time: string) => at(`${day}T${time}:00Z`);
    const next = (time: string) => at(`2026-10-02T${time}:00Z`);
    const whileSent = (id: string, change: Record<string, unknown>): void => {
      server.beforeAnswer = () => {
        const isRead = calendar.calls.some(
          ({ path, query }) => path === eventPath(me) && "syncToken" in query,
        );
        if (!isRead) return;
        server.beforeAnswer = undefined;
        calendar.put(me, { ...calendar.event(me, id), ...change });
      };
    };

    it.each([
      [
        "a start",
        { start: hour("09:00"), end: hour("10:00") },
        { starts_at: `${day}T09:30:00Z` },
        { end: hour("17:00") },
        { start: hour("09:30"), end: hour("17:00") },
      ],
      [
        "an end",
        { start: hour("09:00"), end: hour("10:00") },
        { ends_at: `${day}T11:00:00Z` },
        { start: hour("08:00") },
        { start: hour("08:00"), end: hour("11:00") },
      ],
      [
        "the start of an all-day event",
        { start: on("2026-10-05"), end: on("2026-10-06") },
        { starts_at: "2026-10-03T23:00:00Z" },
        { end: on("2026-10-09") },
        { start: on("2026-10-04"), end: on("2026-10-09") },
      ],
      [
        "a time zone",
        { start: hour("09:00"), end: hour("10:00") },
        { timezone: la },
        { start: hour("11:00"), end: hour("12:00") },
        {
          start: { ...hour("11:00"), timeZone: la },
          end: { ...hour("12:00"), timeZone: la },
        },
      ],
      [
        "all day",
        { start: hour("09:00"), end: hour("10:00") },
        { all_day: true },
        { end: next("10:00") },
        { start: on(day), end: on("2026-10-03") },
      ],
    ])("sends %s beside what Google has", async (_, was, edit, news, then) => {
      mapTo(from(...Object.keys(whole)));
      calendar.put(me, { id: "e1", ...self, summary: "One", ...was });
      await landed();

      server.edit(dated("e1").id, edit);
      whileSent("e1", news);
      await landed();
      expect(server.beforeAnswer).toBeUndefined();
      expect(calendar.event(me, "e1")).toMatchObject(then);
      expect(Object.keys(conditions())).toEqual([unwritten]);
    });

    it("sends nothing where an all-day event would start on the day that it now ends", async () => {
      mapTo(from(...Object.keys(whole)));
      const days = { start: on("2026-10-05"), end: on("2026-10-12") };
      calendar.put(me, { id: "e1", ...self, summary: "One", ...days });
      await landed();
      const { id } = dated("e1");
      server.edit(id, { starts_at: "2026-10-06T23:00:00Z" });
      whileSent("e1", { end: on("2026-10-07") });
      await landed();
      expect(writes()).toEqual([]);
      expect(conditions()[`change-refused:${id}`]).toContain(
        "its ends_at is another in Google Calendar by now",
      );
    });

    it("sends nothing where the two aren't possible together, and both once the person changes both", async () => {
      mapTo(from(...Object.keys(whole)));
      calendar.put(
        me,
        timed("e1", "One", `${day}T09:00:00Z`, `${day}T20:00:00Z`),
      );
      await landed();
      const { id } = dated("e1");
      server.edit(id, { starts_at: `${day}T18:00:00Z` });
      whileSent("e1", { end: hour("17:00") });
      await landed();
      expect(writes()).toEqual([]);
      expect(conditions()[`change-refused:${id}`]).toContain(
        "its ends_at is another in Google Calendar by now",
      );
      await landed();

      server.edit(id, { ends_at: `${day}T19:00:00Z` });
      await landed();
      expect(calendar.event(me, "e1")).toMatchObject({
        start: hour("18:00"),
        end: hour("19:00"),
      });
      expect(Object.keys(conditions())).toEqual([unwritten]);
    });
  });

  it("deletes an event whose row, without its etag, was edited, binned and purged before a run", async () => {
    mapTo(from(...Object.keys(whole)));
    calendar.put(
      me,
      timed("e1", "One", "2026-10-01T09:00:00Z", "2026-10-01T10:00:00Z"),
    );
    await landed();
    const { id } = dated("e1");
    server.edit(id, { title: "Two" });
    server.trash(id);
    server.purgeById(id);
    await landed();
    expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
  });

  const templated = {
    ...from("starts_at", "ends_at"),
    title: { template: "Meeting: {{ title }}" },
    place: { fixed: "Office" },
  };
  const details = {
    summary: "Lunch",
    description: "1. Soup\n2. Bread",
    location: "Canteen",
    start: at("2026-10-01T09:00:00Z"),
    end: at("2026-10-01T10:00:00Z"),
  };

  it.each([
    ["a template and a fixed value", templated],
    ["a start alone", from("starts_at")],
    ["every field", from(...Object.keys(whole))],
  ])(
    "restores events with no edit as Google holds them, under a mapping of %s",
    async (_, fields) => {
      calendar.getsCancelled = true;
      mapTo(fields);
      const ids = putThree(details);
      calendar.put(me, { id: "untitled", ...self, ...details, summary: "" });
      calendar.put(me, {
        id: "away",
        ...self,
        start: on("2026-10-24"),
        end: on("2026-10-26"),
      });
      ids.push("untitled", "away");
      await landed();
      const before = ids.map((id) => ({ ...calendar.event(me, id) }));
      const rowsBefore = ids.map((id) => dated(id).properties);
      await binned(occurrence, "weekly", "e1", "untitled", "away");
      const sent = writes().length;

      for (const id of ids) server.restore(dated(id).id);
      await landed();
      await landed();

      expect(writes().slice(sent)).toHaveLength(ids.length);
      for (const call of writes().slice(sent)) {
        expect(call.body).toEqual({ status: "confirmed" });
      }
      ids.forEach((id, index) => {
        const etag = calendar.event(me, id)?.["etag"];
        const updated = calendar.event(me, id)?.["updated"];
        expect(calendar.event(me, id)).toEqual({
          ...before[index],
          etag,
          updated,
        });
        expect(dated(id).properties).toEqual(rowsBefore[index]);
      });
      expect(Object.keys(conditions())).toEqual([unwritten]);
    },
  );

  it("sends only what the row holds when Google answers a restored event as deleted", async () => {
    mapTo(templated);
    calendar.put(me, { id: "e1", ...self, ...details });
    await landed();
    await binned("e1");

    server.restore(dated("e1").id);
    await landed();

    expect(calendar.event(me, "e1")).toMatchObject({
      ...details,
      status: "confirmed",
    });
    expect(writes("PATCH").map((call) => call.body)).toEqual([
      {
        status: "confirmed",
        start: { dateTime: "2026-10-01T09:00:00Z", date: null },
        end: { dateTime: "2026-10-01T10:00:00Z", date: null },
      },
    ]);
  });

  it("sends an edit made in the bin with the restore, and nothing else", async () => {
    calendar.getsCancelled = true;
    mapTo({ ...templated, ...from("description") });
    const ids = putThree(details);
    await landed();
    await binned(occurrence, "weekly", "e1");

    for (const id of ids) {
      server.restore(dated(id).id);
      server.edit(dated(id).id, {
        starts_at: "2026-10-01T11:00:00Z",
        ends_at: "2026-10-01T11:30:00Z",
        description: undefined,
      });
    }
    await landed();

    for (const id of ids) {
      const event = calendar.event(me, id);
      expect(event, id).toMatchObject({
        status: "confirmed",
        summary: "Lunch",
        location: "Canteen",
        start: at("2026-10-01T11:00:00Z"),
        end: at("2026-10-01T11:30:00Z"),
      });
      expect(event).not.toHaveProperty("description");
    }
  });

  it("never sends a person's change to a templated or fixed field, and puts it back", async () => {
    calendar.getsCancelled = true;
    mapTo(templated);
    calendar.put(me, { id: "e1", ...self, ...details });
    await landed();
    const one = dated("e1");

    server.edit(one.id, { title: "Mine", place: "Mine" });
    await landed();
    expect(writes()).toEqual([]);
    expect(dated("e1").properties).toMatchObject({
      title: "Meeting: Lunch",
      place: "Office",
    });

    await binned("e1");
    server.restore(one.id);
    server.edit(one.id, { title: "Mine", place: "Mine" });
    await landed();
    await landed();
    expect(writes("PATCH").map((call) => call.body)).toEqual([
      { status: "confirmed" },
    ]);
    expect(dated("e1").properties).toMatchObject({
      title: "Meeting: Lunch",
      place: "Office",
    });
  });

  it("keeps what was changed in Google after the delete, and brings it to the row", async () => {
    calendar.getsCancelled = true;
    mapTo(from("title", "starts_at", "ends_at"));
    calendar.put(me, { id: "e1", ...self, ...details });
    await landed();
    await binned("e1");
    const later = {
      summary: "Late lunch",
      start: at("2026-10-01T13:00:00Z"),
      end: at("2026-10-01T14:00:00Z"),
    };
    calendar.put(me, {
      ...calendar.event(me, "e1"),
      ...later,
      status: "cancelled",
    });

    server.restore(dated("e1").id);
    await landed();
    await landed();

    expect(calendar.event(me, "e1")).toMatchObject({
      ...later,
      status: "confirmed",
      description: details.description,
    });
    expect(dated("e1").properties).toMatchObject({
      title: "Late lunch",
      starts_at: "2026-10-01T13:00:00Z",
    });
  });

  it.each([
    ["cancelled", true],
    ["gone", false],
  ])(
    "fills a restored event from the row when Google shows only its id, answered as %s",
    async (_, getsCancelled) => {
      calendar.getsCancelled = getsCancelled;
      mapTo(
        from(
          "title",
          "place",
          "starts_at",
          "ends_at",
          "timezone",
          "recurrence",
        ),
      );
      calendar.put(me, { id: "e1", ...self, ...details });
      calendar.put(me, { id: "weekly", ...self, ...details, ...weekly });
      await landed();
      await binned("e1", "weekly");
      calendar.cancel(me, "e1");
      calendar.cancel(me, "weekly");

      server.restore(dated("e1").id);
      server.restore(dated("weekly").id);
      await landed();

      const shown = {
        status: "confirmed",
        summary: "Lunch",
        location: "Canteen",
        start: details.start,
        end: { dateTime: "2026-10-01T10:00:00Z" },
      };
      expect(calendar.event(me, "e1")).toMatchObject(shown);
      expect(calendar.event(me, "weekly")).toMatchObject({
        ...shown,
        ...weekly,
      });
      for (const call of writes("PATCH")) {
        expect(call.body).not.toHaveProperty("description");
      }
    },
  );

  it("sends no empty value for a field left out when the event is made again", async () => {
    mapTo(templated);
    calendar.put(me, { id: "e1", ...self, ...details });
    await landed();
    await binned("e1");
    calendar.forget(me, "e1");

    server.restore(dated("e1").id);
    await landed();

    expect(writes("POST").map((call) => call.body)).toEqual([
      {
        id: eventIdFor(dated("e1").id),
        status: "confirmed",
        start: details.start,
        end: details.end,
      },
    ]);
  });

  // A deleted event Google answers as gone, and shows with no details once it is back.
  async function goneBare(fields: Parameters<typeof mapTo>[0]): Promise<Row> {
    mapTo(fields);
    calendar.put(me, { id: "weekly", ...self, ...details, ...weekly });
    await landed();
    await binned("weekly");
    calendar.cancel(me, "weekly");
    return dated("weekly");
  }

  it.each(["fails a second request", "loses the first answer"])(
    "brings a gone event back with all the row holds in one request when Google %s",
    async (how) => {
      const one = await goneBare(from(...Object.keys(whole)));
      let patches = 0;
      if (how === "loses the first answer") {
        calendar.loseAnswer((call) => call.method === "PATCH");
      } else {
        calendar.failNext(
          (call) => call.method === "PATCH" && (patches += 1) === 2,
          503,
        );
      }

      server.restore(one.id);
      await once();
      await landed();
      await landed();

      expect(writes("PATCH")).toHaveLength(1);
      expect(calendar.event(me, "weekly")).toMatchObject({
        status: "confirmed",
        summary: "Lunch",
        location: "Canteen",
        start: details.start,
        end: details.end,
        ...weekly,
      });
      expect(calendar.event(me, "weekly")).toHaveProperty("description");
      expect(dated("weekly").properties).toMatchObject({
        title: "Lunch",
        place: "Canteen",
      });
    },
  );

  it("brings a gone series back with the row's details and its changed rule in one request", async () => {
    const one = await goneBare(from(...Object.keys(whole)));
    const lines = ["RRULE:FREQ=WEEKLY;COUNT=4"];
    const sent = writes().length;
    server.restore(one.id);
    server.edit(one.id, { recurrence: lines });
    await landed();
    await landed();

    expect(writes()).toHaveLength(sent + 1);
    expect(calendar.event(me, "weekly")).toMatchObject({
      status: "confirmed",
      summary: "Lunch",
      location: "Canteen",
      start: details.start,
      end: details.end,
      recurrence: lines,
    });
  });

  it("clears in a gone event what the person cleared once it was restored", async () => {
    mapTo(from(...Object.keys(whole)));
    calendar.put(me, { id: "e1", ...self, ...details });
    await landed();
    await binned("e1");

    server.restore(dated("e1").id);
    server.edit(dated("e1").id, { place: undefined });
    await landed();

    expect(calendar.event(me, "e1")).toMatchObject({ summary: "Lunch" });
    expect(calendar.event(me, "e1")).not.toHaveProperty("location");
  });

  const tokyo = (date: string) => ({ date, timeZone: "Asia/Tokyo" });
  it.each([
    ["no start", from("title", "ends_at"), {}],
    ["no end", from("title", "starts_at"), {}],
    [
      "no `all_day` for a whole day",
      from("title", "starts_at", "ends_at", "timezone"),
      { start: on("2026-10-01"), end: on("2026-10-02") },
    ],
    [
      "no zone for an all-day event in another",
      from("title", "starts_at", "ends_at", "all_day"),
      { start: tokyo("2026-10-01"), end: tokyo("2026-10-02") },
    ],
  ])(
    "refuses to bring back a gone event under a mapping with %s, and sends nothing",
    async (_, fields, times) => {
      mapTo(fields);
      calendar.put(me, { id: "e1", ...self, ...details, ...times });
      await landed();
      await binned("e1");
      const sent = writes().length;

      server.restore(dated("e1").id);
      await landed();
      await landed();

      expect(writes()).toHaveLength(sent);
      expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");
      expect(dated("e1").state).toBe("active");
      expect(conditions()).toHaveProperty([`change-refused:${dated("e1").id}`]);
    },
  );

  // A deleted event Google answers as gone.
  async function gone(
    fields: Parameters<typeof mapTo>[0],
    times: Record<string, unknown> = {},
  ): Promise<Row> {
    mapTo(fields);
    calendar.put(me, { id: "e1", ...self, ...details, ...times });
    await landed();
    await binned("e1");
    calendar.cancel(me, "e1");
    return dated("e1");
  }

  it("brings a gone timed event back all day when the person made it all day", async () => {
    const one = await gone(from(...Object.keys(whole)));

    server.restore(one.id);
    server.edit(one.id, { all_day: true });
    await landed();

    expect(calendar.event(me, "e1")).toMatchObject({
      status: "confirmed",
      start: on("2026-10-01"),
      end: on("2026-10-02"),
    });
    expect(Object.keys(conditions())).toEqual([unwritten]);
  });

  it.each([
    ["no end zone when the row holds none", "Asia/Tokyo", undefined],
    ["the end zone the row holds", la, la],
  ])(
    "sends a gone event %s under a mapping with no `timezone`",
    async (_, endsIn, sent) => {
      const one = await gone(
        from("title", "starts_at", "ends_at", "end_timezone"),
        {
          start: { ...details.start, timeZone: "Asia/Tokyo" },
          end: { ...details.end, timeZone: endsIn },
        },
      );

      server.restore(one.id);
      await landed();

      expect(writes("PATCH").at(-1)?.body).toMatchObject({
        status: "confirmed",
      });
      expect(
        (writes("PATCH").at(-1)?.body?.["end"] as { timeZone?: string })
          .timeZone,
      ).toBe(sent);
    },
  );

  it("keeps text cleared in Google just before the trash cleared on a restore", async () => {
    calendar.getsCancelled = true;
    mapTo(from(...Object.keys(whole)));
    calendar.put(me, { id: "e1", ...self, ...details });
    await landed();
    const rest = {
      summary: details.summary,
      description: details.description,
      start: details.start,
      end: details.end,
    };
    calendar.put(me, { id: "e1", ...self, ...rest });
    server.trash(dated("e1").id);
    await landed();
    expect(calendar.event(me, "e1")?.["status"]).toBe("cancelled");

    server.restore(dated("e1").id);
    await landed();

    expect(calendar.event(me, "e1")?.["status"]).toBe("confirmed");
    expect(calendar.event(me, "e1")).not.toHaveProperty("location");
  });

  it.each([
    ["no start", from("title", "timezone")],
    ["every field", from(...Object.keys(whole))],
  ])(
    "keeps an all-day event's dates when only its zone changes, under a mapping of %s",
    async (_, fields) => {
      mapTo(fields);
      calendar.put(me, {
        id: "e1",
        ...self,
        summary: "Away",
        start: on("2026-11-10"),
        end: on("2026-11-13"),
      });
      await landed();

      for (const timezone of [la, "Asia/Tokyo"]) {
        server.edit(dated("e1").id, { timezone });
        await landed();
        await landed();
        expect(calendar.event(me, "e1")).toMatchObject({
          start: { date: "2026-11-10", timeZone: timezone },
          end: { date: "2026-11-13", timeZone: timezone },
        });
      }
    },
  );

  it("declines to make a split series again when the row doesn't hold the dates it skips", async () => {
    calendar.getsCancelled = true;
    mapTo(from("title", "starts_at", "ends_at"));
    const id = "weekly_R20261001T090000";
    calendar.put(me, { id, ...self, ...details, ...weekly });
    calendar.cancel(me, `${id}_20261008T090000Z`, {
      recurringEventId: id,
      originalStartTime: at("2026-10-08T09:00:00Z"),
    });
    await landed();
    await binned(id);
    const one = dated(id);

    server.restore(one.id);
    await landed();

    expect(writes("POST")).toEqual([]);
    expect(conditions()[`declined:${one.id}`]).toContain("skips");
  });

  it("makes a split series again with what Google still shows and the row leaves out", async () => {
    calendar.getsCancelled = true;
    mapTo({
      ...from("starts_at", "place", "recurrence"),
      title: templated.title,
    });
    const id = "weekly_R20261001T090000";
    calendar.put(me, { id, ...self, ...details, ...weekly });
    await landed();
    const rest = {
      summary: details.summary,
      description: details.description,
      start: details.start,
      end: details.end,
    };
    calendar.put(me, { id, ...self, ...rest, ...weekly });
    await binned(id);
    const one = dated(id);

    server.restore(one.id);
    server.edit(one.id, { starts_at: "2026-10-01T12:00:00Z" });
    await landed();

    expect(writes("POST").map((call) => call.body)).toEqual([
      {
        ...rest,
        ...weekly,
        id: eventIdFor(one.id),
        status: "confirmed",
        start: at("2026-10-01T12:00:00Z"),
        end: at("2026-10-01T13:00:00Z"),
      },
    ]);
  });
});

describe("the safety stop", () => {
  async function many(
    count: number,
    on = me,
    rest: Record<string, unknown> = {},
  ): Promise<void> {
    for (let n = 0; n < count; n += 1) {
      calendar.put(
        on,
        timed(
          `e${String(n)}`,
          `E${String(n)}`,
          "2026-11-02T12:00:00Z",
          "2026-11-02T13:00:00Z",
          rest,
        ),
      );
    }
    await landed();
  }

  function purgeFirst(count: number, on = me): void {
    for (let n = 0; n < count; n += 1) {
      server.purge(`${sub}:${on}/e${String(n)}`);
    }
  }

  it("does not count the events of a calendar that left the account's list", async () => {
    await many(12, team);
    calendar.calendars = calendar.calendars.filter((one) => one["id"] !== team);
    await landed();
    purgeFirst(12, team);

    await landed();

    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toBeUndefined();
    expect(calendar.event(team, "e0")?.["status"]).toBe("confirmed");
  });

  it("counts the events of a calendar one listing leaves out while Google still has it", async () => {
    await many(12, team);
    const entry = calendar.calendars.find((one) => one["id"] === team);
    if (entry === undefined) throw new Error("no team calendar");
    calendar.calendars = calendar.calendars.filter((one) => one !== entry);
    calendar.unlisted = [entry];
    purgeFirst(12, team);
    calendar.failNext(
      (call) =>
        call.method === "GET" &&
        call.path ===
          `/calendar/v3/users/me/calendarList/${encodeURIComponent(team)}`,
      503,
    );

    expect(await once()).toBe(1);
    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toBeUndefined();

    expect(await once()).toBe(1);
    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toContain(
      "12 of the 12 events on Team",
    );
    expect(calendar.event(team, "e0")?.["status"]).toBe("confirmed");
  });

  it("does not count the events of a calendar the account can now only read", async () => {
    await many(12, team);
    calendar.calendars = calendar.calendars.map((one) =>
      one["id"] === team ? { ...one, accessRole: "reader" } : one,
    );
    purgeFirst(12, team);

    await landed({
      google_calendar_read_only_calendars: `${holidays},${team}`,
    });

    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toBeUndefined();
  });

  it("does not count events Marfa may not change", async () => {
    await many(12, me, { locked: true });
    purgeFirst(12);

    await landed();

    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toBeUndefined();
  });

  it("takes a calendar Google no longer has as holding nothing to delete", async () => {
    await many(12);
    purgeFirst(12);
    calendar.failNext(
      (call) =>
        call.method === "GET" &&
        call.path === eventPath(me) &&
        call.query["fields"] !== undefined,
      404,
      { error: { code: 404, message: "Not Found" } },
    );

    await landed();

    expect(conditions()["deletes-held"]).toBeUndefined();
  });

  it("holds a purge that would delete most of a calendar until a person confirms that batch", async () => {
    await many(20);
    for (let n = 0; n < 11; n += 1) server.purge(`${sub}:${me}/e${String(n)}`);

    expect(await once()).toBe(1);
    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toContain("11 of the 20 events on Me");
    const value = confirmation();
    expect(value).toMatch(/^11:[0-9a-f]{12}$/);

    for (const wrong of ["11", "12", value.replace(/^11/, "12")]) {
      expect(await once({ google_calendar_confirm_deletes: wrong })).toBe(1);
      expect(writes()).toEqual([]);
      expect(conditions()["deletes-held"]).toContain(
        `google_calendar_confirm_deletes is ${wrong}, which names another batch`,
      );
    }

    await landed({ google_calendar_confirm_deletes: value });
    expect(writes("DELETE")).toHaveLength(11);
  });

  it("asks again for the large rest of a confirmed purge of 300 events", async () => {
    await many(300, me, { description: "n".repeat(3_000) });
    purgeFirst(300);
    expect(await once()).toBe(1);
    const value = confirmation();
    expect(value).toMatch(/^300:/);
    for (let n = 0; n < 200; n += 1)
      calendar.failNext(
        (call) =>
          call.method === "DELETE" &&
          call.path === eventPath(me, `e${String(n + 100)}`),
        500,
      );
    await landed({ google_calendar_confirm_deletes: value });
    expect(conditions()["purges-unsent"]).toContain("wait for a later run");
    expect(server.connectorState?.["loggedPurges"]).toBeDefined();
    expect(await once({ google_calendar_confirm_deletes: value })).toBe(1);
    const rest = confirmation();
    expect(rest).toMatch(/^200:/);
    // Google answers the rest, so one run sends all of them.
    calendar.recover();
    await landed({ google_calendar_confirm_deletes: rest });
    for (let n = 0; n < 300; n += 1)
      expect(calendar.event(me, `e${String(n)}`)?.["status"]).toBe("cancelled");
    expect(server.connectorState?.["loggedPurges"]).toBeUndefined();
  });

  it("lets a smaller purge through", async () => {
    await many(60);
    for (let n = 0; n < 11; n += 1) server.purge(`${sub}:${me}/e${String(n)}`);

    await landed();
    expect(writes("DELETE")).toHaveLength(11);
  });

  function trash(from: number, to: number, on = me): void {
    for (let n = from; n < to; n += 1) {
      server.trash(row(`${on}/e${String(n)}`).id);
    }
  }

  it.each([true, false])(
    "counts an event whose delete got no answer only where nobody restored it (restored: %s)",
    async (restored) => {
      await many(20);
      trash(0, 1);
      if (restored) calendar.loseAnswer((call) => call.method === "DELETE");
      else calendar.failNext((call) => call.method === "DELETE", 503);
      await landed();
      if (restored)
        calendar.put(me, {
          ...calendar.event(me, "e0"),
          status: "confirmed",
        });
      trash(1, 11);
      expect(await once()).toBe(restored ? 0 : 1);
      expect(writes("DELETE")).toHaveLength(restored ? 11 : 1);
    },
  );

  it("holds a trash that would delete most of a calendar, sending nothing", async () => {
    await many(20);
    trash(0, 11);

    expect(await once()).toBe(1);

    expect(writes()).toEqual([]);
    expect(calendar.event(me, "e0")?.["status"]).toBe("confirmed");
    const held = conditions()["deletes-held"];
    expect(held).toContain("11 of the 20 events on Me");
    expect(held).toContain("restore the trashed rows in Marfa");
    expect(held).toContain("google_calendar_confirm_deletes=11:");

    expect(await once()).toBe(1);
    expect(writes()).toEqual([]);
  });

  it("names the deletes of every calendar in the value it asks for", async () => {
    await many(20);
    await many(20, team);
    trash(0, 11);
    trash(0, 2, team);

    expect(await once()).toBe(1);
    const first = confirmation();
    expect(first).toMatch(/^13:/);

    trash(2, 3, team);
    expect(await once({ google_calendar_confirm_deletes: first })).toBe(1);
    expect(writes()).toEqual([]);
    const second = confirmation();
    expect(second).toMatch(/^14:/);

    await landed({ google_calendar_confirm_deletes: second });
    expect(writes("DELETE")).toHaveLength(14);
  });

  it("lets a few trashes through", async () => {
    await many(20);
    trash(0, 3);

    await landed();

    expect(writes("DELETE")).toHaveLength(3);
    expect(conditions()["deletes-held"]).toBeUndefined();
  });

  it("does not count trashes of events Marfa may not change", async () => {
    await many(12, me, { locked: true });
    trash(0, 12);

    await once();

    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toBeUndefined();
  });

  it("does not count trashes of events that Google now holds as ones Marfa may not change", async () => {
    await many(20);
    const kim = {
      attendees: [
        { email: me, self: true, organizer: true },
        { email: "kim@example.com" },
      ],
    };
    // Guests added in Google after the read, so the rows are not yet marked read only.
    for (let n = 0; n < 6; n += 1) {
      const id = `e${String(n)}`;
      calendar.put(me, { ...calendar.event(me, id), ...kim });
    }
    // Series whose changed occurrence gained a guest in Google.
    for (let n = 6; n < 11; n += 1) {
      const id = `e${String(n)}`;
      calendar.put(me, {
        ...calendar.event(me, id),
        recurrence: ["RRULE:FREQ=DAILY"],
      });
      calendar.put(me, {
        id: `${id}_20261103T120000Z`,
        recurringEventId: id,
        originalStartTime: { dateTime: "2026-11-03T12:00:00Z" },
        summary: "Moved",
        start: { dateTime: "2026-11-03T15:00:00Z", timeZone: london },
        end: { dateTime: "2026-11-03T16:00:00Z", timeZone: london },
        organizer: { email: me, self: true },
        ...kim,
      });
    }
    trash(0, 11);

    await landed();

    expect(conditions()["deletes-held"]).toBeUndefined();
    expect(writes()).toEqual([]);
    expect(calendar.event(me, "e0")?.["status"]).toBe("confirmed");
    expect(calendar.event(me, "e6")?.["status"]).toBe("confirmed");
    const e0 = row(`${me}/e0`);
    expect(conditions()[`declined:${e0.id}`]).toContain("guests");
    expect(conditions()[`declined:${row(`${me}/e6`).id}`]).toContain(
      "2026-11-03T12:00:00Z",
    );
  });

  it("counts trashes and purges together, and a row trashed then purged once", async () => {
    await many(20);
    trash(0, 6);
    for (let n = 6; n < 11; n += 1) server.purge(`${sub}:${me}/e${String(n)}`);

    expect(await once()).toBe(1);
    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toContain("11 of the 20 events on Me");

    for (let n = 0; n < 3; n += 1) server.purge(`${sub}:${me}/e${String(n)}`);

    expect(await once()).toBe(1);
    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toContain("11 of the 20 events on Me");
  });

  it("lets through exactly the batch a confirmation names", async () => {
    await many(40);
    trash(0, 11);

    expect(await once()).toBe(1);
    const value = confirmation();
    await landed({ google_calendar_confirm_deletes: value });
    expect(writes("DELETE")).toHaveLength(11);
    expect(conditions()["deletes-held"]).toBeUndefined();

    trash(11, 23);
    calendar.calls.length = 0;
    expect(await once({ google_calendar_confirm_deletes: value })).toBe(1);
    expect(writes()).toEqual([]);
    expect(conditions()["deletes-held"]).toContain("12 of the 29 events on Me");
  });

  it("holds a batch of the same size as the one a confirmation names", async () => {
    await many(40);
    trash(0, 11);
    expect(await once()).toBe(1);
    const value = confirmation();

    for (let n = 0; n < 11; n += 1)
      server.restore(row(`${me}/e${String(n)}`).id);
    trash(11, 22);

    expect(await once({ google_calendar_confirm_deletes: value })).toBe(1);
    expect(writes()).toEqual([]);
    const held = conditions()["deletes-held"];
    expect(held).toContain("11 of the 40 events on Me");
    expect(held).toContain(
      `google_calendar_confirm_deletes is ${value}, which names another batch`,
    );
    const next = confirmation();
    expect(next).not.toBe(value);

    await landed({ google_calendar_confirm_deletes: next });
    expect(
      writes("DELETE")
        .map((call) => call.path)
        .sort(),
    ).toEqual(
      Array.from({ length: 11 }, (_, n) =>
        eventPath(me, `e${String(n + 11)}`),
      ).sort(),
    );
    expect(calendar.event(me, "e0")?.["status"]).toBe("confirmed");
  });
});

describe("a run that couldn't read a calendar", () => {
  const forbidden = {
    error: {
      code: 403,
      message: "Forbidden",
      errors: [{ reason: "forbidden" }],
    },
  };
  const title = (): unknown[] => [
    calendar.event(team, "e1")?.["summary"],
    row(`${team}/e1`).properties["title"],
  ];
  const stops: [string, () => () => void][] = [
    [
      "since Google refused its events",
      () => {
        calendar.failNext(
          (call) => call.method === "GET" && call.path === eventPath(team),
          403,
          forbidden,
        );
        return () => undefined;
      },
    ],
    [
      "since the account's list left it out",
      () => {
        const { calendars } = calendar;
        calendar.calendars = calendars.filter(({ id }) => id !== team);
        calendar.failNext(
          (call) =>
            call.path.endsWith(`/calendarList/${encodeURIComponent(team)}`),
          403,
          forbidden,
        );
        return () => {
          calendar.calendars = calendars;
        };
      },
    ],
    [
      "whole, since the event had no time",
      () => {
        const held = calendar.event(team, "e1") ?? {};
        calendar.put(team, { ...held, start: {} });
        return () => {
          calendar.put(team, held);
        };
      },
    ],
    [
      "since the grant doesn't cover events",
      () => {
        const { scope } = google;
        google.scope = `openid ${calendarListScope}`;
        return () => {
          google.scope = scope;
        };
      },
    ],
    [
      "since the grant doesn't cover the calendars",
      () => {
        const { scope } = google;
        google.scope = `openid ${eventsScope}`;
        return () => {
          google.scope = scope;
        };
      },
    ],
  ];
  beforeEach(async () => {
    calendar.put(
      team,
      timed("e1", "First", "2026-11-02T12:00:00Z", "2026-11-02T13:00:00Z"),
    );
    await landed();
  });

  it.each(stops)(
    "brings back no edit that got no answer and was undone, %s",
    async (_, stop) => {
      const { id } = row(`${team}/e1`);
      server.edit(id, { title: "Second" });
      calendar.loseAnswer((call) => call.method === "PATCH");
      await landed();
      expect(title()).toEqual(["Second", "Second"]);
      server.edit(id, { title: "First" });
      const mend = stop();
      await landed();
      mend();
      await landed();
      await landed();
      expect(title()).toEqual(["First", "First"]);
      expect(conditions()).toEqual({});
    },
  );

  it("sends an edit of an event on it", async () => {
    server.edit(row(`${team}/e1`).id, { title: "Second" });
    stops[0]?.[1]();
    await landed();
    expect(Object.keys(conditions())).toEqual([
      shown(`calendar-refused:${team}`),
    ]);
    expect(title()).toEqual(["Second", "Second"]);
  });
});

it("reads other events while Google refuses a deferred event", async () => {
  await landed();
  const one = made(planning);
  const id = eventIdFor(one.id);
  calendar.loseAnswer((call) => call.method === "POST");
  await landed();
  calendar.put(
    me,
    timed(
      "neighbour",
      "Unrelated meeting",
      "2026-11-03T09:00:00Z",
      "2026-11-03T10:00:00Z",
    ),
  );

  // The replay can GET the created event and link its row. Only the
  // separate per-event GET after the successful calendar listing is refused.
  const afterLink = (call: Call) =>
    call.method === "GET" &&
    call.path === eventPath(me, id) &&
    server.byId(one.id).properties["google_id"] !== undefined;
  const progress = () => {
    const state = harness.kept()["state"] as {
      calendars: Record<string, { token: string; deferred?: string[] }>;
    };
    return state.calendars[me];
  };
  const previous = progress()?.token;
  for (let run = 0; run < 2; run += 1) {
    let refused = 0;
    calendar.failNext((call) => {
      if (!afterLink(call)) return false;
      refused++;
      return true;
    }, 403);
    await landed();
    expect(refused).toBe(1);
    const listIndex = calendar.calls.findLastIndex(
      (call) => call.path === eventPath(me),
    );
    expect(calendar.calls.slice(listIndex + 1).filter(afterLink)).toHaveLength(
      1,
    );
    expect(progress()?.token).not.toBe(previous);
    expect(progress()?.deferred).toEqual([id]);
    expect(conditions()[shown(`events-deferred:${me}`)]).toContain(id);
    expect(conditions()[shown(`calendar-refused:${me}`)]).toBeUndefined();
    expect(server.byId(one.id).state).toBe("active");
    expect(row(`${me}/neighbour`).properties["title"]).toBe(
      "Unrelated meeting",
    );
  }
  expect(server.byId(one.id).properties["google_id"]).toBe(`${me}/${id}`);
  calendar.calls.length = 0;
  server.edit(one.id, { title: "Revised planning" });
  calendar.failNext((call) => call.method === "PATCH", 503);
  await landed();
  const listIndex = calendar.calls.findIndex(
    (call) => call.path === eventPath(me),
  );
  expect(listIndex).toBeGreaterThanOrEqual(0);
  expect(calendar.calls.slice(listIndex + 1).some(afterLink)).toBe(true);
  expect(progress()?.deferred).toBeUndefined();
  expect(conditions()[shown(`events-deferred:${me}`)]).toBeUndefined();
  expect(server.byId(one.id).properties["title"]).toBe("Revised planning");
  expect(calendar.event(me, id)?.["summary"]).toBe("Planning");
  expect(writes("PATCH").map((call) => call.body)).toEqual([
    { summary: "Revised planning" },
  ]);
  calendar.calls.length = 0;
  await landed();
  expect(calendar.event(me, id)?.["summary"]).toBe("Revised planning");
  expect(writes("PATCH").map((call) => call.body)).toEqual([
    { summary: "Revised planning" },
  ]);
  calendar.calls.length = 0;
  await landed();
  expect(calendar.calls.filter(afterLink)).toEqual([]);
  expect(writes()).toEqual([]);
});
