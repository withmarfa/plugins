import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Harness, linkedType, noteType, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...linkedType });
  harness.server.grants = {
    type_permissions: { "test.entry": "write", "test.note": "write" },
    edge_permissions: { "test.about": "write" },
  };
});
afterEach(async () => {
  await harness.close();
});

const about: ConnectionDefinition = {
  id: "test.about",
  label: "About",
  description: "The note an entry is about.",
  cardinality: "many-to-one",
  from_type_constraints: ["test.entry"],
  to_type_constraints: ["test.note"],
};

const entry = (title: string): Entry => ({
  source_id: "a:1",
  properties: { title, vendor_id: "v1" },
  connections: { "test.about": [{ type: "test.note", id: "n1" }] },
});
const note: Entry = {
  source_id: "n:1",
  properties: { title: "Note", vendor_id: "n1" },
};

const stopped = "type-not-written:note";
const naming = (type: string): number =>
  harness.server.requests.filter(
    ({ path, query, body }) =>
      path !== "/connectors" &&
      path !== "/types/normalize" &&
      (query.get("type")?.split(",").includes(type) === true ||
        (body as { type?: unknown } | undefined)?.type === type),
  ).length;
const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await new Promise((resolve) => setTimeout(resolve, 2));
};

function connected() {
  const held = vendor([entry("One")]);
  held.connections = [about];
  held.notes = [note];
  return held;
}

describe("a kind whose own type the key does not write", () => {
  it("stops alone, with the way out Marfa gives, and nothing of it is taken for deleted", async () => {
    const held = connected();
    expect(await harness.twoWay(held)).toBe(0);
    const row = structuredClone(harness.server.row("n:1"));
    const edges = structuredClone(harness.server.edges);
    expect(edges).toHaveLength(1);

    harness.server.deleteType("test.note");
    harness.server.requests.length = 0;
    held.entries = [entry("Changed")];
    held.notes = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["title"]).toBe("Changed");
    expect(harness.server.edges).toEqual(edges);
    expect(harness.server.row("n:1")).toEqual(row);
    expect(naming("test.note")).toBe(0);
    expect(harness.problems()[stopped]).toContain(
      "the kind note brings nothing, since the connector's key does not write the type test.note. To let this connector write the type test.note, remove the plugin test, then install it",
    );

    harness.server.types.set("test.note", { id: "test.note", fields: {} });
    harness.server.ownersTypes.add("test.note");
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.problems()[stopped]).toContain("delete the type, then");
    expect(harness.lines.join("\n")).not.toMatch(/mint/);
  });

  it("sends what was changed in Marfa meanwhile once a key writes the type again", async () => {
    const held = connected();
    expect(await harness.twoWay(held)).toBe(0);
    const { grants } = harness.server;
    harness.server.deleteType("test.note");
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.edit(harness.server.row("n:1").id, { title: "Edited" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);

    harness.server.types.set("test.note", { ...noteType });
    harness.server.grants = {
      ...grants,
      type_permissions: { "test.entry": "write", "test.note": "write" },
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map(({ item }) => item.properties["title"])).toEqual([
      "Edited",
    ]);
    expect(harness.problems()).toEqual({});
  });

  it("keeps a connection removed in Marfa meanwhile, and carries it once a key writes the type again", async () => {
    const held = connected();
    expect(await harness.twoWay(held)).toBe(0);
    const { grants } = harness.server;
    harness.server.deleteType("test.note");
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.removeEdge(harness.server.edges[0]?.id ?? "");
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [entry("Changed")];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.edges).toEqual([]);
    expect(held.changes).toEqual([]);

    harness.server.types.set("test.note", { ...noteType });
    harness.server.grants = {
      ...grants,
      type_permissions: { "test.entry": "write", "test.note": "write" },
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.changes.map(({ connections }) =>
        connections?.["test.about"]?.removed.map(({ id }) => id),
      ),
    ).toEqual([[harness.server.row("n:1").id]]);
    expect(harness.server.edges).toEqual([]);
  });

  it("goes on where it is mapped onto another type, and its own is asked for nowhere", async () => {
    const held = connected();
    harness.server.mapOntoTickets("note");
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.deleteType("test.note");
    harness.server.requests.length = 0;
    held.notes = [{ ...note, properties: { title: "New", vendor_id: "n1" } }];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("n:1")).toMatchObject({
      type: "common.ticket.task",
      properties: { title: "New" },
    });
    expect(Object.keys(harness.problems())).toEqual([
      "mapping-connection:entry:test.about",
    ]);
    expect(naming("test.note")).toBe(0);
  });

  it("has its host mint a key, with exit 3, where the plugin brought the type", async () => {
    harness.server.grants.type_permissions = { "test.entry": "write" };
    const held = connected();
    expect(await harness.twoWay(held)).toBe(3);
    expect(harness.lastRun().error).toContain(
      "does not write test.note, which the plugin brought and a new key writes",
    );
    expect(held.runs).toBe(0);
  });

  it("stops alone where the type goes in the middle of a run under --every", async () => {
    const held = connected();
    const exit = harness.twoWayRunning(held, [
      "--every",
      "15m",
      "--look-every",
      "15m",
    ]);
    await until(() => harness.server.runs.length === 1);
    held.entries = [
      { source_id: "a:1", properties: { title: "Later", vendor_id: "v1" } },
    ];
    held.notes = [
      note,
      { source_id: "n:2", properties: { title: "Two", vendor_id: "n2" } },
    ];
    harness.server.beforeAnswer = ({ path }) => {
      if (path === "/items/bulk") harness.server.deleteType("test.note");
    };
    await harness.clock.wake(15 * 60_000);
    await until(() => harness.server.runs.length === 3);
    expect(harness.server.runs.map((run) => run.outcome)).toEqual([
      "succeeded",
      "failed",
      "succeeded",
    ]);
    expect(harness.server.row("a:1").properties["title"]).toBe("Later");
    expect(harness.problems()[stopped]).toBeDefined();
    harness.stop();
    expect(await exit).toBe(0);
  });
});
