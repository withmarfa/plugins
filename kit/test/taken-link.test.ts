import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const entry = (number: number) => ({
  source_id: `a:${String(number)}`,
  properties: {
    title: `T${String(number)}`,
    note: "first",
    vendor_id: `v${String(number)}`,
  },
});

async function run(held: Vendor): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(
    ({ kind, item }) =>
      `${kind} ${item.id} as ${String(item.properties["vendor_id"])}`,
  );
}

const taken = (id: string) => harness.problems()[`link-taken:${id}`] ?? "";
const linkOf = (id: string) => harness.server.byId(id).properties["vendor_id"];

function take(id: string, link: string, type = linkedType.id): string {
  harness.server.edit(id, { vendor_id: undefined });
  return harness.server.insert(
    undefined,
    { title: "Theirs", vendor_id: link },
    type,
    "person",
  ).id;
}

// `id` was synced as `v1`, which `other` holds since a run that saw it move.
async function moved(extra: Partial<Vendor> = {}) {
  const held = { ...vendor([entry(1), entry(2)]), ...extra };
  await run(held);
  const { id } = harness.server.row("a:1");
  const other = take(id, "v1");
  expect(await run(held)).toEqual([]);
  expect(taken(id)).toContain(other);
  return { held, id, other };
}

function said(id: string, other: string): void {
  expect(taken(id)).toContain(id);
  expect(taken(id)).toContain(other);
  expect(taken(id)).toContain("clear it from");
}

