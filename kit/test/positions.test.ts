import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  Change,
  ConnectionDefinition,
  Entry,
  Target,
} from "../src/define.js";
import { Harness, vendor, type Vendor } from "./harness.js";

let harness: Harness;
const inCollection: ConnectionDefinition = {
  id: "in-collection",
  cardinality: "many-to-many",
  from_type_constraints: ["test.entry"],
  to_type_constraints: ["test.entry"],
};
const blocks: ConnectionDefinition = {
  id: "test.blocks",
  cardinality: "many-to-many",
  from_type_constraints: ["test.entry"],
  to_type_constraints: ["test.entry"],
};

beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { "test.entry": "write" },
    edge_permissions: { "in-collection": "write", "test.blocks": "write" },
  };
  // The test's type holds no container role, which the instance's own
  // constraint asks of the target.
  const served = harness.server.edgeTypes.get("in-collection");
  if (served !== undefined) served["to_type_constraints"] = ["*"];
});
afterEach(async () => {
  await harness.close();
});

function row(id: string, connections?: Entry["connections"]): Entry {
  return {
    source_id: id,
    properties: { title: id, vendor_id: id },
    ...(connections !== undefined && { connections }),
  };
}

function track(id: string, position?: number): Entry {
  const target: Target = {
    type: "test.entry",
    id: "album",
    ...(position !== undefined && { position }),
  };
  return row(id, { "in-collection": [target] });
}

function album(positions: Record<string, number>): Vendor {
  const held = vendor([
    row("album"),
    ...Object.entries(positions).map(([id, at]) => track(id, at)),
  ]);
  held.connections = [inCollection, blocks];
  return held;
}

function place(held: Vendor, id: string, position: number): void {
  held.entries = held.entries.map((entry) =>
    entry.source_id === id ? track(id, position) : entry,
  );
}

function edgeOf(id: string) {
  const from = harness.server.row(id).id;
  const edge = harness.server.edges.find(
    (candidate) =>
      candidate.from_id === from && candidate.edge_type === "in-collection",
  );
  if (edge === undefined) throw new Error(`no in-collection edge from ${id}`);
  return edge;
}

function positions(...ids: string[]): unknown[] {
  return ids.map((id) => edgeOf(id).properties["position"]);
}

function edgeWrites(): number {
  const bulk = harness.server
    .requestsTo("POST", "/edges/bulk")
    .flatMap(
      (request) =>
        (request.body as { edges?: unknown[] } | undefined)?.edges ?? [],
    ).length;
  return (
    bulk +
    harness.server.requests.filter(
      (request) =>
        (request.method === "POST" && request.path === "/edges") ||
        (request.method === "PATCH" && request.path.startsWith("/edges/")),
    ).length
  );
}

function moved(change: Change | undefined): unknown {
  const carried = change?.connections?.["in-collection"];
  return {
    added: (carried?.added ?? []).map((item) => [
      item.properties["vendor_id"],
      item.position,
    ]),
    removed: (carried?.removed ?? []).map(
      (item) => item.properties["vendor_id"],
    ),
    moved: (carried?.moved ?? []).map(({ item, position }) => [
      item.properties["vendor_id"],
      position,
    ]),
  };
}

