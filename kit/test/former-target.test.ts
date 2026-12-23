import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import type { KindMapping, StatusField } from "../src/mapping.js";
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
const plan = "common.plan";

const words = (...values: [string, string][]): StatusField["words"] =>
  values.map(([value, group]) => ({ value, group }) as never);
const ownWords = words(["open", "not_started"], ["done", "completed"]);
const taskWords = words(
  ["open", "not_started"],
  ["backlog", "not_started"],
  ["done", "completed"],
);
const planWords = words(["planned", "not_started"], ["done", "completed"]);

const entry = (of: number, more: Record<string, unknown> = {}): Entry => ({
  source_id: `a:${String(of)}`,
  properties: {
    title: `Entry ${String(of)}`,
    note: "first",
    vendor_id: `v${String(of)}`,
    ...more,
  },
});

let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
  held = vendor([entry(1), entry(2)]);
  const ticket = {
    title: { type: "string" },
    note: { type: "string" },
    assignee: { type: "string" },
  };
  for (const id of [task, bug, plan])
    harness.server.installType({ id, fields: { ...ticket } });
});
afterEach(async () => {
  await harness.close();
});

const row = (of = 1): Row => harness.server.row(`a:${String(of)}`);
const said = (): string | undefined =>
  harness.problems()["mapping-former:entry"];
const command = "marfa plugins mapping rewrite test --kind entry";

function carry(type: string, more: Partial<KindMapping> = {}): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = { enabled: true, target_type: type, ...more };
  harness.server.saveMapping();
}

function ask(): void {
  const { mapping } = harness.server;
  mapping.rewrites.push({
    number: mapping.version,
    version: mapping.version,
    kinds: ["entry"],
    requested_at: "2026-09-25T09:00:00.000Z",
  });
}

async function run(): Promise<number> {
  held.changes.length = 0;
  return harness.twoWay(held);
}

async function ran(): Promise<void> {
  expect(await run(), harness.lines.join("\n")).toBe(0);
}

const refusals = (): string[] =>
  Object.keys(harness.problems()).filter((key) => key.startsWith("refused:"));

