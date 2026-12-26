import { afterEach, beforeEach, expect, it } from "vitest";
import { start } from "./installed.js";
import { defineConnector, type Entry } from "../src/define.js";
import { Harness, linkedType, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const type = "test.entry";
const entry = (id: number, title: string, at?: string): Entry => ({
  source_id: `a:${String(id)}`,
  properties: { title, vendor_id: `v${String(id)}` },
  ...(at !== undefined && { changed_at: at }),
});

it.each<[string, readonly string[] | undefined, readonly string[]]>([
  ["its type", undefined, ["Mine two"]],
  ["its row", ["v1"], ["Mine two", "Mine three"]],
])(
  "an edit waits for a run that reads its row, after one that left %s unread",
  async (_, keys, sent) => {
    const held = vendor([1, 2, 3].map((id) => entry(id, "Agreed")));
    await harness.twoWay(held);
    const mine = harness.server.row("a:1").id;
    const edited = harness.server.edit(mine, { title: "Mine" }).updated_at;
    harness.server.edit(harness.server.row("a:2").id, { title: "Mine two" });
    harness.server.edit(harness.server.row("a:3").id, { title: "Mine three" });
    const later = new Date(Date.parse(edited) + 5_000).toISOString();
    held.twoWayRead = async ({ upsert, unread }) => {
      await upsert(type, [entry(2, "Agreed")]);
      unread(type, keys);
    };
    await harness.twoWay(held);
    expect(held.changes.map(({ item }) => item.properties["title"])).toEqual(
      sent,
    );
    expect(harness.server.byId(mine).properties["title"]).toBe("Mine");

    held.twoWayRead = ({ upsert }) => upsert(type, [entry(1, "Newer", later)]);
    await harness.twoWay(held);
    expect(harness.server.byId(mine).properties["title"]).toBe("Newer");
    expect(held.changes.map(({ item }) => item.id)).not.toContain(mine);
  },
);

it.each([
  [false, []],
  [true, ["Mine 1", ["mine"]]],
])(
  "an edit and a tag of a row left unread are sent only where the kind compares before it writes: %s",
  async (comparesBeforeWrite, sent) => {
    const held = vendor(
      [1, 2].map((id) => ({ ...entry(id, "Agreed"), tags: [] })),
    );
    Object.assign(held, { comparesBeforeWrite, tagKind: { tags: true } });
    await harness.twoWay(held);
    harness.server.edit(harness.server.row("a:1").id, { title: "Mine 1" });
    harness.server.setTags(harness.server.row("a:2").id, ["mine"]);
    held.twoWayRead = ({ unread }) => {
      unread(type);
      return Promise.resolve();
    };
    await harness.twoWay(held);
    expect(
      held.changes.map(
        ({ item, tags }) => tags?.added ?? item.properties["title"],
      ),
    ).toEqual(sent);
  },
);

it("a function says which rows a run left unread once it has read, whatever stopped it", async () => {
  const held = vendor([1, 2].map((id) => entry(id, "Agreed")));
  await harness.twoWay(held);
  for (const id of [1, 2])
    harness.server.edit(harness.server.row(`a:${String(id)}`).id, {
      title: `Mine ${String(id)}`,
    });
  held.twoWayRead = ({ unread }) => {
    const read = new Set<unknown>();
    unread(type, ({ properties }) => !read.has(properties["vendor_id"]));
    read.add("v2");
    return Promise.resolve();
  };
  await harness.twoWay(held);
  expect(held.changes.map(({ item }) => item.properties["title"])).toEqual([
    "Mine 2",
  ]);
});

it("an edit waits for a run that reads its row, though a change Marfa refused is written again", async () => {
  const held = vendor([entry(1, "Agreed")]);
  await harness.twoWay(held);
  const { id } = harness.server.row("a:1");
  const change = { title: "Agreed", vendor_id: "v1", note: "Too long" };
  held.entries = [{ source_id: "a:1", properties: change }];
  harness.server.refuseNext(`PATCH /items/${id}`, 400, "invalid_properties");
  await harness.twoWay(held);
  expect(harness.kept()["waitingRows"]).toHaveLength(1);

  harness.server.edit(id, { title: "Mine" });
  held.twoWayRead = ({ unread }) => {
    unread(type);
    return Promise.resolve();
  };
  await harness.twoWay(held);
  expect(harness.kept()["waitingRows"]).toBeUndefined();
  expect(harness.server.byId(id).properties).toMatchObject({
    title: "Mine",
    note: "Too long",
  });
  expect(held.changes).toEqual([]);

  held.twoWayRead = ({ upsert }) => upsert(type, held.entries);
  await harness.twoWay(held);
  expect(held.changes.map(({ changed }) => [...changed])).toEqual([["title"]]);
});

it("a tag, a favorite and a connection wait for a run that reads their row, which is told of it", async () => {
  const held = vendor([1, 2, 3].map((id) => entry(id, "Agreed")));
  held.tagKind = { tags: true, favorite: true };
  harness.server.grants = {
    type_permissions: { [type]: "write" },
    edge_permissions: { "test.blocks": "write" },
  };
  held.entries = held.entries.map((one) => ({
    ...one,
    tags: ["both"],
    favorite: false,
    connections: { "test.blocks": [] },
  }));
  held.connections = [
    {
      id: "test.blocks",
      cardinality: "many-to-many",
      from_type_constraints: [type],
      to_type_constraints: [type],
    },
  ];
  await harness.twoWay(held);
  const [one, two, three] = [1, 2, 3].map(
    (id) => harness.server.row(`a:${String(id)}`).id,
  ) as [string, string, string];
  harness.server.setTags(one, ["both", "mine"]);
  harness.server.setTags(two, ["both", "favorite"]);
  harness.server.drawEdge(three, one, "test.blocks");
  const unsent: unknown[] = [];
  held.twoWayRead = async (context) => {
    unsent.push(await context.unsent());
    context.unread(type);
  };
  await harness.twoWay(held);
  await harness.twoWay(held);
  expect(held.changes).toEqual([]);
  const rows = new Map([[type, new Set(["v1", "v2", "v3"])]]);
  expect(unsent).toEqual([rows, rows]);

  held.twoWayRead = ({ upsert }) => upsert(type, held.entries);
  await harness.twoWay(held);
  expect(
    held.changes.map(({ item, tags, favorite, connections }) => [
      item.id,
      tags?.added ??
        favorite ??
        connections?.["test.blocks"]?.added.map(({ id }) => id),
    ]),
  ).toEqual([
    [three, [one]],
    [one, ["mine"]],
    [two, true],
  ]);
});

it("a create kept unsent holds back what it may have made, and no row the two sides agree on", async () => {
  let entries = [entry(1, "One")];
  const sent: unknown[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [{ type: linkedType, fields: ["title", "vendor_id"] }],
    run: ({ unread, upsert }) => {
      unread(linkedType.id);
      return upsert(linkedType.id, entries);
    },
    async onChange(change, { outbound }) {
      sent.push([change.kind, change.item.properties["title"]]);
      if (change.kind !== "created") return undefined;
      await outbound.save(change, { request: {}, baseline: null });
      throw new Error("no answer");
    },
  });
  const once = () => start(connector, harness.runtime(["--once"]));
  expect(await once()).toBe(0);
  const made = harness.server.insert(
    undefined,
    { title: "Made" },
    linkedType.id,
    "person",
  );
  expect(await once()).toBe(1);
  harness.server.trash(made.id);
  harness.server.edit(harness.server.row("a:1").id, { title: "Mine" });
  entries = [entry(1, "One"), entry(2, "Made")];
  expect(await once(), harness.lines.join("\n")).toBe(0);
  expect(harness.problems()).toHaveProperty(`outbound-pending:${made.id}`);
  expect(sent).toEqual([
    ["created", "Made"],
    ["trashed", "Made"],
    ["updated", "Mine"],
  ]);
  expect(harness.server.rows).toHaveLength(2);
});

