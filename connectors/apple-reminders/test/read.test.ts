import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { portVariable } from "@withmarfa/apple-bridge/port";
import { BridgeRelay } from "../../../scripts/proof/apple-bridge-stub.js";
import { listType, reminderType, rowOf, world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

const targets = (from: string, type: string): string[] =>
  w.marfa.edges
    .filter((one) => one.from_id === from && one.edge_type === type)
    .map((one) => one.to_id);

describe("the first run", () => {
  it("reads every list and reminder, with their fields, tags, flag, list, parent and section", async () => {
    const errands = w.bridge.list("Errands", { sectionNames: ["This week"] });
    const parcel = w.bridge.reminder("Collect the parcel", errands, {
      notes: "Bring the card",
      due: { date: "2031-03-14", time: "09:30", timeZone: "Europe/London" },
      priority: 1,
      url: "https://example.com/parcel",
      tags: ["errand"],
      flagged: true,
      section: errands.sections[0]?.id ?? null,
    });
    const card = w.bridge.reminder("Find the card", errands, {
      parent: parcel.id,
      due: { date: "2031-03-13", time: null, timeZone: null },
      priority: 9,
    });
    w.bridge.reminder("Call", w.inbox, {
      due: { date: "2031-03-15", time: "18:00", timeZone: null },
      priority: 5,
      completed: true,
    });
    await ok();

    const list = rowOf(w, `list:${errands.id}`);
    expect(list.type).toBe(listType);
    expect(list.properties).toMatchObject({
      list_id: errands.id,
      title: "Errands",
      sections: ["This week"],
      shared: false,
      account_name: "iCloud",
    });
    expect(list.read_only_reason ?? null).toBeNull();
    expect(list.properties).not.toHaveProperty("editable");
    const row = rowOf(w, `reminder:${parcel.id}`);
    expect(row.type).toBe(reminderType);
    expect(row.properties).toMatchObject({
      reminder_id: parcel.id,
      title: "Collect the parcel",
      description: "Bring the card",
      status: "not_started",
      due_at: "2031-03-14T09:30:00.000Z",
      precision: "time",
      timezone: "Europe/London",
      priority: "high",
      url: "https://example.com/parcel",
      section: "This week",
      list_id: errands.id,
    });
    expect(row.read_only_reason ?? null).toBeNull();
    expect(row.properties).not.toHaveProperty("editable");
    expect(row.properties).not.toHaveProperty("due_timezone");
    expect([...(w.marfa.tags.get(row.id) ?? [])].sort()).toEqual([
      "errand",
      "favorite",
    ]);
    expect(targets(row.id, "in-collection")).toEqual([list.id]);
    const sub = rowOf(w, `reminder:${card.id}`);
    expect(sub.properties).toMatchObject({
      due_at: "2031-03-13",
      precision: "day",
      priority: "low",
    });
    expect(sub.properties["timezone"]).toBeUndefined();
    // The subtask's edge is the shipped `parent-of`, drawn from the parent.
    expect(targets(row.id, "parent-of")).toEqual([sub.id]);
  });
});

it("reads only from the bridge's own port, whatever port a stored setting names", async () => {
  w.bridge.reminder("Call", w.inbox);
  const relay = await new BridgeRelay(w.bridge.port).start();
  try {
    await ok({ apple_bridge_port: relay.port });
    expect(relay.answers).toEqual([]);
    // The relay would have been taken for the bridge.
    process.env[portVariable] = String(relay.port);
    await ok();
    expect(relay.answers).not.toEqual([]);
  } finally {
    await relay.close();
  }
});