describe("a second change of target with no rewrite", () => {
  it.each([1, 2, 1200])(
    "succeeds, writes new entries and says once where %i rows wait",
    async (count) => {
      held.entries = Array.from({ length: count }, (_, at) => entry(at + 1));
      carry(task);
      await ran();
      carry(bug);
      held.entries.push(entry(5000));
      for (let again = 0; again < 2; again += 1) {
        const before = harness.server.requests.length;
        await ran();
        expect(harness.server.requests.length - before).toBeLessThan(80);
        expect(harness.lastRun().outcome).toBe("succeeded");
        expect(row(5000).type).toBe(bug);
        expect(row().type).toBe(task);
        expect(harness.server.rows).toHaveLength(count + 1);
        expect(refusals()).toEqual([]);
        expect(said()).toContain(
          `${String(count)} ${count === 1 ? "row" : "rows"} on ${task}`,
        );
        expect(said()).toContain(command);
      }
    },
  );

  it("sends no edit, trash or purge made to a row there, and nothing about it at all", async () => {
    held.entries.push(entry(3), entry(4));
    carry(task);
    await ran();
    carry(bug);
    harness.server.edit(row(1).id, { title: "Mine" });
    harness.server.trash(row(2).id);
    harness.server.trash(row(3).id);
    harness.server.purge("a:3");
    for (let again = 0; again < 2; again += 1) {
      await ran();
      expect(held.changes).toEqual([]);
      expect(row(1).properties["title"]).toBe("Mine");
      expect(row(2).state).toBe("trashed");
    }
  });

  it("says nothing where the former type holds none, or while the kind is off", async () => {
    held.entries = [];
    carry(task);
    await ran();
    carry(bug);
    await ran();
    expect(said()).toBeUndefined();
    held.entries = [entry(1)];
    await ran();
    carry(plan);
    await ran();
    expect(said()).toContain(`1 row on ${bug}`);
    carry(plan, { enabled: false });
    await ran();
    expect(said()).toBeUndefined();
  });

  it("names each type that holds some, and takes them up where the kind is mapped back", async () => {
    carry(task);
    await ran();
    carry(bug);
    held.entries.push(entry(3));
    await ran();
    carry(plan);
    await ran();
    expect(said()).toContain(`2 rows on ${task}`);
    expect(said()).toContain(`1 row on ${bug}`);
    harness.server.edit(row().id, { title: "Mine" });
    carry(task);
    await ran();
    expect(held.changes.map((change) => [...change.changed])).toEqual([
      ["title"],
    ]);
    expect(said()).toContain(`1 row on ${bug}`);
    expect(said()).not.toContain(`rows on ${task}`);
  });

  it("sends nothing for the layout of an earlier time, where the kind is mapped back with another", async () => {
    carry(task, {
      fields: { title: { from: "note" }, note: { from: "title" } },
    });
    await ran();
    carry(bug);
    await ran();
    carry(task);
    await ran();
    expect(held.changes).toEqual([]);
    expect(row().properties).toMatchObject({ title: "Entry 1", note: "first" });
    harness.server.edit(row().id, { title: "Mine" });
    await ran();
    expect(held.changes.map((change) => [...change.changed])).toEqual([
      ["title"],
    ]);
  });

  it("succeeds where a rewrite cut short had moved rows onto a type that held none before", async () => {
    await ran();
    carry(task);
    await ran();
    expect([row(1).type, row(2).type]).toEqual([own, own]);
    ask();
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => row(2).type === task,
      503,
      "unavailable",
    );
    expect(await run()).not.toBe(0);
    harness.server.stopRefusing();
    harness.server.mapping.rewrites = [];
    carry(bug);
    await ran();
    expect([row(1).type, row(2).type]).toEqual([task, task]);
    expect(refusals()).toEqual([]);
    expect(said()).toContain(`any on ${task}`);
  });

  it("holds back an entry the vendor moved, whose row may be the one there", async () => {
    carry(task);
    await ran();
    carry(bug);
    held.entries = [
      {
        ...entry(9),
        properties: { ...entry(9).properties, title: "Entry 1" },
        movedFrom: "v1",
      },
    ];
    await ran();
    expect(harness.server.rows).toHaveLength(2);
    ask();
    await ran();
    expect(harness.server.rows).toHaveLength(2);
    expect(row(1).type).toBe(bug);
    expect(row(1).properties["vendor_id"]).toBe("v9");
  });

  it("does the same for a kind that only comes in", async () => {
    held.direction = "in";
    carry(task);
    await ran();
    carry(bug);
    await ran();
    expect(refusals()).toEqual([]);
    expect(said()).toContain(`2 rows on ${task}`);
    ask();
    await ran();
    expect([row(1).type, row(2).type]).toEqual([bug, bug]);
    expect(said()).toBeUndefined();
  });

  it("says so with no number where the last release kept none", async () => {
    carry(task);
    await ran();
    const kept = harness.server.connectorState?.["onTypes"];
    expect(kept).toBeDefined();
    Reflect.deleteProperty(harness.server.connectorState ?? {}, "onTypes");
    carry(bug);
    await ran();
    expect(refusals()).toEqual([]);
    expect(said()).toContain(`on ${task}`);
    expect(said()).toContain(command);
  });
});

