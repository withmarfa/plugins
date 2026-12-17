import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition } from "../src/define.js";
import { Harness, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

type Stop =
  | "before the link is written"
  | "once the link is written"
  | "once the write is acknowledged";

const entry = (number: number) => ({
  source_id: `a:${String(number)}`,
  properties: {
    title: "One",
    note: "first",
    vendor_id: `v${String(number)}`,
  },
});

// Runs the connector as it gives the row the link `v2`, and takes nothing more
// of that run once it reaches `stop`, as if its process died there.
async function stopAt(stop: Stop, held: Vendor, id: string): Promise<void> {
  let gone = false;
  harness.server.beforeAnswer = ({ method, path }) => {
    if (path.endsWith("/hold")) return;
    const links = method === "PATCH" && path === `/items/${id}`;
    const [pending] = (harness.kept()["outbound"] ?? []) as {
      acknowledged: boolean;
    }[];
    gone ||=
      (links && stop === "before the link is written") ||
      (stop === "once the write is acknowledged" &&
        pending?.acknowledged === true);
    if (gone) harness.server.refuseNext(`${method} ${path}`, 403, "forbidden");
    gone ||= links && stop === "once the link is written";
  };
  await harness.twoWay(held);
  harness.server.beforeAnswer = undefined;
  expect(gone).toBe(true);
  expect(harness.agreement(id)).toMatchObject({ link: "v1", linking: "v2" });
  held.changes.length = 0;
  held.entries = [entry(2)];
}

async function linked(journaled: boolean, extra: Partial<Vendor> = {}) {
  const held = { ...vendor([entry(1)]), journaled, ...extra };
  await harness.twoWay(held);
  return { held, id: harness.server.row("a:1").id };
}

// A restored row whose vendor object is gone, made there again as `v2`.
async function remade(
  stop: Stop,
  journaled: boolean,
  extra: Partial<Vendor> = {},
) {
  const { held, id } = await linked(journaled, extra);
  harness.server.trash(id);
  await harness.twoWay(held);
  held.entries = [];
  harness.server.restore(id);
  held.gone = new Map([[id, "v2"]]);
  await stopAt(stop, held, id);
  // Asked again, a connector finds what it made by its request or its first
  // try's time, until the row holds that: then it makes another.
  const found = journaled || stop === "before the link is written";
  held.gone = new Map([[id, found ? "v2" : "v3"]]);
  held.remakes = [];
  return { held, id };
}

const link = (id: string) => harness.server.byId(id).properties["vendor_id"];

const sent = (held: Vendor, kind: string) =>
  held.changes
    .filter((change) => change.kind === kind)
    .map((change) => change.item.properties["vendor_id"]);

function expectOneRow(id: string): void {
  expect(harness.server.rows.map((row) => row.id)).toEqual([id]);
  expect(link(id)).toBe("v2");
  expect(harness.agreement(id)).toMatchObject({ link: "v2", state: "active" });
  expect(harness.agreement(id)?.["linking"]).toBeUndefined();
}

describe.each<[string, Stop, boolean]>([
  ["a remake", "before the link is written", false],
  ["a remake", "once the link is written", false],
  ["a journaled remake", "before the link is written", true],
  ["a journaled remake", "once the link is written", true],
  ["a journaled remake", "once the write is acknowledged", true],
])("%s whose run stopped %s", (_, stop, journaled) => {
  it("leaves the vendor's new object one row, edited by its new link", async () => {
    const { held, id } = await remade(stop, journaled);
    expect(await harness.twoWay(held)).toBe(0);
    expectOneRow(id);
    expect(harness.problems()).toEqual({});
    held.changes.length = 0;
    harness.server.edit(id, { note: "edited" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held, "updated")).toEqual(["v2"]);
  });

  it("has a link a person typed since put back", async () => {
    const { held, id } = await remade(stop, journaled);
    harness.server.edit(id, { vendor_id: "typed" });
    expect(await harness.twoWay(held)).toBe(0);
    expectOneRow(id);
    // A journaled write carries its own proof of what it made.
    if (journaled) return;
    expect(harness.problems()).toHaveProperty([`link-put-back:${id}`]);
    for (const { change } of held.remakes ?? [])
      expect(change.attempted).toEqual(expect.any(String));
  });
});

describe.each([
  ["a remake", false],
  ["a journaled remake", true],
])("%s whose run stopped once the link was written", (_, journaled) => {
  const stop = "once the link is written";

  it("keeps the new link through a trash, a link typed in the bin and a purge", async () => {
    const { held, id } = await remade(stop, journaled);
    harness.server.trash(id);
    expect(await harness.twoWay(held)).toBe(0);
    // A trash that overtakes a journaled remake carries the journal's link.
    expect(sent(held, "trashed")).toEqual([journaled ? "v1" : "v2"]);
    expect(harness.agreement(id)).toMatchObject({
      link: "v2",
      state: "trashed",
    });
    held.entries = [];
    harness.server.edit(id, { vendor_id: "typed" });
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.purgeById(id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held, "purged")).toEqual(["v2"]);
  });

  it("carries an edit made since by the new link", async () => {
    const { held, id } = await remade(stop, journaled);
    harness.server.edit(id, { note: "edited" });
    expect(await harness.twoWay(held)).toBe(0);
    if (journaled) expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held, "updated")).toEqual(["v2"]);
    expect(harness.server.rows).toHaveLength(1);
  });
});

