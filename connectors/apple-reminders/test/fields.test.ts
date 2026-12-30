import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  edgeOf,
  listRow,
  ok,
  person,
  problem,
  reminderRow,
  tagsOf,
  targets,
  writes,
} from "./helpers.js";
import { listType, reminderType, world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

describe("each field both ways", () => {
  it("carries a title, notes, priority, URL and due date made in Marfa, and the next run sends nothing", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.edit(row.id, {
      title: "Plan the trip",
      description: "Trains first",
      priority: "medium",
      url: "https://example.com/trip",
      due_at: "2031-05-01T08:15:00.000Z",
      precision: "time",
      timezone: "Europe/Paris",
    });
    await ok(w);
    const held = w.bridge.reminders.get(one.id);
    expect(held).toMatchObject({
      title: "Plan the trip",
      notes: "Trains first",
      priority: 5,
      url: "https://example.com/trip",
      due: { date: "2031-05-01", time: "10:15", timeZone: "Europe/Paris" },
    });
    const sent = writes(w).length;
    await ok(w);
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
    expect(reminderRow(w, one.id).properties).toMatchObject({
      title: "Plan the trip",
      due_at: "2031-05-01T08:15:00.000Z",
      timezone: "Europe/Paris",
      priority: "medium",
    });
  });

  it("takes a change made in Reminders", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    w.bridge.edit(one.id, {
      title: "Plan it",
      notes: "Soon",
      priority: 7,
      due: { date: "2031-06-02", time: null, timeZone: null },
    });
    await ok(w);
    expect(reminderRow(w, one.id).properties).toMatchObject({
      title: "Plan it",
      description: "Soon",
      priority: "low",
      due_at: "2031-06-02",
      precision: "day",
    });
  });

  it("writes an all-day date as a calendar day, and a precision of day as all-day whatever the value's shape", async () => {
    const one = w.bridge.reminder("Day", w.inbox);
    const two = w.bridge.reminder("Shape", w.inbox);
    const three = w.bridge.reminder("Zoned", w.inbox);
    await ok(w);
    w.marfa.edit(reminderRow(w, one.id).id, { due_at: "2031-07-04" });
    w.marfa.edit(reminderRow(w, two.id).id, {
      due_at: "2031-07-04T23:30:00.000Z",
      precision: "day",
    });
    w.marfa.edit(reminderRow(w, three.id).id, {
      due_at: "2031-07-04T15:00:00.000Z",
      precision: "day",
      timezone: "Asia/Tokyo",
    });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.due).toEqual({
      date: "2031-07-04",
      time: null,
      timeZone: null,
    });
    // The day in UTC, though the Mac is in London, an hour ahead in July.
    expect(w.bridge.reminders.get(two.id)?.due).toEqual({
      date: "2031-07-04",
      time: null,
      timeZone: null,
    });
    expect(w.bridge.reminders.get(three.id)?.due).toEqual({
      date: "2031-07-05",
      time: null,
      timeZone: null,
    });
  });

  it("states a floating time in the Mac's zone, keeps it floating, and makes a new time zoned in the Mac's zone", async () => {
    const floating = w.bridge.reminder("Float", w.inbox, {
      due: { date: "2031-01-10", time: "07:00", timeZone: null },
    });
    await ok(w);
    const row = reminderRow(w, floating.id);
    expect(row.properties).toMatchObject({
      due_at: "2031-01-10T07:00:00.000Z",
      precision: "time",
      timezone: "Europe/London",
    });
    w.marfa.edit(row.id, { due_at: "2031-01-10T09:00:00.000Z" });
    const made = person(w, reminderType, {
      title: "Zoned",
      due_at: "2031-01-11T12:00:00.000Z",
      precision: "time",
    });
    await ok(w);
    expect(w.bridge.reminders.get(floating.id)?.due).toEqual({
      date: "2031-01-10",
      time: "09:00",
      timeZone: null,
    });
    const zoned = w.bridge.reminders.get(
      String(w.marfa.byId(made.id).properties["reminder_id"]),
    );
    expect(zoned?.due).toEqual({
      date: "2031-01-11",
      time: "12:00",
      timeZone: "Europe/London",
    });
  });

  it("states a floating time again in the Mac's new zone, and sends nothing back", async () => {
    const floating = w.bridge.reminder("Float", w.inbox, {
      due: { date: "2031-01-10", time: "07:00", timeZone: null },
    });
    await ok(w);
    const sent = writes(w).length;
    w.bridge.timeZone = "America/New_York";
    await ok(w);
    expect(reminderRow(w, floating.id).properties).toMatchObject({
      due_at: "2031-01-10T12:00:00.000Z",
      timezone: "America/New_York",
    });
    expect(writes(w)).toHaveLength(sent);
    expect(w.bridge.reminders.get(floating.id)?.due).toEqual({
      date: "2031-01-10",
      time: "07:00",
      timeZone: null,
    });
  });

  it("zones a floating time where its timezone is changed in Marfa", async () => {
    const floating = w.bridge.reminder("Float", w.inbox, {
      due: { date: "2031-01-10", time: "07:00", timeZone: null },
    });
    await ok(w);
    w.marfa.edit(reminderRow(w, floating.id).id, {
      timezone: "Asia/Tokyo",
    });
    await ok(w);
    expect(w.bridge.reminders.get(floating.id)?.due).toEqual({
      date: "2031-01-10",
      time: "16:00",
      timeZone: "Asia/Tokyo",
    });
  });

  it("sends a time set where the mapping carries the date alone", async () => {
    w.marfa.mapping = {
      version: 1,
      kinds: {
        reminder: {
          enabled: true,
          target_type: "core.task",
          tier: "feed",
          fields: { title: { from: "title" }, due_at: { from: "due_at" } },
        },
      },
      rewrites: [],
    };
    const due = { date: "2031-01-10", time: null, timeZone: null };
    const one = w.bridge.reminder("Plan", w.inbox, { due });
    await ok(w);
    const { id } = reminderRow(w, one.id);
    w.marfa.edit(id, { due_at: "2031-01-10T15:00:00.000Z" });
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.due).toMatchObject({
      date: "2031-01-10",
      time: "15:00",
    });
    expect(w.marfa.byId(id).properties["due_at"]).toBe(
      "2031-01-10T15:00:00.000Z",
    );
  });

  it("keeps the Mac's day of a time set to a whole day where the mapping leaves the timezone out", async () => {
    w.bridge.timeZone = "America/New_York";
    w.marfa.mapping = {
      version: 1,
      kinds: {
        reminder: {
          enabled: true,
          target_type: "core.task",
          tier: "feed",
          fields: {
            title: { from: "title" },
            due_at: { from: "due_at" },
            precision: { from: "precision" },
          },
        },
      },
      rewrites: [],
    };
    const due = { date: "2031-01-10", time: "20:30", timeZone: null };
    const one = w.bridge.reminder("Plan", w.inbox, { due });
    await ok(w);
    const { id, properties } = reminderRow(w, one.id);
    expect(properties["due_at"]).toBe("2031-01-11T01:30:00.000Z");
    w.marfa.edit(id, { precision: "day" });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.due).toEqual({
      date: "2031-01-10",
      time: null,
      timeZone: null,
    });
  });

  it("keeps the due date where the mapping leaves it out and the timezone changes", async () => {
    w.marfa.mapping = {
      version: 1,
      kinds: {
        reminder: {
          enabled: true,
          target_type: "core.task",
          tier: "feed",
          fields: { title: { from: "title" }, timezone: { from: "timezone" } },
        },
      },
      rewrites: [],
    };
    const due = { date: "2031-01-10", time: "07:00", timeZone: "Europe/Paris" };
    const one = w.bridge.reminder("Plan", w.inbox, { due });
    await ok(w);
    w.marfa.edit(reminderRow(w, one.id).id, {
      title: "Plan it",
      timezone: "Asia/Tokyo",
    });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "Plan it",
      due,
    });
  });

  it.each([
    ["alone", {}],
    ["beside an edit", { title: "New" }],
  ])(
    "sends nothing for what a person clears %s after the bridge was unavailable, where Reminders filled it meanwhile, and has it back once Reminders next sends the reminder",
    async (_how, also) => {
      const one = w.bridge.reminder("Plan", w.inbox);
      await ok(w);
      const { id } = reminderRow(w, one.id);
      const due = {
        date: "2031-01-10",
        time: "07:00",
        timeZone: "Europe/Paris",
      };
      w.bridge.edit(one.id, { notes: "Reminders", due });
      w.marfa.advance(24 * 60 * 60 * 1000);
      w.marfa.edit(id, {
        description: "Marfa",
        due_at: "2031-01-20T09:00:00.000Z",
        precision: "time",
        timezone: "Europe/Paris",
      });
      w.bridge.beforeWrite = () => {
        w.bridge.unavailable = "full_disk_access";
      };
      await ok(w);
      w.bridge.beforeWrite = undefined;
      w.bridge.unavailable = undefined;
      expect(w.bridge.reminders.get(one.id)?.notes).toBe("Reminders");
      expect(w.marfa.byId(id).properties["description"]).toBe("Marfa");
      w.marfa.edit(id, {
        ...also,
        description: null,
        due_at: null,
        precision: null,
        timezone: null,
      });
      await ok(w);
      await ok(w);
      expect(w.bridge.reminders.get(one.id)).toMatchObject({
        title: "Plan",
        ...also,
        notes: "Reminders",
        due,
      });
      w.bridge.edit(one.id, { title: "Later" });
      await ok(w);
      expect(w.marfa.byId(id).properties).toMatchObject({
        description: "Reminders",
        due_at: "2031-01-10T06:00:00.000Z",
      });
    },
  );

  it.each([null, "Europe/Paris"])(
    "is a calendar date once its time is taken off on the phone, and an instant once it has one again, in the zone %s",
    async (timeZone) => {
      const date = "2031-01-10";
      const timed = { date, time: "09:00", timeZone };
      const one = w.bridge.reminder("Plan", w.inbox, { due: timed });
      await ok(w);
      const before = { ...reminderRow(w, one.id).properties };
      expect(before["precision"]).toBe("time");
      const sent = writes(w).length;

      w.bridge.edit(one.id, { due: { date, time: null, timeZone: null } });
      await ok(w);
      const { properties } = reminderRow(w, one.id);
      expect(properties).toMatchObject({ due_at: date, precision: "day" });
      expect(properties["timezone"] ?? null).toBeNull();

      w.bridge.edit(one.id, { due: timed });
      await ok(w);
      expect(reminderRow(w, one.id).properties).toEqual(before);
      expect(writes(w)).toHaveLength(sent);
    },
  );

  it("never writes a due date equal to the one Reminders holds", async () => {
    const one = w.bridge.reminder("Same", w.inbox, {
      due: { date: "2031-02-02", time: "10:00", timeZone: "America/New_York" },
    });
    await ok(w);
    const row = reminderRow(w, one.id);
    // The same instant, spelled without milliseconds.
    w.marfa.edit(row.id, { due_at: "2031-02-02T15:00:00Z" });
    await ok(w);
    expect(writes(w)).toEqual([]);
  });

  it("reads a URL Reminders keeps as a rich link, and leaves it there with a condition", async () => {
    const one = w.bridge.reminder("Link", w.inbox, {
      url: "https://example.com/rich",
      urlSource: "attachment",
    });
    await ok(w);
    const row = reminderRow(w, one.id);
    expect(row.properties["url"]).toBe("https://example.com/rich");
    w.marfa.edit(row.id, { url: "https://example.com/other", title: "Linked" });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "Linked",
      url: "https://example.com/rich",
    });
    expect(problem(w, "apple-reminders-rich-link:")).toContain("rich link");
  });
});

