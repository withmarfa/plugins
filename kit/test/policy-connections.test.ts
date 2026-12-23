import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Harness, vendor, type Vendor } from "./harness.js";
import type { Request } from "./scripted-server.js";

const connection = (id: string): ConnectionDefinition => ({
  id,
  cardinality: "many-to-many",
  from_type_constraints: ["test.entry"],
  to_type_constraints: ["test.entry"],
});
const kinds = ["test.blocks", "test.cites"];

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function row(id: string, targets?: Record<string, string[]>): Entry {
  return {
    source_id: id,
    properties: { title: id, vendor_id: id },
    ...(targets !== undefined && {
      connections: Object.fromEntries(
        Object.entries(targets).map(([type, ids]) => [
          type,
          ids.map((target) => ({ type: "test.entry", id: target })),
        ]),
      ),
    }),
  };
}

function connects(held: Vendor, types: readonly string[]): void {
  held.connections = types.map(connection);
  harness.server.grants = {
    type_permissions: { "test.entry": "write" },
    edge_permissions: Object.fromEntries(types.map((id) => [id, "write"])),
  };
}

/** Rows that each hold a connection of both types to `hub`, and are a person's once their note says so. */
function owned(ids: readonly string[]): Vendor {
  const held = vendor([
    row("hub"),
    ...ids.map((id) =>
      row(id, { "test.blocks": ["hub"], "test.cites": ["hub"] }),
    ),
  ]);
  connects(held, kinds);
  held.policy = (item) => ({ owned: item?.properties["note"] !== "mine" });
  return held;
}

const idOf = (id: string) => harness.server.row(id).id;
const takeOver = (id: string) => {
  harness.server.touch(id, { note: "mine" });
};
const targets = (id: string) =>
  kinds.map((type) => harness.server.targetsOf(idOf(id), type).length);
const agreed = (id: string) =>
  kinds.map(
    (type) =>
      (
        harness.server.agreements.get(idOf(id))?.record as
          { connections?: Record<string, string[]> } | undefined
      )?.connections?.[type]?.length ?? 0,
  );
const rowReads = () =>
  harness.server.requests.filter(
    ({ method, path }) => method === "GET" && /^\/items\/[^/]+$/.test(path),
  ).length;
const lookups = () => harness.server.requestsTo("POST", "/items/lookup").length;
const draws = (request: Request, id: string, type: string) => {
  const body = request.body as { from_id?: string; edge_type?: string };
  return (
    request.method === "POST" &&
    request.path === "/edges" &&
    body.from_id === idOf(id) &&
    body.edge_type === type
  );
};
/** Runs `act` once, as the server is asked for what `when` names and before it answers. */
function before(when: (request: Request) => boolean, act: () => void) {
  harness.server.beforeAnswer = (request) => {
    if (!when(request)) return;
    harness.server.beforeAnswer = undefined;
    act();
  };
}