describe("a rewrite of rows first made on a former target", () => {
  it("moves them, keeps what the owner wrote, clears the request and sends only the owner's change", async () => {
    carry(task);
    await ran();
    harness.server.edit(row().id, { assignee: "Sam", title: "Mine" });
    carry(bug);
    ask();
    await ran();
    expect(row(1).type).toBe(bug);
    expect(row(2).type).toBe(bug);
    expect(row().properties).toMatchObject({
      title: "Mine",
      note: "first",
      assignee: "Sam",
      vendor_id: "v1",
    });
    expect(harness.server.rewritesDone).toHaveLength(1);
    expect(held.changes.map((change) => [...change.changed])).toEqual([
      ["title"],
    ]);
    expect(harness.problems()).toEqual({});
    await ran();
    expect(held.changes).toEqual([]);
  });

  it("reads each field by the former mapping and lays it out by the new one", async () => {
    carry(task, {
      fields: {
        title: { from: "note" },
        note: { template: "{{ title }}!" },
        assignee: { fixed: "Team" },
      },
    });
    held.entries = [entry(1)];
    await ran();
    expect(row().properties).toMatchObject({
      title: "first",
      note: "Entry 1!",
      assignee: "Team",
    });
    held.entries = [];
    harness.server.edit(row().id, { title: "Mine" });
    carry(bug, {
      fields: { note: { from: "note" }, title: { from: "title" } },
    });
    ask();
    await ran();
    expect(row().type).toBe(bug);
    expect(row().properties["note"]).toBe("Mine");
    expect(row().properties).not.toHaveProperty("assignee");
    expect(held.changes.map((change) => [...change.changed])).toEqual([
      ["note"],
    ]);
    held.entries = [entry(1, { note: "Mine" })];
    await ran();
    expect(row().properties).toMatchObject({ title: "Entry 1", note: "Mine" });
  });

  it("moves them back onto the kind's own type", async () => {
    carry(task);
    await ran();
    harness.server.edit(row().id, { title: "Mine" });
    held.entries = [];
    carry(own);
    ask();
    await ran();
    expect([row(1).type, row(2).type]).toEqual([own, own]);
    expect(row().properties).toMatchObject({ title: "Mine", vendor_id: "v1" });
    expect(harness.server.rewritesDone).toHaveLength(1);
  });

  it("moves what a run or two without a rewrite left, from each type", async () => {
    carry(task);
    await ran();
    carry(bug);
    held.entries.push(entry(3));
    await ran();
    carry(plan);
    await ran();
    ask();
    await ran();
    expect([1, 2, 3].map((of) => row(of).type)).toEqual([plan, plan, plan]);
    expect(harness.problems()).toEqual({});
  });

  it("has a connector that reads only changes read in full after it", async () => {
    const seen: string[] = [];
    held.twoWayRead = async (context) => {
      seen.push(context.written(own).join());
      await context.upsert(own, held.entries);
    };
    carry(task);
    await ran();
    carry(bug);
    await ran();
    await ran();
    ask();
    await ran();
    await ran();
    carry(task);
    await ran();
    carry(bug);
    await ran();
    expect(seen[2]).toBe(seen[1]);
    expect(seen[3]).not.toBe(seen[2]);
    expect(seen[4]).toBe(seen[3]);
    expect(seen[5]).toBe(seen[4]);
    expect(seen[6]).not.toBe(seen[5]);
  });

  it("is taken up where it stopped, whichever type the kind is mapped onto then", async () => {
    held.entries = [1, 2, 3].map((of) => entry(of));
    for (const next of [bug, plan]) {
      await harness.close();
      harness = await Harness.create();
      for (const id of [task, bug, plan])
        harness.server.installType({
          id,
          fields: {
            title: { type: "string" },
            note: { type: "string" },
            assignee: { type: "string" },
          },
        });
      carry(task);
      await ran();
      harness.server.edit(row(1).id, { assignee: "Sam" });
      harness.server.edit(row(3).id, { assignee: "Alex" });
      carry(bug);
      ask();
      harness.server.refuseWhere(
        `PATCH /items/${row(2).id}`,
        () => true,
        503,
        "unavailable",
      );
      expect(await run()).not.toBe(0);
      expect([1, 2, 3].map((of) => row(of).type)).toEqual([bug, task, task]);
      harness.server.stopRefusing();
      if (next === plan) carry(plan);
      await ran();
      expect(
        [1, 2, 3].map((of) => row(of).type),
        harness.lines.join("\n"),
      ).toEqual([next, next, next]);
      expect(row(1).properties["assignee"]).toBe("Sam");
      expect(row(3).properties["assignee"]).toBe("Alex");
      expect(harness.problems()).toEqual({});
      expect(held.changes).toEqual([]);
    }
  });

  it("leaves a row and says what to do where no run kept the mapping it was written by", async () => {
    carry(task);
    await ran();
    held.entries = [];
    Reflect.deleteProperty(harness.server.connectorState ?? {}, "landedUnder");
    Reflect.deleteProperty(harness.server.connectorState ?? {}, "mapping");
    carry(bug);
    ask();
    await ran();
    expect(row().type).toBe(task);
    expect(harness.server.rewritesDone).toEqual([]);
    const problem = Object.values(harness.problems()).join();
    expect(problem).toContain(row().id);
    expect(problem).toContain(`map the kind back onto ${task}`);
    carry(task);
    await ran();
    carry(bug);
    ask();
    await ran();
    expect([row(1).type, row(2).type]).toEqual([bug, bug]);
    expect(harness.problems()).toEqual({});
  });

  it("leaves the request where the former type is gone", async () => {
    carry(task);
    await ran();
    carry(bug);
    ask();
    harness.server.types.delete(task);
    await run();
    expect(row().type).toBe(task);
    expect(harness.server.rewritesDone).toEqual([]);
    expect(Object.values(harness.problems()).join()).toContain(task);
  });

  it("moves thousands, a page of agreements at a time", async () => {
    held.entries = Array.from({ length: 1200 }, (_, at) => entry(at + 1));
    carry(task);
    await ran();
    carry(bug);
    ask();
    await ran();
    expect(new Set(harness.server.rows.map(({ type }) => type))).toEqual(
      new Set([bug]),
    );
  });

  it("keeps tags and connections as they were", async () => {
    held.connections = [
      {
        id: "attached-to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [own],
        to_type_constraints: [own],
      },
    ];
    harness.server.grants.edge_permissions = { "attached-to": "write" };
    held.tagKind = { tags: true };
    held.entries = [
      { ...entry(1), tags: ["a"] } as Entry,
      {
        ...entry(2),
        connections: { "attached-to": [{ type: own, id: "v1" }] },
      },
    ];
    carry(task);
    await ran();
    harness.server.tags.get(row(1).id)?.push("mine");
    const edges = structuredClone(harness.server.edges);
    expect(edges).toHaveLength(1);
    carry(bug);
    held.entries.push({
      ...entry(3),
      connections: { "attached-to": [{ type: own, id: "v1" }] },
    });
    await ran();
    expect(row(3).type).toBe(bug);
    expect(harness.server.edges).toEqual(edges);
    ask();
    await ran();
    expect(harness.server.edges).toHaveLength(2);
    expect(harness.server.edges[0]).toEqual(edges[0]);
    expect(harness.server.edges[1]).toMatchObject({
      from_id: row(3).id,
      to_id: row(1).id,
    });
    expect(harness.server.tags.get(row(1).id)?.sort()).toEqual(["a", "mine"]);
    expect(harness.problems()).toEqual({});
  });
});