describe("statuses and priorities Reminders can't hold", () => {
  it("leaves in_progress open, closes canceled, sends urgent as high, and settles with no loop", async () => {
    const a = w.bridge.reminder("Doing", w.inbox);
    const b = w.bridge.reminder("Dropped", w.inbox);
    const c = w.bridge.reminder("Now", w.inbox);
    await ok(w);
    w.marfa.edit(reminderRow(w, a.id).id, { status: "in_progress" });
    w.marfa.edit(reminderRow(w, b.id).id, { status: "canceled" });
    w.marfa.edit(reminderRow(w, c.id).id, { priority: "urgent" });
    await ok(w);
    expect(w.bridge.reminders.get(a.id)?.completed).toBe(false);
    expect(w.bridge.reminders.get(b.id)?.completed).toBe(true);
    expect(w.bridge.reminders.get(c.id)?.priority).toBe(1);
    const sent = writes(w).length;
    await ok(w);
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
    expect(reminderRow(w, a.id).properties["status"]).toBe("in_progress");
    expect(reminderRow(w, b.id).properties["status"]).toBe("canceled");
    expect(reminderRow(w, c.id).properties["priority"]).toBe("urgent");
  });

  it("takes a completion in Reminders that follows a refused cancel", async () => {
    const one = w.bridge.reminder("Dropped", w.inbox);
    await ok(w);
    const { id } = reminderRow(w, one.id);
    w.marfa.edit(id, {
      status: "canceled",
      due_at: "2031-07-04T10:00:00.000Z",
      timezone: "Mars/Olympus",
    });
    await w.once();
    expect(problem(w, "change-refused:")).toContain("not a time zone");
    w.bridge.edit(one.id, { completed: true });
    await w.once();
    expect(w.marfa.byId(id).properties["status"]).toBe("completed");
  });

  it("reopens a reminder when its ticket is set to not_started, from the backlog too", async () => {
    w.marfa.mapOntoTickets("reminder");
    const a = w.bridge.reminder("Doing", w.inbox);
    await ok(w);
    w.marfa.edit(reminderRow(w, a.id).id, { status: "completed" });
    await ok(w);
    w.marfa.edit(reminderRow(w, a.id).id, { status: "backlog" });
    await ok(w);
    await ok(w);
    expect(reminderRow(w, a.id).properties["status"]).toBe("backlog");
    expect(w.bridge.reminders.get(a.id)?.completed).toBe(true);
    w.marfa.edit(reminderRow(w, a.id).id, { status: "not_started" });
    await ok(w);
    expect(reminderRow(w, a.id).properties["status"]).toBe("not_started");
    expect(w.bridge.reminders.get(a.id)?.completed).toBe(false);
  });

  it("keeps in_progress, canceled and urgent after the connector's state is cleared", async () => {
    const a = w.bridge.reminder("Doing", w.inbox);
    const b = w.bridge.reminder("Dropped", w.inbox);
    const c = w.bridge.reminder("Now", w.inbox);
    await ok(w);
    w.marfa.edit(reminderRow(w, a.id).id, { status: "in_progress" });
    w.marfa.edit(reminderRow(w, b.id).id, { status: "canceled" });
    w.marfa.edit(reminderRow(w, c.id).id, { priority: "urgent" });
    await ok(w);
    const sent = writes(w).length;
    w.marfa.states.clear();
    w.marfa.agreements.clear();
    await ok(w);
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
    expect(reminderRow(w, a.id).properties["status"]).toBe("in_progress");
    expect(reminderRow(w, b.id).properties["status"]).toBe("canceled");
    expect(reminderRow(w, c.id).properties["priority"]).toBe("urgent");

    w.bridge.completeOnPhone(a.id);
    await ok(w);
    expect(reminderRow(w, a.id).properties["status"]).toBe("completed");
  });

  it("keeps urgent and in_progress when an edit of the title alone is answered with the coarser words", async () => {
    const a = w.bridge.reminder("Doing", w.inbox);
    const c = w.bridge.reminder("Now", w.inbox);
    await ok(w);
    w.marfa.edit(reminderRow(w, a.id).id, { status: "in_progress" });
    w.marfa.edit(reminderRow(w, c.id).id, { priority: "urgent" });
    await ok(w);
    w.marfa.edit(reminderRow(w, a.id).id, { title: "Doing it" });
    w.marfa.edit(reminderRow(w, c.id).id, { title: "Now, please" });
    await ok(w);
    expect(w.bridge.reminders.get(c.id)).toMatchObject({
      title: "Now, please",
      priority: 1,
    });
    expect(reminderRow(w, a.id).properties).toMatchObject({
      title: "Doing it",
      status: "in_progress",
    });
    expect(reminderRow(w, c.id).properties).toMatchObject({
      title: "Now, please",
      priority: "urgent",
    });
    const sent = writes(w).length;
    await ok(w);
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
    expect(reminderRow(w, a.id).properties["status"]).toBe("in_progress");
    expect(reminderRow(w, c.id).properties["priority"]).toBe("urgent");
  });
});

