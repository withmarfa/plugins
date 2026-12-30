import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { start } from "../../../kit/dist/main.js";
import type { Row } from "../../../kit/test/scripted-server.js";
import {
  stubKey,
  type StubReminder,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith } from "../src/definition.js";
import {
  confirmation,
  copies,
  listRow,
  ok,
  person,
  problem,
  problems,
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

const daily = [{ frequency: 0, interval: 1 }];
const firstDue = {
  date: "2031-03-14",
  time: "08:00",
  timeZone: "Europe/London",
};

describe("a repeating reminder", () => {
  it("states a repeat in the reminder's zone, a floating one in the Mac's", async () => {
    const zoned = w.bridge.reminder("Standup", w.inbox, {
      repeat: [{ frequency: 2, interval: 1 }],
      due: { date: "2031-01-31", time: "09:00", timeZone: "America/New_York" },
    });
    const floating = w.bridge.reminder("Stretch", w.inbox, {
      repeat: [{ frequency: 1, interval: 1 }],
      due: { date: "2031-03-29", time: "23:30", timeZone: null },
    });
    await ok(w);
    // A monthly rule on the 31st stays in words: RFC 5545 skips the months without one.
    expect(reminderRow(w, zoned.id).properties).toMatchObject({
      repeats: "Every month",
      timezone: "America/New_York",
    });
    expect(reminderRow(w, zoned.id).properties["recurrence"]).toBeUndefined();
    // London's clocks change that night, so 23:30 is 22:30 in UTC from the next week.
    expect(reminderRow(w, floating.id).properties).toMatchObject({
      due_at: "2031-03-29T23:30:00.000Z",
      timezone: "Europe/London",
      recurrence: ["RRULE:FREQ=WEEKLY"],
    });
  });

  it("completed in Marfa uses up one occurrence, and the row comes back open on its next date, the copy arriving completed", async () => {
    const series = w.bridge.reminder("Water the plants", w.inbox, {
      repeat: daily,
      due: firstDue,
    });
    const allDay = w.bridge.reminder("Read", w.inbox, {
      repeat: [{ frequency: 1, interval: 2 }],
      due: { date: "2031-03-14", time: null, timeZone: null },
    });
    await ok(w);
    const row = reminderRow(w, series.id);
    expect(row.properties).toMatchObject({
      repeats: "Every day",
      recurrence: ["RRULE:FREQ=DAILY"],
      timezone: "Europe/London",
    });
    expect(reminderRow(w, allDay.id).properties).toMatchObject({
      repeats: "Every 2 weeks",
      recurrence: ["RRULE:FREQ=WEEKLY;INTERVAL=2"],
    });
    w.marfa.edit(row.id, { status: "completed" });
    await ok(w);
    const [change] = writes(w, /\/change$/);
    expect(change?.body).toMatchObject({ occurrence: firstDue });
    expect((change?.body as Record<string, unknown>)["set"]).toBeUndefined();
    await ok(w);
    expect(reminderRow(w, series.id).properties).toMatchObject({
      status: "not_started",
      due_at: "2031-03-15T08:00:00.000Z",
    });
    const copies = w.marfa.rows.filter(
      (one) =>
        one.type === reminderType &&
        one.properties["title"] === "Water the plants" &&
        one.properties["status"] === "completed",
    );
    expect(copies).toHaveLength(1);
    await ok(w);
    expect(writes(w)).toHaveLength(1);
    expect(w.bridge.reminders.size).toBe(3);
  });

  it("completed on both sides between two runs uses up one occurrence", async () => {
    const series = w.bridge.reminder("Stretch", w.inbox, {
      repeat: daily,
      due: firstDue,
    });
    await ok(w);
    w.bridge.completeOnPhone(series.id);
    w.marfa.edit(reminderRow(w, series.id).id, { status: "completed" });
    await ok(w);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.reminders.get(series.id)?.due?.date).toBe("2031-03-15");
    expect(w.bridge.reminders.size).toBe(2);
    expect(reminderRow(w, series.id).properties).toMatchObject({
      status: "not_started",
      due_at: "2031-03-15T08:00:00.000Z",
    });
  });

  it("cancelled in Marfa completes that occurrence", async () => {
    const series = w.bridge.reminder("Bins", w.inbox, {
      repeat: daily,
      due: firstDue,
    });
    await ok(w);
    w.marfa.edit(reminderRow(w, series.id).id, { status: "canceled" });
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(series.id)?.due?.date).toBe("2031-03-15");
    expect(reminderRow(w, series.id).properties["status"]).toBe("not_started");
  });

  it("completed on both sides uses up one occurrence, though a change sent beside it waits for a later run", async () => {
    const series = w.bridge.reminder("Stretch", w.inbox, {
      repeat: daily,
      due: firstDue,
    });
    await ok(w);
    const row = reminderRow(w, series.id);
    w.bridge.completeOnPhone(series.id);
    w.marfa.edit(row.id, { status: "completed", title: "Stretch well" });
    w.bridge.loseNext = /\/change$/;
    await ok(w);
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(series.id)).toMatchObject({
      title: "Stretch well",
      due: { date: "2031-03-15" },
    });
    expect(reminderRow(w, series.id).properties).toMatchObject({
      status: "not_started",
      due_at: "2031-03-15T08:00:00.000Z",
    });
  });

  it("completed in Marfa uses up one occurrence once the answer is lost, and the next one after it", async () => {
    const series = w.bridge.reminder("Bins", w.inbox, {
      repeat: daily,
      due: firstDue,
    });
    await ok(w);
    const row = reminderRow(w, series.id);
    for (const [day, lost] of [
      ["2031-03-15", true],
      ["2031-03-16", false],
    ] as const) {
      w.marfa.edit(row.id, { status: "completed" });
      if (lost) w.bridge.loseNext = /\/change$/;
      for (let runs = 0; runs < 3; runs += 1) await ok(w);
      expect(w.bridge.reminders.get(series.id)?.due?.date).toBe(day);
      expect(reminderRow(w, series.id).properties).toMatchObject({
        status: "not_started",
        due_at: `${day}T08:00:00.000Z`,
      });
    }
  });

  describe("given a new date and completed in Marfa", () => {
    const make = async () => {
      const { id } = w.bridge.reminder("Bins", w.inbox, {
        repeat: daily,
        due: firstDue,
      });
      await ok(w);
      const row = reminderRow(w, id).id;
      const moveTo = (day: string, values = {}): void => {
        w.marfa.edit(row, { due_at: `${day}T08:00:00.000Z`, ...values });
      };
      const held = () => ({
        day: w.bridge.reminders.get(id)?.due?.date,
        completed: [...w.bridge.reminders.values()]
          .filter(({ completed }) => completed)
          .map(({ due }) => due?.date),
        row: reminderRow(w, id).properties["due_at"],
        status: reminderRow(w, id).properties["status"],
      });
      return { id, moveTo, held };
    };
    const openOn = (day: string, completed: string[]) => ({
      day,
      completed,
      row: `${day}T08:00:00.000Z`,
      status: "not_started",
    });

    it.each([
      ["", 0],
      [", where the answer to the date is lost", 1],
      [", where the answer to the completion is lost", 2],
    ])("is completed on that date%s", async (_what, loses) => {
      const { moveTo, held } = await make();
      moveTo("2031-03-25", { status: "completed" });
      let writes = 0;
      w.bridge.beforeWrite = (target) => {
        if (!target.endsWith("/change")) return;
        writes += 1;
        if (writes === loses) w.bridge.loseNext = /\/change$/;
      };
      for (let runs = 0; runs < 3; runs += 1) await ok(w);
      expect(held()).toEqual(openOn("2031-03-26", ["2031-03-25"]));
      expect(copies(w)).toEqual([]);
      expect(problems(w)).toEqual({});
    });

    it("is completed on the last of two dates, though the first was sent", async () => {
      const { moveTo, held } = await make();
      moveTo("2031-03-20");
      await ok(w);
      moveTo("2031-03-25", { status: "completed" });
      for (let runs = 0; runs < 2; runs += 1) await ok(w);
      expect(held()).toEqual(openOn("2031-03-26", ["2031-03-25"]));
    });

    it("is completed on the date it has where its date is cleared", async () => {
      const { id, held } = await make();
      w.marfa.edit(reminderRow(w, id).id, {
        due_at: null,
        status: "completed",
      });
      for (let runs = 0; runs < 2; runs += 1) await ok(w);
      expect(held()).toEqual(openOn("2031-03-15", ["2031-03-14"]));
    });

    it("keeps that date as a copy where the phone completed it later", async () => {
      const { id, moveTo, held } = await make();
      moveTo("2031-03-25", { status: "completed" });
      w.harness.clock.advance(60_000);
      w.bridge.completeOnPhone(id);
      for (let runs = 0; runs < 2; runs += 1) await ok(w);
      expect(held()).toEqual(openOn("2031-03-15", ["2031-03-14"]));
      expect(copies(w).map(({ properties }) => properties["due_at"])).toEqual([
        "2031-03-25T08:00:00.000Z",
      ]);
    });

    it("isn't completed there where the phone completes it right after the date is sent", async () => {
      const { id, moveTo, held } = await make();
      moveTo("2031-03-25", { status: "completed" });
      let writes = 0;
      w.bridge.beforeWrite = () => {
        writes += 1;
        if (writes === 2) w.bridge.completeOnPhone(id);
      };
      for (let runs = 0; runs < 3; runs += 1) await ok(w);
      expect(held()).toEqual(openOn("2031-03-26", ["2031-03-25"]));
    });
  });

  const unread = [{ frequency: 9, interval: 1 }];
  it.each([
    ["a new time", daily, "09:00", ["2031-03-14"], "2031-03-15"],
    ["another day", daily, "08:00", [], "2031-03-18"],
    ["a new time by a rule not read", unread, "09:00", [], "2031-03-14"],
  ])(
    "completed in Marfa where the phone gave it %s ends on the right date",
    async (_what, repeat, time, completed, day) => {
      const { id } = w.bridge.reminder("Bins", w.inbox, {
        repeat,
        due: firstDue,
      });
      await ok(w);
      const date = completed.length > 0 ? firstDue.date : day;
      w.bridge.edit(id, { due: { ...firstDue, date, time } });
      w.marfa.edit(reminderRow(w, id).id, { status: "completed" });
      await ok(w);
      const said = String(w.marfa.runs.at(-1)?.summary);
      if (completed.length > 0)
        expect(said).not.toContain("was completed in Marfa");
      else
        expect(said).toContain(
          `was completed in Marfa for 2031-03-14${repeat === unread ? " 08:00" : ""}, but the vendor has it at ${day}${repeat === unread ? " 09:00" : ""}, so no completion is sent now`,
        );
      await ok(w);
      expect(w.bridge.reminders.get(id)?.due).toMatchObject({
        date: day,
        time,
      });
      expect(reminderRow(w, id).properties["status"]).toBe("not_started");
      expect(
        [...w.bridge.reminders.values()]
          .filter((one) => one.completed)
          .map(({ due }) => due?.date),
      ).toEqual(completed);
      expect(problems(w)).toEqual({});
    },
  );

  it("completed in Marfa after its date was moved there completes it on that date", async () => {
    const series = w.bridge.reminder("Bins", w.inbox, {
      repeat: daily,
      due: firstDue,
    });
    await ok(w);
    const row = reminderRow(w, series.id);
    w.marfa.edit(row.id, { due_at: "2031-03-20T08:00:00.000Z" });
    await ok(w);
    w.marfa.edit(row.id, { status: "completed" });
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(series.id)?.due?.date).toBe("2031-03-21");
    expect(reminderRow(w, series.id).properties["status"]).toBe("not_started");
  });
});

