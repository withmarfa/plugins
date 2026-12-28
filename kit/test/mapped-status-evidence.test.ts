import { afterEach, beforeEach, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import type { StatusField } from "../src/mapping.js";
import { Harness, linkedType, testFields, vendor } from "./harness.js";

const own = linkedType.id;
const target = "common.ticket.task";
const at = "2026-11-22T00:00:00.000Z";
const identity: StatusField["words"] = [
  { value: "open", group: "not_started" },
  { value: "done", group: "completed" },
];
const collapse: StatusField["words"] = [
  { value: "not_started", group: "not_started" },
  { value: "backlog", group: "not_started" },
];
let harness: Harness;

beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function entry(status?: string): Entry {
  return {
    source_id: "a:1",
    properties: {
      title: "One",
      vendor_id: "v1",
      link: "https://vendor.test/1",
      ...(status && { status }),
    },
  };
}

async function mapped(initial?: string, targetWords = identity) {
  function definition(id: string, words: typeof identity): TypeDefinition {
    const type: TypeDefinition = {
      ...linkedType,
      id,
      fields: {
        ...linkedType.fields,
        status: { type: "status", status_values: [...words] },
      },
    };
    if (id !== own) delete type.link_field;
    return type;
  }
  const kind = definition(own, identity);
  harness.server.types.set(own, { ...kind });
  harness.server.types.set(target, { ...definition(target, targetWords) });
  const given = {
    ...vendor([entry(initial)]),
    kindType: kind,
    kindFields: [...testFields, "status"],
  };
  const run = () => {
    given.changes.length = 0;
    return harness.twoWay(given);
  };
  const sent = () => given.changes.map((change) => [...change.changed]);
  expect(await run()).toBe(0);
  const id = harness.server.row("a:1").id;
  given.entries = [];
  const mapping = harness.server.mapping;
  mapping.version = 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    fields: {
      title: { from: "title" },
      status: { from: "status" },
    },
  };
  mapping.rewrites = [
    { number: 1, version: 1, kinds: ["entry"], requested_at: at },
  ];
  expect(await run()).toBe(0);
  const saved = harness.server.agreements.get(id);
  if (saved === undefined) throw new Error("expected a row agreement");
  delete saved.record["paired"];
  const back = (alsoMapped = false) => {
    mapping.version = 2;
    mapping.kinds["entry"] = { enabled: true, target_type: own };
    if (alsoMapped)
      mapping.kinds["other"] = { enabled: true, target_type: target };
    mapping.rewrites = [
      { number: 2, version: 2, kinds: ["entry"], requested_at: at },
    ];
    return run();
  };
  return { given, id, run, sent, back };
}

it.each([
  "return",
  "return with agreement visible",
  "return after title edit",
  "same mapping",
])(
  "recovers an inbound status after its agreement write fails (%s)",
  async (recovery) => {
    const { given, id, run, sent, back } = await mapped();
    given.entries = [entry("done")];
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => harness.server.byId(id).properties["status"] === "done",
      503,
      "internal_error",
    );
    expect(await run()).not.toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
    expect(sent()).toEqual([]);
    harness.server.stopRefusing();
    given.entries = [];
    if (recovery === "return after title edit")
      harness.server.edit(id, { title: "Owner title" });
    expect(
      await (recovery === "same mapping"
        ? run()
        : back(recovery === "return with agreement visible")),
    ).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
    expect(sent()).toEqual(
      recovery === "return after title edit" ? [["title"]] : [],
    );
    expect(await run()).toBe(0);
    expect(sent()).toEqual([]);
  },
);

it("does not confirm a connector write that lost its exact-version race", async () => {
  const { given, id, run, sent, back } = await mapped();
  let raced = false;
  given.entries = [entry("done")];
  harness.server.refuseWhere(
    `PATCH /items/${id}`,
    () => {
      if (!raced) {
        raced = true;
        harness.server.edit(id, { status: "open" });
      }
      return true;
    },
    503,
    "unavailable",
  );
  expect(await run()).not.toBe(0);
  expect(raced).toBe(true);
  harness.server.stopRefusing();
  given.entries = [];
  expect(await back()).toBe(0);
  expect(harness.server.byId(id).properties["status"]).toBe("open");
  expect(sent()).toEqual([["status"]]);
});

it("rechecks an owner's newer status when the inbound write gets a version conflict", async () => {
  const { given, id, run, sent } = await mapped();
  given.entries = [entry("done")];
  let raced = false;
  harness.server.beforeAnswer = (request) => {
    if (raced || request.method !== "PATCH" || request.path !== `/items/${id}`)
      return;
    raced = true;
    harness.server.edit(id, { status: "open" });
  };
  expect(await run()).toBe(0);
  expect(raced).toBe(true);
  expect(harness.server.byId(id).properties["status"]).toBe("open");
  expect(sent()).toEqual([["status"]]);
  given.entries = [];
  expect(await run()).toBe(0);
  expect(sent()).toEqual([]);
});

