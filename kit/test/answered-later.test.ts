import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import { Harness, linkedType, testFields, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const statusType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: {
      type: "status",
      status_values: [
        { value: "open", group: "not_started" },
        { value: "doing", group: "in_progress" },
        { value: "done", group: "completed" },
      ],
    },
  },
};

// A service that answers each write with the whole item as it holds it.
async function service(journaled: boolean) {
  const { server } = harness;
  server.types.set(statusType.id, { ...statusType });
  const item = {
    properties: {
      title: "One",
      note: "first",
      status: "open",
      vendor_id: "v1",
    } as Record<string, unknown>,
    changed_at: "2026-09-01T00:00:00.000Z",
  };
  const entry = (): Entry => ({ source_id: "a:1", ...structuredClone(item) });
  const held = vendor();
  held.kindType = statusType;
  held.kindFields = [...testFields, "status"];
  held.journaled = journaled;
  held.twoWayRead = (context) => context.upsert(statusType.id, [entry()]);
  held.answer = ({ changed, item: row }) => {
    for (const field of changed) item.properties[field] = row.properties[field];
    return entry();
  };
  await harness.twoWay(held);
  const row = () => server.row("a:1");
  return {
    held,
    row,
    item,
    // A change at the service one second after the row last changed.
    change: (field: string, value: string | undefined): void => {
      item.properties[field] = value;
      item.changed_at = new Date(
        Date.parse(row().updated_at) + 1000,
      ).toISOString();
    },
    run: async () => {
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      return held.changes.map(({ changed }) => [...changed]);
    },
  };
}

describe("an edit sent again, whose answer states another field as the service holds it now", () => {
  const replayed = async () => {
    const one = await service(true);
    const { id } = one.row();
    harness.server.edit(id, { title: "Mine" });
    one.held.unreachable = new Set([id]);
    await one.run();
    one.held.unreachable = undefined;
    return { ...one, id };
  };

  it.each([
    ["note", "theirs"],
    ["status", "done"],
  ])("leaves the later %s to the read that follows", async (field, theirs) => {
    const { id, row, run, change, item } = await replayed();
    harness.server.edit(id, { [field]: field === "status" ? "doing" : "mine" });
    change(field, theirs);
    expect(await run()).toEqual([["title"]]);
    expect(Object.keys(harness.problems())).toEqual([`conflict-lost:${id}`]);
    expect(await run()).toEqual([]);
    expect(row().properties).toMatchObject({ title: "Mine", [field]: theirs });
    expect(item.properties).toMatchObject({ title: "Mine", [field]: theirs });
  });

  it("sends an edit made after the service's change of the same field", async () => {
    const { id, run, change, item } = await replayed();
    change("note", "theirs");
    harness.server.advance(60_000);
    harness.server.edit(id, { note: "mine" });
    expect(await run()).toEqual([["title"]]);
    expect(await run()).toEqual([["note"]]);
    expect(item.properties).toMatchObject({ title: "Mine", note: "mine" });
  });

  it("takes what the service set or cleared where Marfa changed nothing else", async () => {
    const { row, run, change } = await replayed();
    change("note", undefined);
    change("status", "done");
    expect(await run()).toEqual([["title"]]);
    expect(row().properties).toMatchObject({ title: "Mine", status: "done" });
    expect(row().properties["note"]).toBeUndefined();
    expect(harness.problems()).toEqual({});
    expect(await run()).toEqual([]);
  });

  it("keeps what was agreed since the edit was first sent", async () => {
    const { id, held, row, run, change } = await replayed();
    held.unreachable = new Set([id]);
    change("note", "theirs");
    change("status", "done");
    await run();
    const theirs = { note: "theirs", status: "done" };
    expect(row().properties).toMatchObject(theirs);
    held.unreachable = undefined;
    held.answer = () => undefined;
    expect(await run()).toEqual([["title"]]);
    expect(await run()).toEqual([]);
    expect(row().properties).toMatchObject(theirs);
  });
});

