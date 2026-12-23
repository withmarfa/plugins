import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Harness, testType, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { "test.entry": "write" },
    edge_permissions: { "test.blocks": "write", "test.in-list": "write" },
  };
});
afterEach(async () => {
  await harness.close();
});

const blocks: ConnectionDefinition = {
  id: "test.blocks",
  cardinality: "many-to-many",
  from_type_constraints: ["test.entry"],
  to_type_constraints: ["test.entry"],
  property_schema: { position: { type: "number" } },
};
const inList: ConnectionDefinition = {
  ...blocks,
  id: "test.in-list",
  cardinality: "many-to-one",
};

function entry(n: number, blocked?: number[]): Entry {
  return {
    source_id: `a:${String(n)}`,
    properties: { title: `Entry ${String(n)}`, vendor_id: `v${String(n)}` },
    ...(blocked !== undefined && {
      connections: {
        "test.blocks": blocked.map((b) => ({
          type: "test.entry",
          id: `a:${String(b)}`,
        })),
      },
    }),
  };
}

function connecting(entries: Entry[]): Vendor {
  return { ...vendor(entries), connections: [blocks, inList] };
}

// Set as the connections are written, since a start checks the edge type.
function refusing(on: boolean, ...also: string[]): void {
  const take = (type: string) => {
    for (const { id } of [blocks, inList]) {
      const kind = harness.server.edgeTypes.get(id);
      if (kind !== undefined) kind["to_type_constraints"] = [type];
    }
  };
  take("test.entry");
  harness.server.beforeAnswer = on
    ? (request) => {
        take(
          request.path.startsWith("/edges") || also.includes(request.path)
            ? "test.other"
            : "test.entry",
        );
      }
    : undefined;
}

const targets = (n = 1) =>
  harness.server
    .targetsOf(harness.server.row(`a:${String(n)}`).id, "test.blocks")
    .sort();
const idOf = (n: number) => harness.server.row(`a:${String(n)}`).id;
const refusalOf = (from: number, to: string) =>
  `connection-refused:${idOf(from)}:test.blocks:test.entry ${to}`;
const refusals = () =>
  Object.keys(harness.problems()).filter((key) =>
    key.startsWith("connection-refused:"),
  );