describe("a purge before the next run of a remake that stopped", () => {
  it("is not sent by the replaced link, and the run says so", async () => {
    const { held, id } = await remade("once the link is written", false);
    harness.server.purgeById(id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(Object.keys(harness.problems())).toContain(`purge-unvouched:${id}`);
    expect(harness.server.rows).toEqual([]);
  });
});

describe("a journaled remake whose replay goes unanswered after a stop", () => {
  it("leaves the vendor's new object one row", async () => {
    const { held, id } = await remade("once the link is written", true);
    held.unreachable = new Set([id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.rows.map((row) => row.id)).toEqual([id]);
    expect(link(id)).toBe("v2");
    held.unreachable = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expectOneRow(id);
  });
});

describe("a two-way connection of a row whose remake stopped", () => {
  it("is carried to the new object, not taken from the row", async () => {
    const blocks: ConnectionDefinition = {
      id: "test.blocks",
      cardinality: "many-to-many",
      from_type_constraints: ["test.entry"],
      to_type_constraints: ["test.entry"],
    };
    harness.server.grants = {
      type_permissions: { "test.entry": "write" },
      edge_permissions: { "test.blocks": "write" },
    };
    const { held, id } = await remade("once the link is written", false, {
      connections: [blocks],
      entries: [
        {
          ...entry(1),
          connections: { "test.blocks": [{ type: "test.entry", id: "v5" }] },
        },
        entry(5),
      ],
    });
    held.entries = [
      { ...entry(2), connections: { "test.blocks": [] } },
      entry(5),
    ];
    expect(await harness.twoWay(held)).toBe(0);
    const five = harness.server.row("a:5").id;
    expect(harness.server.targetsOf(id, "test.blocks")).toEqual([five]);
    expect(
      held.changes.map((change) =>
        change.connections?.["test.blocks"]?.added.map((row) => row.id),
      ),
    ).toEqual([[five]]);
  });
});

describe("an update that gave the row another link, whose run stopped", () => {
  it.each([false, true])(
    "leaves one row (journaled: %s)",
    async (journaled) => {
      const { held, id } = await linked(journaled);
      harness.server.edit(id, { note: "moved" });
      held.vendorIdFor = () => "v2";
      await stopAt("once the link is written", held, id);
      held.entries = [
        { ...entry(2), properties: { ...entry(2).properties, note: "moved" } },
      ];
      expect(await harness.twoWay(held)).toBe(0);
      expectOneRow(id);
      expect(harness.server.byId(id).properties["note"]).toBe("moved");
    },
  );
});
