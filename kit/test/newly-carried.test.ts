import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Row } from "./scripted-server.js";

const words = (...values: string[]) => ({
  type: "status" as const,
  status_values: values.map((value) => ({ value, group: value })),
});
const kindType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: words("not_started", "completed") as never,
  },
};
const own = linkedType.id;
const target = "my.entry";
const bare = "my.title";
const day = 86_400_000;

type Fields = Record<
  string,
  { from: string } | { fixed: unknown } | { template: string }
>;

let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(own, { ...linkedType });
  harness.server.installType({
    id: target,
    fields: {
      title: { type: "string" },
      summary: { type: "string" },
      remark: { type: "string" },
      state: words("not_started", "completed"),
      labels: { type: "array", items_type: "string" },
    },
  });
  harness.server.installType({
    id: bare,
    fields: { title: { type: "string" } },
  });
  held = {
    ...vendor([entry({ note: "first" })]),
    conflictedCopy: "keep",
  } as Vendor;
});
afterEach(async () => {
  await harness.close();
});

function entry(properties: Record<string, unknown>, tags?: string[]): Entry {
  return {
    source_id: "a:1",
    properties: { title: "One", vendor_id: "v1", ...properties },
    changed_at: harness.clock.now().toISOString(),
    ...(tags !== undefined && { tags }),
  };
}

const row = (): Row => harness.server.row("a:1");
const from = (...names: string[]): Fields =>
  Object.fromEntries(names.map((name) => [name, { from: name }]));
const sent = (): string[][] => held.changes.map(({ changed }) => [...changed]);

