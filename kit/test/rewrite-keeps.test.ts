import { afterEach, beforeEach, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";
import type { Row } from "./scripted-server.js";

const own = linkedType.id;
const task = "common.ticket.task";
const bug = "common.ticket.bug";
const bare = "my.title";

const one: Entry = {
  source_id: "a:1",
  properties: { title: "One", note: "first", vendor_id: "v1" },
};
const two: Entry = {
  source_id: "a:2",
  properties: { title: "Two", vendor_id: "v2" },
};

let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(own, {
    ...linkedType,
    fields: {
      ...linkedType.fields,
      labels: { type: "array", items_type: "string" },
    },
  });
  const ticket = {
    title: { type: "string" },
    note: { type: "string" },
    assignee: { type: "string" },
    labels: { type: "array", items_type: "string" },
  };
  for (const id of [task, bug])
    harness.server.installType({ id, fields: { ...ticket } });
  harness.server.installType({
    id: bare,
    fields: { title: { type: "string" } },
  });
  held = vendor([one]);
});
afterEach(async () => {
  await harness.close();
});

const row = (of = "a:1"): Row => harness.server.row(of);

function rewriteOnto(
  type: string,
  fields?: Record<string, { from: string } | { fixed: unknown }>,
): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: type,
    ...(fields !== undefined && { fields }),
  };
  harness.server.saveMapping();
  mapping.rewrites = [
    {
      number: mapping.version,
      version: mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
}

async function ran(): Promise<void> {
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
}

async function movedOnto(
  ...args: Parameters<typeof rewriteOnto>
): Promise<void> {
  rewriteOnto(...args);
  await ran();
  expect(row().type).toBe(args[0]);
}

const left = (of = "a:1"): string | undefined =>
  harness.problems()[`rewrite-left:${row(of).id}`];

it("keeps the owner's field when a rewrite moves the row to a type that holds it, and clears what the connector wrote", async () => {
  await ran();
  await movedOnto(task);
  harness.server.edit(row().id, { assignee: "Sam" });
  await movedOnto(bug, { title: { from: "title" } });
  expect(row().properties).toEqual({
    title: "One",
    assignee: "Sam",
    vendor_id: "v1",
  });
  expect(harness.problems()).toEqual({});
});

it("keeps what the owner filled in on the kind's own type in a field its mapping left out", async () => {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: own,
    fields: { title: { from: "title" }, vendor_id: { from: "vendor_id" } },
  };
  harness.server.saveMapping();
  await ran();
  harness.server.edit(row().id, { note: "the owner's" });
  await movedOnto(task, { title: { from: "title" } });
  expect(row().properties["note"]).toBe("the owner's");
  await movedOnto(bare);
  expect(left()).toContain("left out note");
});

it("gives a field of the owner's the mapping's value where the new mapping fills it", async () => {
  await ran();
  await movedOnto(task);
  harness.server.edit(row().id, { assignee: "Sam", labels: ["mine"] });
  await movedOnto(bug, {
    title: { from: "title" },
    assignee: { from: "note" },
  });
  expect(row().properties).toMatchObject({
    assignee: "first",
    labels: ["mine"],
  });
  held.entries = [{ ...one, properties: { title: "One", vendor_id: "v1" } }];
  await movedOnto(task, {
    title: { from: "title" },
    assignee: { from: "note" },
  });
  expect(row().properties).not.toHaveProperty("assignee");
});

it("leaves out and names a field of the owner's that the new type lacks", async () => {
  await ran();
  await movedOnto(task);
  const { id } = row();
  harness.server.edit(id, { assignee: "Sam" });
  await movedOnto(bare);
  expect(row().properties).toEqual({ title: "One", vendor_id: "v1" });
  expect(left()).toContain(`left out assignee as it moved ${id}`);
  expect(left()).toContain("earlier versions");
  await ran();
  expect(harness.problems()).toEqual({});
});

it("leaves out and names only the field of the owner's that the new type refuses", async () => {
  await ran();
  await movedOnto(task);
  const { id } = row();
  harness.server.edit(id, { assignee: "Sam", labels: ["mine"] });
  harness.server.refuseNext(
    `PATCH /items/${id}`,
    400,
    "invalid_properties",
    "labels.0 is not one of the words",
    undefined,
    { errors: [{ field: "labels.0", message: "is not one of the words" }] },
  );
  await movedOnto(bug);
  expect(row().properties).toMatchObject({ assignee: "Sam" });
  expect(row().properties).not.toHaveProperty("labels");
  expect(left()).toContain("left out labels");
});

it("keeps between two other types a field the kind has retired, and never its old value", async () => {
  held.tagKind = { retired: ["labels"] };
  await ran();
  harness.server.edit(row().id, { labels: ["old"] });
  await movedOnto(task);
  expect(row().properties).not.toHaveProperty("labels");
  harness.server.edit(row().id, { labels: ["mine"] });
  await movedOnto(bug);
  expect(row().properties["labels"]).toEqual(["mine"]);
  expect(harness.problems()).toEqual({});
  await movedOnto(own);
  expect(row().properties).not.toHaveProperty("labels");
  expect(left()).toContain("left out labels");
});

it("keeps what the owner filled in when a row moves back to the kind's own type, and brings back what the former type could not hold", async () => {
  await ran();
  harness.server.edit(row().id, { labels: ["mine"] });
  await movedOnto(bare);
  expect(left()).toContain("labels");
  await movedOnto(own);
  expect(row().properties["labels"]).toEqual(["mine"]);
  await movedOnto(task);
  harness.server.edit(row().id, { labels: ["later"] });
  await movedOnto(own);
  expect(row().properties["labels"]).toEqual(["later"]);
  harness.server.edit(row().id, { labels: undefined });
  await movedOnto(task);
  await movedOnto(own);
  expect(row().properties["labels"] ?? null).toBeNull();
});

it("keeps the owner's fields, and names what it left out, where a rewrite is cut short and run again", async () => {
  held.entries = [one, two];
  await ran();
  await movedOnto(task);
  for (const of of ["a:1", "a:2"])
    harness.server.edit(row(of).id, { assignee: "Sam" });
  rewriteOnto(bare);
  harness.server.refuseNext(`PATCH /items/${row("a:2").id}`, 500, "internal");
  expect(await harness.twoWay(held)).toBe(1);
  expect([row("a:1").type, row("a:2").type]).toEqual([bare, task]);
  await ran();
  expect(row("a:2").type).toBe(bare);
  for (const of of ["a:1", "a:2"]) expect(left(of)).toContain("assignee");
});

it("moves a row with an edit the owner made during the rewrite on the next run", async () => {
  await ran();
  await movedOnto(task);
  harness.server.edit(row().id, { assignee: "Sam" });
  rewriteOnto(bug);
  const { id } = row();
  harness.server.refuseWhere(
    `PATCH /items/${id}`,
    () => {
      harness.server.stopRefusing();
      harness.server.edit(id, { assignee: "Alex", title: "Mine" });
      return false;
    },
    409,
    "version_conflict",
  );
  await ran();
  expect(row()).toMatchObject({ type: task, properties: { assignee: "Alex" } });
  held.changes.length = 0;
  await ran();
  expect(row()).toMatchObject({
    type: bug,
    properties: { assignee: "Alex", title: "Mine" },
  });
  expect(held.changes.map(({ changed }) => [...changed])).toEqual([["title"]]);
});
