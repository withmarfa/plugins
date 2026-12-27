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
      body: { type: "string" },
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
  const staysAndIsNamed = async (remark?: string): Promise<void> => {
    carry({ ...from("title"), remark: { from: "note" } });
    await ran();
    expect(sent()).toEqual([]);
    expect(row().properties["summary"]).toBe("by a person");
    expect(row().properties["remark"]).toBe(remark);
    expect(harness.problems()[`edit-left:${row().id}`]).toContain(
      "still in summary",
    );
    await ran();
    expect(sent()).toEqual([]);
    expect(Object.keys(harness.problems())).toEqual([`edit-left:${row().id}`]);
    await ran([entry({ note: "third" })]);
    expect(row().properties["remark"]).toBe("third");
    for (const enabled of [false, true]) {
      carry({ ...from("title"), remark: { from: "note" } }, target, {
        enabled,
      });
      await ran();
    }
    await ran();
    carry({ ...from("title"), body: { from: "note" } });
    for (let runs = 0; runs < 2; runs += 1) {
      await ran([entry({ note: "third" })]);
      expect(harness.problems()).toEqual({
        [`edit-left:${row().id}`]: expect.stringMatching(
          /still in summary$/,
        ) as string,
      });
    }
    harness.server.edit(row().id, { summary: "tidied" });
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()).toEqual({});
  };

  it("stays where it is and is named", async () => {
    await staysAndIsNamed();
  });

  it("is said once to be replaced where the mapping moved the field back", async () => {
    held.conflictedCopy = undefined;
    carry({ ...from("title"), remark: { from: "note" } });
    await ran();
    carry({ ...from("title"), summary: { from: "note" } });
    await ran([entry({ note: "second" })]);
    expect(row().properties["summary"]).toBe("second");
    expect(Object.keys(harness.problems())).toEqual([
      `replaced:${own}:summary`,
    ]);
  });

  it("stays and is named on the kind's own type", async () => {
    const extra = { ...from("title", "link"), extra: { from: "note" } };
    harness.server.types.set(own, {
      ...linkedType,
      fields: { ...linkedType.fields, extra: { type: "string" } },
    });
    rewriteOnto(own, extra);
    await ran([entry({ note: "second" })]);
    harness.server.edit(row().id, { extra: "mine" });
    carry(undefined, own);
    for (let runs = 0; runs < 2; runs += 1) {
      await ran();
      expect(sent()).toEqual([]);
      expect(harness.problems()[`edit-left:${row().id}`]).toContain(
        "still in extra",
      );
    }
  });

  it("stays where the vendor set a value while it waited", async () => {
    held.unreachable = new Set([row().id]);
    await ran([
      { ...entry({ note: "by the vendor" }), changed_at: "2026-01-01" },
    ]);
    held.unreachable = undefined;
    await staysAndIsNamed();
  });

  it("stays where the mapping kept both fields", async () => {
    carry({
      ...from("title"),
      summary: { from: "note" },
      remark: { from: "note" },
    });
    await ran();
    await ran([entry({ note: "second" })]);
    harness.server.edit(row().id, { summary: "by a person" });
    await staysAndIsNamed("second");
  });

  it.each([
    ["", false, false],
    [" and is asked again", true, false],
    [" and is compared before it is asked again", true, true],
  ])(
    "clears nothing at the vendor, which took it with no answer%s",
    async (_how, journaled, compared) => {
      const taken = entry({ note: "by a person" });
      held.journaled = journaled;
      held.unreachable = new Set([row().id]);
      await ran();
      expect(sent()).toEqual([["note"]]);
      held.unreachable = undefined;
      if (compared) held.now = () => taken;
      carry({ ...from("title"), remark: { from: "note" } });
      for (let runs = 0; runs < 2; runs += 1) {
        await ran([taken]);
        for (const { item } of held.changes)
          expect(item.properties["note"]).toBe("by a person");
      }
      expect(row().properties["remark"]).toBe("by a person");
      expect(harness.problems()).toEqual({});
    },
  );

  it("stays where the new field holds the owner's value", async () => {
    harness.server.edit(row().id, { remark: "the owner's" });
    await staysAndIsNamed("the owner's");
  });
});