describe("tags and the flag", () => {
  it("adds and removes tags one at a time, and sets the flag from favorite", async () => {
    const one = w.bridge.reminder("Tagged", w.inbox, {
      tags: ["home", "kept"],
    });
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.setTags(row.id, ["kept", "work", "favorite"]);
    await ok(w);
    const held = w.bridge.reminders.get(one.id);
    expect([...(held?.tags ?? [])].sort()).toEqual(["kept", "work"]);
    expect(held?.flagged).toBe(true);
    const [change] = writes(w, /\/change$/);
    expect(change?.body).toMatchObject({
      tags: { add: ["work"], remove: ["home"] },
    });
    w.bridge.edit(one.id, { flagged: false, tags: ["kept", "work", "phone"] });
    await ok(w);
    expect(tagsOf(w, row.id)).toEqual(["kept", "phone", "work"]);
  });

  it("refuses a tag Reminders would clean, and sends nothing", async () => {
    const one = w.bridge.reminder("Tagged", w.inbox);
    await ok(w);
    w.marfa.setTags(reminderRow(w, one.id).id, ["two words"]);
    await w.once();
    expect(writes(w)).toEqual([]);
    expect(Object.values(w.harness.problems()).join("\n")).toContain(
      "no spaces and no #",
    );
  });
});