describe("a trash and a restore", () => {
  it("deletes the reminder, and a restore brings the same one back by its id, keeping an edit made beside the trash", async () => {
    const one = w.bridge.reminder("Keep me", w.inbox, { tags: ["home"] });
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.edit(row.id, { title: "Kept and edited" });
    w.marfa.trash(row.id);
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(false);
    expect(w.bridge.deleted.has(one.id)).toBe(true);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("trashed");
    w.marfa.restore(row.id);
    await ok(w);
    await ok(w);
    expect(writes(w, /^\/v1\/reminders\/reminders$/)).toEqual([]);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "Kept and edited",
      tags: ["home"],
    });
    expect(w.marfa.byId(row.id)).toMatchObject({ state: "active" });
    expect(w.marfa.byId(row.id).properties["reminder_id"]).toBe(one.id);
  });

  it("brings back a reminder whose delete got no answer before its row was restored", async () => {
    const one = w.bridge.reminder("Keep me", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const { id } = reminderRow(w, one.id);
    w.marfa.trash(id);
    w.bridge.loseNext = /\/delete$/;
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(false);
    w.marfa.restore(id);
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(id).state).toBe("active");
    expect(w.bridge.reminders.has(one.id)).toBe(true);
    expect(problems(w)).toEqual({});
  });

  it("deletes a reminder whose restore got no answer before its row went to the bin again", async () => {
    const one = w.bridge.reminder("Task", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const { id } = reminderRow(w, one.id);
    w.marfa.trash(id);
    await ok(w);
    w.marfa.restore(id);
    w.bridge.loseNext = /\/restore$/;
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(true);
    w.marfa.trash(id);
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(false);
    expect(problems(w)).toEqual({});
  });

  it("makes a reminder again with what Reminders changed just before the bin, which no run had read, on its row too", async () => {
    const one = w.bridge.reminder("Old", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const { id } = reminderRow(w, one.id);
    one.title = "Named in Reminders";
    w.marfa.trash(id);
    await ok(w);
    w.bridge.forget(one.id);
    w.marfa.restore(id);
    await ok(w);
    await ok(w);
    const row = w.marfa.byId(id);
    expect(row.properties["title"]).toBe("Named in Reminders");
    expect(
      w.bridge.reminders.get(String(row.properties["reminder_id"]))?.title,
    ).toBe("Named in Reminders");
  });

  it.each([true, false])(
    "brings a reminder back to the list and section it was moved to just before the bin, which no run had read (made again: %s)",
    async (again) => {
      const home = w.bridge.list("Home");
      const errands = w.bridge.list("Errands", { sectionNames: ["Soon"] });
      const one = w.bridge.reminder("One", home);
      w.bridge.reminder("Other", w.inbox);
      await ok(w);
      const { id } = reminderRow(w, one.id);
      const soon = errands.sections[0]?.id ?? null;
      w.bridge.edit(one.id, { list: errands.id, section: soon });
      w.marfa.trash(id);
      await ok(w);
      if (again) w.bridge.forget(one.id);
      w.marfa.restore(id);
      await ok(w);
      await ok(w);
      const { reminder_id: link, section } = w.marfa.byId(id).properties;
      expect(w.bridge.reminders.get(String(link))).toMatchObject({
        list: errands.id,
        section: soon,
      });
      expect(section).toBe("Soon");
      expect(home.sections).toEqual([]);
      expect(problems(w)).toEqual({});
    },
  );

  it("keeps in Reminders a reminder whose notes grew too long to keep just before the bin, until a run has read them", async () => {
    const notes = "n".repeat(13_000);
    const one = w.bridge.reminder("One", w.inbox, { notes: "Old" });
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const { id } = reminderRow(w, one.id);
    w.bridge.edit(one.id, { notes });
    w.marfa.trash(id);
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.notes).toBe(notes);
    expect(problems(w)[`change-refused:${id}`]).toContain(
      `the vendor changed description of ${id} just before it went to the bin, and Marfa has no room to keep that for a restore`,
    );
    w.marfa.restore(id);
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(id).properties["description"]).toBe(notes);
    expect(problems(w)).toEqual({});
    w.marfa.trash(id);
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(false);
  });

  it("makes the reminder again only when Recently Deleted no longer has it", async () => {
    const one = w.bridge.reminder("Long gone", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.trash(row.id);
    await ok(w);
    w.bridge.forget(one.id);
    w.marfa.restore(row.id);
    await ok(w);
    expect(problem(w, "apple-reminders-remade:")).toContain("made it again");
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["reminder_id"]);
    expect(link).not.toBe(one.id);
    expect(w.bridge.reminders.get(link)?.title).toBe("Long gone");
    expect(w.bridge.reminders.size).toBe(2);
  });

  // Marfa's clock starts behind the phone's, and each purge came after.
  const purge = (id: string): void => {
    w.marfa.advance(86_400_000);
    w.marfa.purgeById(id);
  };

  it("leaves the reminder in Reminders on a purge whose trash never reached it", async () => {
    const one = w.bridge.reminder("Purged", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    purge(reminderRow(w, one.id).id);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.reminders.has(one.id)).toBe(true);
    expect(problem(w, "declined:")).toContain("still in Reminders");
  });

  it("declines a purge of a reminder brought back on the phone after its trash", async () => {
    const one = w.bridge.reminder("Back", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.trash(row.id);
    await ok(w);
    w.bridge.restoreOnPhone(one.id);
    await ok(w);
    purge(row.id);
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(true);
    expect(problem(w, "declined:")).toContain("still in Reminders");
  });

  it("declines a purge of a reminder brought back on the phone after a run that carried its trash failed", async () => {
    const trashed = w.bridge.reminder("Back", w.inbox);
    const edited = w.bridge.reminder("Edited", w.inbox);
    await ok(w);
    const row = reminderRow(w, trashed.id);
    w.marfa.trash(row.id);
    w.marfa.edit(reminderRow(w, edited.id).id, { title: "Edited again" });
    // Another program answers on the bridge's port once the trash has landed.
    w.bridge.beforeWrite = (target) => {
      if (target.includes(edited.id)) w.bridge.impostor = true;
    };
    expect(await w.once()).not.toBe(0);
    expect(w.bridge.reminders.has(trashed.id)).toBe(false);
    w.bridge.beforeWrite = undefined;
    w.bridge.impostor = false;
    w.bridge.restoreOnPhone(trashed.id);
    await ok(w);
    purge(row.id);
    await ok(w);
    expect(w.bridge.reminders.has(trashed.id)).toBe(true);
    expect(problem(w, "declined:")).toContain("still in Reminders");
  });

  it("declines a purge of a reminder brought back on the phone after the delete of its lost create got no answer", async () => {
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.bridge.loseNext = /^\/v1\/reminders\/reminders$/;
    const row = person(w, reminderType, { title: "Back" });
    await w.once();
    const made = [...w.bridge.reminders.values()].find(
      (one) => one.title === "Back",
    );
    if (made === undefined) throw new Error("not made");
    w.marfa.trash(row.id);
    w.bridge.loseNext = /\/delete$/;
    await ok(w);
    expect(w.bridge.deleted.has(made.id)).toBe(true);
    w.bridge.restoreOnPhone(made.id);
    w.marfa.purgeById(row.id);
    await ok(w);
    expect(w.bridge.reminders.has(made.id)).toBe(true);
    expect(writes(w, /\/delete$/)).toHaveLength(1);
    expect(problem(w, "declined:")).toContain("still in Reminders");
  });

  it("does not delete again a reminder brought back on the phone while a trash's delete waits for its answer", async () => {
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.bridge.loseNext = /^\/v1\/reminders\/reminders$/;
    const row = person(w, reminderType, { title: "Back again" });
    await w.once();
    const made = [...w.bridge.reminders.values()].find(
      (one) => one.title === "Back again",
    );
    if (made === undefined) throw new Error("not made");
    w.marfa.trash(row.id);
    w.bridge.loseNext = /\/delete$/;
    await ok(w);
    expect(w.bridge.deleted.has(made.id)).toBe(true);
    w.bridge.restoreOnPhone(made.id);
    await ok(w);
    expect(w.bridge.reminders.has(made.id)).toBe(true);
    expect(writes(w, /\/delete$/)).toHaveLength(1);
    expect(problem(w, "declined:")).toContain("still in Reminders");
  });

  it("deletes what a lost create made when the row is purged before the next run", async () => {
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.bridge.loseNext = /^\/v1\/reminders\/reminders$/;
    const row = person(w, reminderType, { title: "Purged soon" });
    await w.once();
    const made = [...w.bridge.reminders.values()].find(
      (one) => one.title === "Purged soon",
    );
    if (made === undefined) throw new Error("not made");
    w.marfa.trash(row.id);
    w.marfa.purgeById(row.id);
    await ok(w);
    expect(w.bridge.reminders.has(made.id)).toBe(false);
    expect(problem(w, "declined:")).toBe("");
  });

  it("settles a purge after its trash, the reminder already in Recently Deleted", async () => {
    const one = w.bridge.reminder("Gone", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.trash(row.id);
    await ok(w);
    w.marfa.purgeById(row.id);
    await ok(w);
    expect(writes(w, /\/delete$/)).toHaveLength(1);
    expect(w.bridge.deleted.has(one.id)).toBe(true);
    expect(problem(w, "declined:")).toBe("");
  });

  it("deletes a parent with the subtasks it names", async () => {
    const parent = w.bridge.reminder("Parent", w.inbox);
    const child = w.bridge.reminder("Child", w.inbox, { parent: parent.id });
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.marfa.trash(reminderRow(w, parent.id).id);
    await ok(w);
    const [deleted] = writes(w, /\/delete$/);
    expect(deleted?.body).toMatchObject({ subtasks: [child.id] });
    expect(w.bridge.reminders.has(child.id)).toBe(false);
  });
});

