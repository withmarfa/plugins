import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

const list = { type: "array", items_type: "string" } as const;
const words = [
  { value: "open", group: "not_started" as const },
  { value: "later", group: "not_started" as const },
];
const ownType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    labels: list,
    body: { type: "string" },
  },
};
const statusType: TypeDefinition = {
  ...ownType,
  fields: {
    ...ownType.fields,
    status: { type: "status", status_values: words },
  },
};
const target = "my.entry";
const kept = { tags: { field: "labels" } };

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function held(type: TypeDefinition): Vendor & {
  entry: Entry & { tags: string[] };
} {
  const status = type === statusType;
  const entry = {
    source_id: "one",
    properties: {
      title: "Plan",
      vendor_id: "v-one",
      ...(status && { status: "open" }),
    },
    tags: ["a", "b"],
  };
  harness.server.types.set(type.id, { ...type });
  harness.server.types.set(target, { ...type, id: target });
  return Object.assign(vendor([entry]), {
    entry,
    kindType: type,
    kindFields: ["title", "vendor_id", ...(status ? ["status"] : [])],
    tagKind: { tags: true, retired: ["labels", "body"] },
    answer: (change: Change) => {
      entry.tags = [
        ...entry.tags.filter((tag) => !change.tags?.removed.includes(tag)),
        ...(change.tags?.added ?? []),
      ];
      return undefined;
    },
  });
}

function map(entry: Record<string, unknown>, rewrite = false): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = { enabled: true, ...entry };
  if (rewrite)
    mapping.rewrites = [
      {
        number: mapping.version,
        version: mapping.version,
        kinds: ["entry"],
        requested_at: "2026-11-22T00:00:00.000Z",
      },
    ];
}

async function run(given: Vendor): Promise<Record<string, unknown>> {
  expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
  return harness.server.row("one").properties;
}

const tagsSent = (given: Vendor) => given.changes.map((change) => change.tags);

describe.each([
  ["one for one", ownType, {}],
  ["with a status word of the owner's", statusType, { open: "later" }],
])("a kind mapped %s", (_how, type, status_overrides) => {
  it.each([linkedType.id, target])(
    "keeps the tags in a field named as a retired one on %s, removing one only when a person does",
    async (target_type) => {
      map({ target_type, status_overrides, ...kept });
      const given = held(type);
      for (let runs = 0; runs < 3; runs += 1)
        expect((await run(given))["labels"]).toEqual(["a", "b"]);
      given.entry.tags.push("c");
      expect((await run(given))["labels"]).toEqual(["a", "b", "c"]);
      expect(tagsSent(given)).toEqual([]);

      const { id } = harness.server.row("one");
      harness.server.edit(id, { labels: ["a", "b", "c", "m"] });
      await run(given);
      harness.server.edit(id, { labels: ["b", "c", "m"] });
      await run(given);
      expect(tagsSent(given)).toEqual([
        { added: ["m"], removed: [] },
        { added: [], removed: ["a"] },
      ]);
      expect(given.entry.tags).toEqual(["b", "c", "m"]);
      expect((await run(given))["labels"]).toEqual(["b", "c", "m"]);
    },
  );

  it("clears each retired field but the one that keeps the tags on its own type, and none on another", async () => {
    const given = held(type);
    map({ target_type: type.id, status_overrides });
    await run(given);
    const { id } = harness.server.row("one");
    harness.server.edit(id, { labels: ["old"], body: "old" });
    const cleared = await run(given);
    expect(cleared).not.toHaveProperty("labels");
    expect(cleared).not.toHaveProperty("body");

    map({ target_type: type.id, status_overrides, ...kept });
    await run(given);
    harness.server.edit(id, { body: "old" });
    const tagged = await run(given);
    expect(tagged["labels"]).toEqual(["a", "b"]);
    expect(tagged).not.toHaveProperty("body");

    map({ target_type: target, status_overrides }, true);
    await run(given);
    harness.server.edit(id, { labels: ["mine"], body: "mine" });
    given.entry.properties = {
      ...given.entry.properties,
      title: "Plan again",
    };
    expect(await run(given)).toMatchObject({
      title: "Plan again",
      labels: ["mine"],
      body: "mine",
    });
    expect(tagsSent(given)).toEqual([]);
  });

  it("clears them on a row still on the kind's own type, and moves none to another", async () => {
    const given = held(type);
    map({ target_type: type.id, status_overrides });
    await run(given);
    const { id } = harness.server.row("one");
    map({ target_type: target, status_overrides });
    harness.server.edit(id, { body: "old" });
    expect(await run(given)).not.toHaveProperty("body");

    harness.server.edit(id, { body: "old" });
    map({ target_type: target, status_overrides }, true);
    expect(await run(given)).not.toHaveProperty("body");
    expect(harness.server.row("one").type).toBe(target);
  });

  it("takes the tags along when a rewrite moves the row to another type and back", async () => {
    const given = held(type);
    map({ target_type: type.id, status_overrides, ...kept });
    await run(given);
    given.entries = [];
    for (const [target_type, labels] of [
      [target, ["a", "b", "c"]],
      [type.id, ["a", "b", "c", "d"]],
    ] as const) {
      harness.server.edit(harness.server.row("one").id, { labels });
      map({ target_type, status_overrides, ...kept }, true);
      expect((await run(given))["labels"]).toEqual(labels);
      expect(harness.server.row("one").type).toBe(target_type);
    }
    expect(tagsSent(given)).toEqual([
      { added: ["c"], removed: [] },
      { added: ["d"], removed: [] },
    ]);
  });
});