it("names no row for tags the connector wrote itself, and one for a person's change of them", async () => {
  const held = vendor(
    [1, 2, 3].map((id) => ({
      ...entry(id, "Agreed"),
      tags: ["both"],
      favorite: false,
    })),
  );
  held.tagKind = { tags: true, favorite: true };
  await harness.twoWay(held);
  held.entries = held.entries.map((one) => ({ ...one, tags: ["both", "new"] }));
  await harness.twoWay(held);
  const unsent: unknown[] = [];
  held.twoWayRead = async (context) => {
    unsent.push(await context.unsent());
    context.unread(type);
  };
  await harness.twoWay(held);
  harness.server.setTags(harness.server.row("a:1").id, ["both", "new", "mine"]);
  harness.server.setTags(harness.server.row("a:2").id, []);
  harness.server.setTags(harness.server.row("a:3").id, [
    "both",
    "new",
    "favorite",
  ]);
  await harness.twoWay(held);
  expect(unsent).toEqual([
    new Map(),
    new Map([[type, new Set(["v1", "v2", "v3"])]]),
  ]);
});

it("names no row whose refusal stands or that the run handed over, and goes on saying what was refused", async () => {
  const held = vendor([1, 2, 3].map((id) => entry(id, "Agreed")));
  await harness.twoWay(held);
  const [one, two, three] = [1, 2, 3].map(
    (id) => harness.server.row(`a:${String(id)}`).id,
  ) as [string, string, string];
  harness.server.edit(one, { title: "Refused" });
  held.refused = new Map([[one, "Not allowed"]]);
  await harness.twoWay(held);
  expect(harness.problems()).toHaveProperty(`change-refused:${one}`);

  harness.server.edit(two, { title: "Mine two" });
  harness.server.edit(three, { title: "Mine three" });
  const unsent: unknown[] = [];
  held.twoWayRead = async (context) => {
    await context.upsert(type, [entry(2, "Agreed")]);
    unsent.push(await context.unsent());
    context.unread(type);
  };
  await harness.twoWay(held);
  expect(unsent).toEqual([new Map([[type, new Set(["v3"])]])]);
  expect(harness.problems()).toHaveProperty(`change-refused:${one}`);
});

it("names a row whose tags a person changed when the log is read from its start again, and only that one", async () => {
  const held = vendor(
    [1, 2].map((id) => ({ ...entry(id, "Agreed"), tags: ["both"] })),
  );
  held.tagKind = { tags: true };
  await harness.twoWay(held);
  harness.server.setTags(harness.server.row("a:1").id, ["both", "mine"]);
  harness.server.tooOld = true;
  const unsent: unknown[] = [];
  held.twoWayRead = async (context) => {
    const named = await context.unsent();
    unsent.push(named);
    context.unread(type, named.get(type));
  };
  await harness.twoWay(held);
  expect(unsent).toEqual([new Map([[type, new Set(["v1"])]])]);
  expect(held.changes).toEqual([]);

  harness.server.tooOld = false;
  held.twoWayRead = ({ upsert }) => upsert(type, held.entries);
  await harness.twoWay(held);
  expect(held.changes.map(({ tags }) => tags?.added)).toEqual([["mine"]]);
});