it("does not echo a confirmed vendor observation when its successor version is no longer retained", async () => {
  const { given, id, run, sent } = await mapped();
  given.entries = [entry("done")];
  harness.server.refuseWhere(
    "POST /connectors/connector-1/agreements",
    () => harness.server.byId(id).properties["status"] === "done",
    503,
    "unavailable",
  );
  expect(await run()).not.toBe(0);
  harness.server.stopRefusing();
  given.entries = [];
  harness.server.edit(id, { title: "An edit" });
  harness.server.edit(id, { title: "One" });
  const history = harness.server.snapshots.get(id);
  if (!history) throw new Error("expected retained versions");
  history.splice(1, 2);
  expect(await run()).toBe(0);
  expect(sent()).toEqual([]);
  expect(harness.server.byId(id).properties["status"]).toBe("done");
});

it("finishes a landed return after an agreement refusal and keeps a later edit", async () => {
  const { id, run, sent, back } = await mapped();
  harness.server.edit(id, { status: "done" });
  harness.server.refuseWhere(
    "POST /connectors/connector-1/agreements",
    () => harness.server.byId(id).type === own,
    503,
    "unavailable",
  );
  expect(await back()).not.toBe(0);
  expect(harness.server.byId(id).type).toBe(own);
  expect(sent()).toEqual([]);
  harness.server.edit(id, { title: "Later" });
  harness.server.stopRefusing();
  expect(await run()).toBe(0);
  expect(harness.server.byId(id).properties["title"]).toBe("Later");
  expect(sent()).toHaveLength(1);
  expect(new Set(sent()[0])).toEqual(new Set(["title", "status"]));
  expect(await run()).toBe(0);
  expect(sent()).toEqual([]);
});

async function acrossGap(writer: "owner" | "connector") {
  const { id, run, sent, back, given } = await mapped();
  if (writer === "owner") harness.server.edit(id, { status: "done" });
  else {
    given.entries = [entry("done")];
    expect(await run()).toBe(0);
    given.entries = [];
  }
  harness.server.edit(id, { title: "first title" });
  harness.server.edit(id, { title: "second title" });
  const history = harness.server.snapshots.get(id);
  if (!history) throw new Error("expected retained versions");
  // v1, v4 and the live row do not identify the writer of the status at v3.
  history.splice(1, 2);
  expect(await back()).toBe(0);
  return { id, run, sent };
}

it("holds an ambiguous gap after an owner write until a newer status edit identifies the choice", async () => {
  const { id, run, sent } = await acrossGap("owner");
  expect(harness.server.byId(id).type).toBe(target);
  expect(harness.server.byId(id).properties["status"]).toBe("done");
  expect(sent()).toEqual([]);
  harness.server.edit(id, { status: "open" });
  expect(await run()).toBe(0);
  expect(harness.server.byId(id).type).toBe(own);
  expect(sent().filter((change) => change.includes("status"))).toHaveLength(1);
});

it("moves across such a gap by what was agreed after a connector write", async () => {
  const { id, sent } = await acrossGap("connector");
  expect(harness.server.byId(id).type).toBe(own);
  expect(harness.server.byId(id).properties["status"]).toBe("done");
  expect(sent().filter((change) => change.includes("status"))).toEqual([]);
});

function editAcrossGap(id: string, status: string, thin: boolean) {
  const day = 86_400_000;
  harness.server.advance(day);
  harness.server.edit(id, { title: "intervening title" });
  harness.server.edit(id, { status });
  harness.server.advance(day);
  harness.server.edit(id, { title: "One" });
  const history = harness.server.snapshots.get(id);
  if (!history) throw new Error("expected retained versions");
  expect(history.map((version) => version.version)).toEqual([1, 2, 3, 4]);
  // Daily retention keeps the last snapshot from each day: v1, v3 and v4.
  if (thin) history.splice(1, 1);
}

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "keeps an unrepresentable owner edit through a return (history thinned: %s, agreement visible: %s)",
  async (thin, visible) => {
    const { id, sent, back } = await mapped("open", collapse);
    editAcrossGap(id, "backlog", thin);
    expect(await back(visible)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("backlog");
    expect(harness.server.byId(id).type).toBe(target);
    expect(sent()).toEqual([]);
  },
);

it.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "sends an exact owner edit once through a return (history thinned: %s, agreement visible: %s)",
  async (thin, visible) => {
    const { id, sent, back, run } = await mapped();
    editAcrossGap(id, "done", thin);
    expect(await back(visible)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
    expect(sent()).toEqual([["status"]]);
    expect(await run()).toBe(0);
    expect(sent()).toEqual([]);
  },
);
it("keeps the row and its edit when a refused history read recovers", async () => {
  const { id, sent, back, run } = await mapped("open", collapse);
  harness.server.edit(id, { status: "backlog" });
  harness.server.refuseNext(
    `GET /items/${id}/versions`,
    403,
    "type_not_permitted",
  );
  expect(await back()).toBe(0);
  expect(harness.server.byId(id).properties["status"]).toBe("backlog");
  expect(harness.server.byId(id).type).toBe(target);
  expect(sent()).toEqual([]);
  expect(await run()).toBe(0);
  expect(harness.server.byId(id).properties["status"]).toBe("backlog");
  expect(harness.server.byId(id).type).toBe(target);
  expect(sent()).toEqual([]);
});
