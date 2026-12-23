import { afterEach, beforeEach, expect, it } from "vitest";
import {
  Harness,
  linkedType,
  testType,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set("test.other", { ...linkedType, id: "test.other" });
});
afterEach(async () => {
  await harness.close();
});

const one = {
  source_id: "a:1",
  properties: { title: "One", vendor_id: "v1" },
};
const two = {
  source_id: "a:2",
  properties: { title: "Two", vendor_id: "v2" },
};

const theirs = () =>
  harness.server.insert(undefined, { title: "Theirs" }, testType.id, "person")
    .id;

function creating(): Vendor {
  return { ...vendor([one]), vendorIdFor: ({ item }) => `made-${item.id}` };
}

it.each([
  ["changed type", () => undefined],
  [
    "changed type and was purged",
    (id: string) => {
      harness.server.purgeById(id);
    },
  ],
])("lets a new item go that %s before the run", async (_, then) => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const cursor = harness.kept()["cursor"];
  const id = theirs();
  harness.server.retype(id, "test.other");
  then(id);
  held.entries = [one, two];

  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  expect(harness.server.row("a:2").state).toBe("active");
  expect(held.changes).toEqual([]);
  expect(harness.agreement(id)).toBeUndefined();
  expect(harness.kept()["cursor"]).not.toBe(cursor);
});

it("offers it as new once it is back on the type", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  harness.server.retype(id, "test.other");
  expect(await harness.twoWay(held)).toBe(0);

  harness.server.retype(id, testType.id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.changes.map(({ kind, item }) => [kind, item.id])).toEqual([
    ["created", id],
  ]);
});

it.each([true, false])(
  "keeps saying that a create got no answer where its item has left the type, journaled %s",
  async (journaled) => {
    const held = { ...creating(), journaled };
    expect(await harness.twoWay(held)).toBe(0);
    const id = theirs();
    held.unreachable = new Set([id]);
    expect(await harness.twoWay(held)).toBe(0);
    held.unreachable = undefined;
    harness.server.retype(id, "test.other");

    for (let run = 0; run < 2; run += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      expect(Object.keys(harness.problems())).toEqual([
        `${journaled ? "outbound-pending" : "unanswered-create"}:${id}`,
      ]);
    }
    expect(held.changes).toHaveLength(1);

    harness.server.retype(id, testType.id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(id).properties["vendor_id"]).toBe(`made-${id}`);
    expect(harness.problems()).toEqual({});
  },
);

it("says nothing more of an unanswered create once its item is purged", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  held.unreachable = new Set([id]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()).not.toEqual({});
  harness.server.purgeById(id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()).toEqual({});
});

it("names the item whose agreement stops the run", async () => {
  const held = vendor([one]);
  held.read = async (context) => {
    await context.upsert(testType.id, held.entries);
    harness.server.retype(harness.server.row("a:1").id, "test.other");
  };
  expect(await harness.once(held)).toBe(1);
  expect(harness.lastRun().error).toContain(harness.server.row("a:1").id);
});