describe("a reminder made in Marfa", () => {
  it("is made once in Reminders with its tags, flag and subtask, the subtask under it in the same run", async () => {
    const errands = w.bridge.list("Errands");
    await ok(w);
    const parent = person(w, reminderType, {
      title: "Trip",
      status: "not_started",
    });
    w.marfa.setTags(parent.id, ["travel", "favorite"]);
    w.marfa.drawEdge(parent.id, listRow(w, errands.id).id, "in-collection");
    const child = person(w, reminderType, { title: "Book trains" });
    w.marfa.drawEdge(parent.id, child.id, "parent-of");
    await ok(w);
    await ok(w);
    const madeParent = String(
      w.marfa.byId(parent.id).properties["reminder_id"],
    );
    const madeChild = String(w.marfa.byId(child.id).properties["reminder_id"]);
    expect(w.bridge.reminders.get(madeParent)).toMatchObject({
      title: "Trip",
      list: errands.id,
      tags: ["travel"],
      flagged: true,
    });
    expect(w.bridge.reminders.get(madeChild)).toMatchObject({
      title: "Book trains",
      parent: madeParent,
      list: errands.id,
    });
    expect(writes(w, /^\/v1\/reminders\/reminders$/)).toHaveLength(2);
    expect(w.bridge.reminders.size).toBe(2);
    expect(
      w.marfa.rows.filter((one) => one.type === reminderType),
    ).toHaveLength(2);
    expect(targets(w, child.id, "in-collection")).toEqual([
      listRow(w, errands.id).id,
    ]);
  });

  it("puts a subtask made before its parent was linked under the parent, in the parent's list", async () => {
    const errands = w.bridge.list("Errands");
    await ok(w);
    const parent = person(w, reminderType, { title: "Pack" });
    w.marfa.drawEdge(parent.id, listRow(w, errands.id).id, "in-collection");
    const child = person(w, reminderType, { title: "Find the passport" });
    w.marfa.drawEdge(parent.id, child.id, "parent-of");
    w.bridge.loseNext = /^\/v1\/reminders\/reminders$/;
    await w.once();
    await ok(w);
    await ok(w);
    const madeParent = String(
      w.marfa.byId(parent.id).properties["reminder_id"],
    );
    const madeChild = String(w.marfa.byId(child.id).properties["reminder_id"]);
    expect(w.bridge.reminders.get(madeChild)).toMatchObject({
      parent: madeParent,
      list: errands.id,
    });
    expect(w.bridge.reminders.size).toBe(2);
    expect(targets(w, child.id, "in-collection")).toEqual([
      listRow(w, errands.id).id,
    ]);
  });

  it("is made and settled without the parent Reminders refused inside the bridge, which Marfa takes back", async () => {
    const parent = w.bridge.reminder("Trip", w.inbox);
    await ok(w);
    const child = person(w, reminderType, { title: "Book trains" });
    w.marfa.drawEdge(reminderRow(w, parent.id).id, child.id, "parent-of");
    // The phone moved the parent to another list between the bridge's check and its save.
    w.bridge.refusedInProcess.set("parent", "parent_in_another_list");
    await ok(w);
    const made = String(w.marfa.byId(child.id).properties["reminder_id"]);
    expect(w.bridge.reminders.get(made)).toMatchObject({
      title: "Book trains",
      parent: null,
    });
    expect(problem(w, "apple-reminders-not-kept:")).toContain("parent");
    await ok(w);
    await ok(w);
    expect(writes(w, /^\/v1\/reminders\/reminders$/)).toHaveLength(1);
    expect(targets(w, reminderRow(w, parent.id).id, "parent-of")).toEqual([]);
    expect(w.bridge.reminders.size).toBe(2);
  });

  it("says the section comes off the row when Reminders refused it inside the bridge", async () => {
    const errands = w.bridge.list("Errands", { sectionNames: ["Soon"] });
    await ok(w);
    const row = person(w, reminderType, { title: "Sorted", section: "Soon" });
    w.marfa.drawEdge(row.id, listRow(w, errands.id).id, "in-collection");
    w.bridge.refusedInProcess.set("section", "section_ambiguous");
    await ok(w);
    const made = String(w.marfa.byId(row.id).properties["reminder_id"]);
    expect(w.bridge.reminders.get(made)?.section).toBeNull();
    expect(problem(w, "apple-reminders-not-kept:")).toContain(
      "The section comes off the row in Marfa at its next change.",
    );
  });

  it("is made in the section and time zone a person gave it", async () => {
    const errands = w.bridge.list("Errands", { sectionNames: ["Soon"] });
    await ok(w);
    const row = person(w, reminderType, {
      title: "Sorted",
      section: "Soon",
      due_at: "2031-04-01T15:00:00.000Z",
      precision: "time",
      timezone: "Asia/Tokyo",
    });
    w.marfa.drawEdge(row.id, listRow(w, errands.id).id, "in-collection");
    await ok(w);
    const made = w.bridge.reminders.get(
      String(w.marfa.byId(row.id).properties["reminder_id"]),
    );
    expect(made?.section).toBe(errands.sections[0]?.id);
    expect(made?.due).toEqual({
      date: "2031-04-02",
      time: "00:00",
      timeZone: "Asia/Tokyo",
    });
  });

  it("goes to the default list with no list, or the list apple_reminders_new_list names", async () => {
    const work = w.bridge.list("Work");
    await ok(w);
    const loose = person(w, reminderType, { title: "Loose" });
    await ok(w);
    const named = person(w, reminderType, { title: "Named" });
    await ok(w, { apple_reminders_new_list: "Work" });
    const listOf = (id: string): string | undefined =>
      w.bridge.reminders.get(String(w.marfa.byId(id).properties["reminder_id"]))
        ?.list;
    expect(listOf(loose.id)).toBe(w.inbox.id);
    expect(listOf(named.id)).toBe(work.id);
  });

  it("is made once when the create's answer is lost, the next run finding it", async () => {
    await ok(w);
    w.bridge.loseNext = /^\/v1\/reminders\/reminders$/;
    const row = person(w, reminderType, { title: "Lost" });
    w.marfa.setTags(row.id, ["kept"]);
    await w.once();
    expect(w.bridge.reminders.size).toBe(1);
    expect(w.marfa.byId(row.id).properties["reminder_id"]).toBeUndefined();
    await ok(w);
    await ok(w);
    const creates = writes(w, /^\/v1\/reminders\/reminders$/);
    expect(creates).toHaveLength(2);
    expect(creates[0]?.body).toEqual(creates[1]?.body);
    expect(w.bridge.reminders.size).toBe(1);
    const [made] = [...w.bridge.reminders.values()];
    expect(w.marfa.byId(row.id).properties["reminder_id"]).toBe(made?.id);
    expect(made?.tags).toEqual(["kept"]);
    expect(
      w.marfa.rows.filter((one) => one.type === reminderType),
    ).toHaveLength(1);
  });

  it("is linked and then archived when what the lost create made was deleted before the retry", async () => {
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.bridge.loseNext = /^\/v1\/reminders\/reminders$/;
    const row = person(w, reminderType, { title: "Gone soon" });
    await w.once();
    const made = [...w.bridge.reminders.values()].find(
      (one) => one.title === "Gone soon",
    );
    if (made === undefined) throw new Error("not made");
    w.bridge.deleteOnPhone(made.id);
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(row.id).properties["reminder_id"]).toBe(made.id);
    expect(w.marfa.byId(row.id).state).toBe("archived");
    expect(writes(w, /^\/v1\/reminders\/reminders$/)).toHaveLength(2);
    expect(w.bridge.reminders.size).toBe(1);
  });
});