describe("a reminder recovered in Reminders after Marfa deleted it", () => {
  const recovered = async (
    id: string,
    { answered = true } = {},
  ): Promise<void> => {
    w.marfa.trash(reminderRow(w, id).id);
    if (!answered) w.bridge.loseNext = /\/delete$/;
    await ok(w);
    await ok(w);
    expect(reminderRow(w, id).state).toBe("trashed");
    w.harness.clock.advance(3_600_000);
    w.bridge.restoreOnPhone(id);
    await ok(w);
  };

  it.each([true, false])(
    "comes out of the bin with its list, its tags and an edit made there (answered: %s)",
    async (answered) => {
      const home = w.bridge.list("Home");
      const { id } = w.bridge.reminder("Back", home, {
        notes: "Old",
        tags: ["home"],
      });
      w.bridge.reminder("Other", w.inbox);
      await ok(w);
      await recovered(id, { answered });
      expect(problem(w, "revived:")).toContain("it was brought back");
      w.bridge.edit(id, { notes: "New" });
      await ok(w);
      const row = reminderRow(w, id);
      expect(row).toMatchObject({
        state: "active",
        properties: { title: "Back", description: "New" },
      });
      expect(tagsOf(w, row.id)).toEqual(["home"]);
      expect(targets(w, row.id, "in-collection")).toEqual([
        listRow(w, home.id).id,
      ]);
      expect(writes(w)).toHaveLength(1);
      expect(problems(w)).toEqual({});
    },
  );

  it("comes out with its subtasks, but for one deleted in Reminders since", async () => {
    const { id } = w.bridge.reminder("Parent", w.inbox);
    const [kept, dropped] = ["Kept", "Dropped"].map((title) =>
      w.bridge.reminder(title, w.inbox, { parent: id }),
    );
    if (kept === undefined || dropped === undefined) throw new Error("none");
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.marfa.trash(reminderRow(w, id).id);
    await ok(w);
    expect(reminderRow(w, kept.id).state).toBe("trashed");
    w.bridge.restoreOnPhone(id);
    w.bridge.deleteOnPhone(dropped.id);
    await ok(w);
    await ok(w);
    const parent = reminderRow(w, id);
    const child = reminderRow(w, kept.id);
    expect([parent.state, child.state]).toEqual(["active", "active"]);
    expect(targets(w, parent.id, "parent-of")).toContain(child.id);
    expect(reminderRow(w, dropped.id).state).toBe("archived");
    expect(w.bridge.reminders.has(dropped.id)).toBe(false);
    expect(writes(w)).toHaveLength(1);
    expect(problems(w)).toEqual({});
  });

  it("is deleted again where its row went to the bin once more after that, and stays where it was recovered since", async () => {
    // One clock tells which of the two came last.
    w.harness.clock.now = () => new Date(w.marfa.time);
    const { id } = w.bridge.reminder("Back", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, id).id;
    const again = (): void => {
      w.marfa.advance(60_000);
      w.marfa.restore(row);
      w.marfa.trash(row);
      w.marfa.advance(60_000);
    };
    w.marfa.trash(row);
    await ok(w);
    again();
    await ok(w);
    expect(w.marfa.byId(row).state).toBe("trashed");
    w.bridge.restoreOnPhone(id);
    again();
    await ok(w);
    expect(w.bridge.reminders.has(id)).toBe(false);
    again();
    w.bridge.restoreOnPhone(id);
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.has(id)).toBe(true);
    expect(w.marfa.byId(row).state).toBe("active");
  });

  it("stays in the bin where only a subtask of it is recovered", async () => {
    const { id } = w.bridge.reminder("Parent", w.inbox);
    const child = w.bridge.reminder("Child", w.inbox, { parent: id });
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.marfa.trash(reminderRow(w, id).id);
    await ok(w);
    w.bridge.restoreOnPhone(child.id);
    await ok(w);
    await ok(w);
    expect(reminderRow(w, id).state).toBe("trashed");
    expect(reminderRow(w, child.id).state).toBe("trashed");
    w.bridge.restoreOnPhone(id);
    await ok(w);
    await ok(w);
    expect(reminderRow(w, id).state).toBe("active");
    expect(reminderRow(w, child.id).state).toBe("active");
    expect(writes(w)).toHaveLength(1);
  });

  it("stays in the bin where only its deletion there was a person's", async () => {
    const { id } = w.bridge.reminder("Gone", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    w.bridge.deleteOnPhone(id);
    w.marfa.trash(reminderRow(w, id).id);
    await ok(w);
    await ok(w);
    expect(reminderRow(w, id).state).toBe("trashed");
    expect(writes(w)).toEqual([]);
  });
});

