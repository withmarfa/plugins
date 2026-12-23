import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Harness, testType, vendor, type Vendor } from "./harness.js";
import type { Request } from "./scripted-server.js";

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

// The harness's two-way connector writes the linked type, so a target is
// named by its link.
function entry(n: number, blocked: number[] = []): Entry {
  return {
    source_id: `a:${String(n)}`,
    properties: { title: `Entry ${String(n)}`, vendor_id: `v${String(n)}` },
    connections: {
      "test.blocks": blocked.map((b) => ({
        type: "test.entry",
        id: `v${String(b)}`,
      })),
    },
  };
}

// Its one-way connector writes the type with no link, so a target is named by
// its natural key.
function keyed(n: number, blocked: number[] = []): Entry {
  return {
    source_id: `a:${String(n)}`,
    properties: { title: `Entry ${String(n)}` },
    connections: {
      "test.blocks": blocked.map((b) => ({
        type: "test.entry",
        id: `a:${String(b)}`,
      })),
    },
  };
}

function connected(entries: Entry[]): Vendor {
  const held = vendor(entries);
  held.connections = [blocks];
  return held;
}

function id(n: number): string {
  return harness.server.row(`a:${String(n)}`).id;
}

function targets(n: number): string[] {
  return harness.server
    .targetsOf(id(n), "test.blocks")
    .map((target) => harness.server.byId(target).source_id ?? target);
}

function agreed(row: string): Record<string, unknown> {
  return harness.agreement(row) ?? {};
}

function waits(row: string): boolean {
  const waiting = agreed(row)["waiting"] as Record<string, unknown> | undefined;
  return (
    waiting?.["@connect"] !== undefined &&
    harness.server.agreements.get(row)?.waiting === true
  );
}

function readsSince(from: number): { agreements: number; items: number } {
  const later = harness.server.requests.slice(from);
  return {
    agreements: later.filter(
      (request) =>
        request.method === "POST" &&
        request.path.endsWith("/agreements/lookup"),
    ).length,
    items: later.filter(
      (request) =>
        request.method === "POST" && request.path === "/items/lookup",
    ).length,
  };
}

function names(request: Request, link: string): boolean {
  const links = (request.body as { links?: unknown } | undefined)?.links;
  return Array.isArray(links) && links.includes(link);
}

async function waitingOnTwo(): Promise<{ held: Vendor; one: string }> {
  const held = connected([entry(1), entry(2)]);
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.trash(id(2));
  held.entries = [entry(1, [2])];
  expect(await harness.twoWay(held)).toBe(0);
  const one = id(1);
  expect(agreed(one)["pending"]).toEqual({ "test.blocks": ["test.entry v2"] });
  expect(waits(one)).toBe(true);
  held.entries = [];
  return { held, one };
}