function carry(
  fields: Fields | undefined,
  type = target,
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

function rewriteOnto(type: string, fields?: Fields): void {
  carry(fields, type);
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

async function ran(entries: Entry[] = []): Promise<void> {
  held.entries = entries;
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  harness.server.advance(day);
  harness.clock.advance(day);
}

// How each mapping stops carrying the note and starts again.
const ways: [string, () => void, () => void, () => void, string][] = [
  [
    "left out and put back",
    () => {
      carry(from("title", "vendor_id", "note"), own);
    },
    () => {
      carry(from("title", "vendor_id"), own);
    },
    () => {
      carry(from("title", "vendor_id", "note"), own);
    },
    "note",
  ],
  [
    "left behind by a rewrite and brought back by another",
    () => undefined,
    () => {
      rewriteOnto(bare);
    },
    () => {
      rewriteOnto(own);
    },
    "note",
  ],
  [
    "carried in another field of the same type",
    () => {
      carry({ ...from("title"), summary: { from: "note" } });
    },
    () => undefined,
    () => {
      carry({ ...from("title"), remark: { from: "note" } });
    },
    "remark",
  ],
];

describe.each(ways)("a field %s", (_name, before, without, again, place) => {
  beforeEach(async () => {
    before();
    await ran(held.entries);
    without();
    // Sent while the field is not carried, so nothing stays agreed of it.
    await ran([entry({ note: "first" })]);
    held.entries = [];
  });

  const settledQuietly = (): void => {
    expect(sent()).toEqual([]);
    expect(harness.problems()).toEqual({});
    expect(harness.server.rows).toHaveLength(1);
  };

  it.each([
    ["changed", "by the vendor"],
    ["emptied", undefined],
  ])("takes the value the vendor %s", async (_how, note) => {
    const now = entry({ ...(note !== undefined && { note }) });
    again();
    await ran([now]);
    settledQuietly();
    expect(row().properties[place]).toBe(note);
    await ran();
    settledQuietly();
  });

  it("sends nothing until the vendor sends the row, and only what a person then changes", async () => {
    again();
    await ran();
    settledQuietly();
    harness.server.edit(row().id, { title: "Two" });
    await ran();
    expect(sent()).toEqual([["title"]]);
    harness.server.edit(row().id, { [place]: "by a person" });
    await ran();
    expect(sent()).toEqual([["note"]]);
    expect(held.changes[0]?.item.properties["note"]).toBe("by a person");
    await ran([entry({ title: "Two", note: "by the vendor" })]);
    expect(row().properties[place]).toBe("by the vendor");
  });

  it("is still new after a run stopped before it was settled, and settled once after one that stopped later", async () => {
    again();
    const agreements = "POST /connectors/connector-1/agreements";
    harness.server.refuseNext(agreements, 400, "validation_error");
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(1);
    held.fail = new Error("stopped");
    expect(await harness.twoWay(held)).toBe(1);
    held.fail = undefined;
    expect(sent()).toEqual([]);
    harness.server.edit(row().id, { [place]: "by a person" });
    await ran();
    expect(sent()).toEqual([["note"]]);
  });
});

it("sends an edit of a field every mapping carried after each rewrite", async () => {
  await ran(held.entries);
  for (const [type, title] of [
    [bare, "Two"],
    [own, "Three"],
  ] as const) {
    harness.server.edit(row().id, { title });
    rewriteOnto(type);
    await ran();
    expect(row()).toMatchObject({ type, properties: { title } });
    expect(sent()).toEqual([["title"]]);
  }
});

describe("an edit not sent before the mapping moved its field", () => {
  beforeEach(async () => {
    carry({ ...from("title"), summary: { from: "note" } });
    await ran(held.entries);
    harness.server.edit(row().id, { summary: "by a person" });
  });
  const move = (): void => {
    carry({ ...from("title"), remark: { from: "note" } });
  };

  it("goes with the field and is sent", async () => {
    move();
    await ran();
    expect(row().properties["remark"]).toBe("by a person");
    expect(sent()).toEqual([["note"]]);
    await ran();
    expect(sent()).toEqual([]);
  });

  it("goes with the field where the vendor set a value while it waited", async () => {
    held.unreachable = new Set([row().id]);
    await ran([
      { ...entry({ note: "by the vendor" }), changed_at: "2026-01-01" },
    ]);
    held.unreachable = undefined;
    move();
    await ran();
    expect(row().properties["remark"]).toBe("by a person");
    expect(sent()).toEqual([["note"]]);
  });

  it("stays where it is and is named where the new field holds a value", async () => {
    harness.server.edit(row().id, { remark: "the owner's" });
    move();
    await ran();
    expect(sent()).toEqual([]);
    expect(row().properties).toMatchObject({
      summary: "by a person",
      remark: "the owner's",
    });
    expect(harness.problems()[`edit-left:${row().id}`]).toContain(
      "still in summary",
    );
  });
});

describe("a field the mapping fills itself", () => {
  it.each([
    ["fixed", { fixed: "always" }, "always"],
    ["filled from a template", { template: "{{ title }}!" }, "One!"],
  ])(
    "is written and not put back where the mapping has since %s it",
    async (_how, source, value) => {
      carry(from("title", "vendor_id"), own);
      await ran(held.entries);
      harness.server.edit(row().id, { note: "the owner's" });
      carry({ ...from("title", "vendor_id"), note: source }, own);
      await ran([entry({ note: "first" })]);
      expect(row().properties["note"]).toBe(value);
      expect(sent()).toEqual([]);
      expect(harness.problems()).toEqual({});
      // The witness: an edit from now on is put back.
      harness.server.edit(row().id, { note: "typed" });
      await ran([entry({ note: "first" })]);
      expect(Object.keys(harness.problems())).toEqual([`put-back:${row().id}`]);
    },
  );
});

it("takes the vendor's status word where the mapping carries the status again", async () => {
  harness.server.types.set(own, { ...kindType });
  Object.assign(held, { kindType, kindFields: [...testFields, "status"] });
  const status = { state: { from: "status" } };
  carry({ ...from("title"), ...status });
  await ran([entry({ status: "not_started" })]);
  carry(from("title"));
  await ran([entry({ status: "completed" })]);
  harness.server.edit(row().id, { state: "not_started", title: "Two" });
  await ran();
  carry({ ...from("title"), ...status });
  await ran([entry({ title: "Two", status: "completed" })]);
  expect(row().properties["state"]).toBe("completed");
  expect(sent()).toEqual([]);
  expect(harness.problems()).toEqual({});
  harness.server.edit(row().id, { state: "not_started" });
  await ran();
  expect(sent()).toEqual([["status"]]);
});

it("takes the vendor's tags where the mapping keeps them in a field again, and sends a tag added since", async () => {
  held.tagKind = { tags: true };
  const inField = { tags: { field: "labels" } };
  carry(from("title"), target, inField);
  await ran([entry({}, ["a", "b"])]);
  expect(row().properties["labels"]).toEqual(["a", "b"]);
  carry(from("title"), target, { tags: "none" });
  await ran([entry({}, ["b"])]);
  carry(from("title"), target, inField);
  await ran();
  await ran([entry({}, ["b", "c"])]);
  expect(row().properties["labels"]).toEqual(["b", "c"]);
  expect(held.changes).toEqual([]);
  harness.server.edit(row().id, { labels: ["b", "c", "mine"] });
  await ran();
  expect(held.changes.map(({ tags }) => tags)).toEqual([
    { added: ["mine"], removed: [] },
  ]);
});

it("puts nothing back on a kind that carries no change where a field is carried again", async () => {
  held.carries = [];
  carry(from("title", "vendor_id"), own);
  await ran(held.entries);
  harness.server.edit(row().id, { note: "the owner's" });
  carry(from("title", "vendor_id", "note"), own);
  await ran([entry({ note: "first" })]);
  expect(row().properties["note"]).toBe("first");
  expect(harness.problems()).toEqual({});
});

it("sends nothing old where a rewrite asked for later moves rows an earlier mapping left, though it stops halfway", async () => {
  await ran(held.entries);
  rewriteOnto(bare);
  await ran([entry({ note: "first" })]);
  carry(undefined, own);
  await ran();
  expect(row().type).toBe(bare);
  const { mapping } = harness.server;
  mapping.rewrites = [
    {
      number: 9,
      version: mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
  held.entries = [];
  harness.server.refuseNext(
    "POST /connectors/connector-1/agreements",
    400,
    "validation_error",
  );
  expect(await harness.twoWay(held)).toBe(1);
  expect(row().type).toBe(own);
  await ran();
  expect(sent()).toEqual([]);
  await ran([entry({ note: "by the vendor" })]);
  expect(row().properties["note"]).toBe("by the vendor");
  expect(sent()).toEqual([]);
  expect(harness.problems()).toEqual({});
});

it("sends nothing old once a write sent before the field was carried is answered", async () => {
  held.journaled = true;
  carry(from("title"));
  await ran(held.entries);
  const { id } = row();
  harness.server.edit(id, { title: "Two", remark: "the owner's" });
  held.unreachable = new Set([id]);
  await ran();
  expect(sent()).toEqual([["title"]]);
  held.unreachable = undefined;
  carry({ ...from("title"), remark: { from: "note" } });
  await ran();
  expect(sent()).toEqual([["title"]]);
  await ran();
  expect(sent()).toEqual([]);
});
