import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

const own = linkedType.id;
const title = "Buy milk";

let harness: Harness;
let held: Vendor;
// What the service holds, by its ID.
let service: Map<string, Entry>;
let id: string;

const deletes = (): string[] =>
  held.changes.flatMap(({ kind, item }) =>
    kind === "trashed" || kind === "purged"
      ? [`${kind} ${String(item.properties["vendor_id"])}`]
      : [],
  );
const said = (): string | undefined => harness.problems()[`declined:${id}`];
const linkIn = (): unknown => harness.server.byId(id).properties["vendor_id"];

async function run(exit = 0): Promise<void> {
  held.entries = [...service.values()];
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(exit);
}

// The person's own, which they typed at the service.
function typed(link: string): void {
  service.set(link, {
    source_id: link,
    properties: { title, vendor_id: link },
  });
}

beforeEach(async () => {
  harness = await Harness.create();
  service = new Map();
  held = { ...vendor(), journaled: true };
  held.answer = ({ kind, item }) => {
    if (kind === "trashed" || kind === "purged")
      service.delete(String(item.properties["vendor_id"]));
    return undefined;
  };
  await run();
  ({ id } = harness.server.insert(undefined, { title }, own, "person"));
  held.pushFail = { id, error: new Unreachable("no answer") };
  await run();
  typed("theirs");
  held.vendorIdFor = ({ kind }) => (kind === "created" ? "theirs" : undefined);
  held.foundBy = () => "likeness";
});
afterEach(() => harness.close());

const trash = (): void => {
  harness.server.trash(id);
};
const purge = (): void => {
  harness.server.purgeById(id);
};

describe("an item that a create linked by likeness", () => {
  it.each([
    ["a trash", [trash]],
    ["a trash and a purge between two runs", [trash, purge]],
  ])("is left at the service by %s, and named", async (_, acts) => {
    await run();
    expect(linkIn()).toBe("theirs");
    for (const act of acts) act();
    await run();
    expect(deletes()).toEqual([]);
    expect([...service.keys()]).toEqual(["theirs"]);
    expect(said()).toContain("theirs at the vendor isn't deleted");
    await run();
    expect(deletes()).toEqual([]);
    expect(said()).toBeUndefined();
    expect(harness.server.rows).toHaveLength(acts.length === 1 ? 1 : 0);
  });

  it("is left by a purge that follows a trash", async () => {
    await run();
    trash();
    await run();
    purge();
    await run();
    expect(deletes()).toEqual([]);
    expect(said()).toContain("theirs at the vendor isn't deleted");
  });

  it("syncs otherwise as any other, and comes back from the bin", async () => {
    await run();
    harness.server.edit(id, { note: "Mine" });
    await run();
    trash();
    await run();
    harness.server.restore(id);
    harness.server.edit(id, { note: "Mine again" });
    await run();
    expect(held.changes.map(({ kind }) => kind)).toEqual([
      "created",
      "created",
      "updated",
      "restored",
    ]);
    expect(harness.server.byId(id).state).toBe("active");
    trash();
    await run();
    expect(deletes()).toEqual([]);
  });

  it.each([
    ["a trash", [trash]],
    ["a purge", [trash, purge]],
  ])(
    "is left by %s that overtakes its create, which stopped once it was linked",
    async (_, acts) => {
      held.failAfterLink = { id, error: new Unreachable("no answer") };
      await run();
      expect(linkIn()).toBe("theirs");
      for (const act of acts) act();
      await run();
      expect(deletes()).toEqual([]);
      expect(said()).toContain("theirs at the vendor isn't deleted");
      expect(harness.kept()).not.toHaveProperty("outbound");
    },
  );

  it("is left where the item was purged while the create went on", async () => {
    held.vendorIdFor = ({ kind }) => {
      if (kind !== "created") return undefined;
      trash();
      purge();
      return "theirs";
    };
    await run();
    held.vendorIdFor = undefined;
    await run();
    await run();
    expect(deletes()).toEqual([]);
    expect([...service.keys()]).toEqual(["theirs"]);
  });

  it("isn't among the deletes that the connector is asked about first", async () => {
    await run();
    const asked: number[] = [];
    held.preflight = ({ purges, trashes }) => {
      asked.push(purges.length + trashes.length);
    };
    trash();
    await run();
    purge();
    await run();
    expect(asked).toEqual([0, 0]);
    expect(deletes()).toEqual([]);
  });

  it("is still known as one under another ID that the service gave it", async () => {
    await run();
    service.clear();
    typed("renamed");
    Object.assign(service.get("renamed") ?? {}, { movedFrom: "theirs" });
    await run();
    expect(linkIn()).toBe("renamed");
    trash();
    await run();
    expect(deletes()).toEqual([]);
    expect(said()).toContain("renamed at the vendor isn't deleted");
  });

  it("is still known as one after the kind was off and on, and mapped onto another type", async () => {
    await run();
    harness.server.installType({
      id: "my.entry",
      fields: { title: { type: "string" }, note: { type: "string" } },
    });
    const { mapping } = harness.server;
    for (const [enabled, target_type] of [
      [false, own],
      [true, own],
      [true, "my.entry"],
    ] as const) {
      mapping.version += 1;
      mapping.kinds["entry"] = { enabled, target_type };
      if (target_type !== own)
        mapping.rewrites.push({
          number: 1,
          version: mapping.version,
          kinds: ["entry"],
          requested_at: harness.clock.now().toISOString(),
        });
      harness.server.saveMapping();
      await run();
    }
    trash();
    await run();
    expect(deletes()).toEqual([]);
    expect(said()).toContain("theirs at the vendor isn't deleted");
  });
});

it("deletes an item that was made again since, under the ID that the service gave it", async () => {
  await run();
  trash();
  await run();
  service.clear();
  held.foundBy = undefined;
  held.gone = new Map([[id, "ours"]]);
  held.remaking = () => {
    typed("ours");
  };
  harness.server.restore(id);
  await run();
  expect(linkIn()).toBe("ours");
  trash();
  await run();
  expect(deletes()).toEqual(["trashed ours"]);
});

it("deletes what the service's answer named", async () => {
  held.foundBy = undefined;
  await run();
  trash();
  await run();
  expect(deletes()).toEqual(["trashed theirs"]);
  expect(service.size).toBe(0);
});

it("deletes what the service's answer named, where Marfa took the link only once its title found it", async () => {
  held.foundBy = undefined;
  held.vendorIdFor = ({ kind }) => {
    if (kind !== "created") return undefined;
    typed("ours");
    return "ours";
  };
  service.clear();
  held.entries = [];
  await harness.cutOff(
    held,
    ({ method, path }) => method === "PATCH" && path.includes(id),
  );
  expect(linkIn()).toBeUndefined();
  held.foundBy = () => "likeness";
  await run();
  expect(linkIn()).toBe("ours");
  trash();
  await run();
  expect(deletes()).toEqual(["trashed ours"]);
});
