import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  copies,
  edgeOf,
  listRow,
  ok,
  person,
  problem,
  problems,
  reminderRow,
  writes,
} from "./helpers.js";
import { reminderType, world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

describe("a shared list", () => {
  it("is read with its reminders marked read only, and every change to it is declined before the bridge is asked", async () => {
    const shared = w.bridge.list("Family", { shared: true });
    const one = w.bridge.reminder("Milk", shared);
    const mine = w.bridge.reminder("Mine", w.inbox);
    await ok(w);
    const list = listRow(w, shared.id);
    const row = reminderRow(w, one.id);
    expect(list.properties).toMatchObject({ shared: true });
    expect(list.read_only_reason).toContain("shared");
    expect(row.read_only_reason).toContain("shared");
    expect(row.properties).not.toHaveProperty("editable");

    // An edit, a tag, a create in it, a move into it and a move out of it.
    w.marfa.edit(row.id, { title: "Oat milk" });
    w.marfa.setTags(row.id, ["shop"]);
    const made = person(w, reminderType, { title: "In the shared list" });
    w.marfa.drawEdge(made.id, list.id, "in-collection");
    const mineRow = reminderRow(w, mine.id);
    w.marfa.removeEdge(edgeOf(w, mineRow.id, "in-collection"));
    w.marfa.drawEdge(mineRow.id, list.id, "in-collection");
    const two = w.bridge.reminder("Bread", shared);
    await ok(w);
    const twoRow = reminderRow(w, two.id);
    w.marfa.removeEdge(edgeOf(w, twoRow.id, "in-collection"));
    w.marfa.drawEdge(twoRow.id, listRow(w, w.inbox.id).id, "in-collection");
    w.marfa.edit(list.id, { title: "Renamed" });
    await ok(w);
    w.marfa.trash(reminderRow(w, one.id).id);
    await ok(w);

    expect(writes(w)).toEqual([]);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "Milk",
      tags: [],
    });
    expect(w.bridge.reminders.get(mine.id)?.list).toBe(w.inbox.id);
    expect(w.bridge.reminders.get(two.id)?.list).toBe(shared.id);
    expect(w.bridge.lists.get(shared.id)?.name).toBe("Family");
    expect(w.bridge.reminders.has(one.id)).toBe(true);
    expect(w.marfa.byId(made.id).properties["reminder_id"]).toBeUndefined();
    expect(problem(w, "declined:")).toContain("shared");
    // The edit is put back.
    expect(reminderRow(w, mine.id).properties["title"]).toBe("Mine");
    expect(listRow(w, shared.id).properties["title"]).toBe("Family");
  });
});

describe("a reminder Marfa answers without read_only_reason, as one stored before 0.0.145", () => {
  it("carries an edit and a trash", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    w.marfa.readOnlyReasonField = false;
    const row = reminderRow(w, one.id);

    w.marfa.edit(row.id, { title: "Plan the week" });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)?.title).toBe("Plan the week");

    w.marfa.trash(row.id);
    await ok(w);
    expect(w.bridge.reminders.has(one.id)).toBe(false);
    expect(problems(w)).toEqual({});
  });
});

describe("a change Reminders made meanwhile", () => {
  it("is a conflict that sends nothing, and the next run reconciles both", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.edit(row.id, { description: "From Marfa" });
    w.bridge.beforeWrite = () => {
      w.bridge.beforeWrite = undefined;
      w.harness.clock.advance(1000);
      w.bridge.edit(one.id, { title: "From the phone" });
    };
    await ok(w);
    expect(writes(w, /\/change$/).map((one) => one.status)).toEqual([409]);
    expect(w.bridge.reminders.get(one.id)?.notes).toBeNull();
    await ok(w);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "From the phone",
      notes: "From Marfa",
    });
    expect(reminderRow(w, one.id).properties).toMatchObject({
      title: "From the phone",
      description: "From Marfa",
    });
  });
});

describe("a note changed in both places", () => {
  it("keeps Marfa's text as a conflicted copy when Reminders' change is later, and writes Reminders'", async () => {
    const one = w.bridge.reminder("Plan", w.inbox, { notes: "First" });
    await ok(w);
    const row = reminderRow(w, one.id);
    w.marfa.edit(row.id, { description: "Written in Marfa" });
    w.harness.clock.advance(120_000);
    w.bridge.edit(one.id, { notes: "Written in Reminders" });
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.reminders.get(one.id)?.notes).toBe("Written in Reminders");
    expect(reminderRow(w, one.id).properties["description"]).toBe(
      "Written in Reminders",
    );
    expect(copies(w).map((copy) => copy.properties["description"])).toEqual([
      "Written in Marfa",
    ]);
    expect(w.bridge.reminders.size).toBe(1);
  });

  it("keeps no copy of a note Reminders changed alone", async () => {
    const one = w.bridge.reminder("Plan", w.inbox, { notes: "First" });
    await ok(w);
    w.harness.clock.advance(120_000);
    w.bridge.edit(one.id, { notes: "Written in Reminders" });
    await ok(w);
    expect(reminderRow(w, one.id).properties["description"]).toBe(
      "Written in Reminders",
    );
    expect(copies(w)).toEqual([]);
  });
});