describe("the answer to an edit the service took after it changed another field", () => {
  it("is written where Marfa did not change that field", async () => {
    const { held, row, run, change } = await service(false);
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = () => {
      change("note", "theirs");
    };
    expect(await run()).toEqual([["title"]]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "theirs" });
  });

  it("leaves that field to the next read where a person edited it meanwhile", async () => {
    const { held, row, run, change, item } = await service(false);
    const { id } = row();
    harness.server.edit(id, { title: "Mine" });
    held.duringChange = () => {
      harness.server.edit(id, { note: "mine" });
      change("note", "theirs");
    };
    expect(await run()).toEqual([["title"]]);
    held.duringChange = undefined;
    expect(await run()).toEqual([]);
    expect(Object.keys(harness.problems())).toEqual([`conflict-lost:${id}`]);
    expect(row().properties["note"]).toBe("theirs");
    expect(item.properties["note"]).toBe("theirs");
  });

  it.each(["archived", "active"] as const)(
    "is written beside a move to %s",
    async (state) => {
      const { held, row, run, change } = await service(false);
      const { id } = row();
      if (state === "active") {
        harness.server.transition(id, "archived");
        await run();
      }
      harness.server.transition(id, state);
      held.duringChange = () => {
        change("note", "theirs");
      };
      await run();
      expect(row()).toMatchObject({ state, properties: { note: "theirs" } });
    },
  );

  it("agrees on the service's form of what the edit carried", async () => {
    const { held, row, run, item } = await service(false);
    harness.server.edit(row().id, { title: "Mine " });
    held.answer = () => {
      item.properties["title"] = "Mine";
      return { source_id: "a:1", ...structuredClone(item) };
    };
    expect(await run()).toEqual([["title"]]);
    expect(await run()).toEqual([]);
    expect(row().properties["title"]).toBe("Mine ");
  });
});

it("a restore from the bin brings in what the service changed as it took the trash", async () => {
  const { held, row, run, change } = await service(false);
  const { id } = row();
  harness.server.trash(id);
  held.duringChange = () => {
    change("note", "theirs");
  };
  await run();
  held.duringChange = undefined;
  harness.server.restore(id);
  await run();
  await run();
  expect(row()).toMatchObject({
    state: "active",
    properties: { note: "theirs" },
  });
});

it("an edit sent again keeps the connections agreed since it was first sent", async () => {
  const { server } = harness;
  server.grants = {
    type_permissions: { "test.entry": "write" },
    edge_permissions: { "test.blocks": "write" },
  };
  const entry = (n: number, ...blocked: number[]): Entry => ({
    source_id: `a:${String(n)}`,
    properties: { title: `Entry ${String(n)}`, vendor_id: `v${String(n)}` },
    connections: {
      "test.blocks": blocked.map((one) => ({
        type: "test.entry",
        id: `v${String(one)}`,
      })),
    },
  });
  const held = vendor([entry(1, 2), entry(2), entry(3)]);
  held.connections = [
    {
      id: "test.blocks",
      cardinality: "many-to-many",
      from_type_constraints: ["test.entry"],
      to_type_constraints: ["test.entry"],
    },
  ];
  held.journaled = true;
  await harness.twoWay(held);
  const { id } = server.row("a:1");
  server.edit(id, { title: "Mine" });
  held.unreachable = new Set([id]);
  await harness.twoWay(held);
  held.entries = [entry(1, 3), entry(2), entry(3)];
  await harness.twoWay(held);
  held.unreachable = undefined;
  held.entries = [];
  held.changes.length = 0;
  await harness.twoWay(held);
  await harness.twoWay(held);
  expect(held.changes.map(({ connections }) => connections)).toEqual([
    undefined,
  ]);
  expect(
    server
      .targetsOf(id, "test.blocks")
      .map((one) => server.byId(one).source_id),
  ).toEqual(["a:3"]);
});