describe("a rewrite that leaves rows in the bin", () => {
  it("says how many and what to do, until they are moved or gone", async () => {
    carry(task);
    await ran();
    harness.server.trash(row(2).id);
    await ran();
    carry(bug);
    ask();
    for (let again = 0; again < 2; again += 1) {
      await ran();
      expect(row(1).type).toBe(bug);
      expect(row(2).type).toBe(task);
      expect(harness.server.rewritesDone).toHaveLength(1);
      expect(said()).toContain(`1 in the bin on ${task}`);
      expect(said()).toContain("restore");
      expect(said()).toContain(command);
    }
    harness.server.transition(row(2).id, "active");
    await ran();
    expect(refusals()).toEqual([]);
    expect(row(2).type).toBe(task);
    expect(said()).toContain(task);
    ask();
    await ran();
    expect(row(2).type).toBe(bug);
    expect(harness.problems()).toEqual({});
  });
});

it("sends nothing for the layout a restored row was left in, where the kind comes back to its type", async () => {
  carry(task, {
    fields: { title: { from: "note" }, note: { from: "title" } },
  });
  await ran();
  harness.server.trash(row(2).id);
  await ran();
  carry(bug);
  ask();
  await ran();
  harness.server.transition(row(2).id, "active");
  carry(task);
  await ran();
  expect(held.changes.map(({ kind }) => kind)).toEqual(["restored"]);
  expect(row(2).properties).toMatchObject({ title: "Entry 2", note: "first" });
});