describe("a change that half lands", () => {
  it("throws, and the next run sends only the part that is missing", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    const row = reminderRow(w, one.id);
    w.bridge.unshown.add("priority");
    w.marfa.edit(row.id, { title: "Plan it", priority: "high" });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "Plan it",
      priority: 0,
    });
    expect(problem(w, "")).toContain("priority");
    w.bridge.unshown.clear();
    await ok(w);
    const changes = writes(w, /\/change$/);
    expect(changes).toHaveLength(2);
    expect((changes[1]?.body as { set: unknown }).set).toEqual({ priority: 1 });
    expect(w.bridge.reminders.get(one.id)?.priority).toBe(1);
    expect(reminderRow(w, one.id).properties).toMatchObject({
      title: "Plan it",
      priority: "high",
    });
  });
});

describe("a feature the bridge reports off", () => {
  it("refuses that change with the bridge's sentence under one condition, and the basics carry on", async () => {
    const one = w.bridge.reminder("Plan", w.inbox);
    await ok(w);
    w.bridge.capabilities["tags"] = false;
    const row = reminderRow(w, one.id);
    w.marfa.setTags(row.id, ["work"]);
    await ok(w);
    expect(problems(w)["apple-bridge-capability:tags"]).toContain(
      "stopped writing tags",
    );
    expect(problem(w, "tags-change-refused:")).toContain(
      "stopped writing tags",
    );
    w.marfa.edit(row.id, { title: "Still carried" });
    await ok(w);
    expect(w.bridge.reminders.get(one.id)).toMatchObject({
      title: "Still carried",
      tags: [],
    });
  });

  it("still makes a reminder with the part left out, and says so", async () => {
    await ok(w);
    w.bridge.capabilities["flag"] = false;
    const row = person(w, reminderType, { title: "Flagged" });
    w.marfa.setTags(row.id, ["favorite"]);
    await ok(w);
    const made = w.bridge.reminders.get(
      String(w.marfa.byId(row.id).properties["reminder_id"]),
    );
    expect(made).toMatchObject({ title: "Flagged", flagged: false });
    expect(problems(w)["apple-bridge-capability:flag"]).toContain("flag");
    expect(writes(w, /^\/v1\/reminders\/reminders$/)).toHaveLength(1);
  });
});

describe("the bridge failing", () => {
  for (const [what, fail] of [
    [
      "unavailable",
      (world: World) => {
        world.bridge.unavailable = "full_disk_access";
      },
    ],
    [
      "unreachable",
      async (world: World) => {
        await world.bridge.close();
      },
    ],
    [
      "not the bridge",
      (world: World) => {
        world.bridge.impostor = true;
      },
    ],
  ] as const) {
    it(`fails the run and archives nothing when it is ${what}`, async () => {
      const one = w.bridge.reminder("Kept", w.inbox);
      await ok(w);
      await fail(w);
      const code = await w.once();
      expect(code).not.toBe(0);
      expect(reminderRow(w, one.id).state).toBe("active");
      expect(listRow(w, w.inbox.id).state).toBe("active");
    });
  }

  it("leaves reads working and writes waiting under one condition while Reminders access is lost", async () => {
    const a = w.bridge.reminder("A", w.inbox);
    const b = w.bridge.reminder("B", w.inbox);
    await ok(w);
    w.bridge.access = false;
    w.marfa.edit(reminderRow(w, a.id).id, { title: "A2" });
    w.marfa.edit(reminderRow(w, b.id).id, { title: "B2" });
    w.bridge.edit(a.id, { notes: "read anyway" });
    await ok(w);
    expect(reminderRow(w, a.id).properties["description"]).toBe("read anyway");
    expect(w.bridge.reminders.get(a.id)?.title).toBe("A");
    const waiting = Object.keys(problems(w)).filter((key) =>
      key.includes("reminders_access"),
    );
    expect(waiting).toHaveLength(1);
    w.bridge.access = true;
    await ok(w);
    expect(w.bridge.reminders.get(a.id)?.title).toBe("A2");
    expect(w.bridge.reminders.get(b.id)?.title).toBe("B2");
  });

  it("reads nothing when the accounts change, until the owner confirms", async () => {
    const other = w.bridge.account("Work");
    const theirs = w.bridge.list("Work list", { account: other.id });
    const one = w.bridge.reminder("At work", theirs);
    w.bridge.reminder("Home", w.inbox);
    await ok(w);
    other.active = false;
    expect(await w.once()).toBe(4);
    expect(reminderRow(w, one.id).state).toBe("active");
    const value = /apple_reminders_confirm_accounts=(\S+) for one run/.exec(
      w.harness.lastRun().error ?? "",
    )?.[1];
    expect(value).toBeDefined();
    await ok(w, { apple_reminders_confirm_accounts: value });
    expect(reminderRow(w, one.id).state).toBe("archived");
    expect(listRow(w, theirs.id).state).toBe("archived");
  });
});
