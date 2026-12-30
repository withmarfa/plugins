import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import type { KindMapping, StatusField } from "../src/mapping.js";
import {
  Harness,
  linkedType,
  noteType,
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

function carry(
  type: string,
  more: Partial<KindMapping> = {},
  kind = "entry",
): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds[kind] = { enabled: true, target_type: type, ...more };
  harness.server.saveMapping();
}

let asked = 0;
function ask(...kinds: string[]): void {
  const { mapping } = harness.server;
  asked += 1;
  mapping.rewrites.push({
    number: asked,
    version: mapping.version,
    kinds: kinds.length > 0 ? kinds : ["entry"],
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
      { ...entry(1), tags: ["a"] },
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
    held.kindType = typed(own, ownWords);
    held.kindFields = [...testFields, "status"];
    harness.server.types.set(own, typed(own, ownWords));
    for (const [id, status] of [
      [task, taskWords],
      [bug, taskWords],
      [plan, planWords],
    ] as const) {
      const type: Record<string, unknown> = typed(id, status);
      delete type["link_field"];
      harness.server.types.set(id, type);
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

  it("takes a word the vendor goes back to once the row is on the kind's own type again", async () => {
    carry(task);
    await ran();
    held.entries = [];
    harness.server.edit(row(1).id, { status: "done" });
    await ran();
    expect(held.changes).toHaveLength(1);
    carry(own);
    ask();
    await ran();
    expect(row(1).type).toBe(own);
    expect(status(1)).toBe("done");
    held.entries = [entry(1, { status: "open" })];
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

const swapped: Partial<KindMapping> = {
  fields: { title: { from: "note" }, note: { from: "title" } },
};
const agreements = "POST /connectors/connector-1/agreements";

describe("a layout that no run finished settling rows for", () => {
  it.each([
    ["on the former type", false],
    ["on the kind's own type", true],
  ])("is not what rows first made %s are read by", async (_, ownFirst) => {
    if (ownFirst) {
      await ran();
      ask();
    }
    carry(task);
    await ran();
    expect(row().type).toBe(task);
    carry(task, swapped);
    harness.server.refuseWhere(agreements, () => true, 503, "unavailable");
    expect(await run()).not.toBe(0);
    harness.server.stopRefusing();
    held.entries = [];
    carry(bug);
    ask();
    await ran();
    expect(held.changes).toEqual([]);
    expect(row().type).toBe(bug);
    expect(row().properties).toMatchObject({ title: "Entry 1", note: "first" });
  });

  it("sends nothing of a row that one settled before it was cut short", async () => {
    held.entries = Array.from({ length: 501 }, (_, at) => entry(at + 1));
    carry(task);
    await ran();
    carry(task, swapped);
    let writes = 0;
    harness.server.refuseWhere(
      agreements,
      () => (writes += 1) > 1,
      503,
      "unavailable",
    );
    expect(await run()).not.toBe(0);
    expect(writes).toBeGreaterThan(1);
    harness.server.stopRefusing();
    const listed = held.entries;
    held.entries = [];
    carry(bug);
    ask();
    await ran();
    expect(held.changes).toEqual([]);
    held.entries = listed;
    await ran();
    expect(held.changes).toEqual([]);
    expect(
      harness.server.rows.filter(
        ({ properties }) => properties["note"] !== "first",
      ),
    ).toEqual([]);
  });

  it("holds a rewrite back while rows on the new target wait for theirs", async () => {
    held.entries = [entry(1)];
    carry(bug, swapped);
    await ran();
    carry(task);
    held.entries.push(entry(2));
    await ran();
    expect([row(1).type, row(2).type]).toEqual([bug, task]);
    held.entries = [];
    carry(bug);
    ask();
    harness.server.refuseWhere(
      agreements,
      () => row(2).type === bug,
      503,
      "unavailable",
    );
    await run();
    await run();
    harness.server.stopRefusing();
    carry(plan);
    ask();
    await ran();
    expect(held.changes).toEqual([]);
    held.entries = [entry(1), entry(2)];
    await ran();
    for (const of of [1, 2]) {
      expect(row(of).type).toBe(plan);
      expect(row(of).properties).toMatchObject({
        title: `Entry ${String(of)}`,
        note: "first",
      });
    }
  });
});

describe("a kind mapped onto a type that holds another kind's rows", () => {
  const note = "test.note";
  const stopped = (): string | undefined =>
    harness.problems()["mapping-held:note"];
  beforeEach(() => {
    harness.server.types.set(note, { ...noteType });
    harness.server.grants = {
      type_permissions: { [own]: "write", [note]: "write" },
    };
    held.notes = [entry(9)];
  });

  it("waits, sends none of them as its own, and starts by itself once a rewrite moved them", async () => {
    carry(task);
    await ran();
    harness.server.trash(row(2).id);
    await ran();
    harness.server.edit(row(1).id, { title: "Mine" });
    carry(bug);
    carry(task, {}, "note");
    for (let again = 0; again < 2; again += 1) {
      await ran();
      expect(held.changes).toEqual([]);
      expect(row(9).type).toBe(note);
      expect(stopped()).toContain("the kind entry");
      expect(stopped()).toContain(command);
    }
    ask();
    await ran();
    expect(row(1).type).toBe(bug);
    expect(held.changes.map(({ item }) => item.type)).toEqual([own]);
    expect(harness.server.rewritesDone).toHaveLength(1);
    await ran();
    expect(stopped()).toContain("in the bin");
    harness.server.purge("a:2");
    ask();
    await ran();
    held.notes = [entry(9), entry(8)];
    await ran();
    expect(stopped()).toBeUndefined();
    expect(row(8).type).toBe(task);
    ask("note");
    await ran();
    expect(row(9).type).toBe(task);
    // The vendor still gives the one that was purged.
    expect(Object.keys(harness.problems())).toEqual(["remembered"]);
  });

  it("says to turn the first on again where it's off", async () => {
    carry(task);
    await ran();
    carry(task, { enabled: false });
    carry(task, {}, "note");
    await ran();
    expect(stopped()).toContain("turn entry on");
  });

  // An earlier release kept no counts, and named every type a kind was mapped
  // onto, whether or not it wrote there.
  describe("in the state of an earlier release", () => {
    beforeEach(async () => {
      held.entries = [];
      carry(task);
      await ran();
      carry(own);
      held.entries = [entry(1)];
      carry(task, {}, "note");
      await ran();
      const state = harness.server.connectorState;
      expect(state?.["landed"]).toMatchObject({
        [own]: expect.arrayContaining([task]) as unknown,
      });
      Reflect.deleteProperty(state ?? {}, "onTypes");
    });

    it("goes on with a kind that already synced there", async () => {
      held.notes = [entry(9), entry(8)];
      await ran();
      expect(stopped()).toBeUndefined();
      expect(row(8).type).toBe(task);
    });

    it("holds no new entry of the kind that left", async () => {
      held.entries = [entry(1), { ...entry(7), movedFrom: "v700" }];
      await ran();
      expect(row(7).type).toBe(own);
    });
  });

  it("frees the rewrite of the first when it leaves without having written there", async () => {
    carry(task);
    await ran();
    carry(bug);
    carry(task, {}, "note");
    await ran();
    carry(note, {}, "note");
    ask("entry", "note");
    await ran();
    expect([1, 2].map((of) => row(of).type)).toEqual([bug, bug]);
    expect(row(9).type).toBe(note);
    expect(harness.problems()).toEqual({});
  });

  // Its link is that of an entry too, as of a service that numbers each kind.
  const numbered = (of: number, link: number): Entry =>
    entry(of, { vendor_id: `v${String(link)}` });
  const sent = (): string[] =>
    held.changes.map(
      ({ kind, item }) =>
        `${kind} ${item.type} ${String(item.properties["vendor_id"])}`,
    );
  // The entries leave the type for their own, and the notes take it.
  async function changePlaces(more: Partial<KindMapping> = {}): Promise<void> {
    carry(own);
    carry(task, more, "note");
    ask("entry", "note");
    await ran();
    expect([row(1).type, row(2).type]).toEqual([own, own]);
  }
  // Entry 2 stays on a type that it left before, so its request stays open.
  async function keepOneBack(): Promise<void> {
    carry(plan);
    ask();
    await ran();
    harness.server.refuseWhere(
      `PATCH /items/${row(2).id}`,
      () => true,
      400,
      "validation_error",
    );
  }

  it.each([
    ["updated", (id: string) => harness.server.edit(id, { title: "Mine" })],
    ["archived", (id: string) => harness.server.transition(id, "archived")],
    ["trashed", (id: string) => harness.server.trash(id)],
  ])(
    "sends what is %s as of its own kind once the two change places",
    async (kind, act) => {
      held.notes = [numbered(8, 1), numbered(9, 3)];
      carry(task);
      await ran();
      await changePlaces();
      act(row(8).id);
      act(row(9).id);
      await ran();
      expect(sent()).toEqual([`${kind} ${note} v1`, `${kind} ${note} v3`]);
      await ran();
      expect(sent()).toEqual([]);
      expect(harness.server.mapping.rewrites).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it.each([false, true])(
    "sends a purge as of the kind that is on the type, while an item of the kind that left it waits elsewhere (it has left too: %s)",
    async (left) => {
      held.notes = [numbered(9, 1)];
      carry(task);
      await ran();
      await keepOneBack();
      carry(own);
      ask();
      await ran();
      carry(task, {}, "note");
      ask("note");
      await ran();
      expect([row(1), row(2), row(9)].map(({ type }) => type)).toEqual([
        own,
        plan,
        task,
      ]);
      harness.server.trash(row(9).id);
      harness.server.purge("a:9");
      held.notes = [];
      if (left) {
        carry(note, {}, "note");
        ask("note", "entry");
      }
      await ran();
      expect(sent()).toEqual([`purged ${note} v1`]);
      await ran();
      expect(sent()).toEqual([]);
      expect(row(1).state).toBe("active");
    },
  );

  it("keeps the type for a kind whose first row there a run wrote just before it stopped", async () => {
    held.entries = [];
    carry(task);
    await ran();
    held.entries = [entry(1)];
    await harness.cutOff(held, () => harness.server.rows.length > 1);
    expect(row(1).type).toBe(task);
    carry(own);
    ask();
    carry(task, {}, "note");
    ask("note");
    await ran();
    expect([row(1).type, row(9).type]).toEqual([own, note]);
    await ran();
    expect([row(1).type, row(9).type]).toEqual([own, task]);
  });

  it("sends nothing of an item that a person moved there from another kind's type, until it's back", async () => {
    carry(task, {}, "note");
    await ran();
    const { id } = row(1);
    harness.server.retype(id, task);
    await ran();
    harness.server.edit(id, { title: "Mine" });
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`other-kind:${id}`]).toContain("the kind entry");
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual([]);
    harness.server.restore(id);
    harness.server.retype(id, own);
    await ran();
    expect(sent()).toEqual([`updated ${own} v1`]);
    expect(harness.problems()).toEqual({});
  });

  describe("where a person moved an item there from another kind's type", () => {
    let id: string;
    const other = (): string | undefined =>
      harness.problems()[`other-kind:${id}`];
    beforeEach(async () => {
      carry(task, {}, "note");
      await ran();
      ({ id } = row(1));
      harness.server.retype(id, task);
      // From here on, nothing but the condition has a run read it.
      held.entries = held.notes = [];
      await ran();
      expect(other()).toContain("the kind entry");
    });
    const stands = async (): Promise<void> => {
      for (let at = 0; at < 2; at += 1) {
        await ran();
        expect(other(), String(at)).toContain("the kind entry");
      }
    };

    it("names it until it's back", async () => {
      await stands();
      harness.server.retype(id, own);
      await ran();
      expect(harness.problems()).toEqual({});
    });

    it("names it until it's purged", async () => {
      harness.server.trash(id);
      await stands();
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual([]);
      expect(Object.keys(harness.problems())).toEqual([
        `purge-unvouched:${id}`,
      ]);
    });

    it("names it while a rewrite reads its type as one that the kind there has left", async () => {
      harness.server.refuseWhere(
        `PATCH /items/${row(9).id}`,
        () => true,
        400,
        "validation_error",
      );
      carry(note, {}, "note");
      ask("note");
      await stands();
      expect(harness.server.mapping.rewrites).toHaveLength(1);
    });

    it("names it while its type is closed to the key, until its own kind is mapped onto that", async () => {
      carry(note, {}, "note");
      ask("note");
      await stands();
      expect(harness.server.mapping.rewrites).toEqual([]);
      carry(task);
      await ran();
      expect(harness.problems()).toEqual({});
      harness.server.edit(id, { title: "Mine" });
      await ran();
      expect(sent()).toEqual([`updated ${own} v1`]);
    });

    it.each([true, false])(
      "ends where the log has expired only if the run follows its type (closed to the key: %s)",
      async (isClosed) => {
        if (isClosed) {
          carry(note, {}, "note");
          ask("note");
          await stands();
        } else harness.server.purgeById(id);
        harness.server.tooOld = true;
        await ran();
        harness.server.tooOld = false;
        await ran();
        expect(other() === undefined).toBe(!isClosed);
      },
    );

    it("stops 30 days after a run last saw it, since its purge can't be seen then", async () => {
      harness.server.retype(id, bug);
      harness.server.purgeById(id);
      await stands();
      harness.clock.advance(31 * 24 * 3_600_000);
      await ran();
      expect(harness.problems()).toEqual({});
    });

    it("says nothing of it while its own kind is off", async () => {
      carry(own, { enabled: false });
      await ran();
      expect(harness.problems()).toEqual({});
      carry(own);
      await stands();
    });
  });

  it("sends no purge as of its own kind for an item that a person moved there just before", async () => {
    carry(task, {}, "note");
    await ran();
    harness.server.edit(row(1).id, { title: "Mine" });
    await ran();
    const { id } = row(1);
    harness.server.retype(id, task);
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${id}`]).toBeDefined();
  });

  it("holds the type for a kind until the purges of its items there are kept, whichever request the run is cut off at", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      harness = await Harness.create();
      for (const type of [task, plan])
        harness.server.installType({
          id: type,
          fields: { title: { type: "string" }, note: { type: "string" } },
        });
      harness.server.types.set(note, { ...noteType });
      harness.server.grants = {
        type_permissions: { [own]: "write", [note]: "write" },
      };
      held.entries = [entry(1)];
      carry(task);
      await ran();
      harness.server.trash(row(1).id);
      harness.server.purge("a:1");
      carry(own);
      carry(task, {}, "note");
      ask("entry", "note");
      const seen: string[] = [];
      let requests = 0;
      held.changes.length = 0;
      const code = await harness.cutOff(held, () => (requests += 1) === at);
      seen.push(...sent());
      for (let run = 0; run < 3; run += 1) {
        await ran();
        seen.push(...sent());
      }
      expect(new Set(seen), String(at)).toEqual(new Set([`purged ${own} v1`]));
      if (code === 0) break;
    }
  });

  it("holds the type for a kind that was mapped back onto it with another, since one of its items may leave the bin", async () => {
    carry(task);
    await ran();
    harness.server.trash(row(1).id);
    await ran();
    carry(own);
    ask();
    await ran();
    expect(row(1).type).toBe(task);
    carry(task);
    carry(task, {}, "note");
    await ran();
    carry(own);
    harness.server.restore(row(1).id);
    await ran();
    expect(stopped()).toContain("the kind entry");
    expect(row(9).type).toBe(note);
  });

  it("holds the type for a kind while an item that left the bin there can't move", async () => {
    carry(task);
    await ran();
    harness.server.trash(row(1).id);
    await ran();
    carry(own);
    carry(task, {}, "note");
    ask("entry", "note");
    await ran();
    harness.server.restore(row(1).id);
    harness.server.refuseWhere(
      `PATCH /items/${row(1).id}`,
      () => true,
      400,
      "validation_error",
    );
    for (let at = 0; at < 3; at += 1) {
      await ran();
      expect(stopped(), String(at)).toContain("the kind entry");
      expect([row(1).type, row(9).type]).toEqual([task, note]);
    }
  });

  describe("where one of the owner's items is there", () => {
    const mine = { owner_items: true };
    let id: string;
    beforeEach(async () => {
      held.direction = "both";
      let made = 0;
      held.vendorIdFor = ({ kind }) =>
        kind === "created" ? `made${String((made += 1))}` : undefined;
      carry(task, mine);
      await ran();
      ({ id } = harness.server.insert(undefined, { title: "O" }, task, "app"));
      await ran();
      expect(sent()).toEqual([`created ${own} undefined`]);
    });
    const other = (): string | undefined =>
      harness.problems()[`other-kind:${id}`];

    it.each([true, false])(
      "leaves it alone, as an item of the first kind, until that is back (agreed by this release: %s)",
      async (now) => {
        if (!now) Reflect.deleteProperty(harness.agreement(id) ?? {}, "of");
        await changePlaces(mine);
        harness.server.edit(id, { title: "Mine" });
        await ran();
        expect(other()).toContain("the kind entry");
        harness.server.transition(id, "archived");
        await ran();
        harness.server.trash(id);
        await ran();
        harness.server.restore(id);
        await ran();
        const { id: next } = harness.server.insert(
          undefined,
          { title: "New" },
          task,
          "app",
        );
        await ran();
        expect(held.changes.map(({ item }) => item.id)).toEqual([next]);
        expect(sent()).toEqual([`created ${note} undefined`]);
        expect(harness.server.byId(id)).toMatchObject({
          state: "active",
          properties: { title: "Mine", vendor_id: "made1" },
        });
        carry(note, {}, "note");
        carry(task, mine);
        ask("note", "entry");
        await ran();
        await ran();
        expect(sent()).toEqual([`updated ${own} made1`]);
        expect(other()).toBeUndefined();
      },
    );

    it.each([true, false])(
      "sends no purge of it as of the kind there now (a run saw it there: %s)",
      async (seen) => {
        await changePlaces(mine);
        if (seen) await ran();
        harness.server.trash(id);
        harness.server.purgeById(id);
        await ran();
        expect(sent()).toEqual([]);
        const named = harness.problems()["purges-left"];
        await ran();
        expect(sent()).toEqual([]);
        expect(named ?? harness.problems()["purges-left"]).toContain("made1");
      },
    );

    it("says nothing of its purge where Marfa's own clean-up put it in the bin", async () => {
      await changePlaces(mine);
      harness.server.trash(id, null);
      harness.server.purgeById(id);
      for (let run = 0; run < 2; run += 1) {
        await ran();
        expect(sent()).toEqual([]);
        expect(harness.problems()).not.toHaveProperty("purges-left");
      }
    });

    it("sends no purge of it as of the kind that takes the type in the same run", async () => {
      held.entries = [];
      for (const of of [1, 2]) {
        harness.server.trash(row(of).id);
        harness.server.purge(`a:${String(of)}`);
      }
      await ran();
      harness.server.edit(id, { title: "Mine" });
      await ran();
      expect(sent()).toEqual([`updated ${own} made1`]);
      harness.server.trash(id);
      harness.server.purgeById(id);
      carry(own);
      carry(task, mine, "note");
      await ran();
      expect(sent()).toEqual([]);
      expect(harness.problems()["mapping-held:note"]).toBeUndefined();
    });

    it("says no more of it once the first kind is back without the owner's items", async () => {
      await changePlaces(mine);
      await ran();
      expect(other()).toBeDefined();
      carry(note, {}, "note");
      carry(task);
      ask("note", "entry");
      await ran();
      await ran();
      expect(harness.problems()).toEqual({});
    });

    it("says so once for many", async () => {
      for (let at = 0; at < 6; at += 1)
        harness.server.insert(undefined, { title: "O" }, task, "app");
      await ran();
      await changePlaces(mine);
      await ran();
      expect(sent()).toEqual([]);
      expect(Object.keys(harness.problems())).toEqual(["other-kinds"]);
      expect(harness.problems()["other-kinds"]).toMatch(/^7 items /);
      held.notes = [];
      await ran();
      expect(harness.problems()["other-kinds"]).toMatch(/^7 items /);
      harness.server.purgeById(id);
      await ran();
      expect(harness.problems()["other-kinds"]).toMatch(/^6 items /);
    });

    it("says how many at least where there are more than the state names", async () => {
      for (let at = 0; at < 500; at += 1)
        harness.server.insert(undefined, { title: "O" }, task, "app");
      await ran();
      await changePlaces(mine);
      for (let at = 0; at < 2; at += 1) {
        await ran();
        expect(harness.problems()["other-kinds"]).toMatch(
          /^At least 500 items /,
        );
      }
      expect(Object.keys(harness.kept()["misplaced"] ?? {})).toHaveLength(500);
    });

    it("doesn't take the link for one of the kind there now", async () => {
      await changePlaces(mine);
      held.notes = [entry(9), entry(7, { vendor_id: "made1" })];
      await ran();
      expect(row(7)).toMatchObject({ type: task, source: "test" });
      harness.server.edit(row(7).id, { title: "Mine" });
      await ran();
      expect(sent()).toEqual([`updated ${note} made1`]);
    });
  });

  it("says how to end it where each is mapped onto the other's", async () => {
    carry(task);
    carry(bug, {}, "note");
    await ran();
    expect([row(1).type, row(9).type]).toEqual([task, bug]);
    carry(bug);
    carry(task, {}, "note");
    await ran();
    expect(stopped()).toContain("or map note onto another type");
    carry(plan, {}, "note");
    ask("note");
    await ran();
    expect(row(9).type).toBe(plan);
    ask();
    await ran();
    expect(row(1).type).toBe(bug);
    carry(task, {}, "note");
    ask("note");
    await ran();
    expect(row(9).type).toBe(task);
    expect(held.changes).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("says nothing of a type both were mapped onto and neither wrote", async () => {
    carry(task);
    carry(task, {}, "note");
    await ran();
    expect(harness.server.rows).toEqual([]);
    carry(bug);
    await ran();
    expect(row(9).type).toBe(task);
    expect(harness.problems()).toEqual({});
    ask();
    await ran();
    expect(harness.server.rewritesDone).toHaveLength(1);
    expect(row(9).type).toBe(task);
    expect(harness.problems()).toEqual({});
  });
});

describe("an entry whose row may be on the former type under an earlier key", () => {
  const moved = (of: number): Entry => ({
    ...entry(of),
    movedFrom: `v${String(of)}00`,
  });

  it("is named while it waits, and lands once the rewrite is done", async () => {
    const given = new Map<string, string>();
    held.twoWayRead = async (context) => {
      const mark = context.written(own).join();
      const changed = held.entries.filter(
        ({ source_id: key }) => given.get(key) !== mark,
      );
      for (const { source_id: key } of changed) given.set(key, mark);
      await context.upsert(own, changed);
    };
    carry(task);
    await ran();
    carry(bug);
    held.entries.push(moved(7));
    for (let again = 0; again < 2; again += 1) {
      await ran();
      expect(harness.server.rows).toHaveLength(2);
      expect(harness.problems()["mapping-former-new:entry"]).toContain("a:7");
    }
    ask();
    await ran();
    expect(row(7).type).toBe(bug);
    expect(harness.server.rows).toHaveLength(3);
    expect(harness.problems()).toEqual({});
  });

  it("is not held where the former type has rows in the bin alone", async () => {
    carry(task);
    await ran();
    harness.server.trash(row(2).id);
    held.entries = [entry(1)];
    await ran();
    carry(bug);
    ask();
    await ran();
    held.entries.push(moved(7));
    await ran();
    expect(row(7).type).toBe(bug);
  });
});

it("reads changes only, while a rewrite can move no row", async () => {
  const seen = new Set<string>();
  held.twoWayRead = async (context) => {
    seen.add(context.written(own).join());
    await context.upsert(own, held.entries);
  };
  held.entries = [entry(1)];
  carry(task);
  await ran();
  carry(bug);
  await ran();
  seen.clear();
  ask();
  harness.server.refuseWhere(
    `PATCH /items/${row(1).id}`,
    () => true,
    400,
    "validation_error",
  );
  for (let again = 0; again < 3; again += 1) await ran();
  expect(row(1).type).toBe(task);
  expect(seen.size).toBe(1);
  harness.server.stopRefusing();
  await ran();
  expect(row(1).type).toBe(bug);
  expect(seen.size).toBe(2);
});

it("counts the rows on a target only once something there may have changed", async () => {
  const counts = (): number =>
    harness.server.requests.filter(({ path }) =>
      path.startsWith("/items/stats"),
    ).length;
  carry(task);
  await ran();
  await ran();
  const before = counts();
  await ran();
  await ran();
  expect(counts()).toBe(before);
  harness.server.trash(row(2).id);
  await ran();
  carry(bug);
  await ran();
  expect(said()).toContain(`1 row on ${task}, 1 in the bin on ${task}`);
});