describe("a connection that Marfa refuses", () => {
  it("is drawn by a later run of a connector that reads by a cursor, and is named until then", async () => {
    const held = connecting([entry(1, [2]), entry(2)]);
    held.token = "cursor-1";
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    expect(harness.kept()).toMatchObject({ state: { token: "cursor-1" } });
    const named = [refusalOf(1, "a:2")];
    expect(refusals()).toEqual(named);

    held.entries = [];
    held.token = "cursor-2";
    expect(await harness.once(held)).toBe(0);
    expect(refusals()).toEqual(named);
    expect(targets()).toEqual([]);

    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(2)]);
    expect(harness.problems()).toEqual({});
    expect(harness.agreement(idOf(1))).not.toHaveProperty("waiting");
  });

  it("is let go once the service stops naming it", async () => {
    const held = connecting([entry(1, [2, 3]), entry(2), entry(3)]);
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    expect(refusals()).toHaveLength(2);

    held.entries = [entry(1, [3])];
    expect(await harness.once(held)).toBe(0);
    expect(refusals()).toEqual([refusalOf(1, "a:3")]);
    held.entries = [];
    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(3)]);
  });

  it("waits on where its row waited too, and Marfa takes the row alone", async () => {
    const held = connecting([entry(1, [2]), entry(2)]);
    harness.server.entryRefusals.set("a:1", {
      status: 400,
      code: "invalid_properties",
      message: "title is too long",
    });
    expect(await harness.once(held)).toBe(0);
    expect(Object.keys(harness.problems())).toEqual(["refused:a:1"]);

    held.entries = [];
    harness.server.entryRefusals.clear();
    refusing(true, "/items/bulk");
    expect(await harness.once(held)).toBe(0);
    expect(harness.kept()).not.toHaveProperty("waitingRows");
    expect(targets()).toEqual([]);
    expect(Object.keys(harness.problems())).toEqual([refusalOf(1, "a:2")]);

    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(2)]);
    expect(harness.problems()).toEqual({});
  });

  it("lets its scope save its progress", async () => {
    const held = connecting([]);
    held.read = async (context) => {
      const page = context.forScope("page");
      await page.upsert(testType.id, [entry(1, [2]), entry(2)]);
      expect(await page.state.checkpoint("page", 1)).toEqual({
        committed: true,
      });
    };
    refusing(true);
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    held.read = () => Promise.resolve();
    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(2)]);
  });

  it("is kept where it was put back over a person's change", async () => {
    const held = connecting([entry(1, [2]), entry(2)]);
    expect(await harness.once(held)).toBe(0);
    const [edge] = harness.server.edges;
    if (edge === undefined) throw new Error("nothing was connected");
    harness.server.removeEdge(edge.id);
    held.entries = [];
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([]);

    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(2)]);
  });

  it("is carried to the vendor by no run of a two-way connector while it waits", async () => {
    const held = connecting([
      {
        ...entry(1),
        connections: { "test.blocks": [{ type: "test.entry", id: "v2" }] },
      },
      entry(2),
    ]);
    refusing(true);
    expect(await harness.twoWay(held)).toBe(0);
    expect(refusals()).toHaveLength(1);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    refusing(false);
    expect(await harness.twoWay(held)).toBe(0);
    expect(targets()).toEqual([idOf(2)]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
  });

  it("is one of at most 100 kept for a row, and a condition counts the rest", async () => {
    const others = Array.from({ length: 103 }, (_, at) => at + 2);
    const held = connecting([entry(1, others), ...others.map((n) => entry(n))]);
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    const kept = () =>
      (
        harness.agreement(idOf(1))?.["refusals"] as
          Record<string, { targets: string[] }> | undefined
      )?.["test.blocks"]?.targets ?? [];
    expect(kept()).toHaveLength(100);
    const unkept = () =>
      harness.problems()[`connections-unkept:${idOf(1)}:test.blocks`];
    expect(unkept()).toContain("3 more test.blocks connections");

    held.entries = [];
    refusing(false);
    for (let run = 0; run < 2; run += 1) {
      expect(await harness.once(held)).toBe(0);
      expect(targets()).toHaveLength(100);
      expect(unkept()).toContain("3 more test.blocks connections");
    }
    held.entries = [entry(1, others)];
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toHaveLength(103);
    expect(harness.problems()).toEqual({});
  });

  it("is kept only while the row's agreement has room", async () => {
    const long = (n: number) => `${String(n)}:${"k".repeat(900)}`;
    const others = Array.from({ length: 30 }, (_, at) => at);
    const held = connecting([
      {
        source_id: "a:1",
        properties: { title: "One", vendor_id: "v1" },
        connections: {
          "test.blocks": others.map((n) => ({
            type: "test.entry",
            id: long(n),
          })),
        },
      },
      ...others.map((n) => ({
        source_id: long(n),
        properties: { title: "Long", vendor_id: `w${String(n)}` },
      })),
    ]);
    refusing(true);
    expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
    expect(
      JSON.stringify(harness.agreement(idOf(1))).length,
    ).toBeLessThanOrEqual(12 * 1024);
    expect(Object.keys(harness.problems())).toContain(
      `connections-unkept:${idOf(1)}:test.blocks`,
    );
  });

  it("is satisfied by the same connection that a person draws, which keeps its position", async () => {
    const held = connecting([entry(1, [2]), entry(2)]);
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    refusing(false);
    const drawn = harness.server.drawEdge(idOf(1), idOf(2), "test.blocks", {
      position: 42,
    });
    held.entries = [];
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.edges).toEqual([drawn]);
    expect(drawn.properties).toEqual({ position: 42 });
    expect(harness.problems()).toEqual({});
  });

  it("gives way to the position that a person drew the same connection at, which is carried", async () => {
    const held = connecting([
      {
        ...entry(1),
        connections: {
          "test.blocks": [{ type: "test.entry", id: "v2", position: 1 }],
        },
      },
      entry(2),
    ]);
    refusing(true);
    expect(await harness.twoWay(held)).toBe(0);
    refusing(false);
    const drawn = harness.server.drawEdge(idOf(1), idOf(2), "test.blocks", {
      position: 42,
    });
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(drawn.properties).toEqual({ position: 42 });
    expect(
      held.changes.map(({ connections }) =>
        connections?.["test.blocks"]?.moved.map(({ position }) => position),
      ),
    ).toEqual([[42]]);
  });

  it("goes once a person's change to the only connection the row may hold is carried", async () => {
    const held = connecting([
      {
        ...entry(1),
        connections: { "test.in-list": [{ type: "test.entry", id: "v3" }] },
      },
      entry(2),
      entry(3),
      entry(4),
    ]);
    refusing(true);
    expect(await harness.twoWay(held)).toBe(0);
    expect(refusals()).toHaveLength(1);
    held.entries = [];
    const placed = harness.server.drawEdge(idOf(1), idOf(4), "test.in-list");
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.removeEdge(placed.id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toHaveLength(2);

    refusing(false);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.edges).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("is named while its target is in the bin", async () => {
    const held = connecting([entry(1, [2]), entry(2)]);
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    held.entries = [];
    harness.server.trash(idOf(2));
    for (let run = 0; run < 2; run += 1) {
      expect(await harness.once(held)).toBe(0);
      expect(refusals()).toEqual([refusalOf(1, "a:2")]);
    }
  });

  it("is not named by the run that drew it after a checkpoint was refused it", async () => {
    const held = connecting([]);
    held.read = async (context) => {
      const page = context.forScope("page");
      await page.upsert(testType.id, [entry(1, [2]), entry(2)]);
      await page.state.checkpoint("page", 1);
      expect(targets()).toEqual([]);
      refusing(false);
    };
    refusing(true);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(2)]);
    expect(harness.problems()).toEqual({});
  });

  it("shares one condition and one line of the log with the others past a few", async () => {
    const rows = Array.from({ length: 300 }, (_, at) => at + 2);
    const held = connecting([entry(1), ...rows.map((n) => entry(n, [1]))]);
    held.conditions = [["theirs", "the vendor says so"]];
    refusing(true);
    for (let run = 0; run < 2; run += 1) {
      harness.lines.length = 0;
      expect(await harness.once(held)).toBe(0);
      expect(Object.keys(harness.problems()).sort()).toEqual([
        "connections-refused:test.blocks",
        "theirs",
      ]);
      expect(
        harness.lines.filter((line) => line.includes("Marfa refused")),
      ).toHaveLength(1);
      held.entries = [];
    }
    const said = harness.problems()["connections-refused:test.blocks"];
    expect(said).toContain("300 test.blocks connections from 300 items");
    expect(said).toContain("edge_constraint_violation");
  });
});

