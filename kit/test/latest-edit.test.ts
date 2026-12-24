import { afterEach, beforeEach, expect, it } from "vitest";
import { Harness, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const one = {
  source_id: "a:1",
  properties: { title: "One", vendor_id: "v1" },
};

const between = (first: string) => ({
  ...one,
  properties: { ...one.properties, title: "By the vendor" },
  changed_at: new Date(Date.parse(first) + 5_000).toISOString(),
});

it("keeps the edit made in Marfa after the vendor's change", async () => {
  const held = vendor([one]);
  await harness.twoWay(held);
  const { id } = harness.server.row("a:1");
  const first = harness.server.edit(id, { title: "Draft" }).updated_at;
  harness.server.advance(10_000);
  harness.server.edit(id, { title: "Newest" });
  held.entries = [between(first)];
  await harness.twoWay(held);
  expect(harness.server.byId(id).properties["title"]).toBe("Newest");
  expect(held.changes.at(-1)?.item.properties["title"]).toBe("Newest");
});

it("gives a field to the vendor's later change though another field was edited after it", async () => {
  const held = vendor([one]);
  await harness.twoWay(held);
  const { id } = harness.server.row("a:1");
  const first = harness.server.edit(id, { title: "Draft" }).updated_at;
  harness.server.advance(10_000);
  harness.server.edit(id, { note: "Mine" });
  held.entries = [between(first)];
  await harness.twoWay(held);
  expect(harness.server.byId(id).properties).toMatchObject({
    title: "By the vendor",
    note: "Mine",
  });
  expect([...(held.changes.at(-1)?.changed ?? [])]).toEqual(["note"]);
});

it.each([
  ["", false, { title: "Newest" }, "Newest"],
  [" and the log lost its frame", true, { title: "Newest" }, "Newest"],
  [", an edit to another field", false, { note: "Mine" }, "By the vendor"],
  [
    " and the log lost it, an edit to another field",
    true,
    { note: "Mine" },
    "By the vendor",
  ],
])(
  "decides by the latest edit where the first could not be sent%s",
  async (_, lost, edit, title) => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    const first = harness.server.edit(id, { title: "Draft" }).updated_at;
    held.unreachable = new Set([id]);
    await harness.twoWay(held);
    held.unreachable = undefined;
    harness.server.advance(10_000);
    harness.server.edit(id, edit);
    harness.server.tooOld = lost;
    held.entries = [between(first)];
    await harness.twoWay(held);
    expect(harness.server.byId(id).properties["title"]).toBe(title);
  },
);

it("keeps an edit made between the read of the log and the vendor's", async () => {
  const held = vendor([one]);
  await harness.twoWay(held);
  const { id } = harness.server.row("a:1");
  const first = harness.server.edit(id, { title: "Draft" }).updated_at;
  held.twoWayRead = async (context) => {
    harness.server.advance(10_000);
    harness.server.edit(id, { title: "Newest" });
    await context.upsert("test.entry", [between(first)]);
  };
  await harness.twoWay(held);
  expect(harness.server.byId(id).properties["title"]).toBe("Newest");
  expect(held.changes.at(-1)?.item.properties["title"]).toBe("Newest");
});

it("counts a restore from its own time where the row was archived first", async () => {
  const held = vendor([one]);
  await harness.twoWay(held);
  const { id } = harness.server.row("a:1");
  harness.server.trash(id);
  await harness.twoWay(held);
  harness.server.restore(id);
  const first = harness.server.transition(id, "archived").updated_at;
  harness.server.advance(10_000);
  harness.server.transition(id, "active");
  held.entries = [between(first)];
  await harness.twoWay(held);
  expect(held.changes.map(({ kind }) => kind)).toEqual(["trashed", "restored"]);
});

it.each([
  ["after", 5_000, {}, ["trashed"]],
  [
    "after, and another field was edited later",
    5_000,
    { note: "Mine" },
    ["trashed", "updated"],
  ],
  ["before", -5_000, {}, ["trashed", "restored"]],
])(
  "counts a restore from its own time where the trash got no answer and the vendor changed %s it",
  async (_, after, edit, kinds) => {
    const held = vendor([one]);
    held.journaled = true;
    await harness.twoWay(held);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    held.unreachable = new Set([id]);
    held.twoWayRead = () => Promise.resolve();
    await harness.twoWay(held);
    expect(harness.kept()["outbound"]).toHaveLength(1);
    held.journaled = false;
    held.unreachable = undefined;
    held.twoWayRead = (context) => context.upsert("test.entry", held.entries);
    harness.server.advance(10_000);
    const restored = harness.server.restore(id).updated_at;
    if ("note" in edit) {
      harness.server.advance(10_000);
      harness.server.edit(id, edit);
    }
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: "By the vendor" },
        changed_at: new Date(Date.parse(restored) + after).toISOString(),
      },
    ];
    await harness.twoWay(held);
    expect(held.changes.map(({ kind }) => kind)).toEqual(kinds);
    expect(harness.server.byId(id).properties["title"]).toBe("By the vendor");
    expect(harness.agreement(id)?.["state"]).toBe("active");
  },
);