describe("the position of a connection", () => {
  it("is written as the edge's position on the first run", async () => {
    const held = album({ t1: 1, t2: 2, t3: 3 });
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(positions("t1", "t2", "t3")).toEqual([1, 2, 3]);
  });

  it("is written by no edge on a run where nothing moved", async () => {
    const held = album({ t1: 1, t2: 2, t3: 3 });
    await harness.twoWay(held);
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(edgeWrites()).toBe(written);
    expect(held.changes).toEqual([]);
  });

  it("rewrites only the edge whose position the vendor changed", async () => {
    const held = album({ t1: 1, t2: 2, t3: 3 });
    await harness.twoWay(held);
    const written = edgeWrites();
    const versions = ["t1", "t3"].map((id) => edgeOf(id).version);
    place(held, "t2", 5);
    expect(await harness.twoWay(held)).toBe(0);
    expect(edgeWrites()).toBe(written + 1);
    expect(positions("t1", "t2", "t3")).toEqual([1, 5, 3]);
    expect(["t1", "t3"].map((id) => edgeOf(id).version)).toEqual(versions);
    expect(held.changes).toEqual([]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(edgeWrites()).toBe(written + 1);
  });

  it("is written and rewritten one edge at a time on rows a policy owns", async () => {
    const held = album({ t1: 1, t2: 2 });
    held.policy = () => ({});
    expect(await harness.twoWay(held)).toBe(0);
    expect(positions("t1", "t2")).toEqual([1, 2]);
    expect(harness.server.requestsTo("POST", "/edges/bulk")).toEqual([]);
    place(held, "t2", 5);
    expect(await harness.twoWay(held)).toBe(0);
    expect(positions("t1", "t2")).toEqual([1, 5]);
    expect(
      harness.server.requestsTo("PATCH", `/edges/${edgeOf("t2").id}`),
    ).toHaveLength(1);
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(edgeWrites()).toBe(written);
  });

  it("is left alone where the entry names its target without one", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    held.entries = held.entries.map((entry) =>
      entry.source_id === "t2" ? track("t2") : entry,
    );
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(positions("t1", "t2")).toEqual([1, 2]);
    expect(edgeWrites()).toBe(written);
    expect(held.changes).toEqual([]);
  });

  it("changed in Marfa on a two-way kind reaches the vendor as a move, never an add and a remove", async () => {
    const held = album({ t1: 1, t2: 2, t3: 3 });
    await harness.twoWay(held);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    held.duringChange = () => {
      place(held, "t2", 7);
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map((change) => change.item.id)).toEqual([
      harness.server.row("t2").id,
    ]);
    expect(moved(held.changes[0])).toEqual({
      added: [],
      removed: [],
      moved: [["album", 7]],
    });
    expect(positions("t1", "t2", "t3")).toEqual([1, 7, 3]);
    held.changes.length = 0;
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(edgeWrites()).toBe(written);
  });

  it("changed in Marfa on a read-only kind is put back", async () => {
    const held = album({ t1: 1, t2: 2 });
    held.readOnly = ["in-collection"];
    await harness.twoWay(held);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    expect(await harness.twoWay(held)).toBe(0);
    expect(positions("t1", "t2")).toEqual([1, 2]);
    expect(held.changes).toEqual([]);
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(edgeWrites()).toBe(written);
  });

  it("is put back where the vendor declines the move", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    held.declined = new Set([harness.server.row("t2").id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(moved(held.changes[0])).toMatchObject({ moved: [["album", 7]] });
    expect(positions("t1", "t2")).toEqual([1, 2]);
    held.changes.length = 0;
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(edgeWrites()).toBe(written);
  });

  it("is put back with the connection where the vendor declines its removal", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    harness.server.removeEdge(edgeOf("t2").id);
    held.declined = new Set([harness.server.row("t2").id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(moved(held.changes[0])).toMatchObject({ removed: ["album"] });
    expect(positions("t1", "t2")).toEqual([1, 2]);
  });

  it("is Marfa's where both sides changed it", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    place(held, "t2", 5);
    held.duringChange = () => {
      place(held, "t2", 7);
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(moved(held.changes[0])).toEqual({
      added: [],
      removed: [],
      moved: [["album", 7]],
    });
    expect(positions("t1", "t2")).toEqual([1, 7]);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(positions("t1", "t2")).toEqual([1, 7]);
  });

  it("comes with a connection made in Marfa", async () => {
    const held = album({ t1: 1 });
    held.entries.push(row("t2", { "in-collection": [] }));
    await harness.twoWay(held);
    harness.server.drawEdge(
      harness.server.row("t2").id,
      harness.server.row("album").id,
      "in-collection",
      { position: 4 },
    );
    held.duringChange = () => {
      place(held, "t2", 4);
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(moved(held.changes[0])).toEqual({
      added: [["album", 4]],
      removed: [],
      moved: [],
    });
    held.changes.length = 0;
    const written = edgeWrites();
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(edgeWrites()).toBe(written);
  });

  it("changed in Marfa before the kind was carried stays there unsent, until the vendor moves it", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    held.carriesFrom = "second";
    for (let run = 0; run < 2; run += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(positions("t1", "t2")).toEqual([1, 7]);
    }
    place(held, "t2", 3);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(positions("t1", "t2")).toEqual([1, 3]);
  });

  it("is the vendor's once the agreements are cleared, and nothing is carried", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    harness.server.agreements.clear();
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(positions("t1", "t2")).toEqual([1, 2]);
  });

  describe("on a connection kept to a collection in the bin", () => {
    async function binned(held: Vendor): Promise<string> {
      await harness.twoWay(held);
      const id = harness.server.row("album").id;
      harness.server.trash(id);
      held.changes.length = 0;
      return id;
    }

    it("takes the vendor's move, and keeps it agreed when the collection comes back", async () => {
      const held = album({ t1: 1, t2: 2 });
      const id = await binned(held);
      const edges = harness.server.edges.map((edge) => edge.id);
      place(held, "t2", 5);
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([1, 5]);
      expect(harness.server.edges.map((edge) => edge.id)).toEqual(edges);
      harness.server.restore(id);
      held.changes.length = 0;
      const written = edgeWrites();
      expect(await harness.twoWay(held)).toBe(0);
      expect(edgeWrites()).toBe(written);
      expect(positions("t1", "t2")).toEqual([1, 5]);
      expect(held.changes.map((change) => change.kind)).toEqual(["restored"]);
    });

    it("puts back a move made in Marfa on a read-only kind", async () => {
      const held = album({ t1: 1, t2: 2 });
      held.readOnly = ["in-collection"];
      await binned(held);
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([1, 2]);
      const written = edgeWrites();
      expect(await harness.twoWay(held)).toBe(0);
      expect(edgeWrites()).toBe(written);
    });

    it("carries a move made in Marfa on a two-way kind", async () => {
      const held = album({ t1: 1, t2: 2 });
      await binned(held);
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      held.duringChange = () => {
        place(held, "t2", 7);
      };
      expect(await harness.twoWay(held)).toBe(0);
      const t2 = harness.server.row("t2").id;
      expect(
        moved(held.changes.find((change) => change.item.id === t2)),
      ).toEqual({ added: [], removed: [], moved: [["album", 7]] });
      expect(positions("t1", "t2")).toEqual([1, 7]);
      held.changes.length = 0;
      const written = edgeWrites();
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(edgeWrites()).toBe(written);
    });

    it("draws a connection it waited for with the vendor's position once the collection is back", async () => {
      const held = album({ t1: 1 });
      const id = await binned(held);
      held.entries.push(track("t2", 4));
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1")).toEqual([1]);
      harness.server.restore(id);
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([1, 4]);
    });
  });

  it("is refused on a connection whose edge type has none", async () => {
    const held = album({});
    held.entries.push(
      row("t1", {
        "test.blocks": [{ type: "test.entry", id: "album", position: 1 }],
      }),
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.lastRun().summary).toContain(
      "the entry t1 gives a position on test.blocks",
    );
    expect(harness.server.rows.some((r) => r.source_id === "t1")).toBe(false);
  });

  it("is refused where it is not a finite number", async () => {
    const held = album({ t1: Number.NaN });
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.lastRun().summary).toContain(
      "the entry t1 gives a position on in-collection",
    );
    expect(harness.server.rows.some((r) => r.source_id === "t1")).toBe(false);
  });
});