describe("a trash whose delete got no answer", () => {
  const deletes = /\/delete$/;
  const trashed = async (options: Partial<StubReminder> = {}) => {
    const { id } = w.bridge.reminder("Back", w.inbox, options);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, id).id;
    w.marfa.trash(row);
    return { id, row };
  };

  it.each([
    ["", false],
    [", the first of two never having reached it", true],
  ])(
    "leaves the reminder that is back on the phone%s",
    async (_what, isDropped) => {
      const { id, row } = await trashed();
      if (isDropped) {
        w.bridge.dropNext = deletes;
        await ok(w);
        expect(w.bridge.reminders.has(id)).toBe(true);
      }
      w.bridge.loseNext = deletes;
      await ok(w);
      expect(w.bridge.reminders.has(id)).toBe(false);
      w.bridge.restoreOnPhone(id);
      await ok(w);
      expect(problem(w, "revived:")).toContain("it was brought back");
      expect(w.marfa.byId(row).state).toBe("active");
      await ok(w);
      expect(w.bridge.reminders.has(id)).toBe(true);
      expect(writes(w, deletes)).toHaveLength(isDropped ? 2 : 1);
      expect(problems(w)).toEqual({});
      w.marfa.trash(row);
      await ok(w);
      expect(w.bridge.reminders.has(id)).toBe(false);
    },
  );

  it("deletes the reminder on the next run where it never reached it", async () => {
    const { id } = await trashed();
    w.bridge.dropNext = deletes;
    await ok(w);
    expect(w.bridge.reminders.has(id)).toBe(true);
    await ok(w);
    expect(w.bridge.reminders.has(id)).toBe(false);
    expect(problems(w)).toEqual({});
  });

  it("deletes the reminder that changed on the phone right before the delete, which wrote nothing", async () => {
    const { id } = await trashed();
    w.bridge.beforeWrite = () => {
      w.bridge.beforeWrite = undefined;
      w.bridge.edit(id, { title: "Changed" });
    };
    await ok(w);
    expect(w.bridge.reminders.has(id)).toBe(true);
    await ok(w);
    expect(w.bridge.reminders.has(id)).toBe(false);
  });

  it("asks about none of a confirmed batch again", async () => {
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.reminder(`Task ${String(at)}`, w.inbox),
    );
    await ok(w);
    for (const { id } of all.slice(0, 25)) w.marfa.trash(reminderRow(w, id).id);
    expect(await w.once()).not.toBe(0);
    const setting = "apple_reminders_confirm_deletes";
    const value = confirmation(w, "deletes-held", setting);
    w.bridge.beforeWrite = () => {
      w.bridge.loseNext = deletes;
    };
    await ok(w, { [setting]: value });
    w.bridge.beforeWrite = undefined;
    w.bridge.loseNext = undefined;
    expect(w.bridge.reminders.size).toBe(5);
    for (const { id } of all.slice(0, 22)) w.bridge.restoreOnPhone(id);
    await ok(w);
    expect(w.bridge.reminders.size).toBe(27);
    await ok(w);
    expect(problems(w)).toEqual({});
  });
});

