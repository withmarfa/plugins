import { afterEach, beforeEach, expect, it } from "vitest";
import { defineConnector, type Change } from "../src/define.js";
import { start } from "./installed.js";
import { Refused, Unreachable } from "../src/rows.js";
import { Harness, linkedType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const request = { delete: "vendor-one" };

// A vendor whose connector journals each delete before it sends it.
function fixture() {
  const vendor = new Set(["vendor-one"]);
  const calls: [string, unknown][] = [];
  const trashes: string[][] = [];
  let seed = true;
  const use: {
    answer?: ((change: Change) => void) | undefined;
    preflighted?: (() => void) | undefined;
  } = {};
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [{ type: linkedType, fields: ["title", "vendor_id"] }],
    async run(context) {
      if (seed)
        await context.upsert(linkedType.id, [
          {
            source_id: "one",
            properties: { title: "one", vendor_id: "vendor-one" },
          },
        ]);
      seed = false;
    },
    preflight(inventory) {
      trashes.push(inventory.trashes.map(({ item }) => item.id));
      use.preflighted?.();
      return Promise.resolve();
    },
    async onChange(change, context) {
      const { id, properties } = change.item;
      const intent =
        context.outbound.get(id) ??
        (await context.outbound.save(change, { request, baseline: null }));
      calls.push([change.kind, intent.request]);
      if (change.kind !== "restored")
        vendor.delete(String(properties["vendor_id"]));
      use.answer?.(change);
      await context.outbound.acknowledge(id, intent.token);
    },
    async remake({ item }, context) {
      calls.push(["remake", context.outbound.get(item.id)?.request]);
      if (vendor.has("vendor-one")) return false;
      vendor.add("again");
      await context.setLink(item, "again");
      return true;
    },
  });
  return {
    vendor,
    trashes,
    use,
    calls: () => calls.splice(0),
    once: () => start(connector, harness.runtime(["--once"])),
  };
}

// The row's trash is journaled and got no answer, whether or not it landed.
async function unanswered(landed = false) {
  const f = fixture();
  expect(await f.once()).toBe(0);
  const { id } = harness.server.row("one");
  harness.server.trash(id);
  f.use.answer = () => {
    throw new Unreachable("no answer");
  };
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["trashed", request]]);
  expect(harness.kept()["outbound"]).toHaveLength(1);
  if (!landed) f.vendor.add("vendor-one");
  f.use.answer = undefined;
  f.trashes.length = 0;
  return { f, id };
}

it("gives way to a purge, handed the trash's request until it is acknowledged", async () => {
  const { f, id } = await unanswered();
  // A link a person typed is not the one the purge goes by.
  harness.server.edit(id, { vendor_id: "typed" });
  harness.server.purgeById(id);
  f.use.answer = () => {
    throw new Refused("not now");
  };
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["purged", request]]);
  expect(harness.kept()["outbound"]).toMatchObject([
    { request, purged: { refused: { count: 1 } } },
  ]);

  f.use.answer = undefined;
  harness.clock.advance(25 * 3_600_000);
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["purged", request]]);
  expect(f.vendor.size).toBe(0);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.kept()["purges"]).toBeUndefined();
  expect(harness.problems()).toEqual({});
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([]);
});

it.each([
  ["before the run", false],
  ["once preflight was shown its trash", true],
])("is let go where its row is restored %s", async (_, during) => {
  const { f, id } = await unanswered();
  const restore = () => {
    f.use.preflighted = undefined;
    harness.server.restore(id);
  };
  if (during) f.use.preflighted = restore;
  else restore();
  expect(await f.once()).toBe(0);
  expect(f.trashes).toEqual([during ? [id] : []]);
  expect(f.calls()[0]).toEqual(["remake", undefined]);
  expect(await f.once()).toBe(0);
  expect(f.calls()).not.toContainEqual(["trashed", request]);
  expect([...f.vendor]).toEqual(["vendor-one"]);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(harness.agreement(id)?.["state"]).toBe("active");
  expect(harness.problems()).toEqual({});
});

it("has its restored row made again where the delete landed and the run died before it saved that", async () => {
  const { f, id } = await unanswered();
  f.use.answer = () => {
    harness.server.refuseNext(
      "PUT /connectors/connector-1/state",
      503,
      "unavailable",
    );
  };
  expect(await f.once()).toBe(1);
  expect(f.calls()).toEqual([["trashed", request]]);
  expect(f.vendor.size).toBe(0);
  f.use.answer = undefined;
  harness.server.restore(id);
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["remake", undefined]]);
  expect(harness.server.byId(id).properties["vendor_id"]).toBe("again");
  expect(harness.kept()["outbound"]).toBeUndefined();
});

it("waits where Marfa does not say how its row stands", async () => {
  const { f, id } = await unanswered();
  f.use.preflighted = () => {
    f.use.preflighted = undefined;
    harness.server.refuseWhere(
      "POST /items/lookup",
      () => true,
      503,
      "unavailable",
    );
  };
  expect(await f.once()).toBe(1);
  expect(f.calls()).toEqual([]);
  expect(harness.kept()["outbound"]).toHaveLength(1);
  harness.server.stopRefusing();
  expect(await f.once()).toBe(0);
  expect(f.calls()).toEqual([["trashed", request]]);
  expect(harness.agreement(id)?.["state"]).toBe("trashed");
});