describe("a pending connection to a purged target", () => {
  it("is dropped, the wait ends, and later runs ask nothing about it", async () => {
    const { held, one } = await waitingOnTwo();
    // The witness: while the target is in the bin, each run asks about it.
    let from = harness.server.requests.length;
    expect(await harness.twoWay(held)).toBe(0);
    const waiting = readsSince(from);
    expect(waiting.agreements).toBe(1);
    expect(waiting.items).toBeGreaterThan(0);
    harness.server.purge("a:2");
    expect(await harness.twoWay(held)).toBe(0);
    expect(agreed(one)["pending"]).toBeUndefined();
    expect(waits(one)).toBe(false);
    expect(targets(1)).toEqual([]);
    for (let run = 0; run < 3; run += 1) {
      from = harness.server.requests.length;
      expect(await harness.twoWay(held)).toBe(0);
      expect(readsSince(from)).toEqual({ agreements: 0, items: 0 });
    }
    expect(agreed(one)["pending"]).toBeUndefined();
  });

  it("is kept while its target stays in the bin, run after run, and drawn once it is restored", async () => {
    const { held, one } = await waitingOnTwo();
    const since = (agreed(one)["waiting"] as Record<string, unknown>)[
      "@connect"
    ];
    for (let run = 0; run < 3; run += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      expect(agreed(one)["pending"]).toEqual({
        "test.blocks": ["test.entry v2"],
      });
      expect(
        (agreed(one)["waiting"] as Record<string, unknown>)["@connect"],
      ).toBe(since);
    }
    harness.server.restore(id(2));
    expect(await harness.twoWay(held)).toBe(0);
    expect(targets(1)).toEqual(["a:2"]);
    expect(agreed(one)["pending"]).toBeUndefined();
    expect(waits(one)).toBe(false);
  });

  it.each(["refused", "timed out"] as const)(
    "is kept through a run whose lookup of the target is %s, and dropped by the next",
    async (failure) => {
      const { held, one } = await waitingOnTwo();
      harness.server.purge("a:2");
      if (failure === "refused") {
        harness.server.refuseWhere(
          "POST /items/lookup",
          (request) => names(request, "v2"),
          503,
          "service_unavailable",
        );
      } else {
        harness.requestTimeoutMs = 500;
        // Answered only once the kit has given up on it.
        harness.server.beforeAnswer = (request) =>
          names(request, "v2")
            ? new Promise((done) => setTimeout(done, 2000))
            : undefined;
      }
      const from = harness.server.requests.length;
      expect(await harness.twoWay(held)).toBe(1);
      expect(
        harness.server.requests
          .slice(from)
          .some((request) => names(request, "v2")),
      ).toBe(true);
      expect(harness.lastRun().outcome).toBe("failed");
      expect(harness.lastRun().error).toContain(
        failure === "refused" ? "service_unavailable" : "timeout",
      );
      expect(agreed(one)["pending"]).toEqual({
        "test.blocks": ["test.entry v2"],
      });
      expect(waits(one)).toBe(true);
      harness.server.stopRefusing();
      harness.server.beforeAnswer = undefined;
      harness.requestTimeoutMs = 5000;
      expect(await harness.twoWay(held)).toBe(0);
      expect(agreed(one)["pending"]).toBeUndefined();
      expect(waits(one)).toBe(false);
    },
  );

  it("goes alone, leaving one in the bin and one Marfa does not hold yet waiting", async () => {
    const held = connected([entry(1), entry(2), entry(3)]);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id(2));
    harness.server.trash(id(3));
    held.entries = [entry(1, [2, 3, 4])];
    expect(await harness.twoWay(held)).toBe(0);
    const one = id(1);
    expect(agreed(one)["pending"]).toEqual({
      "test.blocks": ["test.entry v2", "test.entry v3", "test.entry v4"],
    });
    held.entries = [];
    harness.server.purge("a:2");
    expect(await harness.twoWay(held)).toBe(0);
    expect(agreed(one)["pending"]).toEqual({
      "test.blocks": ["test.entry v3", "test.entry v4"],
    });
    expect(waits(one)).toBe(true);
    harness.server.restore(id(3));
    expect(await harness.twoWay(held)).toBe(0);
    expect(targets(1)).toEqual(["a:3"]);
    expect(agreed(one)["pending"]).toEqual({
      "test.blocks": ["test.entry v4"],
    });
    expect(waits(one)).toBe(true);
    held.entries = [entry(4)];
    expect(await harness.twoWay(held)).toBe(0);
    expect(targets(1)).toEqual(["a:3", "a:4"]);
    expect(agreed(one)["pending"]).toBeUndefined();
    expect(waits(one)).toBe(false);
  });

  it("is not waited for again when the vendor names the target while it stays purged", async () => {
    const { held, one } = await waitingOnTwo();
    harness.server.purge("a:2");
    expect(await harness.twoWay(held)).toBe(0);
    // The vendor still holds entry 2, unchanged since the purge, which holds
    // it back.
    held.entries = [entry(1, [2]), entry(2)];
    for (let run = 0; run < 2; run += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.rows.some((row) => row.source_id === "a:2")).toBe(
        false,
      );
      expect(targets(1)).toEqual([]);
      expect(agreed(one)["pending"]).toBeUndefined();
      expect(waits(one)).toBe(false);
    }
    held.entries = [];
    const from = harness.server.requests.length;
    expect(await harness.twoWay(held)).toBe(0);
    expect(readsSince(from)).toEqual({ agreements: 0, items: 0 });
  });

  it("is drawn to the new row once the vendor's change after the purge brings the target back", async () => {
    const { held, one } = await waitingOnTwo();
    harness.server.purge("a:2");
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [
      entry(1, [2]),
      { ...entry(2), changed_at: "2030-01-01T00:00:00.000Z" },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    expect(targets(1)).toEqual(["a:2"]);
    expect(agreed(one)["pending"]).toBeUndefined();
    expect(waits(one)).toBe(false);
  });

  it("is dropped by natural key where the type names no link", async () => {
    const held = connected([keyed(1), keyed(2)]);
    expect(await harness.once(held)).toBe(0);
    harness.server.trash(id(2));
    held.entries = [keyed(1, [2])];
    expect(await harness.once(held)).toBe(0);
    const one = id(1);
    expect(agreed(one)["pending"]).toEqual({
      "test.blocks": ["test.entry a:2"],
    });
    held.entries = [];
    expect(await harness.once(held)).toBe(0);
    expect(agreed(one)["pending"]).toEqual({
      "test.blocks": ["test.entry a:2"],
    });
    harness.server.purge("a:2");
    expect(await harness.once(held)).toBe(0);
    expect(agreed(one)["pending"]).toBeUndefined();
    expect(waits(one)).toBe(false);
  });

  it("is dropped with the position it waited to write", async () => {
    const inCollection: ConnectionDefinition = {
      id: "in-collection",
      cardinality: "many-to-many",
      from_type_constraints: ["test.entry"],
      to_type_constraints: ["test.entry"],
    };
    harness.server.grants = {
      type_permissions: { "test.entry": "write" },
      edge_permissions: { "in-collection": "write" },
    };
    // The test's type holds no container role, which the instance's own
    // constraint asks of the target.
    const served = harness.server.edgeTypes.get("in-collection");
    if (served !== undefined) served["to_type_constraints"] = ["*"];
    const row = (n: number, collection?: number): Entry => ({
      ...entry(n),
      connections: {
        "in-collection":
          collection === undefined
            ? []
            : [
                {
                  type: "test.entry",
                  id: `v${String(collection)}`,
                  position: 3,
                },
              ],
      },
    });
    const held = vendor([row(1), row(2)]);
    held.connections = [inCollection];
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id(2));
    held.entries = [row(1, 2)];
    expect(await harness.twoWay(held)).toBe(0);
    const one = id(1);
    expect(agreed(one)["pending"]).toEqual({
      "in-collection": ["test.entry v2"],
    });
    expect(agreed(one)["pendingAt"]).toEqual({
      "in-collection": { "test.entry v2": 3 },
    });
    held.entries = [];
    harness.server.purge("a:2");
    expect(await harness.twoWay(held)).toBe(0);
    expect(agreed(one)["pending"]).toBeUndefined();
    expect(agreed(one)["pendingAt"]).toBeUndefined();
    expect(waits(one)).toBe(false);
  });
});