describe("an archived row whose reminder or list is deleted in Reminders", () => {
  let gone: StubReminder;
  let row: Row;
  beforeEach(async () => {
    // Another reminder stays, since a read that would archive every one is held.
    w.bridge.reminder("Other", w.inbox);
    gone = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    row = reminderRow(w, gone.id);
  });

  const raisesNothing = async (id: string): Promise<void> => {
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(id).state).toBe("archived");
    expect(problems(w)).toEqual({});
  };

  it("raises nothing for a reminder archived in Marfa before the run", async () => {
    w.marfa.transition(row.id, "archived");
    w.bridge.deleteOnPhone(gone.id);
    await raisesNothing(row.id);
  });

  it("keeps an edit made to the archived row, raises nothing, and sends it once the reminder is back", async () => {
    w.bridge.deleteOnPhone(gone.id);
    await ok(w);
    w.marfa.edit(row.id, { title: "Plan, kept" });
    await raisesNothing(row.id);
    expect(w.marfa.byId(row.id).properties["title"]).toBe("Plan, kept");
    w.bridge.restoreOnPhone(gone.id);
    await ok(w);
    await ok(w);
    expect(w.bridge.reminders.get(gone.id)?.title).toBe("Plan, kept");
    expect(problems(w)).toEqual({});
  });

  it("raises nothing for a list renamed and archived in Marfa before the run", async () => {
    const list = w.bridge.list("Errands");
    await ok(w);
    const { id } = listRow(w, list.id);
    w.marfa.edit(id, { title: "Chores" });
    w.marfa.transition(id, "archived");
    w.bridge.lists.delete(list.id);
    await raisesNothing(id);
    expect(w.marfa.byId(id).properties["title"]).toBe("Chores");
  });

  it("raises nothing once the archived row is made active again", async () => {
    w.bridge.deleteOnPhone(gone.id);
    await ok(w);
    w.marfa.transition(row.id, "active");
    await ok(w);
    await ok(w);
    expect(problems(w)).toEqual({});
  });
});