describe("lists", () => {
  it("makes, renames and deletes an empty list, and declines to delete one that holds reminders", async () => {
    const full = w.bridge.list("Full");
    w.bridge.reminder("Inside", full);
    await ok(w);
    const made = person(w, listType, { title: "Made in Marfa" });
    await ok(w);
    const id = String(w.marfa.byId(made.id).properties["list_id"]);
    expect(w.bridge.lists.get(id)?.name).toBe("Made in Marfa");
    w.marfa.edit(made.id, { title: "Renamed" });
    await ok(w);
    expect(w.bridge.lists.get(id)?.name).toBe("Renamed");
    w.marfa.trash(made.id);
    w.marfa.trash(listRow(w, full.id).id);
    await ok(w);
    expect(w.bridge.lists.has(id)).toBe(false);
    expect(w.bridge.lists.has(full.id)).toBe(true);
    expect(problem(w, "declined:")).toContain("holds 1 reminder");
    expect(writes(w, /\/lists\/.*\/delete$/)).toHaveLength(1);

    // A reminder made in the list whose trash was declined goes into it.
    const later = person(w, reminderType, { title: "Later" });
    w.marfa.drawEdge(later.id, listRow(w, full.id).id, "in-collection");
    await ok(w);
    const madeLater = w.bridge.reminders.get(
      String(w.marfa.byId(later.id).properties["reminder_id"]),
    );
    expect(madeLater?.list).toBe(full.id);
  });

  it("moves a reminder between lists", async () => {
    const work = w.bridge.list("Work");
    const one = w.bridge.reminder("Move me", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
    w.marfa.drawEdge(row.id, listRow(w, work.id).id, "in-collection");
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.list).toBe(work.id);
    await ok(w);
    expect(targets(w, row.id, "in-collection")).toEqual([
      listRow(w, work.id).id,
    ]);
  });

  it.each(["Reminders", "Marfa"])(
    "keeps the later move, made in %s, where both sides moved a reminder",
    async (later) => {
      const [work, home] = [w.bridge.list("Work"), w.bridge.list("Home")];
      const one = w.bridge.reminder("Move me", w.inbox);
      await ok(w);
      const row = reminderRow(w, one.id);
      const [workRow, homeRow] = [listRow(w, work.id), listRow(w, home.id)];
      w.bridge.edit(one.id, { list: home.id });
      if (later === "Marfa") w.marfa.advance(24 * 3_600_000);
      w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
      w.marfa.drawEdge(row.id, workRow.id, "in-collection");
      await ok(w);
      const [stands, other, said] =
        later === "Marfa"
          ? [workRow, homeRow, "move-kept:"]
          : [homeRow, workRow, "move-lost:"];
      expect(problem(w, said)).toContain(other.id);
      await ok(w);
      expect(listRow(w, w.bridge.reminders.get(one.id)?.list ?? "").id).toBe(
        stands.id,
      );
      expect(targets(w, row.id, "in-collection")).toEqual([stands.id]);
      expect(Object.keys(w.harness.problems())).toEqual([]);
    },
  );

  it("keeps a reminder taken out of its list there, and says so", async () => {
    const one = w.bridge.reminder("Stay", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    const inbox = listRow(w, w.inbox.id);
    w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
    await ok(w);
    expect(problem(w, `one-place:${row.id}`)).toContain(inbox.id);
    expect(writes(w)).toEqual([]);
    expect(targets(w, row.id, "in-collection")).toEqual([inbox.id]);
    await ok(w);
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });
});

describe("a parent with subtasks", () => {
  it("is not moved to another list, since Reminders keeps a parent's subtasks with it", async () => {
    const work = w.bridge.list("Work");
    const parent = w.bridge.reminder("Parent", w.inbox);
    w.bridge.reminder("Step", w.inbox, { parent: parent.id });
    await ok(w);
    const row = reminderRow(w, parent.id);
    w.marfa.removeEdge(edgeOf(w, row.id, "in-collection"));
    w.marfa.drawEdge(row.id, listRow(w, work.id).id, "in-collection");
    await ok(w);
    expect(w.bridge.reminders.get(parent.id)?.list).toBe(w.inbox.id);
    expect(problem(w, "declined:")).toContain("subtasks");
    await ok(w);
    expect(targets(w, row.id, "in-collection")).toEqual([
      listRow(w, w.inbox.id).id,
    ]);
  });
});

describe("sections", () => {
  it("sets, changes, clears and makes a section by name, and declines an ambiguous one", async () => {
    const errands = w.bridge.list("Errands", {
      sectionNames: ["This week", "Later", "Next", "next"],
    });
    const one = w.bridge.reminder("Sorted", errands);
    await ok(w);
    const row = reminderRow(w, one.id);
    const sectionOf = (): string | null | undefined => {
      const id = w.bridge.reminders.get(one.id)?.section;
      return errands.sections.find((section) => section.id === id)?.name;
    };
    w.marfa.edit(row.id, { section: "this week" });
    await ok(w);
    expect(sectionOf()).toBe("This week");
    w.marfa.edit(row.id, { section: "Later" });
    await ok(w);
    expect(sectionOf()).toBe("Later");
    w.marfa.edit(row.id, { section: null });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.section).toBeNull();
    w.marfa.edit(row.id, { section: "Someday" });
    await ok(w);
    expect(sectionOf()).toBe("Someday");
    expect(errands.sections.map((section) => section.name)).toContain(
      "Someday",
    );
    w.marfa.edit(row.id, { section: "NEXT" });
    await ok(w);
    expect(sectionOf()).toBe("Someday");
    await ok(w);
    expect(reminderRow(w, one.id).properties["section"]).toBe("Someday");
  });
});