it.each([
  ["marfa", ""],
  ["none", ""],
  ["marfa", " after a run that could not read the mapping"],
])(
  "removes no tag at the service when a rewrite that turns tags to %s is cut short, then mapped back%s",
  async (tags, unread) => {
    const given = held(ownType);
    given.entries = [
      given.entry,
      {
        ...given.entry,
        source_id: "two",
        properties: { title: "Plan", vendor_id: "v-two" },
      },
    ];
    map({ target_type: ownType.id, ...kept });
    await run(given);
    await run(given);
    const { server } = harness;

    map({ target_type: target, tags }, true);
    server.refuseWhere(
      `PATCH /items/${server.row("two").id}`,
      () => true,
      503,
      "internal_error",
    );
    expect(await harness.twoWay(given)).toBe(1);
    expect(server.row("one").type).toBe(target);
    expect(server.row("two").type).toBe(ownType.id);

    server.stopRefusing();
    if (unread !== "") {
      const door = server.requests.findLast(({ path }) =>
        path.endsWith("/connector/mapping"),
      );
      server.refuseWhere(
        `GET ${door?.path ?? ""}`,
        () => true,
        503,
        "internal_error",
      );
      await run(given);
      server.stopRefusing();
    }
    map({ target_type: ownType.id, ...kept }, true);
    for (let runs = 0; runs < 3; runs += 1) await run(given);
    expect(tagsSent(given)).toEqual([]);
    for (const row of ["one", "two"])
      expect(server.row(row)).toMatchObject({
        type: ownType.id,
        properties: { labels: ["a", "b"] },
      });
  },
);

it("moves a row back after a rewrite whose run could not keep its last state", async () => {
  const given = held(statusType);
  const status_overrides = { open: "later" };
  map({ target_type: statusType.id, status_overrides, ...kept });
  await run(given);
  const { server } = harness;

  map({ target_type: target, status_overrides, tags: "marfa" }, true);
  const { runs } = given;
  const door = server.requests.findLast(
    ({ method, path }) => method === "PUT" && path.endsWith("/state"),
  );
  server.refuseWhere(
    `PUT ${door?.path ?? ""}`,
    () => given.runs > runs,
    503,
    "internal_error",
  );
  expect(await harness.twoWay(given)).toBe(1);
  expect(server.row("one").type).toBe(target);

  server.stopRefusing();
  map({ target_type: statusType.id, status_overrides, ...kept }, true);
  expect((await run(given))["labels"]).toEqual(["a", "b"]);
  expect(server.row("one").type).toBe(statusType.id);
  expect(tagsSent(given)).toEqual([]);
});

it("moves no row until the changed tag choice is kept", async () => {
  const given = held(ownType);
  map({ target_type: ownType.id, ...kept });
  await run(given);
  const { server } = harness;
  map({ target_type: target, tags: "marfa" }, true);
  server.loseStateAnswer = true;
  expect(await harness.twoWay(given)).toBe(1);
  expect(server.row("one").type).toBe(ownType.id);

  map({ target_type: ownType.id, ...kept }, true);
  expect((await run(given))["labels"]).toEqual(["a", "b"]);
  expect(tagsSent(given)).toEqual([]);
});

it("leaves behind a list that is not text, which the new type would refuse as tags", async () => {
  const given = held(ownType);
  map({ target_type: ownType.id });
  await run(given);
  const { server } = harness;
  const { id } = server.row("one");
  server.edit(id, { topics: [1, 2] });
  server.types.set(target, {
    ...ownType,
    id: target,
    fields: { ...ownType.fields, topics: list },
  });
  map({ target_type: target, tags: { field: "topics" } }, true);
  expect((await run(given))["topics"]).toEqual(["a", "b"]);
  const move = server.requests.find(
    ({ body }) => (body as { retype?: boolean } | undefined)?.retype === true,
  );
  expect(move?.body).toMatchObject({ clear_properties: ["topics"] });
  expect(tagsSent(given)).toEqual([]);
});