describe("an item whose link another item took", () => {
  it.each([false, true])(
    "waits with its edit while the rest is sent, and is sent once the link is free (journaled: %s)",
    async (journaled) => {
      const { held, id, other } = await moved({ journaled });
      // As a connector that names the link again on each change.
      held.vendorIdFor = ({ item }) => String(item.properties["vendor_id"]);
      const second = harness.server.row("a:2").id;
      harness.server.edit(id, { note: "edited" });
      harness.server.edit(second, { note: "edited" });
      expect(await run(held)).toEqual([`updated ${second} as v2`]);
      said(id, other);
      expect(await run(held)).toEqual([]);
      said(id, other);

      harness.server.edit(other, { vendor_id: undefined });
      held.vendorIdFor = ({ kind, item }) =>
        kind === "created" ? "v3" : String(item.properties["vendor_id"]);
      expect(await run(held)).toContain(`updated ${id} as v1`);
      expect(linkOf(id)).toBe("v1");
      expect(linkOf(other)).toBe("v3");
      expect(await run(held)).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it.each([
    ["archived", "archived"],
    ["trashed", "trashed"],
  ] as const)("is not %s at the vendor until then", async (state, kind) => {
    const { held, id, other } = await moved();
    if (state === "trashed") harness.server.trash(id);
    else harness.server.transition(id, state);
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual([]);
    said(id, other);
    harness.server.edit(other, { vendor_id: undefined });
    expect(await run(held)).toContain(`${kind} ${id} as v1`);
    expect(await run(held)).toEqual([]);
  });

  it("is not made again when it is restored from a trash the vendor had", async () => {
    const held = vendor([entry(1)]);
    await run(held);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    expect(await run(held)).toEqual([`trashed ${id} as v1`]);
    held.entries = [];
    const other = take(id, "v1");
    harness.server.restore(id);
    held.gone = new Map([[id, "v9"]]);
    await run(held);
    expect(held.remakes ?? []).toEqual([]);
    said(id, other);
    harness.server.trash(other);
    harness.server.purgeById(other);
    await run(held);
    expect(held.remakes).toHaveLength(1);
    expect(linkOf(id)).toBe("v9");
  });

  it.each(["cleared", "typed over"])(
    "leaves the vendor's item to the other when it is purged with its link %s",
    async (how) => {
      const { held, id, other } = await moved();
      if (how === "typed over") {
        harness.server.edit(id, { vendor_id: "typed" });
        await run(held);
      }
      harness.server.trash(id);
      harness.server.purgeById(id);
      harness.server.edit(other, { note: "edited" });
      expect(await run(held)).toEqual([`updated ${other} as v1`]);
      expect(await run(held)).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("has an unanswered write wait too", async () => {
    const held = { ...vendor([entry(1)]), journaled: true };
    await run(held);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { note: "edited" });
    held.pushFail = { id, error: new Error("no answer") };
    expect(await harness.twoWay(held)).toBe(1);
    const other = take(id, "v1");
    expect(await run(held)).toEqual([]);
    said(id, other);
    harness.server.trash(other);
    harness.server.purgeById(other);
    expect(await run(held)).toEqual([`updated ${id} as v1`]);
    expect(await run(held)).toEqual([]);
  });

  it("has its purge delete nothing where its trash went unanswered first", async () => {
    const held = { ...vendor([entry(1)]), journaled: true };
    await run(held);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    held.pushFail = { id, error: new Error("no answer") };
    expect(await harness.twoWay(held)).toBe(1);
    const other = take(id, "v1");
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()["purges-let-go:returned"]).toContain(other);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("keeps its tags in Marfa until then", async () => {
    const { held, id, other } = await moved({
      entries: [{ ...entry(1), tags: ["a"] }],
      tagKind: { tags: true },
    });
    harness.server.setTags(id, ["a", "red"]);
    expect(await run(held)).toEqual([]);
    harness.server.edit(other, { vendor_id: undefined });
    expect(await run(held)).toContain(`updated ${id} as v1`);
    expect(
      held.changes.find(({ item }) => item.id === id)?.tags?.added,
    ).toEqual(["red"]);
    expect(await run(held)).toEqual([]);
  });

  it("waits for one in the bin, whose purge gives the link back and deletes nothing at the vendor", async () => {
    const { held, id, other } = await moved();
    harness.server.trash(other);
    harness.server.edit(id, { note: "edited" });
    expect(await run(held)).toEqual([]);
    said(id, other);
    harness.server.purgeById(other);
    expect(await run(held)).toEqual([`updated ${id} as v1`]);
    expect(linkOf(id)).toBe("v1");
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("loses nothing to an item of another type", async () => {
    harness.server.installType({ ...linkedType, id: "test.other" });
    const held = vendor([entry(1)]);
    await run(held);
    const { id } = harness.server.row("a:1");
    take(id, "v1", "test.other");
    harness.server.edit(id, { note: "edited" });
    expect(await run(held)).toEqual([`updated ${id} as v1`]);
    expect(linkOf(id)).toBe("v1");
    expect(taken(id)).toBe("");
  });

  it("costs no request once the link is back", async () => {
    const { held, id, other } = await moved();
    const asks = async () => {
      const before = harness.server.requestsTo("POST", "/items/lookup").length;
      harness.server.edit(id, { note: String(before) });
      await run(held);
      return harness.server
        .requestsTo("POST", "/items/lookup")
        .slice(before)
        .filter(({ body }) => Object.hasOwn(body as object, "links")).length;
    };
    held.entries = [];
    expect(await asks()).toBe(1);
    harness.server.trash(other);
    harness.server.purgeById(other);
    await run(held);
    expect(await asks()).toBe(0);
  });

  it("is looked up beside every other in one request", async () => {
    const numbers = [1, 2, 3, 4, 5];
    const held = vendor(numbers.map(entry));
    await run(held);
    const pairs = numbers.map((number) => {
      const { id } = harness.server.row(`a:${String(number)}`);
      return [id, take(id, `v${String(number)}`)] as const;
    });
    held.entries = [];
    await run(held);
    for (const [id] of pairs) harness.server.edit(id, { note: "edited" });
    const before = harness.server.requestsTo("POST", "/items/lookup").length;
    expect(await run(held)).toEqual([]);
    const lookups = harness.server
      .requestsTo("POST", "/items/lookup")
      .slice(before)
      .filter(({ body }) => Object.hasOwn(body as object, "links"));
    expect(lookups).toHaveLength(1);
    for (const [id, other] of pairs) said(id, other);
  });
});

// Conditions and errors go to the log and to telemetry.
it("isn't named by the address that its link holds", async () => {
  const address = "ada@example.com";
  const event = {
    source_id: "a:1",
    properties: { title: "T1", vendor_id: `${address}/e1` },
  };
  const held = vendor([event]);
  await run(held);
  const { id } = harness.server.row("a:1");
  const other = take(id, `${address}/e1`);
  await run(held);
  said(id, other);
  expect(taken(id)).toContain("vendor_id …/e1,");
  harness.server.edit(other, { vendor_id: undefined });
  await run(held);
  held.vendorIdFor = () => `${address}/e1`;
  const second = harness.server.insert(
    undefined,
    { title: "Second" },
    linkedType.id,
    "person",
  );
  await run(held);
  harness.server.edit(second.id, { title: "Later" });
  await run(held);
  const all = JSON.stringify([harness.problems(), harness.lines]);
  expect(all).toContain(`the link …/e1 is already carried by ${id}`);
  expect(all).not.toContain(address);
});

describe("an item in the bin whose link was typed over", () => {
  // Made in Marfa, so the vendor's entry finds it by nothing but its link.
  async function binned(down: boolean) {
    const held = vendor([]);
    await run(held);
    const { id } = harness.server.insert(
      undefined,
      { title: "Mine", note: "first" },
      linkedType.id,
      "person",
    );
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "v1" : undefined);
    await run(held);
    held.entries = [entry(1)];
    await run(held);
    harness.server.edit(id, { vendor_id: "typed" });
    harness.server.trash(id);
    if (down) held.unreachable = new Set([id]);
    expect(await run(held)).toEqual([`trashed ${id} as v1`]);
    held.unreachable = undefined;
    const back = harness.server.rows.find((row) => row.id !== id)?.id ?? "";
    expect(linkOf(back)).toBe("v1");
    return { held, id, back };
  }

  it("claims nothing once the vendor took its trash", async () => {
    const { held, back } = await binned(false);
    harness.server.edit(back, { note: "edited" });
    expect(await run(held)).toEqual([`updated ${back} as v1`]);
    harness.server.edit(back, { vendor_id: undefined });
    expect(await run(held)).toEqual([]);
    expect(linkOf(back)).toBe("v1");
  });

  it("deletes nothing at the vendor while the item that came back from there holds it", async () => {
    const { held, id, back } = await binned(true);
    expect(await run(held)).toEqual([]);
    said(id, back);
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});

describe("the item that took the link", () => {
  it("is new to the vendor once it gives the link up, though a person typed it back on the first", async () => {
    const { held, id, other } = await moved();
    harness.server.edit(id, { note: "edited" });
    await run(held);
    harness.server.edit(other, { vendor_id: undefined });
    harness.server.edit(id, { vendor_id: "v1" });
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "v3" : undefined);
    expect(new Set(await run(held))).toEqual(
      new Set([`updated ${id} as v1`, `created ${other} as undefined`]),
    );
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  async function swapped() {
    const held = vendor([entry(1), entry(2)]);
    await run(held);
    const [first, second] = [
      harness.server.row("a:1").id,
      harness.server.row("a:2").id,
    ];
    held.entries = [];
    harness.server.edit(first, { vendor_id: undefined });
    harness.server.edit(second, { vendor_id: "v1" });
    harness.server.edit(first, { vendor_id: "v2" });
    await run(held);
    said(first, second);
    said(second, first);
    return { held, first, second };
  }

  it("is new also where the two were swapped, since only the other's item was read into it", async () => {
    const { held, first, second } = await swapped();
    held.entries = [entry(2)];
    await run(held);
    harness.server.edit(first, { vendor_id: undefined });
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "v3" : undefined);
    expect(await run(held)).toEqual([`created ${first} as undefined`]);
    expect([linkOf(first), linkOf(second)]).toEqual(["v3", "v2"]);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("keeps the vendor's item where the two were swapped and the first is purged, as the condition says", async () => {
    const { held, first } = await swapped();
    harness.server.trash(first);
    harness.server.purgeById(first);
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual([]);
  });

  it("leaves the delete to the first, where that one is in the bin", async () => {
    const { held, id, other } = await moved();
    harness.server.trash(id);
    await run(held);
    harness.server.trash(other);
    harness.server.purgeById(other);
    expect(await run(held)).toEqual([`trashed ${id} as v1`]);
    expect(harness.problems()["purges-let-go:returned"]).toContain(id);
  });

  it("has its own changes wait while the first is agreed under it", async () => {
    const { held, id, other } = await moved();
    harness.server.edit(other, { note: "edited" });
    expect(await run(held)).toEqual([]);
    harness.server.transition(other, "archived");
    expect(await run(held)).toEqual([]);
    harness.server.trash(other);
    expect(await run(held)).toEqual([]);
    said(id, other);
    harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([`trashed ${other} as v1`]);
    expect(await run(held)).toEqual([]);
  });
});

describe("a kind mapped onto a shared type", () => {
  const plain = {
    id: "common.plain",
    label: "Plain",
    fields: {
      title: { type: "string" },
      note: { type: "string" },
      vendor_id: { type: "string" },
    },
  };
  async function mapped(
    type: Record<string, unknown>,
    owner_items: boolean,
    link = "v1",
  ) {
    harness.server.types.set(linkedType.id, { ...linkedType });
    harness.server.installType(type);
    harness.server.mapping.version = 1;
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: String(type["id"]),
      tier: "feed",
      owner_items,
    };
    const { source_id, properties } = entry(1);
    const held: Vendor = {
      ...vendor([
        { source_id, properties: { ...properties, vendor_id: link } },
      ]),
      direction: "both",
    };
    await run(held);
    const { id } = harness.server.row("a:1");
    const other = take(id, link, String(type["id"]));
    harness.server.edit(id, { note: "edited" });
    return { held, id, other };
  }

  it.each([false, true])(
    "has the item wait for the owner's item that took its link (synced: %s)",
    async (synced) => {
      const type = { ...linkedType, id: "common.entry" };
      const { held, id, other } = await mapped(type, synced);
      expect(await run(held)).toEqual([]);
      harness.server.edit(other, { note: "edited" });
      expect(await run(held)).toEqual([]);
      if (synced) said(id, other);
      else {
        // Marfa names no item that the connector can't read.
        expect(taken(id)).not.toContain(other);
        expect(taken(id)).toContain(
          "because another item holds it. To put it back, clear it from that item or delete that item permanently. To find that item, run `marfa items lookup --type common.entry --link=v1`",
        );
      }
      harness.server.edit(other, { vendor_id: undefined });
      expect(await run(held)).toContain(`updated ${id} as v1`);
      expect(linkOf(id)).toBe("v1");
      harness.server.trash(other);
      await run(held);
      expect(await run(held)).toEqual([]);
    },
  );

  // The shape of a Google Calendar event's link, 119 characters long.
  const long = "https://www.google.com/calendar/event?eid=".padEnd(
    119,
    "Zm9vYmFy",
  );

  it("gives the whole command for a long link", async () => {
    const type = { ...linkedType, id: "common.entry" };
    const { held, id } = await mapped(type, false, long);
    expect(await run(held)).toEqual([]);
    expect(taken(id)).toContain(
      `run \`marfa items lookup --type common.entry '--link=${long}'\``,
    );
  });

  it.each([
    ["too long to show, rather than a cut one", long.padEnd(400, "Zm9v"), ""],
    ["that holds a person's address", "ada@example.com/e1", " …/e1"],
  ])("gives no command for a link %s", async (_, link, shown) => {
    const type = { ...linkedType, id: "common.entry" };
    const { held, id } = await mapped(type, false, link);
    expect(await run(held)).toEqual([]);
    expect(taken(id)).not.toContain(link);
    expect(taken(id)).not.toContain("marfa items lookup");
    expect(taken(id)).toMatch(
      new RegExp(
        `delete that item permanently\\. To find that item, look it up by the link that ${id} held before${shown}$`,
      ),
    );
  });

  it.each([false, true])(
    "gives the item its link back where Marfa lets both hold it (synced: %s)",
    async (synced) => {
      const { held, id, other } = await mapped(plain, synced);
      expect(await run(held)).toEqual([`updated ${id} as v1`]);
      expect(linkOf(id)).toBe("v1");
      harness.server.edit(other, { note: "edited" });
      expect(await run(held)).toEqual([]);
      expect(taken(id)).toBe("");
    },
  );
});