describe("connections of rows a policy owns", () => {
  it("are checked in the same number of reads however many rows a page holds", async () => {
    const read = async (count: number) => {
      await harness.close();
      harness = await Harness.create();
      const ids = Array.from({ length: count }, (_, at) => `r${String(at)}`);
      const held = owned(ids);
      expect(await harness.twoWay(held)).toBe(0);
      expect(ids.map(targets)).toEqual(ids.map(() => [1, 1]));
      expect(ids.map(agreed)).toEqual(ids.map(() => [1, 1]));
      const first = [rowReads(), lookups()];
      expect(await harness.twoWay(held)).toBe(0);
      return [...first, rowReads(), lookups()];
    };
    const few = await read(3);
    expect(few[0]).toBe(0);
    expect(await read(40)).toEqual(few);
  });

  it("are not written on a row a person took over after it was read", async () => {
    const held = owned(["a", "b", "c"]);
    before(
      (request) => draws(request, "b", "test.blocks"),
      () => {
        takeOver("b");
      },
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(["a", "b", "c"].map(targets)).toEqual([
      [1, 1],
      [0, 0],
      [1, 1],
    ]);
    expect(["a", "b", "c"].map(agreed)).toEqual([
      [1, 1],
      [0, 0],
      [1, 1],
    ]);
  });

  it("are written on a row a person only edited after it was read, both of them", async () => {
    const held = owned(["a", "b"]);
    before(
      (request) => draws(request, "a", "test.blocks"),
      () => harness.server.edit(idOf("a"), { note: "a word" }),
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(["a", "b"].map(targets)).toEqual([
      [1, 1],
      [1, 1],
    ]);
    expect(["a", "b"].map(agreed)).toEqual([
      [1, 1],
      [1, 1],
    ]);
  });

  it("are not agreed on a row a person took over after they were written", async () => {
    const held = owned(["a", "b"]);
    before(
      (request) => draws(request, "b", "test.cites"),
      () => {
        takeOver("a");
      },
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(["a", "b"].map(targets)).toEqual([
      [1, 1],
      [1, 1],
    ]);
    expect(["a", "b"].map(agreed)).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it("wait, with nothing said, on a row trashed after it was read", async () => {
    const held = owned(["a", "b"]);
    const b = () => harness.server.byId(trashed);
    let trashed = "";
    before(
      (request) => draws(request, "b", "test.blocks"),
      () => {
        trashed = idOf("b");
        harness.server.trash(trashed);
      },
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(b().state).toBe("trashed");
    expect(harness.server.targetsOf(trashed, "test.blocks")).toEqual([]);
    expect(targets("a")).toEqual([1, 1]);
    expect(harness.lastRun().summary).not.toContain("refused");
  });

  // Marfa keeps the version of a row that goes to the bin, and removes an edge of one there.
  it("are not removed from a row trashed after it was read", async () => {
    const held = owned(["a", "b"]);
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [
      row("hub"),
      ...["a", "b"].map((id) =>
        row(id, { "test.blocks": [], "test.cites": ["hub"] }),
      ),
    ];
    const [a, b] = [idOf("a"), idOf("b")];
    before(
      ({ method, path }) => method === "DELETE" && path.startsWith("/edges/"),
      () => harness.server.trash(b),
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.targetsOf(a, "test.blocks")).toEqual([]);
    expect(harness.server.targetsOf(b, "test.blocks")).toHaveLength(1);
  });

  it("are written and agreed for every other row where one is refused", async () => {
    const held = owned(["a", "b", "c"]);
    harness.server.refuseWhere(
      "POST /edges",
      (request) => draws(request, "b", "test.blocks"),
      400,
      "edge_constraint_violation",
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(["a", "b", "c"].map(targets)).toEqual([
      [1, 1],
      [0, 1],
      [1, 1],
    ]);
    expect(["a", "b", "c"].map(agreed)).toEqual([
      [1, 1],
      [0, 1],
      [1, 1],
    ]);
    expect(harness.lastRun().summary).toContain(
      `refused the test.blocks connection from ${idOf("b")}`,
    );
  });

  it("keep their position on a row a person took over after it was read", async () => {
    const served = harness.server.edgeTypes.get("in-collection");
    if (served !== undefined) served["to_type_constraints"] = ["*"];
    const placed = (at: number): Entry => ({
      ...row("a"),
      connections: {
        "in-collection": [{ type: "test.entry", id: "hub", position: at }],
      },
    });
    const held = owned([]);
    connects(held, ["in-collection"]);
    held.entries = [row("hub"), placed(1)];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [row("hub"), placed(2)];
    // The edge's own version is all that write names, so only a read just before it sees the person.
    before(
      ({ method, path }) =>
        method === "GET" && path === `/items/${harness.server.row("a").id}`,
      () => {
        takeOver("a");
      },
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.edges[0]?.properties["position"]).toBe(1);
  });
});
