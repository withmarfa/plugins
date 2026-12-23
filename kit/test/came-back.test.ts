import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Entry } from "../src/define.js";
import { Harness, linkedType, signed, vendor, type Vendor } from "./harness.js";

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

const edit = (
  held: Vendor,
  at: number,
  changed_at: string,
  to: Record<string, string> = { title: "Edited there" },
): void => {
  held.entries = held.entries.map((one) =>
    one.source_id === `a:${String(at)}`
      ? { ...one, properties: { ...one.properties, ...to }, changed_at }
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

  it("goes where only the item's place, or the time it changed, moved after it", async () => {
    const held = service(entry(1), entry(2), entry(3));
    held.readOnly = ["note", "link"];
    held.derived = ["note"];
    held.incidental = ["link"];
    await run(held);
    for (const at of [1, 2, 3]) purge(at);
    edit(held, 1, later, {});
    edit(held, 2, later, { note: "moved", link: "moved" });
    edit(held, 3, later, { title: "Edited there", note: "moved" });
    expect((await run(held)).sort()).toEqual(["purged v1", "purged v2"]);
    expect(harness.server.row("a:3").state).toBe("active");
  });

  it("is let go where only a tag or the favorite was changed after it", async () => {
    const held = service(
      ...[1, 2, 3].map((at) => ({
        ...entry(at),
        tags: ["one"],
        favorite: false,
      })),
    );
    held.tagKind = { tags: true, favorite: true };
    await run(held);
    await run(held);
    const ids = [purge(1), purge(2), purge(3)] as const;
    held.entries = held.entries.map((one, at) => ({
      ...one,
      changed_at: later,
      ...(at === 1 && { tags: ["one", "two"] }),
      ...(at === 2 && { favorite: true }),
    }));
    expect(await run(held)).toEqual(["purged v1"]);
    expect(harness.problems()).toHaveProperty(`purge-came-back:${ids[1]}`);
    expect(harness.problems()).toHaveProperty(`purge-came-back:${ids[2]}`);
  });

  it("is read for where a change in Marfa started the run", async () => {
    const held = service(entry(1), entry(2), entry(3));
    const exit = harness.inboundTwoWay(held, ["--every", "15m"]);
    await harness.clock.sleeping(10_000);
    const ids = [purge(1), purge(2)] as const;
    edit(held, 1, later);
    held.changes.length = 0;
    const said = signed({ ids: ["v3"] });
    harness.server.deliver(said.body, said.headers);
    await harness.clock.wake(10_000);
    await vi.waitFor(() => {
      expect(held.runs).toBe(2);
    });
    await harness.clock.sleeping(10_000);
    expect(held.hints?.at(-1)).toEqual(new Set(["v1", "v2", "v3"]));
    expect(held.changes.map(({ item }) => item.id)).toEqual([ids[1]]);
    expect(harness.problems()).toHaveProperty(`purge-came-back:${ids[0]}`);
    harness.stop();
    expect(await exit).toBe(0);
  });
});

it("is let go where the mapping carries no field to compare", async () => {
  const held = service(entry(1));
  held.kindFields = ["title", "vendor_id"];
  held.readOnly = ["title"];
  held.derived = ["title"];
  await run(held);
  const id = purge(1);
  edit(held, 1, later);
  expect(await run(held)).toEqual([]);
  expect(harness.problems()).toHaveProperty(`purge-came-back:${id}`);
});
