import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";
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
      extra: { type: "string" },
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

type Fields = Record<string, { from: string }>;

function carry(
  type: string,
  fields?: Fields,
  more: Record<string, unknown> = {},
): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: type,
    ...(fields !== undefined && { fields }),
    ...more,
  };
  harness.server.saveMapping();
}

function askRewrite(): void {
  const { mapping } = harness.server;
  mapping.rewrites = [
    {
      number: mapping.version,
      version: mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
}

function rewriteOnto(...args: Parameters<typeof carry>): void {
  carry(...args);
  askRewrite();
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

const left = (field: string): string | undefined =>
  harness.problems()[`rewrite-left:${own}:${field}`];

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

const ownFields = {
  title: { from: "title" },
  vendor_id: { from: "vendor_id" },
};
const onTask = { title: { from: "title" } };
// How the rows of the kind's own type come to move.
const moves: [string, (fields: Fields) => Promise<void>][] = [
  [
    "at once",
    async (fields) => {
      rewriteOnto(task, fields);
      await ran();
    },
  ],
  [
    "a run later",
    async (fields) => {
      carry(task, fields);
      await ran();
      expect(row().type).toBe(own);
      askRewrite();
      await ran();
    },
  ],
  [
    "on the next try",
    async (fields) => {
      rewriteOnto(task, fields);
      harness.server.refuseNext(
        `PATCH /items/${row().id}`,
        409,
        "version_conflict",
      );
      await ran();
      expect(row().type).toBe(own);
      await ran();
    },
  ],
];

describe.each(moves)("a row that leaves the kind's own type %s", (_, moved) => {
  it("keeps what the owner filled in where the mapping left a field out", async () => {
    carry(own, ownFields);
    await ran();
    harness.server.edit(row().id, { note: "the owner's" });
    await moved(onTask);
    expect(row()).toMatchObject({
      type: task,
      properties: { note: "the owner's" },
    });
    expect(harness.problems()).toEqual({});
    await movedOnto(bare);
    expect(left("note")).toContain(`what was in note on ${row().id}`);
  });

  it("loses what the connector left there before, and names nothing", async () => {
    await ran();
    carry(own, ownFields);
    await ran();
    expect(row().properties["note"]).toBe("first");
    await moved(onTask);
    expect(row().properties).toEqual({ title: "One", vendor_id: "v1" });
    expect(harness.problems()).toEqual({});
  });

  it("fills a field the mapping kept under another name, and sends nothing", async () => {
    carry(own, { ...ownFields, extra: { from: "note" } });
    await ran();
    expect(row().properties).not.toHaveProperty("note");
    await moved({ ...onTask, assignee: { from: "note" } });
    expect(row().properties).toEqual({
      title: "One",
      assignee: "first",
      vendor_id: "v1",
    });
    await ran();
    expect(held.changes).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});

it("names no text the connector left on a former type, and what the owner wrote over it", async () => {
  held.entries = [
    one,
    { ...two, properties: { ...two.properties, note: "x" } },
  ];
  await ran();
  await movedOnto(task);
  carry(task, onTask);
  await ran();
  expect(row().properties["note"]).toBe("first");
  harness.server.edit(row("a:2").id, { note: "the owner's" });
  await movedOnto(bare);
  expect(left("note")).toContain(`what was in note on ${row("a:2").id}`);
});

it("names no text of the vendor's that a run cut off as it wrote it left there", async () => {
  await ran();
  held.entries = [
    { ...one, properties: { ...one.properties, note: "second" } },
  ];
  harness.server.refuseWhere(
    "POST /connectors/connector-1/agreements",
    () => row().properties["note"] === "second",
    503,
    "unavailable",
  );
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
  expect(row().properties["note"]).toBe("second");
  await movedOnto(bare);
  expect(left("note")).toBeUndefined();
});

it("gives a field of the owner's the mapping's value where the new mapping fills it, and names the owner's", async () => {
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
  expect(left("assignee")).toContain("earlier versions");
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
  expect(left("assignee")).toContain(`what was in assignee on ${id}`);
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
    {
      errors: [
        { path: "/properties/labels/0", message: "is not one of the words" },
      ],
    },
  );
  await movedOnto(bug);
  expect(row().properties).toMatchObject({ assignee: "Sam" });
  expect(row().properties).not.toHaveProperty("labels");
  expect(left("labels")).toBeDefined();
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
  expect(left("labels")).toBeDefined();
});

it("keeps what the owner filled in when a row moves back to the kind's own type, and brings back what the former type could not hold", async () => {
  await ran();
  harness.server.edit(row().id, { labels: ["mine"] });
  await movedOnto(bare);
  expect(left("labels")).toBeDefined();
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
  expect(left("assignee")).toBeDefined();
});

describe("an edit made to a row that a rewrite has moved", () => {
  const status = {
    type: "status" as const,
    status_values: ["open", "done"].map((value) => ({ value, group: value })),
  };
  const edits: [string, Record<string, unknown>, Partial<Change>][] = [
    ["text", { note: "mine" }, { changed: new Set(["note"]) }],
    ["the status", { status: "done" }, { changed: new Set(["status"]) }],
    [
      "the tags",
      { labels: ["a", "mine"] },
      { tags: { added: ["mine"], removed: [] } },
    ],
    [
      "a field, now empty,",
      { note: undefined },
      { changed: new Set(["note"]) },
    ],
  ];
  beforeEach(async () => {
    const fields = { ...linkedType.fields, status };
    harness.server.types.set(own, {
      ...linkedType,
      fields: { ...fields, labels: { type: "array", items_type: "string" } },
    });
    held.kindType = { ...linkedType, fields } as never;
    held.kindFields = [...testFields, "status"];
    held.tagKind = { tags: true };
    held.entries = ["a:1", "a:2"].map((source_id) => ({
      source_id,
      tags: ["a"],
      properties: {
        title: "One",
        note: "first",
        status: "open",
        vendor_id: source_id,
      },
    }));
    carry(own, undefined, { tags: { field: "labels" } });
    await ran();
    await movedOnto(bare);
    rewriteOnto(own, undefined, { tags: { field: "labels" } });
  });

  const isSent = async (
    edit: Record<string, unknown>,
    change: Partial<Change>,
  ): Promise<void> => {
    held.changes.length = 0;
    await ran();
    expect(held.changes).toMatchObject([change]);
    for (const [field, value] of Object.entries(edit))
      expect(row().properties[field] ?? undefined).toEqual(value);
    expect(harness.problems()).toEqual({});
  };

  it.each(edits)(
    "is sent where the rewrite stopped before the edit of %s",
    async (_what, edit, change) => {
      harness.server.refuseNext(
        `PATCH /items/${row("a:2").id}`,
        500,
        "internal",
      );
      expect(await harness.twoWay(held)).toBe(1);
      expect([row("a:1").type, row("a:2").type]).toEqual([own, bare]);
      harness.server.edit(row().id, edit);
      await isSent(edit, change);
    },
  );

  it("is sent where the rewrite was still moving others", async () => {
    const edit = { note: "mine" };
    harness.server.refuseWhere(
      `PATCH /items/${row("a:2").id}`,
      () => {
        harness.server.stopRefusing();
        harness.server.edit(row().id, edit);
        return false;
      },
      409,
      "version_conflict",
    );
    await isSent(edit, { changed: new Set(["note"]) });
  });
});

it("names what it left out on many rows in one condition a field", async () => {
  held.entries = Array.from({ length: 5 }, (_, at) => ({
    source_id: `a:${String(at)}`,
    properties: { title: "One", vendor_id: `v${String(at)}` },
  }));
  await ran();
  await movedOnto(task);
  for (const { source_id } of held.entries)
    harness.server.edit(row(source_id).id, { assignee: "Sam", note: "mine" });
  await movedOnto(bare);
  expect(Object.keys(harness.problems()).sort()).toEqual([
    `rewrite-left:${own}:assignee`,
    `rewrite-left:${own}:note`,
  ]);
  expect(left("assignee")).toContain("on 5 rows (");
  expect(left("assignee")).toContain("and 2 more)");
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

it("names every row that lost a field where a rewrite stops after moving many, and until a run ends well", async () => {
  held.entries = Array.from({ length: 250 }, (_, at) => ({
    source_id: `a:${String(at)}`,
    properties: { title: "One", vendor_id: `v${String(at)}` },
  }));
  await ran();
  await movedOnto(task);
  const ids = held.entries.map(({ source_id }) => row(source_id).id);
  for (const id of ids) harness.server.edit(id, { assignee: "Sam" });
  held.entries = [];
  rewriteOnto(bare);
  harness.server.refuseNext(`PATCH /items/${ids[220] ?? ""}`, 500, "internal");
  expect(await harness.twoWay(held)).toBe(1);
  held.fail = new Error("the vendor is away");
  expect(await harness.twoWay(held)).toBe(1);
  held.fail = undefined;
  await ran();
  expect(left("assignee")).toContain("on 250 rows (");
  const said = harness.lines.filter((line) => line.includes("left out"));
  for (const id of ids)
    expect(said.some((line) => line.includes(`assignee on ${id}`))).toBe(true);
  await ran();
  expect(harness.problems()).toEqual({});
});

it.each([own, task])(
  "names what the rows that moved lost where the owner maps the kind back to %s after a rewrite stopped",
  async (former) => {
    held.entries = [one, two];
    await ran();
    if (former !== own) await movedOnto(former);
    for (const of of ["a:1", "a:2"])
      harness.server.edit(row(of).id, { labels: ["mine"] });
    rewriteOnto(bare);
    harness.server.refuseNext(`PATCH /items/${row("a:2").id}`, 500, "internal");
    expect(await harness.twoWay(held)).toBe(1);
    expect([row("a:1").type, row("a:2").type]).toEqual([bare, former]);
    carry(former);
    await ran();
    expect(left("labels")).toContain(`what was in labels on ${row().id}`);
    expect(row("a:2").properties["labels"]).toEqual(["mine"]);
  },
);

it.each([
  ["names a tag the person added", ["a", "mine"], true],
  ["says nothing of the vendor's own tags", ["a"], false],
])(
  "%s where the new type has no field for the tags",
  async (_, labels, named) => {
    held.tagKind = { tags: true };
    held.entries = [{ ...one, tags: ["a"] }];
    carry(own, undefined, { tags: { field: "labels" } });
    await ran();
    harness.server.edit(row().id, { labels });
    await movedOnto(bare);
    expect(row().properties).not.toHaveProperty("labels");
    expect(left("labels") !== undefined).toBe(named);
  },
);

it("goes on past an item that Marfa refuses to move from one mapped type to another, and names it", async () => {
  const status = {
    type: "status" as const,
    status_values: [
      { value: "open", group: "not_started" },
      { value: "done", group: "completed" },
    ],
  };
  const kindType = {
    ...linkedType,
    fields: { ...linkedType.fields, status: status as never },
  };
  harness.server.types.set(own, { ...kindType });
  const [loose, strict] = ["my.loose", "my.strict"] as const;
  for (const id of [loose, strict])
    harness.server.installType({
      id,
      fields: { title: { type: "string" }, note: { type: "string" }, status },
    });
  const open = (entry: Entry): Entry => ({
    ...entry,
    properties: { ...entry.properties, status: "open" },
  });
  held = {
    ...vendor([open(one), open(two)]),
    kindType,
    kindFields: [...testFields, "status"],
  };
  await movedOnto(loose);
  const { id } = row();
  harness.server.refuseWhere(
    `PATCH /items/${id}`,
    ({ body }) => (body as { retype?: boolean }).retype === true,
    400,
    "invalid_properties",
  );
  held.entries.push({
    source_id: "a:3",
    properties: { title: "Three", vendor_id: "v3", status: "open" },
  });
  rewriteOnto(strict);
  for (let runs = 0; runs < 2; runs += 1) {
    await ran();
    expect(row().type).toBe(loose);
    for (const other of ["a:2", "a:3"]) expect(row(other).type).toBe(strict);
    expect(Object.values(harness.problems()).join("\n")).toContain(
      `${id} was not moved: 400 invalid_properties`,
    );
  }
  harness.server.stopRefusing();
  await ran();
  expect(row().type).toBe(strict);
  expect(row().properties["status"]).toBe("open");
  expect(harness.problems()).toEqual({});
});