describe("a connection to a purged target named before a checkpoint", () => {
  async function purgedTwo(): Promise<Vendor> {
    const held = connected([entry(1), entry(2)]);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id(2));
    harness.server.purge("a:2");
    return held;
  }

  it("is drawn in the same run when a later scope brings the target back", async () => {
    const held = await purgedTwo();
    held.twoWayRead = async (context) => {
      const a = context.forScope("A");
      await a.upsert(testType.id, [entry(1, [2])]);
      expect(await a.state.checkpoint("A", 1)).toEqual({ committed: true });
      const b = context.forScope("B");
      await b.upsert(testType.id, [
        {
          ...entry(2),
          properties: { ...entry(2).properties, title: "Edited there" },
          changed_at: "2030-01-01T00:00:00.000Z",
        },
      ]);
      expect(await b.state.checkpoint("B", 1)).toEqual({ committed: true });
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(targets(1)).toEqual(["a:2"]);
    expect(agreed(id(1))["pending"]).toBeUndefined();
    expect(waits(id(1))).toBe(false);
  });

  it("waits through the checkpoint and is dropped at the end of the run while the target stays purged", async () => {
    const held = await purgedTwo();
    let atCheckpoint: unknown;
    held.twoWayRead = async (context) => {
      const a = context.forScope("A");
      await a.upsert(testType.id, [entry(1, [2])]);
      expect(await a.state.checkpoint("A", 1)).toEqual({ committed: true });
      atCheckpoint = agreed(id(1))["pending"];
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(atCheckpoint).toEqual({ "test.blocks": ["test.entry v2"] });
    expect(targets(1)).toEqual([]);
    expect(agreed(id(1))["pending"]).toBeUndefined();
    expect(waits(id(1))).toBe(false);
    Reflect.deleteProperty(held, "twoWayRead");
    held.entries = [];
    const from = harness.server.requests.length;
    expect(await harness.twoWay(held)).toBe(0);
    expect(readsSince(from)).toEqual({ agreements: 0, items: 0 });
  });
});

describe("an agreed connection a purge took, while the row waits on another", () => {
  it.each([false, true])(
    "is let go, never put back (in the bin first: %s)",
    async (binnedFirst) => {
      const held = connected([keyed(1, [2, 3]), keyed(2)]);
      expect(await harness.once(held)).toBe(0);
      const one = id(1);
      const two = id(2);
      expect(targets(1)).toEqual(["a:2"]);
      expect(agreed(one)["pending"]).toEqual({
        "test.blocks": ["test.entry a:3"],
      });
      held.entries = [];
      if (binnedFirst) {
        harness.server.trash(two);
        expect(await harness.once(held)).toBe(0);
        expect(targets(1)).toEqual(["a:2"]);
      }
      harness.server.purge("a:2");
      expect(await harness.once(held)).toBe(0);
      expect(harness.lastRun().summary).not.toContain("refused");
      expect(harness.lastRun().summary).not.toContain("put back");
      expect(agreed(one)["connections"]).toEqual({ "test.blocks": [] });
      expect(agreed(one)["pending"]).toEqual({
        "test.blocks": ["test.entry a:3"],
      });
      held.entries = [keyed(3)];
      expect(await harness.once(held)).toBe(0);
      expect(targets(1)).toEqual(["a:3"]);
      expect(waits(one)).toBe(false);
    },
  );
});
