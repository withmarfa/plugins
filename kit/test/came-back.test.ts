import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const entry = (at: number): Entry => ({
  source_id: `a:${String(at)}`,
  properties: { title: `Item ${String(at)}`, vendor_id: `v${String(at)}` },
});

function service(...entries: Entry[]): Vendor {
  const held = vendor(entries);
  held.answer = (change) => {
    if (change.kind === "purged")
      held.entries = held.entries.filter(
        (one) =>
          one.properties["vendor_id"] !== change.item.properties["vendor_id"],
      );
    return undefined;
  };
  return held;
}

const edit = (held: Vendor, at: number, changed_at: string): void => {
  held.entries = held.entries.map((one) =>
    one.source_id === `a:${String(at)}`
      ? {
          ...one,
          properties: { ...one.properties, title: "Edited there" },
          changed_at,
        }
      : one,
  );
};

const later = "2027-01-01T00:00:00.000Z";

async function run(held: Vendor): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(
    ({ kind, item }) => `${kind} ${String(item.properties["vendor_id"])}`,
  );
}

function purge(at: number): string {
  const { id } = harness.server.row(`a:${String(at)}`);
  harness.server.trash(id);
  harness.server.purgeById(id);
  return id;
}

const target = "common.ticket";
function mapped(): void {
  harness.server.types.set(linkedType.id, { ...linkedType });
  harness.server.installType({
    id: target,
    label: "Ticket",
    fields: { title: { type: "string" }, note: { type: "string" } },
  });
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
  };
}

describe.each([
  ["its own type", (): undefined => undefined],
  ["a mapped type", mapped],
] as const)("a purge on %s", (_, map) => {
  beforeEach(map);

  it("is let go where the item was edited after it, and sent where it was not", async () => {
    const held = service(entry(1), entry(2));
    await run(held);
    const id = purge(1);
    purge(2);
    edit(held, 1, later);
    expect(await run(held)).toEqual(["purged v2"]);
    const row = harness.server.row("a:1");
    expect(row).toMatchObject({
      state: "active",
      properties: { title: "Edited there" },
    });
    const said = harness.problems()[`purge-came-back:${id}`];
    expect(said).toContain(id);
    expect(said).toContain(row.id);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).not.toHaveProperty(`purge-came-back:${id}`);
    expect(held.entries).toHaveLength(1);
  });

  it("is let go before preflight counts it, where an earlier run was refused and the row is back", async () => {
    const held = service(entry(1), entry(2));
    await run(held);
    const ids = [purge(1), purge(2)] as const;
    held.refused = new Map(ids.map((id) => [id, "try later"]));
    expect(await run(held)).toEqual(["purged v1", "purged v2"]);
    held.refused = undefined;
    edit(held, 1, later);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toHaveProperty(`purge-came-back:${ids[0]}`);
    harness.clock.advance(25 * 60 * 60 * 1000);
    expect(await run(held)).toEqual(["purged v2"]);
    expect(held.entries.map(({ source_id }) => source_id)).toEqual(["a:1"]);
  });

  it("whose first try got no answer waits for the read, and goes only where the item was not edited since", async () => {
    const held = service(entry(1), entry(2));
    held.journaled = true;
    await run(held);
    const ids = [purge(1), purge(2)] as const;
    held.unreachable = new Set(ids);
    await run(held);
    expect(harness.kept()["outbound"]).toHaveLength(2);
    held.unreachable = undefined;
    edit(held, 1, later);
    expect(await run(held)).toEqual(["purged v2"]);
    expect(harness.server.row("a:1").state).toBe("active");
    expect(harness.problems()).toHaveProperty(`purge-came-back:${ids[0]}`);
    expect(harness.kept()["outbound"]).toBeUndefined();
  });

  it("goes where the connector's own write changed the item, though no answer came", async () => {
    const held = service(entry(1), entry(2), entry(3));
    await run(held);
    const ids = [purge(1), purge(2)] as const;
    held.refused = new Map(ids.map((id) => [id, "try later"]));
    await run(held);
    held.refused = undefined;
    harness.server.trash(harness.server.row("a:3").id);
    held.touches = (change) =>
      change.item.properties["vendor_id"] === "v3"
        ? { links: ["v1"], source_ids: ["a:1"] }
        : { links: [], source_ids: [] };
    const own = new Date(harness.clock.now().getTime() + 1_000).toISOString();
    held.duringChange = () => {
      edit(held, 1, own);
      edit(held, 2, own);
      throw new Error("the answer was lost");
    };
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(1);
    held.duringChange = undefined;
    harness.clock.advance(25 * 60 * 60 * 1000);
    expect((await run(held)).sort()).toEqual(["purged v1", "trashed v3"]);
    // The witness: the same change, not named by the connector.
    expect(harness.server.row("a:2").state).toBe("active");
    expect(harness.problems()).toHaveProperty(`purge-came-back:${ids[1]}`);
  });
});
