import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Harness, testType, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { "test.entry": "write" },
    edge_permissions: { "test.blocks": "write" },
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
  return { ...vendor(entries), connections: [blocks] };
}

// Set as the connections are written, since a start checks the edge type.
function refusing(on: boolean): void {
  const take = (type: string) => {
    const kind = harness.server.edgeTypes.get("test.blocks");
    if (kind !== undefined) kind["to_type_constraints"] = [type];
  };
  take("test.entry");
  harness.server.beforeAnswer = on
    ? (request) => {
        take(request.path === "/edges/bulk" ? "test.other" : "test.entry");
      }
    : undefined;
}

const targets = (n = 1) =>
  harness.server
    .targetsOf(harness.server.row(`a:${String(n)}`).id, "test.blocks")
    .sort();
const idOf = (n: number) => harness.server.row(`a:${String(n)}`).id;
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
    const named = [`connection-refused:${idOf(1)}:test.blocks:${idOf(2)}`];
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
    expect(refusals()).toEqual([
      `connection-refused:${idOf(1)}:test.blocks:${idOf(3)}`,
    ]);
    held.entries = [];
    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toEqual([idOf(3)]);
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
        harness.agreement(idOf(1))?.["pending"] as
          Record<string, string[]> | undefined
      )?.["test.blocks"] ?? [];
    expect(kept()).toHaveLength(100);
    expect(
      harness.problems()[`connections-unkept:${idOf(1)}:test.blocks`],
    ).toContain("3 of the test.blocks connections");

    held.entries = [];
    refusing(false);
    expect(await harness.once(held)).toBe(0);
    expect(targets()).toHaveLength(100);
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
});