describe("the connections that Marfa refuses of a kind with a policy", () => {
  const draws = () => harness.server.requestsTo("POST", "/edges").length;
  const others = Array.from({ length: 120 }, (_, at) => at + 2);

  async function refused(): Promise<Vendor> {
    const held = connecting([
      entry(1),
      ...others.map((n): Entry => ({
        ...entry(n),
        connections: { "test.blocks": [{ type: "test.entry", id: "v1" }] },
      })),
    ]);
    held.policy = () => ({ owned: true });
    refusing(true);
    expect(await harness.twoWay(held)).toBe(0);
    expect(draws()).toBe(120);
    return held;
  }

  it.each([true, false])(
    "are tried a few at a time in turns, named by the vendor again %s, until one is drawn",
    async (again) => {
      const held = await refused();
      if (!again) held.entries = [];
      const tried = new Set<unknown>();
      for (let run = 0; run < 3; run += 1) {
        const before = draws();
        expect(await harness.twoWay(held)).toBe(0);
        const sent = harness.server.requestsTo("POST", "/edges").slice(before);
        expect(sent).toHaveLength(50);
        for (const { body } of sent)
          tried.add((body as { from_id: string }).from_id);
      }
      expect(tried.size).toBe(120);

      refusing(false);
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.edges).toHaveLength(120);
      expect(harness.problems()).toEqual({});
    },
  );

  it("are tried in turns within one row too", async () => {
    const held = connecting([
      {
        ...entry(1),
        connections: {
          "test.blocks": others
            .slice(0, 80)
            .map((n) => ({ type: "test.entry", id: `v${String(n)}` })),
        },
      },
      ...others.map((n) => entry(n)),
    ]);
    held.policy = () => ({ owned: true });
    refusing(true);
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    const before = draws();
    for (let run = 0; run < 2; run += 1)
      expect(await harness.twoWay(held)).toBe(0);
    const sent = harness.server.requestsTo("POST", "/edges").slice(before);
    expect(sent).toHaveLength(100);
    expect(
      new Set(sent.map(({ body }) => (body as { to_id: string }).to_id)).size,
    ).toBe(80);
  });

  it("are tried by no look's run", async () => {
    const held = await refused();
    held.entries = [entry(1)];
    const exit = harness.twoWayRunning(held, ["--every", "15m"]);
    await harness.clock.sleeping(10_000);
    const before = draws();
    harness.server.edit(idOf(1), { title: "Edited" });
    await harness.clock.wake(10_000);
    await harness.clock.sleeping(10_000);
    expect(held.changes).toHaveLength(1);
    expect(draws()).toBe(before);
    harness.stop();
    await exit;
  });
});
