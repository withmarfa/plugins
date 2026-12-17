import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mark } from "../src/agreement.js";
import type {
  Change,
  ConnectionDefinition,
  Entry,
  Target,
} from "../src/define.js";
import { outboundToken, type OutboundRecord } from "../src/outbound.js";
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

function leave(held: Vendor, id: string): void {
  held.entries = held.entries.map((entry) =>
    entry.source_id === id ? row(id, { "in-collection": [] }) : entry,
  );
}

function edgeOf(id: string) {
  const edge = edgeIfAny(id);
  if (edge === undefined) throw new Error(`no in-collection edge from ${id}`);
  return edge;
}

function edgeIfAny(id: string) {
  const from = harness.server.row(id).id;
  return harness.server.edges.find(
    (candidate) =>
      candidate.from_id === from && candidate.edge_type === "in-collection",
  );
}

// As a connector does: it reads the collection's order in Marfa whole and
// numbers the vendor's tracks one by one in that order.
function placeAsMarfa(held: Vendor, ids: readonly string[]): void {
  const order = [...ids].sort(
    (one, other) =>
      Number(edgeOf(one).properties["position"]) -
      Number(edgeOf(other).properties["position"]),
  );
  order.forEach((id, index) => {
    place(held, id, index + 1);
  });
}