describe("a value a person wrote before the mapping carried its field", () => {
  const note = { ...from("title"), summary: { from: "note" } };
  // Each leaves the person's text where the last mapping keeps the note.
  const theirs: [string, () => Promise<void>, Fields][] = [
    [
      "in a field never mapped",
      async () => {
        carry(from("title"));
        await ran(held.entries);
        harness.server.edit(row().id, { summary: "a person's" });
      },
      note,
    ],
    [
      "as an unsent edit of a field left out and put back",
      async () => {
        carry(note);
        await ran(held.entries);
        harness.server.edit(row().id, { summary: "a person's" });
        carry(from("title"));
        await ran();
      },
      note,
    ],
    [
      "where a template now fills the field",
      async () => {
        carry(from("title"));
        await ran(held.entries);
        harness.server.edit(row().id, { summary: "a person's" });
      },
      { ...from("title"), summary: { template: "{{ note }}" } },
    ],
  ];

  it.each(theirs)(
    "is kept as a conflicted copy, %s",
    async (_name, before, after) => {
      await before();
      carry(after);
      await ran([entry({ note: "first" })]);
      expect(row().properties["summary"]).toBe("first");
      const copies = harness.server.rows.filter(({ id }) => id !== row().id);
      expect(copies.map(({ properties }) => properties["summary"])).toEqual([
        "a person's",
      ]);
      expect(sent()).toEqual([]);
    },
  );

  it.each(theirs)(
    "is named where the kind keeps no copy, %s",
    async (_name, before, after) => {
      held.conflictedCopy = undefined;
      await before();
      carry(after);
      await ran([entry({ note: "first" })]);
      expect(row().properties["summary"]).toBe("first");
      expect(harness.server.rows).toHaveLength(1);
      expect(sent()).toEqual([]);
      const problems = harness.problems();
      expect(Object.keys(problems)).toEqual([`replaced:${own}:summary`]);
      expect(Object.values(problems)[0]).toContain(
        `on ${row().id} is replaced`,
      );
      await ran([entry({ note: "second" })]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("is no longer there to name once a run that replaced it was cut off", async () => {
    held.conflictedCopy = undefined;
    carry(from("title"));
    await ran(held.entries);
    harness.server.edit(row().id, { summary: "a person's" });
    carry(note);
    held.entries = [entry({ note: "first" })];
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => row().properties["summary"] === "first",
      503,
      "unavailable",
    );
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    expect(row().properties["summary"]).toBe("first");
    await ran([entry({ note: "second" })]);
    expect(row().properties["summary"]).toBe("second");
    expect(sent()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("is named by the next run where the one that replaced it stopped before its report", async () => {
    held.conflictedCopy = undefined;
    carry(from("title"));
    await ran(held.entries);
    harness.server.edit(row().id, { summary: "a person's", title: "Two" });
    carry(note);
    held.entries = [entry({ note: "first" })];
    held.answer = () => {
      harness.server.beforeAnswer = ({ method, path }) => {
        if (!path.endsWith("/hold"))
          harness.server.refuseWhere(
            `${method} ${path}`,
            () => true,
            503,
            "unavailable",
          );
      };
      return undefined;
    };
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.beforeAnswer = undefined;
    harness.server.stopRefusing();
    expect(harness.problems()).toEqual({});
    expect(row().properties["summary"]).toBe("first");
    held.answer = undefined;
    await ran([]);
    expect(harness.problems()[`replaced:${own}:summary`]).toContain(row().id);
    await ran([]);
    expect(harness.problems()).toEqual({});
  });

  it("stays unsent where the vendor holds none, until one side changes it", async () => {
    await theirs[0]?.[1]();
    carry(note);
    for (const entries of [[entry({})], []]) {
      await ran(entries);
      expect(row().properties["summary"]).toBe("a person's");
      expect(sent()).toEqual([]);
      expect(harness.problems()).toEqual({});
    }
    harness.server.edit(row().id, { title: "Two" });
    await ran();
    expect(sent()).toEqual([["title"]]);
    expect(row().properties["summary"]).toBe("a person's");
    harness.server.edit(row().id, { summary: "later" });
    await ran();
    expect(sent()).toEqual([["note"]]);
  });

  it.each([
    ["a field", { title: "Two" }, { title: "Two" }, ["a"]],
    ["the tags", { labels: ["a", "mine"] }, {}, ["a", "mine"]],
  ])(
    "outlives the vendor's answer to a change of %s, and is then kept as a copy",
    async (_what, edit, answered, tags) => {
      held.tagKind = { tags: true };
      const inField = { tags: { field: "labels" } };
      carry(from("title"), target, inField);
      await ran([entry({}, ["a"])]);
      harness.server.edit(row().id, { summary: "a person's" });
      carry(note, target, inField);
      await ran();
      harness.server.edit(row().id, edit);
      held.answer = () => entry({ note: "first", ...answered }, tags);
      await ran();
      expect(held.changes).toHaveLength(1);
      expect(row().properties["summary"]).toBe("a person's");
      await ran([entry({ note: "first", ...answered }, tags)]);
      expect(row().properties["summary"]).toBe("first");
      expect(harness.server.rows).toHaveLength(2);
    },
  );

  it("is named where a value the connector works out replaces it", async () => {
    await theirs[0]?.[1]();
    carry(note);
    held.derived = ["note"];
    held.readOnly = ["note"];
    held.derive = { keys: ["v1"], values: { note: "worked out" } };
    await ran();
    expect(row().properties["summary"]).toBe("worked out");
    expect(harness.problems()[`replaced:${own}:summary`]).toContain(row().id);
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("is not sent once a rewrite brings the field there", async () => {
    await ran([entry({})]);
    rewriteOnto(bare);
    await ran();
    harness.server.edit(row().id, { summary: "a person's" });
    rewriteOnto(target, note);
    await ran();
    expect(row()).toMatchObject({
      type: target,
      properties: { summary: "a person's" },
    });
    expect(sent()).toEqual([]);
    await ran([entry({ note: "first" })]);
    expect(row().properties["summary"]).toBe("first");
    expect(harness.server.rows).toHaveLength(2);
  });
});

it("puts back an edit of a field the mapping came to fill itself", async () => {
  carry(from("title", "vendor_id"), own);
  await ran(held.entries);
  carry({ ...from("title", "vendor_id"), note: { fixed: "always" } }, own);
  await ran([entry({})]);
  harness.server.edit(row().id, { note: "typed" });
  await ran([entry({})]);
  expect(row().properties["note"]).toBe("always");
  expect(Object.keys(harness.problems())).toEqual([`put-back:${row().id}`]);
});

it("goes on where a row's agreement has no room to note more", async () => {
  carry(from("title"));
  await ran(held.entries);
  const agreed = harness.server.agreements.get(row().id);
  if (agreed === undefined) throw new Error("nothing agreed");
  const full = { ...agreed.record, connections: { "my.edge": [""] } };
  const room = 16 * 1024 - JSON.stringify(full).length;
  agreed.record = { ...full, connections: { "my.edge": ["x".repeat(room)] } };
  carry({ ...from("title"), summary: { from: "note" } });
  await ran();
  expect(harness.problems()).toEqual({});
  expect(harness.agreement(row().id)).toHaveProperty("connections");
});

it("finds a field carried anew where an earlier version kept only the mapping", async () => {
  carry(from("title"));
  await ran(held.entries);
  harness.server.edit(row().id, { summary: "a person's" });
  Reflect.deleteProperty(harness.server.connectorState ?? {}, "carrying");
  carry({ ...from("title"), summary: { from: "note" } });
  await ran();
  expect(sent()).toEqual([]);
  expect(row().properties["summary"]).toBe("a person's");
});

it("finds a field carried anew once a kind turned off is on again", async () => {
  carry(from("title", "vendor_id"), own);
  await ran(held.entries);
  harness.server.edit(row().id, { note: "a person's" });
  const fields = from("title", "vendor_id", "note");
  carry(fields, own, { enabled: false });
  await ran();
  carry(fields, own);
  await ran();
  expect(sent()).toEqual([]);
  await ran([entry({ note: "second" })]);
  const notes = harness.server.rows.map(({ properties }) => properties["note"]);
  expect(notes).toEqual(["second", "a person's"]);
});

const typesRead = (): string[] =>
  harness.server.requests
    .filter(({ method, path }) => method === "GET" && path.includes("/types/"))
    .map(({ path }) => path);

it("reads no type again where an earlier version kept the same mapping", async () => {
  carry(from("title"));
  await ran(held.entries);
  harness.server.requests.length = 0;
  await ran();
  const usual = typesRead();
  expect(usual).not.toEqual([]);
  Reflect.deleteProperty(harness.server.connectorState ?? {}, "carrying");
  harness.server.requests.length = 0;
  await ran();
  expect(typesRead()).toEqual(usual);
});

it("records a failed run where the type an earlier version kept cannot be read", async () => {
  carry(from("title"));
  await ran(held.entries);
  Reflect.deleteProperty(harness.server.connectorState ?? {}, "carrying");
  const was = harness.server.runs.length;
  carry(from("title"), bare);
  harness.server.refuseNext(`GET /types/${target}`, 500, "internal");
  expect(await harness.twoWay(held)).toBe(1);
  expect(harness.server.runs.slice(was).map(({ outcome }) => outcome)).toEqual([
    "failed",
  ]);
  await ran();
});

it("keeps nothing of what is carried for a kind with no mapping of its own", async () => {
  await ran(held.entries);
  expect(harness.kept()).not.toHaveProperty("carrying");
  carry(from("title"));
  await ran();
  expect(harness.kept()).toHaveProperty("carrying");
  carry(undefined, own);
  await ran();
  await ran();
  expect(harness.kept()).not.toHaveProperty("carrying");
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
  harness.server.refuseWhere(
    "POST /connectors/connector-1/agreements",
    () => row().type === own,
    400,
    "validation_error",
  );
  expect(await harness.twoWay(held)).toBe(1);
  harness.server.stopRefusing();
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
  await ran([entry({ title: "Two", note: "first" })]);
  expect(
    harness.server.rows.map(({ properties }) => properties["remark"]),
  ).toEqual(["first", "the owner's"]);
});

it.each<[string, Fields, Fields]>([
  [
    "the link",
    { ...from("title"), remark: { from: "vendor_id" } },
    { ...from("title"), remark: { from: "note" } },
  ],
  [
    "a value kept in two fields",
    { ...from("title"), summary: { from: "note" }, remark: { from: "note" } },
    { ...from("title"), summary: { from: "note" }, remark: { from: "link" } },
  ],
])(
  "replaces %s quietly where the mapping fills its field from another",
  async (_what, before, after) => {
    const link = "https://example.com/one";
    carry(before);
    await ran([entry({ note: "first", link })]);
    carry(after);
    await ran([entry({ note: "second", link })]);
    expect(row().properties["remark"]).toBe(
      "summary" in after ? link : "second",
    );
    expect(harness.server.rows).toHaveLength(1);
    expect(harness.problems()).toEqual({});
    expect(sent()).toEqual([]);
  },
);

it("fills a field moved while its item was in the bin, where the vendor's answer to the trash had changed it", async () => {
  const kept = { ...from("title"), summary: { from: "note" } };
  carry(kept);
  await ran(held.entries);
  held.answer = ({ kind }) =>
    kind === "trashed" ? entry({ note: "closed" }) : undefined;
  harness.server.trash(row().id);
  await ran();
  carry({ ...from("title"), remark: { from: "note" } });
  await ran();
  harness.server.restore(row().id);
  await ran([entry({ note: "first" })]);
  expect(row().properties["remark"]).toBe("first");
});

it("keeps a person's text in a row that the vendor brings back from the bin", async () => {
  held.revive = true;
  carry(from("title"));
  await ran([entry({})]);
  harness.server.edit(row().id, { summary: "a person's" });
  carry({ ...from("title"), summary: { from: "note" } });
  await ran([entry({})]);
  harness.server.trash(row().id);
  await ran();
  await ran([entry({ title: "Two" })]);
  expect(row()).toMatchObject({
    state: "active",
    properties: { title: "Two", summary: "a person's" },
  });
  expect(harness.server.rows).toHaveLength(1);
});
