import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, ConnectionDefinition, Entry } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, vendor, type Vendor } from "./harness.js";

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

const entry = (number: number, ...blocked: number[]): Entry => ({
  source_id: `a:${String(number)}`,
  properties: {
    title: `Entry ${String(number)}`,
    vendor_id: `v${String(number)}`,
  },
  connections: {
    "test.blocks": blocked.map((one) => ({
      type: "test.entry",
      id: `v${String(one)}`,
    })),
  },
});

const idOf = (number: number) => harness.server.row(`a:${String(number)}`).id;

const targets = (id: string) =>
  harness.server.targetsOf(id, "test.blocks").sort();

const draw = (id: string, to: string) =>
  harness.server.drawEdge(id, to, "test.blocks");

function undraw(id: string, to: string): void {
  const edge = harness.server.edges.find(
    (one) => one.from_id === id && one.to_id === to,
  );
  harness.server.removeEdge(edge?.id ?? "");
}

// A vendor that keeps the connections of each change it takes.
function keeping(journaled: boolean, entries: Entry[]) {
  const kept = new Set<string>();
  const take = (change: Change): undefined => {
    const moved = change.connections?.["test.blocks"];
    for (const { id } of moved?.added ?? []) kept.add(id);
    for (const { id } of moved?.removed ?? []) kept.delete(id);
  };
  const held: Vendor = {
    ...vendor(entries),
    journaled,
    connections: [blocks],
    answer: take,
    vendorIdFor: (change) => (change.kind === "created" ? "v1" : undefined),
  };
  return { held, kept, take };
}

const made = () =>
  harness.server.insert(undefined, { title: "One" }, "test.entry", "person").id;

const ways: [string, boolean][] = [
  ["plain", false],
  ["journaled", true],
];

describe.each(ways)("a %s create with no connections", (_, journaled) => {
  it("has one drawn before the vendor names the row sent", async () => {
    const { held, kept } = keeping(journaled, [entry(5)]);
    await harness.twoWay(held);
    const id = made();
    expect(await harness.twoWay(held)).toBe(0);
    draw(id, idOf(5));
    held.entries = [entry(1), entry(5)];
    expect(await harness.twoWay(held)).toBe(0);
    expect([...kept]).toEqual([idOf(5)]);
    expect(targets(id)).toEqual([idOf(5)]);
  });
});

describe.each(ways)("a %s change the vendor did not answer", (_, journaled) => {
  // Leaves a change that connects the row to the fifth entry unanswered.
  async function waiting(kind: "create" | "update" | "remake") {
    const rows = [entry(5), entry(6)];
    const all = kind === "create" ? rows : [entry(1), ...rows];
    const { held, kept, take } = keeping(journaled, all);
    await harness.twoWay(held);
    const id = kind === "create" ? made() : idOf(1);
    if (kind === "remake") {
      harness.server.trash(id);
      await harness.twoWay(held);
      draw(id, idOf(5));
      harness.server.restore(id);
      held.gone = new Map([[id, "v1-again"]]);
      held.duringRemake = () => {
        const sent = held.remakes?.at(-1)?.change;
        if (sent !== undefined) take(sent);
      };
    } else draw(id, idOf(5));
    held.entries = [];
    held.unreachable = new Set([id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(kept.size).toBe(0);
    held.unreachable = undefined;
    return { held, kept, id };
  }

  describe.each(["create", "update", "remake"] as const)("a %s", (kind) => {
    it("has a connection added meanwhile sent after it", async () => {
      const { held, kept, id } = await waiting(kind);
      draw(id, idOf(6));
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      const both = [idOf(5), idOf(6)].sort();
      expect([...kept].sort()).toEqual(both);
      expect(targets(id)).toEqual(both);
    });

    it("has its connection, removed meanwhile, removed at the vendor", async () => {
      const { held, kept, id } = await waiting(kind);
      undraw(id, idOf(5));
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect([...kept]).toEqual([]);
      expect(targets(id)).toEqual([]);
    });
  });
});

describe("a change the vendor took part of", () => {
  // The vendor takes what the change says of the fifth entry and nothing else.
  async function partly(before: number[], change: (id: string) => void) {
    const { held, kept } = keeping(false, [entry(1, ...before), entry(5)]);
    held.entries.push(entry(6));
    await harness.twoWay(held);
    const id = idOf(1);
    for (const one of before) kept.add(idOf(one));
    const { answer } = held;
    held.answer = () => {
      const now = before.length === 0 ? entry(1, 5) : entry(1, 6);
      held.entries[0] = now;
      throw new Unreachable("the sixth waits", {
        connections: now.connections,
      });
    };
    change(id);
    expect(await harness.twoWay(held)).toBe(0);
    held.answer = answer;
    held.changes.length = 0;
    return { held, id };
  }
  const carried = ({ changes }: Vendor) =>
    changes.map(({ connections }) => {
      const { added, removed } = connections?.["test.blocks"] ?? {};
      return [added, removed].map((rows) => rows?.map(({ id }) => id));
    });

  it("sends back one it removed and a person drew again before the next read", async () => {
    const { held, id } = await partly([5, 6], (row) => {
      undraw(row, idOf(5));
      undraw(row, idOf(6));
    });
    draw(id, idOf(5));
    expect(await harness.twoWay(held)).toBe(0);
    expect(carried(held)).toEqual([[[idOf(5)], [idOf(6)]]]);
    expect(targets(id)).toEqual([idOf(5)]);
  });

  it("removes one it drew and a person removed before the next read", async () => {
    const { held, id } = await partly([], (row) => {
      draw(row, idOf(5));
      draw(row, idOf(6));
    });
    undraw(id, idOf(5));
    expect(await harness.twoWay(held)).toBe(0);
    expect(carried(held)).toEqual([[[idOf(6)], [idOf(5)]]]);
    expect(targets(id)).toEqual([idOf(6)]);
  });
});