function orderIn(ids: readonly string[], at: (id: string) => unknown) {
  return [...ids].sort((one, other) => Number(at(one)) - Number(at(other)));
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

  it("is read for a collection's every active member, whoever wrote it, while a change is carried", async () => {
    const held = album({ t1: 1, t2: 2, t3: 3 });
    await harness.twoWay(held);
    const albumRow = harness.server.row("album");
    const unplaced = harness.server.insert(
      undefined,
      { title: "unplaced", vendor_id: "u1" },
      "test.entry",
      "person",
    );
    harness.server.drawEdge(unplaced.id, albumRow.id, "in-collection");
    harness.server.trash(harness.server.row("t3").id);
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    held.askMembers = {
      connection: "in-collection",
      target: { type: "test.entry", id: "album" },
    };
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(held.memberAnswers?.[0]).toEqual([
      ["t1", 1],
      ["t2", 7],
      ["u1", null],
    ]);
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

  describe("carried from Marfa", () => {
    it("holds back the vendor's positions for the collection, so a move lands against Marfa's order", async () => {
      const ids = ["a", "b", "c", "d", "x"];
      const held = album({ a: 1, b: 2, c: 3, d: 4, x: 5 });
      await harness.twoWay(held);
      held.duringChange = () => {
        placeAsMarfa(held, ids);
      };
      harness.server.updateEdge(edgeOf("x").id, {
        properties: { position: 2.5 },
      });
      expect(await harness.twoWay(held)).toBe(0);
      expect(moved(held.changes[0])).toMatchObject({ moved: [["album", 2.5]] });
      held.changes.length = 0;
      harness.server.updateEdge(edgeOf("d").id, {
        properties: { position: 2.75 },
      });
      expect(await harness.twoWay(held)).toBe(0);
      expect(moved(held.changes[0])).toMatchObject({
        moved: [["album", 2.75]],
      });
      expect(positions("c", "x")).toEqual([3, 2.5]);
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      const vendorAt = (id: string) =>
        held.entries.find((entry) => entry.source_id === id)?.connections?.[
          "in-collection"
        ]?.[0]?.position;
      expect(orderIn(ids, vendorAt)).toEqual(["a", "b", "x", "d", "c"]);
      expect(orderIn(ids, (id) => edgeOf(id).properties["position"])).toEqual([
        "a",
        "b",
        "x",
        "d",
        "c",
      ]);
      expect(positions(...ids)).toEqual(ids.map(vendorAt));
    });

    it("leaves a collection with no change in Marfa to take the vendor's positions in the same run", async () => {
      const second = (id: string, position: number) =>
        row(id, {
          "in-collection": [{ type: "test.entry", id: "other", position }],
        });
      const held = album({ t1: 1, t2: 2 });
      held.entries.push(row("other"), second("u1", 1), second("u2", 2));
      await harness.twoWay(held);
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      held.duringChange = () => {
        place(held, "t2", 7);
      };
      place(held, "t1", 9);
      held.entries = held.entries.map((entry) =>
        entry.source_id === "u2" ? second("u2", 5) : entry,
      );
      expect(await harness.twoWay(held)).toBe(0);
      expect(moved(held.changes[0])).toMatchObject({ moved: [["album", 7]] });
      expect(positions("u1", "u2")).toEqual([1, 5]);
      expect(positions("t1", "t2")).toEqual([1, 7]);
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(positions("t1", "t2")).toEqual([9, 7]);
    });

    it("writes a vendor's move it held back on a later run, though the vendor names the row no more", async () => {
      const held = album({ t1: 1, t2: 2 });
      await harness.twoWay(held);
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      held.duringChange = () => {
        place(held, "t2", 7);
      };
      place(held, "t1", 9);
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([1, 7]);
      // As a connector that reads by a cursor: it reports t1's move once.
      held.entries = held.entries.filter((entry) => entry.source_id !== "t1");
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(positions("t1", "t2")).toEqual([9, 7]);
      const written = edgeWrites();
      expect(await harness.twoWay(held)).toBe(0);
      expect(edgeWrites()).toBe(written);
    });

    it("draws a connection that waited for the collection with the vendor's position while it holds the collection back", async () => {
      const held = album({ t1: 1 });
      await harness.twoWay(held);
      const id = harness.server.row("album").id;
      harness.server.trash(id);
      held.entries.push(track("t2", 4));
      expect(await harness.twoWay(held)).toBe(0);
      held.entries = held.entries.filter((entry) => entry.source_id !== "t2");
      harness.server.restore(id);
      harness.server.updateEdge(edgeOf("t1").id, {
        properties: { position: 7 },
      });
      held.duringChange = () => {
        place(held, "t1", 7);
      };
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([7, 4]);
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([7, 4]);
    });

    it("holds back the vendor's positions for a new change on a row whose earlier change was refused", async () => {
      const held = album({ t1: 1, t2: 2 });
      await harness.twoWay(held);
      const t2 = harness.server.row("t2").id;
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      held.refused = new Map([[t2, "the vendor keeps its order"]]);
      expect(await harness.twoWay(held)).toBe(0);
      held.refused = undefined;
      held.changes.length = 0;
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 8 },
      });
      held.duringChange = () => {
        place(held, "t2", 8);
      };
      place(held, "t1", 9);
      expect(await harness.twoWay(held)).toBe(0);
      expect(moved(held.changes[0])).toMatchObject({ moved: [["album", 8]] });
      expect(positions("t1", "t2")).toEqual([1, 8]);
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(positions("t1", "t2")).toEqual([9, 8]);
    });

    it("says so where it holds back the vendor's positions for more than one run", async () => {
      const held = album({ t1: 1, t2: 2 });
      await harness.twoWay(held);
      const t2 = harness.server.row("t2").id;
      const album_ = harness.server.row("album").id;
      const waited = `the vendor's positions of the in-collection connections into ${album_} have waited more than one run`;
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      held.unreachable = new Set([t2]);
      place(held, "t1", 9);
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.lastRun().summary).not.toContain(waited);
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.lastRun().summary).toContain(waited);
      expect(positions("t1", "t2")).toEqual([1, 7]);
      held.unreachable = undefined;
      held.duringChange = () => {
        place(held, "t2", 7);
      };
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.lastRun().summary).not.toContain(waited);
      expect(positions("t1", "t2")).toEqual([9, 7]);
    });

    it("holds back nothing for a move on a row in the bin, which waits for its restore", async () => {
      const held = album({ t1: 1, t2: 2 });
      await harness.twoWay(held);
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      harness.server.trash(harness.server.row("t2").id);
      expect(await harness.twoWay(held)).toBe(0);
      place(held, "t1", 9);
      expect(await harness.twoWay(held)).toBe(0);
      expect(positions("t1", "t2")).toEqual([9, 7]);
    });

    it("holds back nothing for a move the vendor refused, which is not sent again", async () => {
      const held = album({ t1: 1, t2: 2 });
      await harness.twoWay(held);
      const t2 = harness.server.row("t2").id;
      harness.server.updateEdge(edgeOf("t2").id, {
        properties: { position: 7 },
      });
      held.refused = new Map([[t2, "the vendor keeps its order"]]);
      expect(await harness.twoWay(held)).toBe(0);
      expect(moved(held.changes[0])).toMatchObject({ moved: [["album", 7]] });
      held.changes.length = 0;
      place(held, "t1", 9);
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(positions("t1", "t2")).toEqual([9, 7]);
    });
  });

  describe("written over an edge a person removed after the kit read it", () => {
    for (const policy of [false, true])
      it(`leaves it removed and carries the removal${policy ? " on rows a policy owns" : ""}`, async () => {
        const held = album({ t1: 1, t2: 2 });
        if (policy) held.policy = () => ({});
        await harness.twoWay(held);
        const t2 = harness.server.row("t2").id;
        const edge = edgeOf("t2").id;
        harness.server.beforeAnswer = (request) => {
          if (
            (request.method === "PATCH" && request.path === `/edges/${edge}`) ||
            (request.method === "POST" && request.path === "/edges/bulk")
          ) {
            harness.server.beforeAnswer = undefined;
            harness.server.removeEdge(edge);
          }
        };
        place(held, "t2", 5);
        held.duringChange = () => {
          leave(held, "t2");
        };
        expect(await harness.twoWay(held)).toBe(0);
        expect(edgeIfAny("t2")).toBeUndefined();
        expect(harness.lastRun().summary).not.toContain(
          "the server refused the in-collection connection",
        );
        expect(await harness.twoWay(held)).toBe(0);
        expect(held.changes.map((change) => change.item.id)).toEqual([t2]);
        expect(moved(held.changes[0])).toEqual({
          added: [],
          removed: ["album"],
          moved: [],
        });
        expect(edgeIfAny("t2")).toBeUndefined();
      });
  });

  it("carries a change journaled with no moves and no positions", async () => {
    const held = album({ t1: 1, t2: 2 });
    held.entries.push(row("other"));
    held.journaled = true;
    await harness.twoWay(held);
    const t2 = harness.server.row("t2").id;
    harness.server.removeEdge(edgeOf("t2").id);
    harness.server.drawEdge(
      t2,
      harness.server.row("other").id,
      "in-collection",
      {
        position: 4,
      },
    );
    held.unreachable = new Set([t2]);
    expect(await harness.twoWay(held)).toBe(0);
    const journal = harness.server.connectorState?.["outbound"] as
      OutboundRecord[] | undefined;
    expect(journal).toHaveLength(1);
    for (const record of journal ?? []) {
      for (const connected of [
        ...Object.values(record.change.connections ?? {}),
        ...Object.values(record.moved?.connections ?? {}),
      ]) {
        Reflect.deleteProperty(connected, "moved");
        for (const added of connected.added)
          Reflect.deleteProperty(added, "position");
      }
      const intent: Record<string, unknown> = { ...record };
      for (const field of ["token", "acknowledged"])
        Reflect.deleteProperty(intent, field);
      record.token = outboundToken(
        intent as Parameters<typeof outboundToken>[0],
      );
    }
    const tokens = new Set((journal ?? []).map((record) => record.token));
    const asked = harness.server.requests.length;
    held.unreachable = undefined;
    held.changes.length = 0;
    held.duringChange = () => {
      held.entries = held.entries.map((entry) =>
        entry.source_id === "t2"
          ? row("t2", {
              "in-collection": [
                { type: "test.entry", id: "other", position: 4 },
              ],
            })
          : entry,
      );
    };
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(moved(held.changes[0])).toEqual({
      added: [["other", null]],
      removed: ["album"],
      moved: [],
    });
    const kept = harness.server.requests
      .slice(asked)
      .filter((request) => request.method === "PUT")
      .flatMap(
        (request) =>
          (request.body as { state?: { outbound?: OutboundRecord[] } }).state
            ?.outbound ?? [],
      );
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.filter((record) => !tokens.has(record.token))).toEqual([]);
    held.changes.length = 0;
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.server.connectorState?.["outbound"] ?? []).toEqual([]);
  });

  it("keeps a refusal marked without moves standing", async () => {
    const held = album({ t1: 1, t2: 2 });
    await harness.twoWay(held);
    const t2 = harness.server.row("t2").id;
    harness.server.removeEdge(edgeOf("t2").id);
    held.refused = new Map([[t2, "the vendor keeps its tracks"]]);
    expect(await harness.twoWay(held)).toBe(0);
    const [change] = held.changes;
    if (change === undefined) throw new Error("the removal was not carried");
    const stored = harness.server.agreements.get(t2)?.record as
      { refused?: { change: string } } | undefined;
    if (stored?.refused === undefined) throw new Error("no refusal kept");
    stored.refused.change = mark({
      kind: change.kind,
      state: change.item.state,
      was: change.was,
      values: [...change.changed].sort().map((field) => {
        const value = change.item.properties[field];
        return value === undefined || value === null ? [field] : [field, value];
      }),
      connections: {
        "in-collection": {
          added: [],
          removed: [harness.server.row("album").id],
        },
      },
    });
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
  });

  it("lets a refusal of a change with a merged field hold nothing back", async () => {
    const held = album({ t1: 1, t2: 2 });
    held.merges = ["note"];
    held.agreedBase = true;
    held.direction = "both";
    await harness.twoWay(held);
    const t2 = harness.server.row("t2").id;
    harness.server.edit(t2, { note: "mine" });
    harness.server.updateEdge(edgeOf("t2").id, { properties: { position: 7 } });
    held.refused = new Map([[t2, "the vendor keeps its order"]]);
    await harness.twoWay(held);
    held.refused = undefined;
    held.changes.length = 0;
    place(held, "t1", 9);
    await harness.twoWay(held);
    await harness.twoWay(held);
    expect(positions("t1", "t2")).toEqual([9, 7]);
  });
});