describe("a list deleted in Reminders", () => {
  it("is made again when its row, made in Marfa, is restored", async () => {
    await ok(w);
    const row = person(w, listType, { title: "Made here" });
    await ok(w);
    const first = String(w.marfa.byId(row.id).properties["list_id"]);
    expect(w.bridge.lists.has(first)).toBe(true);
    w.bridge.lists.delete(first);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("archived");
    w.marfa.transition(row.id, "active");
    await ok(w);
    expect(problem(w, "apple-reminders-remade:")).toContain("made it again");
    await ok(w);
    const again = String(w.marfa.byId(row.id).properties["list_id"]);
    expect(again).not.toBe(first);
    expect(w.bridge.lists.get(again)?.name).toBe("Made here");
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(writes(w, /^\/v1\/reminders\/lists$/)).toHaveLength(2);
  });
});

describe("the holds", () => {
  it("holds a large batch of archives until the owner confirms it", async () => {
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.reminder(`Reminder ${String(at)}`, w.inbox),
    );
    await ok(w);
    for (const one of all.slice(0, 25)) w.bridge.deleteOnPhone(one.id);
    await ok(w);
    expect(reminderRow(w, all[0]?.id ?? "").state).toBe("active");
    const value = confirmation(
      w,
      "archives-held",
      "apple_reminders_confirm_archives",
    );
    await ok(w, { apple_reminders_confirm_archives: value });
    expect(reminderRow(w, all[0]?.id ?? "").state).toBe("archived");
    expect(reminderRow(w, all[29]?.id ?? "").state).toBe("active");
  });

  it("lets go of reminders the phone has again in a run that hands over none of them", async () => {
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.reminder(`Reminder ${String(at)}`, w.inbox),
    );
    await ok(w);
    for (const one of all.slice(0, 25)) w.bridge.deleteOnPhone(one.id);
    await ok(w);
    const value = confirmation(
      w,
      "archives-held",
      "apple_reminders_confirm_archives",
    );
    for (const one of all.slice(0, 24)) w.bridge.restoreOnPhone(one.id);
    const built = connectorWith(w.memory)();
    const code = await start(
      () => ({
        ...built,
        run: (context) => built.run({ ...context, hints: new Map() }),
      }),
      w.harness.runtime(["--once"], {
        apple_bridge_key: stubKey,
        apple_reminders_confirm_archives: value,
      }),
    );
    expect(code).toBe(0);
    expect(all.map((one) => reminderRow(w, one.id).state)).not.toContain(
      "archived",
    );
    const last = confirmation(
      w,
      "archives-held",
      "apple_reminders_confirm_archives",
    );
    expect(last).toMatch(/^1:/);
    expect(last).not.toBe(value);
  });

  it("holds a large batch of deletes until the owner confirms it", async () => {
    const all = Array.from({ length: 30 }, (_, at) =>
      w.bridge.reminder(`Reminder ${String(at)}`, w.inbox),
    );
    await ok(w);
    for (const one of all.slice(0, 25))
      w.marfa.trash(reminderRow(w, one.id).id);
    expect(await w.once()).not.toBe(0);
    expect(writes(w)).toEqual([]);
    const value = confirmation(
      w,
      "deletes-held",
      "apple_reminders_confirm_deletes",
    );
    await ok(w, { apple_reminders_confirm_deletes: value });
    expect(w.bridge.reminders.size).toBe(5);
  });
});

