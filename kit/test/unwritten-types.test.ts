import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Harness, linkedType, noteType, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...linkedType });
  reaching("write");
});
afterEach(async () => {
  await harness.close();
});

function reaching(note: "write" | undefined): void {
  harness.server.grants = {
    type_permissions: {
      "test.entry": "write",
      ...(note !== undefined && { "test.note": note }),
    },
    edge_permissions: { "test.about": "write" },
  };
}

function turn(enabled: boolean): void {
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["note"] = { enabled, tier: "feed" };
}

function restored(): void {
  harness.server.types.set("test.note", { ...noteType });
  reaching("write");
}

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

const naming = (type: string): number =>
  harness.server.requests.filter(
    ({ path, query, body }) =>
      path !== "/connectors" &&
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

describe("a type that a kind lands on and the key does not write", () => {
  it.each([
    [
      "is not there",
      () => {
        harness.server.deleteType("test.note");
      },
      "remove the plugin test, then install it and set up its connector again.",
    ],
    [
      "is the owner's own under the same ID",
      () => {
        harness.server.ownersTypes.add("test.note");
        reaching(undefined);
      },
      "remove the plugin test, delete the type, then install the plugin",
    ],
    [
      "is the plugin's",
      () => {
        reaching(undefined);
      },
      "revoke its key, and its host makes a new one.",
    ],
  ])(
    "stops the connector with exit 3 and Marfa's way out where it %s",
    async (_, lose, way) => {
      const held = connected();
      lose();
      expect(await harness.twoWay(held)).toBe(3);
      const error = String(harness.lastRun().error);
      expect(error).toContain(
        "does not write test.note, which the kind note lands on, so the connector stops. To let this connector write the type test.note, " +
          way,
      );
      expect(error).toContain(
        "Or turn the kind note off in the connector's mapping and run `marfa plugins run test`",
      );
      if (!way.startsWith("revoke")) expect(error).not.toMatch(/revoke|mint/);
      expect([held.runs, harness.server.rows]).toEqual([0, []]);
    },
  );

  it.each([
    ["mapped onto another type", true],
    ["off", false],
  ])(
    "names turning the kind off as a way out only where another kind would go on: the other is %s",
    async (_, on) => {
      harness.server.mapOntoTickets("entry");
      const other = harness.server.mapping.kinds["entry"];
      if (other !== undefined) other.enabled = on;
      reaching(undefined);
      expect(await harness.twoWay(connected())).toBe(3);
      expect(
        String(harness.lastRun().error).includes("Or turn the kind note off"),
      ).toBe(on);
    },
  );

  it("loses nothing made meanwhile", async () => {
    const held = connected();
    held.entries.push({
      source_id: "a:2",
      properties: { title: "Two", vendor_id: "v2" },
    });
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.deleteType("test.note");
    expect(await harness.twoWay(held)).toBe(3);

    const two = harness.server.row("a:2").id;
    harness.server.edit(harness.server.row("n:1").id, { title: "Edited" });
    harness.server.removeEdge(harness.server.edges[0]?.id ?? "");
    harness.server.trash(two);
    harness.server.purgeById(two);
    held.entries = [entry("Changed")];
    expect(await harness.twoWay(held)).toBe(3);

    restored();
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.changes.map(({ kind, item }) => [
        kind,
        item.properties["vendor_id"],
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["updated", "n1"],
        ["purged", "v2"],
      ]),
    );
    expect(
      held.changes.flatMap(
        ({ connections }) => connections?.["test.about"]?.removed ?? [],
      ),
    ).toHaveLength(1);
    expect(harness.server.row("a:1").properties["title"]).toBe("Changed");
    expect(harness.problems()).toEqual({});
  });

  it("does not stop the connector while the kind is mapped onto another type", async () => {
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
    expect(naming("test.note")).toBe(0);
  });

  it("does not stop the connector while the kind is off, and what it left is taken up once the kind is on again", async () => {
    const held = connected();
    expect(await harness.twoWay(held)).toBe(0);
    const row = structuredClone(harness.server.row("n:1"));
    harness.server.deleteType("test.note");
    turn(false);
    harness.server.requests.length = 0;
    held.entries = [entry("Changed")];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("a:1").properties["title"]).toBe("Changed");
    expect(harness.server.row("n:1")).toEqual(row);
    expect(naming("test.note")).toBe(0);
    expect(harness.problems()).toEqual({});

    restored();
    turn(true);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.edges.map(({ to_id }) => to_id)).toEqual([row.id]);
    expect(harness.problems()).toEqual({});
  });

  it("stops the run with exit 3 where the kind is turned on as it starts", async () => {
    const held = connected();
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.deleteType("test.note");
    turn(false);
    harness.server.beforeAnswer = ({ path }) => {
      if (path.endsWith("/hold")) turn(true);
    };
    expect(await harness.twoWay(held)).toBe(3);
    expect(harness.lastRun().error).toContain(
      "the mapping has just put a kind there",
    );
    expect(held.runs).toBe(1);
  });

  it("stops a connector that runs once the kind is turned on, and is checked again once the key writes it", async () => {
    const held = connected();
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.deleteType("test.note");
    turn(false);
    const running = () =>
      harness.twoWayRunning(held, ["--every", "15m", "--look-every", "15m"]);
    let exit = running();
    await until(() => harness.server.runs.length === 2);
    turn(true);
    await harness.clock.wake(15 * 60_000);
    expect(await exit).toBe(3);
    expect(harness.lastRun().error).toContain("which the kind note lands on");

    turn(false);
    exit = running();
    await until(() => harness.server.runs.length === 4);
    restored();
    turn(true);
    const checks = () =>
      harness.server.requestsTo("POST", "/types/normalize").length;
    const before = checks();
    await harness.clock.wake(15 * 60_000);
    await until(() => harness.server.runs.length === 5);
    expect(harness.lastRun().outcome).toBe("succeeded");
    expect(checks()).toBe(before + 2);
    expect(harness.server.row("n:1").state).toBe("active");
    harness.stop();
    expect(await exit).toBe(0);
  });
});
