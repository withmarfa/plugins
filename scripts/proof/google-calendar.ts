import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { bundleProof } from "./bundle-proof.js";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  purge,
  registration,
  restore,
  rowsOf,
  trash,
  type Item,
} from "./connector.js";
import { CalendarStub } from "./google-calendar-stub.js";
import {
  clientId,
  clientSecret,
  GoogleProvider,
  signInToGoogle,
} from "./google-provider.js";
import { managerKeyAt, setSettings } from "./host.js";
import { installerKeyAt } from "./install.js";
import type { ProofServer } from "./server.js";

const plugin = "google-calendar";
const eventType = "google.calendar.event";
const calendarType = "google.calendar.calendar";
const mapped = "proof.dated";
const me = "proof@example.com";
const london = "Europe/London";
const source = resolve(
  import.meta.dirname,
  "../../proof/google-calendar-connector.ts",
);

export async function proveGoogleCalendar(
  marfa: MarfaClient,
  url: string,
  armFault: ProofServer["armFault"],
): Promise<void> {
  const google = await new CalendarStub().start();
  const provider = new GoogleProvider([
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  ]);
  google.other = (path, body) => provider.answer(path, body);
  google.getsCancelled = true;
  google.calendars = [
    {
      id: me,
      summary: "Me",
      timeZone: london,
      accessRole: "owner",
      primary: true,
    },
  ];
  const directory = await mkdtemp(join(tmpdir(), "proof-google-calendar-"));
  const owner = createClient({ baseUrl: url, credential: managerKeyAt(url) });
  try {
    await armFault("sign-in-provider", google.url);
    const key = await hostMintedKey(url, plugin);
    await setSettings(url, plugin, {
      google_client_id: clientId,
      google_client_secret: clientSecret,
    });
    await signInToGoogle(url, plugin, "proof-code");
    const entry = join(directory, "google-calendar.connector.mjs");
    await bundleProof(source, entry);
    const connector = new ConnectorUnderProof(
      plugin,
      url,
      key.key,
      { PROOF_GOOGLE_URL: google.url },
      entry,
      false,
    );
    const expected: string[] = [];
    const run = async (): Promise<void> => {
      const ran = await connector.once();
      assert.equal(ran.code, 0, ran.output);
      const { problems } = await registration(owner, key.id);
      assert.deepEqual(Object.keys(problems), expected);
    };

    const put = (id: string, event: Record<string, unknown>): void => {
      google.put(me, { id, organizer: { email: me, self: true }, ...event });
    };
    const held = (id: string): Record<string, unknown> => {
      const event = google.event(me, id);
      assert.ok(event, `Google holds no event ${id}`);
      return event;
    };
    const rows = async (type = eventType): Promise<Item[]> => [
      ...(await rowsOf(marfa, type)).values(),
    ];
    const rowOf = async (id: string, type = eventType): Promise<Item> => {
      const found = (await rows(type)).filter(
        (row) => row.properties["google_id"] === `${me}/${id}`,
      );
      const [only] = found;
      assert.ok(only !== undefined && found.length === 1, `the rows of ${id}`);
      return only;
    };
    const picture = async (): Promise<string[]> =>
      [...(await rows()), ...(await rows(mapped))].map(
        ({ id, version, state }) => `${id} ${String(version)} ${state}`,
      );
    /** Three more runs, the last changing nothing on either side. */
    const settled = async (): Promise<void> => {
      await run();
      // A row's `occurred_at` follows a start edited in Marfa on the next read.
      await run();
      const before = [await picture(), google.writes().length];
      await run();
      assert.deepEqual([await picture(), google.writes().length], before);
    };
    const properties = async (
      id: string,
      ...fields: string[]
    ): Promise<unknown[]> => {
      const row = await rowOf(id);
      return fields.map((field) => row.properties[field]);
    };

    const { error, response } = await marfa.POST("/types", {
      body: {
        id: mapped,
        label: "Proof Dated",
        fields: {
          title: { type: "string" },
          due_at: { type: "datetime" },
        },
      },
    });
    assert.ok(response.ok, JSON.stringify(error));
    const installer = createClient({
      baseUrl: url,
      credential: installerKeyAt(url),
    });
    put("lunch", {
      summary: "Lunch",
      description: "Bring <b>slides</b>",
      location: "Canteen",
      start: { dateTime: "2031-03-14T12:00:00Z", timeZone: london },
      end: { dateTime: "2031-03-14T13:00:00Z", timeZone: london },
    });
    put("away", {
      summary: "Away",
      start: { date: "2031-03-29", timeZone: london },
      end: { date: "2031-03-31", timeZone: london },
    });
    put("weekly", {
      summary: "Planning",
      start: { dateTime: "2031-03-03T09:00:00Z", timeZone: london },
      end: { dateTime: "2031-03-03T10:00:00Z", timeZone: london },
      recurrence: ["RRULE:FREQ=WEEKLY;COUNT=10"],
    });
    const later = "weekly_20310310T090000Z";
    put(later, {
      summary: "Planning, later",
      recurringEventId: "weekly",
      originalStartTime: { dateTime: "2031-03-10T09:00:00Z", timeZone: london },
      start: { dateTime: "2031-03-10T14:00:00Z", timeZone: london },
      end: { dateTime: "2031-03-10T15:00:00Z", timeZone: london },
    });
    google.cancel(me, "weekly_20310317T090000Z", {
      recurringEventId: "weekly",
      originalStartTime: { dateTime: "2031-03-17T09:00:00Z", timeZone: london },
    });

    await check(
      "google-calendar: the first sync reads the calendar and its single, all-day and recurring events, with a changed and a cancelled occurrence, and a second changes nothing",
      async () => {
        await run();
        assert.equal((await rows(calendarType)).length, 1);
        assert.equal((await rows()).length, 4);
        assert.deepEqual(
          await properties("lunch", "title", "description", "place", "all_day"),
          ["Lunch", "Bring **slides**", "Canteen", undefined],
        );
        const [first, last, allDay] = await properties(
          "away",
          "starts_at",
          "ends_at",
          "all_day",
        );
        assert.deepEqual(
          [Date.parse(String(first)), Date.parse(String(last)), allDay],
          [Date.UTC(2031, 2, 29), Date.UTC(2031, 2, 30, 23), true],
        );
        assert.deepEqual(await properties("weekly", "recurrence"), [
          ["RRULE:FREQ=WEEKLY;COUNT=10", "EXDATE:20310317T090000Z"],
        ]);
        const { data, error } = await marfa.GET("/items/{id}/backrefs", {
          params: {
            path: { id: (await rowOf(later)).id },
            query: { edge_type: "parent-of" },
          },
        });
        assert.ok(data, JSON.stringify(error));
        assert.deepEqual(
          data.data.map((edge) => edge.from_id),
          [(await rowOf("weekly")).id],
        );
        await settled();
        assert.deepEqual(google.writes(), []);
        return "4 events on 1 calendar, the changed occurrence beneath its series";
      },
    );

    await check(
      "google-calendar: edits to a single, an all-day and a recurring event, and an event made in Marfa, each reach Google once, and a date cancelled in Google just before its series was edited stays cancelled",
      async () => {
        await edit(marfa, await rowOf("lunch"), {
          title: "Long lunch",
          starts_at: "2031-03-14T12:30:00Z",
          ends_at: "2031-03-14T14:30:00Z",
        });
        await edit(marfa, await rowOf("away"), { place: "Lisbon" });
        google.cancel(me, "weekly_20310324T090000Z", {
          recurringEventId: "weekly",
          originalStartTime: {
            dateTime: "2031-03-24T09:00:00Z",
            timeZone: london,
          },
        });
        await edit(marfa, await rowOf("weekly"), {
          recurrence: ["RRULE:FREQ=WEEKLY;COUNT=8", "EXDATE:20310317T090000Z"],
        });
        await edit(marfa, await rowOf(later), {
          title: "Planning, much later",
        });
        const made = await create(marfa, eventType, {
          title: "Dentist",
          starts_at: "2031-04-01T08:00:00Z",
          ends_at: "2031-04-01T08:30:00Z",
          timezone: london,
        });
        await settled();
        const lunch = held("lunch");
        assert.deepEqual(
          [
            lunch["summary"],
            lunch["description"],
            lunch["start"],
            lunch["end"],
          ],
          [
            "Long lunch",
            "Bring <b>slides</b>",
            { dateTime: "2031-03-14T12:30:00Z", timeZone: london },
            { dateTime: "2031-03-14T14:30:00Z", timeZone: london },
          ],
        );
        assert.equal(held("away")["location"], "Lisbon");
        assert.deepEqual(held("away")["start"], {
          date: "2031-03-29",
          timeZone: london,
        });
        assert.deepEqual(held("weekly")["recurrence"], [
          "RRULE:FREQ=WEEKLY;COUNT=8",
        ]);
        assert.equal(held("weekly_20310324T090000Z")["status"], "cancelled");
        assert.deepEqual(await properties("weekly", "recurrence"), [
          [
            "RRULE:FREQ=WEEKLY;COUNT=8",
            "EXDATE:20310317T090000Z,20310324T090000Z",
          ],
        ]);
        assert.equal(held(later)["summary"], "Planning, much later");
        const created = [...google.store(me).values()].filter(
          ({ event }) => event["summary"] === "Dentist",
        );
        assert.equal(created.length, 1);
        assert.equal(
          (await rowOf(String(created[0]?.event["id"]))).id,
          made.id,
        );
        assert.equal(google.writes().length, 5);
        return "4 edits and 1 create, in 5 writes, and both cancelled dates are in the row";
      },
    );

    await check(
      "google-calendar: events put in Marfa's bin are deleted in Google, one edited just before too, and a restore brings back the same ones, with the edit, and a series without the dates that were cancelled",
      async () => {
        const ids = ["lunch", "away", "weekly"];
        for (const id of ids) await trash(marfa, (await rowOf(id)).id);
        await settled();
        assert.deepEqual(
          ids.map((id) => held(id)["status"]),
          ["cancelled", "cancelled", "cancelled"],
        );
        for (const id of ids) await restore(marfa, (await rowOf(id)).id);
        await settled();
        for (const id of ids) {
          assert.equal(held(id)["status"], "confirmed");
          assert.equal((await rowOf(id)).state, "active");
        }
        assert.deepEqual(
          [held("lunch")["summary"], held("away")["start"]],
          ["Long lunch", { date: "2031-03-29", timeZone: london }],
        );
        const recurrence = [
          "RRULE:FREQ=WEEKLY;COUNT=8",
          "EXDATE:20310317T090000Z,20310324T090000Z,20310331T080000Z",
        ];
        const { id } = await edit(marfa, await rowOf("weekly"), { recurrence });
        await trash(marfa, id);
        await run();
        assert.equal(held("weekly")["status"], "cancelled");
        await restore(marfa, id);
        await settled();
        assert.equal(held("weekly")["status"], "confirmed");
        assert.deepEqual(google.ahead(me, "weekly", "2031-04-02").slice(1), [
          "2031-03-10T09:00:00Z",
        ]);
        assert.deepEqual(await properties("weekly", "recurrence"), [
          [
            "EXDATE;TZID=Europe/London:20310317T090000,20310324T090000,20310331T090000",
            "RRULE:FREQ=WEEKLY;COUNT=8",
          ],
        ]);
        assert.equal((await rowOf(later)).state, "active");
        return "a single event, an all-day one and a series with its changed occurrence, and the series again with a date taken out just before its trash";
      },
    );

    await check(
      "google-calendar: a series moved to another time in Marfa keeps the date cancelled in Google cancelled at the new time, in the write that moves it, and a condition names the changed occurrence that Google drops",
      async () => {
        const at = (day: string, hour: string) => ({
          dateTime: `${day}T${hour}:00:00Z`,
          timeZone: london,
        });
        const of = (day: string) => ({
          recurringEventId: "choir",
          originalStartTime: at(day, "18"),
        });
        const changed = "choir_20310519T180000Z";
        put("choir", {
          summary: "Choir",
          start: at("2031-05-05", "18"),
          end: at("2031-05-05", "19"),
          recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
        });
        google.cancel(me, "choir_20310512T180000Z", of("2031-05-12"));
        put(changed, {
          ...of("2031-05-19"),
          summary: "Choir, in the hall",
          start: at("2031-05-19", "18"),
          end: at("2031-05-19", "19"),
        });
        await settled();
        const sent = google.writes().length;
        const { id } = await edit(marfa, await rowOf("choir"), {
          starts_at: "2031-05-05T16:00:00Z",
          ends_at: "2031-05-05T17:00:00Z",
        });
        await run();
        const ran = await connector.once();
        assert.equal(ran.code, 0, ran.output);
        const { problems } = await registration(owner, key.id);
        assert.deepEqual(Object.keys(problems), [`occurrences-dropped:${id}`]);
        assert.match(
          problems[`occurrences-dropped:${id}`] ?? "",
          /Still to come: "Choir, in the hall" 2031-05-19 19:00\./,
        );
        assert.equal((await rowOf(changed)).state, "archived");
        await settled();
        assert.equal(google.writes().length, sent + 1);
        assert.deepEqual(google.ahead(me, "choir", "2031-06-30"), [
          "2031-05-05T16:00:00Z",
          "2031-05-19T16:00:00Z",
          "2031-05-26T16:00:00Z",
        ]);
        assert.deepEqual(await properties("choir", "recurrence"), [
          [
            "EXDATE;TZID=Europe/London:20310512T170000",
            "RRULE:FREQ=WEEKLY;COUNT=4",
          ],
        ]);
        return "1 write, with 1 date moved and 1 occurrence named";
      },
    );

    await check(
      "google-calendar: an event deleted from Marfa and restored in Google brings its row out of the bin, a series without the occurrence cancelled there, and one purged in Marfa before a run saw the restore stays in Google",
      async () => {
        const time = (day: string, hour: string) => ({
          start: { dateTime: `${day}T${hour}:00:00Z`, timeZone: london },
          end: { dateTime: `${day}T${hour}:30:00Z`, timeZone: london },
        });
        const occurrence = (day: string) => ({
          id: `club_${day.replaceAll("-", "")}T180000Z`,
          summary: "Club, later",
          recurringEventId: "club",
          originalStartTime: time(day, "18").start,
          ...time(day, "19"),
        });
        const [skipped, moved] = [
          occurrence("2031-06-09"),
          occurrence("2031-06-16"),
        ];
        const events = [
          { id: "tea", summary: "Tea", ...time("2031-06-02", "15") },
          { id: "vet", summary: "Vet", ...time("2031-06-03", "15") },
          {
            id: "club",
            summary: "Club",
            recurrence: ["RRULE:FREQ=WEEKLY;COUNT=6"],
            ...time("2031-06-02", "18"),
          },
          skipped,
          moved,
        ];
        for (const { id, ...event } of events) put(id, event);
        await settled();
        const vet = await rowOf("vet");
        for (const id of ["tea", "vet", "club"])
          await trash(marfa, (await rowOf(id)).id);
        await settled();
        const sent = google.writes().length;
        for (const { id } of [...events, { id: "tea" }])
          put(id, { ...held(id), status: "confirmed" });
        google.cancel(me, skipped.id, {
          recurringEventId: "club",
          originalStartTime: skipped.originalStartTime,
        });
        await purge(marfa, vet.id);
        const saying = [
          `revived:${(await rowOf("tea")).id}`,
          `revived:${(await rowOf("club")).id}`,
          `declined:${vet.id}`,
          "remembered",
        ];
        await connector.once();
        const { problems } = await registration(owner, key.id);
        assert.deepEqual(Object.keys(problems).sort(), saying.sort());
        assert.match(
          problems[`declined:${vet.id}`] ?? "",
          /restored in Google/,
        );
        await settled();
        const states = [];
        for (const id of ["tea", "club", moved.id, skipped.id])
          states.push((await rowOf(id)).state);
        assert.deepEqual(states, ["active", "active", "active", "archived"]);
        assert.deepEqual(
          [held(skipped.id)["status"], held("vet")["status"]],
          ["cancelled", "confirmed"],
        );
        assert.equal(google.writes().length, sent);
        google.cancel(me, "vet");
        return "2 rows back, each with a condition, and nothing sent to Google";
      },
    );

    await check(
      "google-calendar: an event restored in Google and binned again in Marfa before a run is deleted again, one still deleted there when it was binned again and restored only then stays when Marfa's bin empties, and one that was already gone from Google stays in the bin when it is back there, renamed",
      async () => {
        const day = (date: string) => ({
          start: { date, timeZone: london },
          end: { date, timeZone: london },
        });
        const ids = ["again", "gone"];
        put("again", { summary: "Again", ...day("2031-07-01") });
        put("still", { summary: "Still", ...day("2031-07-01") });
        put("gone", { summary: "Gone", ...day("2031-07-02") });
        await settled();
        const [again, gone] = [await rowOf("again"), await rowOf("gone")];
        const still = await rowOf("still");
        for (const { id } of [again, still]) await trash(marfa, id);
        await settled();
        put("again", { ...held("again"), status: "confirmed" });
        google.cancel(me, "gone");
        for (const { id } of [again, still]) {
          await restore(marfa, id);
          await trash(marfa, id);
        }
        await trash(marfa, gone.id);
        await settled();
        put("still", { ...held("still"), status: "confirmed" });
        await purge(marfa, still.id);
        await connector.once();
        put("gone", {
          summary: "Back",
          ...day("2031-07-02"),
          status: "confirmed",
        });
        await settled();
        assert.deepEqual(
          ["again", "still", "gone"].map((id) => held(id)["status"]),
          ["cancelled", "confirmed", "confirmed"],
        );
        for (const id of ids) assert.equal((await rowOf(id)).state, "trashed");
        for (const id of ["still", "gone"]) google.cancel(me, id);
        return "the first deleted in Google twice, the second kept there, the third in the bin";
      },
    );

    await check(
      "google-calendar: a create whose answer is lost makes one event and one row",
      async () => {
        const row = await create(marfa, eventType, {
          title: "Answer lost",
          starts_at: "2031-04-02T08:00:00Z",
          ends_at: "2031-04-02T09:00:00Z",
        });
        google.loseAnswer((call) => call.method === "POST");
        await connector.once();
        const [unlinked] = (await rows()).filter(({ id }) => id === row.id);
        assert.equal(unlinked?.properties["google_id"], undefined);
        await settled();
        const events = [...google.store(me).values()].filter(
          ({ event }) => event["summary"] === "Answer lost",
        );
        const made = (await rows()).filter(
          ({ properties }) => properties["title"] === "Answer lost",
        );
        assert.deepEqual([events.length, made.length], [1, 1]);
        assert.equal((await rowOf(String(events[0]?.event["id"]))).id, row.id);
        return "one event in Google, held by the row it was made from";
      },
    );

    await check(
      "google-calendar: an event whose create got no answer, trashed, then restored and its place cleared before the next run, comes back in Google without the place",
      async () => {
        const { id } = await create(marfa, eventType, {
          title: "Place cleared",
          place: "Canteen",
          starts_at: "2031-04-03T08:00:00Z",
          ends_at: "2031-04-03T09:00:00Z",
        });
        google.loseAnswer((call) => call.method === "POST");
        await connector.once();
        await trash(marfa, id);
        await run();
        const deleted = [...google.store(me).values()].find(
          ({ event }) => event["summary"] === "Place cleared",
        )?.event;
        assert.deepEqual(
          [deleted?.["status"], deleted?.["location"]],
          ["cancelled", "Canteen"],
        );
        await restore(marfa, id);
        const [restored] = (await rows()).filter((row) => row.id === id);
        assert.ok(restored);
        const cleared = await marfa.PATCH("/items/{id}", {
          params: { path: { id } },
          body: { version: restored.version, clear_properties: ["place"] },
        });
        assert.ok(cleared.data, JSON.stringify(cleared.error));
        assert.equal(cleared.data.item.properties["place"], undefined);
        await settled();
        const event = String(deleted?.["id"]);
        assert.deepEqual(
          [held(event)["status"], held(event)["location"]],
          ["confirmed", undefined],
        );
        const row = await rowOf(event);
        assert.deepEqual([row.id, row.properties["place"]], [id, undefined]);
        return "the same event, live and with no place";
      },
    );

    const saved = await installer.PUT("/plugins/{name}/connector/mapping", {
      params: { path: { name: plugin } },
      body: {
        version: 0,
        kinds: {
          event: {
            enabled: true,
            target_type: mapped,
            tier: "feed",
            fields: {
              title: { template: "Meeting: {{ title }}" },
              due_at: { from: "starts_at" },
            },
          },
        },
      },
    });
    assert.ok(saved.data, JSON.stringify(saved.error));
    // The mapped type is not one the connection to the calendar takes.
    expected.push("mapping-connection:event:google.calendar.in-calendar");

    await check(
      "google-calendar: under a mapping with no end and no `all_day`, an event whose start is moved keeps its length, and an all-day one its days",
      async () => {
        put("review", {
          summary: "Review",
          start: { dateTime: "2031-05-01T09:00:00Z", timeZone: london },
          end: { dateTime: "2031-05-01T10:30:00Z", timeZone: london },
        });
        put("trip", {
          summary: "Trip",
          start: { date: "2031-05-03", timeZone: london },
          end: { date: "2031-05-05", timeZone: london },
        });
        await settled();
        await edit(marfa, await rowOf("review", mapped), {
          due_at: "2031-05-02T11:00:00Z",
        });
        // Midnight of 10 May in London.
        await edit(marfa, await rowOf("trip", mapped), {
          due_at: "2031-05-09T23:00:00Z",
        });
        await settled();
        assert.deepEqual(
          ["review", "trip"].map((id) => [held(id)["start"], held(id)["end"]]),
          [
            [
              { dateTime: "2031-05-02T11:00:00Z", timeZone: london },
              { dateTime: "2031-05-02T12:30:00Z", timeZone: london },
            ],
            [
              { date: "2031-05-10", timeZone: london },
              { date: "2031-05-12", timeZone: london },
            ],
          ],
        );
        return "90 minutes and 2 days, both kept";
      },
    );

    await check(
      "google-calendar: under a mapping that makes the title from a template and leaves out the description, an event restored from Marfa's bin keeps both in Google",
      async () => {
        const event = {
          summary: "Standup",
          description: "1. Yesterday\n2. Today",
          start: { dateTime: "2031-05-06T09:00:00Z", timeZone: london },
          end: { dateTime: "2031-05-06T09:15:00Z", timeZone: london },
        };
        put("standup", event);
        await settled();
        const { id, properties } = await rowOf("standup", mapped);
        assert.equal(properties["title"], "Meeting: Standup");
        await trash(marfa, id);
        await settled();
        assert.equal(held("standup")["status"], "cancelled");
        await restore(marfa, id);
        await settled();
        const { summary, description, start, end, status } = held("standup");
        assert.deepEqual({ summary, description, start, end }, event);
        assert.equal(status, "confirmed");
        assert.deepEqual(
          (await rowOf("standup", mapped)).properties["title"],
          "Meeting: Standup",
        );
        return "the title, the description and the times as before";
      },
    );
  } finally {
    await google.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