describe("a status on a former target", () => {
  const typed = (id: string, status: StatusField["words"]) => ({
    ...linkedType,
    id,
    fields: {
      ...linkedType.fields,
      status: { type: "status" as const, status_values: [...status] },
    },
  });
  beforeEach(() => {
    held.kindType = typed(own, ownWords) as never;
    held.kindFields = [...testFields, "status"];
    harness.server.types.set(own, typed(own, ownWords) as never);
    for (const [id, status] of [
      [task, taskWords],
      [bug, taskWords],
      [plan, planWords],
    ] as const) {
      const type: Record<string, unknown> = typed(id, status);
      delete type["link_field"];
      harness.server.types.set(id, type as never);
    }
    held.entries = [entry(1, { status: "open" }), entry(2, { status: "done" })];
  });
  const status = (of: number): unknown => row(of).properties["status"];

  it("moves with the row, and an edit of it is sent", async () => {
    carry(task);
    await ran();
    held.entries = [];
    harness.server.edit(row(1).id, { status: "done" });
    carry(bug);
    ask();
    await ran();
    expect([row(1).type, row(2).type]).toEqual([bug, bug]);
    expect([status(1), status(2)]).toEqual(["done", "done"]);
    expect(
      held.changes.map(({ item, changed }) => [
        item.properties["status"],
        [...changed],
      ]),
    ).toEqual([["done", ["status"]]]);
  });

  it("takes a word the vendor went back to after the owner's was sent", async () => {
    carry(task);
    await ran();
    held.entries = [];
    harness.server.edit(row(1).id, { status: "done" });
    await ran();
    expect(held.changes).toHaveLength(1);
    held.entries = [entry(1, { status: "open" })];
    carry(bug);
    ask();
    await ran();
    expect(status(1)).toBe("open");
    expect(held.changes).toEqual([]);
  });

  it("takes the new type's word for the vendor's where the types' words differ", async () => {
    carry(task);
    await ran();
    held.entries = [];
    carry(plan);
    ask();
    await ran();
    expect([status(1), status(2)]).toEqual(["planned", "done"]);
    expect(held.changes).toEqual([]);
    carry(bug);
    ask();
    await ran();
    expect([status(1), status(2)]).toEqual(["open", "done"]);
    expect(held.changes).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("leaves a row whose status the new type lacks, and says so", async () => {
    carry(task);
    await ran();
    harness.server.edit(row(1).id, { status: "backlog" });
    carry(plan);
    ask();
    await ran();
    expect(row(1).type).toBe(task);
    expect(status(1)).toBe("backlog");
    expect(row(2).type).toBe(plan);
    expect(Object.values(harness.problems()).join()).toContain("backlog");
    expect(refusals()).toEqual([]);
  });

  it.each([
    ["made on the former type", true],
    ["on the kind's own type before", false],
  ])(
    "sends an edit of it once, where a rewrite of rows %s stops after moving one and the kind is mapped on",
    async (_, made) => {
      if (made) carry(task);
      await ran();
      held.entries = [];
      harness.server.edit(row(1).id, { status: "done" });
      carry(bug);
      ask();
      harness.server.refuseWhere(
        "POST /connectors/connector-1/agreements",
        () => row(1).type === bug,
        503,
        "unavailable",
      );
      expect(await run()).not.toBe(0);
      expect(row(1).type).toBe(bug);
      expect(held.changes).toEqual([]);
      harness.server.stopRefusing();
      carry(plan);
      ask();
      await ran();
      expect([row(1).type, row(2).type]).toEqual([plan, plan]);
      expect([status(1), status(2)]).toEqual(["done", "done"]);
      expect(held.changes.map((change) => [...change.changed])).toEqual([
        ["status"],
      ]);
      await ran();
      expect(held.changes).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("still syncs a row that a rewrite cut short never moved, once the kind is mapped back", async () => {
    carry(task);
    await ran();
    held.entries = [];
    harness.server.edit(row(1).id, { title: "Mine" });
    carry(bug);
    ask();
    harness.server.refuseWhere(
      `PATCH /items/${row(1).id}`,
      () => true,
      503,
      "unavailable",
    );
    expect(await run()).not.toBe(0);
    harness.server.stopRefusing();
    carry(task);
    ask();
    await ran();
    expect([row(1).type, row(2).type]).toEqual([task, task]);
    expect(held.changes.map((change) => [...change.changed])).toEqual([
      ["title"],
    ]);
  });

  it("comes back with a row that a rewrite cut short had moved, once the kind is mapped back", async () => {
    await ran();
    held.entries = [];
    carry(task);
    ask();
    harness.server.refuseWhere(
      `PATCH /items/${row(2).id}`,
      () => true,
      503,
      "unavailable",
    );
    expect(await run()).not.toBe(0);
    expect([row(1).type, row(2).type]).toEqual([task, own]);
    harness.server.stopRefusing();
    carry(own);
    await ran();
    expect([row(1).type, row(2).type]).toEqual([own, own]);
    expect([status(1), status(2)]).toEqual(["open", "done"]);
    expect(held.changes).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});