describe("the owner's own tasks", () => {
  it("makes an owner's core.task in the default list, and declines one in a shared list with no mark on the row", async () => {
    const shared = w.bridge.list("Family", { shared: true });
    await ok(w);
    w.marfa.mapping = {
      version: 1,
      kinds: {
        reminder: {
          enabled: true,
          target_type: "core.task",
          owner_items: true,
        },
      },
      rewrites: [],
    };
    const mine = person(w, "core.task", { title: "My own task" });
    const theirs = person(w, "core.task", { title: "For the family" });
    w.marfa.drawEdge(theirs.id, listRow(w, shared.id).id, "in-collection");
    await ok(w);
    await ok(w);
    const link = w.marfa.byId(mine.id).properties["reminder_id"];
    expect(typeof link).toBe("string");
    expect(w.bridge.reminders.get(String(link))).toMatchObject({
      title: "My own task",
      list: w.inbox.id,
    });
    expect(w.marfa.byId(mine.id).source).toBe("person");
    expect(w.marfa.byId(theirs.id).properties["reminder_id"]).toBeUndefined();
    expect(problem(w, "declined:")).toContain("shared");
  });
});

describe("the vendor-change check", () => {
  it("says Reminders changed only after a scheduled run's read", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    const built = connectorWith(w.memory)();
    const ask = (): Promise<boolean> | undefined =>
      built.changed?.({
        env: {
          apple_bridge_key: stubKey,
          apple_reminders_read_only: false,
          apple_reminders_confirm_accounts: undefined,
          apple_reminders_confirm_archives: undefined,
          apple_reminders_confirm_deletes: undefined,
          apple_reminders_new_list: undefined,
        },
        accessToken: () => Promise.reject(new Error("no sign-in")),
        signal: new AbortController().signal,
        log: { info: () => undefined, warn: () => undefined },
      });
    expect(await ask()).toBe(true);
    await ok(w);
    expect(await ask()).toBe(false);
    w.bridge.completeOnPhone(one.id);
    expect(await ask()).toBe(true);
    await ok(w);
    expect(await ask()).toBe(false);
  });
});

describe("one run", () => {
  it("reads the library once before its first carry, and again to upsert and archive", async () => {
    const one = w.bridge.reminder("Edit me", w.inbox);
    const two = w.bridge.reminder("Trash me", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const before = w.bridge.libraryReads;
    w.marfa.edit(reminderRow(w, one.id).id, { title: "Edited" });
    w.marfa.trash(reminderRow(w, two.id).id);
    person(w, reminderType, { title: "Made" });
    await ok(w);
    expect(w.bridge.libraryReads - before).toBe(2);
    expect(Object.keys(problems(w))).toEqual([]);
  });

  it("does not archive a reminder restored earlier in the run", async () => {
    const one = w.bridge.reminder("Back again", w.inbox);
    w.bridge.reminder("Other", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.trash(row.id);
    await ok(w);
    w.marfa.restore(row.id);
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("active");
    expect(w.bridge.reminders.has(one.id)).toBe(true);
  });
});
