import { createClient } from "@withmarfa/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { outboundToken, type OutboundRecord } from "../src/outbound.js";
import { TypeMap } from "../src/mapping.js";
import { Marfa } from "../src/marfa.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";
import type { Row } from "./scripted-server.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...linkedType });
  harness.server.installType({
    id: target,
    label: "Ticket",
    fields: { title: { type: "string" }, note: { type: "string" } },
  });
  mapTo(target);
});
afterEach(async () => {
  await harness.close();
});

const target = "common.ticket";

function mapTo(type: string, ownerItems = false): void {
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: type,
    tier: "feed",
    ...(ownerItems && { owner_items: true }),
  };
}

function rewriteTo(to: string): void {
  harness.server.saveMapping();
  mapTo(to);
  harness.server.mapping.rewrites = [
    {
      number: harness.server.mapping.version,
      version: harness.server.mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T10:00:00.000Z",
    },
  ];
}

const plan: Entry = {
  source_id: "a:1",
  properties: { title: "Plan", note: "First", vendor_id: "v1" },
};

// A vendor that takes each change, and links what it is asked to create.
function service(entries: Entry[] = [plan]): Vendor {
  const held = vendor(entries);
  held.direction = "both";
  held.conflictedCopy = { create: false };
  held.vendorIdFor = (change) =>
    change.kind === "created" ? `made-${change.item.id}` : undefined;
  held.answer = (change) => {
    const link = change.item.properties["vendor_id"];
    const at = held.entries.findIndex(
      (entry) => entry.properties["vendor_id"] === link,
    );
    const entry = held.entries[at];
    if (entry === undefined) return undefined;
    if (change.kind === "trashed" || change.kind === "purged") {
      held.entries.splice(at, 1);
      return undefined;
    }
    held.entries[at] = {
      ...entry,
      properties: {
        ...change.item.properties,
        vendor_id: link,
      },
      changed_at: change.item.updated_at,
    };
    return held.entries[at];
  };
  return held;
}

async function run(held: Vendor): Promise<Change[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return [...held.changes];
}

function vendorSays(held: Vendor, properties: Record<string, string>): void {
  const [entry] = held.entries;
  if (entry === undefined) throw new Error("the vendor holds nothing");
  held.entries[0] = {
    ...entry,
    properties: { ...entry.properties, ...properties },
    changed_at: new Date(
      Date.parse(harness.server.row("a:1").updated_at) + 60_000,
    ).toISOString(),
  };
}

function copies(): Row[] {
  const { id } = harness.server.row("a:1");
  return harness.server.rows.filter((row) => row.id !== id);
}

function onlyCopy(): Row {
  const [copy, ...more] = copies();
  if (copy === undefined) throw new Error("no copy was kept");
  expect(more).toEqual([]);
  return copy;
}

function marfaCopies(losing: Record<string, unknown> = { note: "Lost" }): Row {
  const copy = harness.server.conflictedCopy(
    harness.server.row("a:1").id,
    losing,
  );
  expect(copy.properties["vendor_id"]).toBe("v1");
  return copy;
}

function dropFromLog(row: Row): void {
  for (const event of [...harness.server.log])
    if ("item" in event && event.item.id === row.id)
      harness.server.log.splice(harness.server.log.indexOf(event), 1);
}

// The original goes both ways, and the copy's text stands.
async function syncs(held: Vendor, copy?: Row, note?: string): Promise<void> {
  const row = harness.server.row("a:1");
  const mine = `Mine ${String(held.runs)}`;
  harness.server.edit(row.id, { title: mine });
  expect((await run(held)).map(({ kind, item }) => [kind, item.id])).toEqual([
    ["updated", row.id],
  ]);
  expect(held.entries[0]?.properties["title"]).toBe(mine);
  const theirs = `Theirs ${String(held.runs)}`;
  vendorSays(held, { title: theirs });
  expect(await run(held)).toEqual([]);
  expect(harness.server.row("a:1").properties["title"]).toBe(theirs);
  if (copy !== undefined)
    expect(harness.server.byId(copy.id).properties["note"]).toBe(note);
}

const makers: [string, (held: Vendor) => Promise<string>][] = [
  [
    "a declined edit's",
    async (held) => {
      const row = harness.server.row("a:1");
      harness.server.edit(row.id, { note: "Lost" });
      held.declined = new Set([row.id]);
      held.keepCopy = true;
      await run(held);
      expect(onlyCopy().properties).toEqual({ title: "Plan", note: "Lost" });
      for (let at = 0; at < 3; at += 1) await run(held);
      held.declined = undefined;
      return onlyCopy().id;
    },
  ],
  [
    "one the vendor's later change made",
    async (held) => {
      harness.server.edit(harness.server.row("a:1").id, { note: "Lost" });
      vendorSays(held, { note: "Later" });
      await run(held);
      expect(harness.server.row("a:1").properties["note"]).toBe("Later");
      return onlyCopy().id;
    },
  ],
  [
    "one Marfa made of two colliding edits",
    (held) => {
      expect(held.changes).toEqual([]);
      return Promise.resolve(marfaCopies().id);
    },
  ],
];

describe.each(makers)("%s copy of a mapped row", (_, make) => {
  it("sends nothing through an edit, the bin, a restore and a purge", async () => {
    const held = service();
    await run(held);
    const copy = harness.server.byId(await make(held));
    expect(await run(held)).toEqual([]);
    expect(harness.problems()).toHaveProperty(`conflicted-copy:${copy.id}`);
    await syncs(held, copy, "Lost");

    harness.server.edit(copy.id, { note: "Edited" });
    expect(await run(held)).toEqual([]);
    await syncs(held, copy, "Edited");

    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held, copy, "Edited");
    harness.server.restore(copy.id);
    expect(await run(held)).toEqual([]);

    harness.server.trash(copy.id);
    harness.server.purgeById(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held);
    expect(copies()).toEqual([]);

    // The witness: the original's own trash and purge are sent.
    harness.server.trash(harness.server.row("a:1").id);
    expect((await run(held)).map(({ kind }) => kind)).toEqual(["trashed"]);
    expect(held.entries).toEqual([]);
  });

  it("sends nothing where its tag was removed and it was purged between two runs", async () => {
    const held = service();
    await run(held);
    const id = await make(held);
    await run(held);
    harness.server.setTags(id, []);
    await run(held);
    harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await run(held)).toEqual([]);
    await syncs(held);

    await run(held);
    const row = harness.server.row("a:1");
    // Past the vendor's last change, which would bring the item back.
    harness.server.advance(3_600_000);
    harness.server.trash(row.id);
    harness.server.purgeById(row.id);
    expect((await run(held)).map(({ kind }) => kind)).toEqual(["purged"]);
  });
});

it("sends nothing for a copy put in the bin and purged before any run saw it", async () => {
  const held = service();
  await run(held);
  const copy = marfaCopies();
  harness.server.trash(copy.id);
  harness.server.purgeById(copy.id);
  expect(await run(held)).toEqual([]);
  await syncs(held);
});

it("starts no run for a copy made and purged between two looks", async () => {
  const held = service();
  const exit = harness.twoWayRunning(held, ["--every", "15m"]);
  const look = async (): Promise<void> => {
    await harness.clock.sleeping(10_000);
    await harness.clock.wake(10_000);
    await harness.clock.sleeping(10_000);
  };
  await look();
  const copy = marfaCopies();
  harness.server.trash(copy.id);
  harness.server.purgeById(copy.id);
  await look();
  expect(held.runs).toBe(1);
  harness.stop();
  expect(await exit).toBe(0);
});

it("sends nothing for the purge of a copy where the log no longer shows it was made", async () => {
  const held = service();
  await run(held);
  const copy = marfaCopies();
  harness.server.setTags(copy.id, []);
  // No run saw the copy, and what is left of the log shows no tag.
  dropFromLog(copy);
  harness.server.trash(copy.id);
  harness.server.purgeById(copy.id);
  expect(await run(held)).toEqual([]);
  expect(harness.problems()[`purge-of-copy:${copy.id}`]).toContain(
    `${harness.server.row("a:1").id} is the vendor's item under the link v1`,
  );
  await syncs(held);
});

it("carries the purge of an item whose untagged copy no run saw", async () => {
  const held = service();
  await run(held);
  const row = harness.server.row("a:1");
  const copy = marfaCopies();
  harness.server.setTags(copy.id, []);
  dropFromLog(copy);
  harness.server.trash(row.id);
  harness.server.purgeById(row.id);
  expect((await run(held)).map(({ kind, item }) => [kind, item.id])).toEqual([
    ["purged", row.id],
  ]);
  expect(harness.agreement(copy.id)?.["copy"]).toBe(true);
});

describe("a copy an earlier run took for the vendor's item", () => {
  async function taken(): Promise<{ held: Vendor; copy: Row }> {
    const held = service();
    await run(held);
    const copy = marfaCopies();
    const agreed = harness.server.agreements.get(harness.server.row("a:1").id);
    if (agreed === undefined) throw new Error("nothing was agreed");
    harness.server.agreements.set(copy.id, structuredClone(agreed));
    return { held, copy };
  }

  it("becomes a copy for good, whatever becomes of its tag", async () => {
    const { held, copy } = await taken();
    harness.server.edit(copy.id, { note: "Edited" });
    expect(await run(held)).toEqual([]);
    const agreement = harness.agreement(copy.id);
    expect(agreement).toMatchObject({ copy: true, vendor: {}, marfa: {} });
    expect(agreement).not.toHaveProperty("link");

    harness.server.setTags(copy.id, []);
    await syncs(held, copy, "Edited");
    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held, copy, "Edited");
  });

  it("sends nothing where it goes to the bin before the first run", async () => {
    const { held, copy } = await taken();
    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
    harness.server.purgeById(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held);
  });

  it("sends nothing where its tag was removed as well", async () => {
    const { held, copy } = await taken();
    harness.server.setTags(copy.id, []);
    dropFromLog(copy);
    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held);
  });

  it("drops a change of it that waits to be sent again", async () => {
    const { held, copy } = await taken();
    const row = harness.server.row("a:1");
    held.journaled = true;
    held.unreachable = new Set([row.id]);
    harness.server.trash(row.id);
    expect((await run(held)).map(({ kind }) => kind)).toEqual(["trashed"]);
    harness.server.restore(row.id);
    harness.server.agreements.set(copy.id, {
      ...structuredClone(harness.server.agreements.get(row.id)),
    } as never);
    // As the run that took the copy for the item left it.
    const [record] = harness.kept()["outbound"] as OutboundRecord[];
    if (record === undefined) throw new Error("nothing was journaled");
    const { operation, request, baseline, agreement } = record;
    const change = {
      ...record.change,
      item: { ...record.change.item, id: copy.id },
    };
    record.change = change;
    record.token = outboundToken({
      operation,
      change,
      request,
      baseline,
      ...(agreement !== undefined && { agreement }),
    });
    harness.server.trash(copy.id);
    held.unreachable = undefined;
    const sent = await run(held);
    expect(sent.filter(({ item }) => item.id === copy.id)).toEqual([]);
    expect(sent.map(({ kind }) => kind)).not.toContain("trashed");
    expect(held.entries).toHaveLength(1);
  });
});

describe("a copy whose tag was removed before the first run", () => {
  it("is known by its creation in the log, and stays a copy", async () => {
    const held = service();
    await run(held);
    const copy = marfaCopies();
    harness.server.setTags(copy.id, []);
    expect(await run(held)).toEqual([]);
    expect(harness.agreement(copy.id)).toMatchObject({ copy: true });
    await syncs(held, copy, "Lost");
    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held, copy, "Lost");
  });

  it("is known by the original's agreement where the log is lost", async () => {
    const held = service();
    await run(held);
    const copy = marfaCopies();
    harness.server.setTags(copy.id, []);
    harness.server.tooOld = true;
    expect(await run(held)).toEqual([]);
    harness.server.tooOld = false;
    expect(harness.agreement(copy.id)).toMatchObject({ copy: true });
    await syncs(held, copy, "Lost");
    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
  });
});

it("creates an untagged copy as an item of its own where its kind creates copies", async () => {
  const held = service();
  held.conflictedCopy = undefined;
  await run(held);
  const copy = marfaCopies();
  expect(await run(held)).toEqual([]);
  harness.server.setTags(copy.id, []);
  const sent = await run(held);
  expect(sent.map(({ kind, item }) => [kind, item.id])).toEqual([
    ["created", copy.id],
  ]);
  expect(sent[0]?.item.properties["vendor_id"]).toBeUndefined();
  const link = `made-${copy.id}`;
  expect(harness.server.byId(copy.id).properties["vendor_id"]).toBe(link);
  expect(harness.agreement(copy.id)).toMatchObject({ link });
  expect(harness.agreement(copy.id)).not.toHaveProperty("copy");

  harness.server.edit(copy.id, { note: "Its own" });
  const [change] = await run(held);
  expect(change).toMatchObject({
    kind: "updated",
    item: { id: copy.id, properties: { vendor_id: link } },
  });
  await syncs(held, copy, "Its own");

  harness.server.trash(copy.id);
  expect(kinds(await run(held))).toEqual([["trashed", copy.id]]);
  harness.server.purgeById(copy.id);
  expect(kinds(await run(held))).toEqual([["purged", copy.id]]);
});

it("creates an untagged copy once where the log that made it is read again", async () => {
  const held = service();
  held.conflictedCopy = undefined;
  await run(held);
  const copy = marfaCopies();
  harness.server.setTags(copy.id, []);
  const cursor = harness.kept()["cursor"];
  expect((await run(held)).map(({ kind }) => kind)).toEqual(["created"]);
  // As a run that ended before it saved the cursor leaves it.
  harness.kept()["cursor"] = cursor;
  expect(await run(held)).toEqual([]);
  expect(harness.agreement(copy.id)).toMatchObject({
    link: `made-${copy.id}`,
  });
});

it("keeps a copy of an owner's item apart from it", async () => {
  mapTo(target, true);
  const held = service([]);
  await run(held);
  const mine = harness.server.insert(
    undefined,
    { title: "Mine", note: "First" },
    target,
    "app",
  );
  expect((await run(held)).map(({ kind }) => kind)).toEqual(["created"]);
  const copy = harness.server.conflictedCopy(mine.id, { note: "Lost" });
  expect(copy.properties["vendor_id"]).toBe(`made-${mine.id}`);
  expect(await run(held)).toEqual([]);
  harness.server.edit(mine.id, { note: "Second" });
  expect((await run(held)).map(({ item }) => item.id)).toEqual([mine.id]);
  harness.server.trash(copy.id);
  harness.server.purgeById(copy.id);
  expect(await run(held)).toEqual([]);
  harness.server.trash(mine.id);
  expect((await run(held)).map(({ item }) => item.id)).toEqual([mine.id]);
});

it("writes the vendor's change to the original alone where the kind only brings in", async () => {
  const held = service();
  held.direction = "in";
  await run(held);
  const copy = marfaCopies();
  held.askHeld = true;
  vendorSays(held, { note: "Later" });
  await run(held);
  expect(harness.server.row("a:1").properties["note"]).toBe("Later");
  expect(harness.server.byId(copy.id).properties["note"]).toBe("Lost");
  expect(held.heldAnswers).toEqual([["v1"]]);
});

describe("a rewrite of the kind while a copy stands", () => {
  it("moves both onto the target, and the copy sends nothing there", async () => {
    mapTo(linkedType.id);
    const held = service();
    await run(held);
    const copy = harness.server.conflictedCopy(harness.server.row("a:1").id, {
      note: "Lost",
    });
    await run(held);
    rewriteTo(target);
    expect(await run(held)).toEqual([]);
    for (const row of harness.server.rows) expect(row.type).toBe(target);
    await syncs(held, copy, "Lost");
    harness.server.trash(copy.id);
    harness.server.purgeById(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held);
  });

  it("moves the original back and leaves a copy made on the target there", async () => {
    mapTo(linkedType.id);
    const held = service();
    await run(held);
    rewriteTo(target);
    await run(held);
    const copy = marfaCopies();
    await run(held);
    rewriteTo(linkedType.id);
    expect(await run(held)).toEqual([]);
    expect(harness.problems()["rewrite:4"]).toMatch(
      new RegExp(`${copy.id} is left on ${target}, .*conflicted copy.*bin`),
    );
    expect(harness.server.row("a:1").type).toBe(linkedType.id);
    await syncs(held, copy, "Lost");
    harness.server.trash(copy.id);
    harness.server.purgeById(copy.id);
    expect(await run(held)).toEqual([]);
    await syncs(held);
  });
});

it("asks Marfa for no more in a quiet run however many mapped rows it holds", async () => {
  const quiet = async (rows: number): Promise<number> => {
    const held = service(
      Array.from({ length: rows }, (_, at) => ({
        source_id: `q:${String(at)}`,
        properties: { title: "One", vendor_id: `q${String(at)}` },
      })),
    );
    await run(held);
    held.twoWayRead = () => Promise.resolve();
    await run(held);
    const before = harness.server.requests.length;
    await run(held);
    return harness.server.requests.length - before;
  };
  const few = await quiet(1);
  expect(await quiet(401)).toBe(few);
});

// A row a person made in Marfa, which the vendor took under a link of its own.
async function madeInMarfa(held: Vendor): Promise<Row> {
  mapTo(target, true);
  const mine = harness.server.insert(undefined, { title: "Mine" }, target);
  expect((await run(held)).map(({ kind }) => kind)).toEqual(["created"]);
  const link = `made-${mine.id}`;
  held.entries.push({
    source_id: `made:${mine.id}`,
    properties: { title: "Mine", vendor_id: link },
  });
  await run(held);
  return harness.server.byId(mine.id);
}

const kinds = (changes: Change[]): [string, string][] =>
  changes.map(({ kind, item }) => [kind, item.id]);

describe("a conflicted-copy tag a person put on a real item", () => {
  const items: [string, (held: Vendor) => Promise<Row>][] = [
    ["the vendor's item", () => Promise.resolve(harness.server.row("a:1"))],
    ["an item made in Marfa", madeInMarfa],
  ];

  it.each(items)("costs nothing on %s", async (_, make) => {
    const held = service();
    await run(held);
    const row = await make(held);
    const before = harness.server.rows.length;
    const had = held.entries.length;
    harness.server.setTags(row.id, ["conflicted-copy"]);
    expect(await run(held)).toEqual([]);
    harness.server.edit(row.id, { note: "Edited" });
    expect(kinds(await run(held))).toEqual([["updated", row.id]]);
    expect(harness.server.rows).toHaveLength(before);
    harness.server.trash(row.id);
    expect(kinds(await run(held))).toEqual([["trashed", row.id]]);
    expect(held.entries).toHaveLength(had - 1);
    harness.server.purgeById(row.id);
    expect(kinds(await run(held))).toEqual([["purged", row.id]]);
    expect(harness.server.rows).toHaveLength(before - 1);
  });

  it("keeps the vendor's item the item beside a copy whose tag was removed", async () => {
    const held = service();
    await run(held);
    const row = harness.server.row("a:1");
    const copy = marfaCopies();
    harness.server.setTags(copy.id, []);
    harness.server.setTags(row.id, ["conflicted-copy"]);
    harness.server.tooOld = true;
    await run(held);
    harness.server.tooOld = false;
    expect(harness.agreement(copy.id)).toMatchObject({ copy: true });
    await syncs(held, copy, "Lost");
  });

  it("keeps an item made in Marfa the item beside a copy whose tag was removed", async () => {
    const held = service();
    await run(held);
    const row = await madeInMarfa(held);
    const copy = harness.server.conflictedCopy(row.id, { note: "Lost" });
    harness.server.setTags(copy.id, []);
    harness.server.setTags(row.id, ["conflicted-copy"]);
    harness.server.edit(row.id, { note: "Edited" });
    expect(kinds(await run(held))).toEqual([["updated", row.id]]);
    harness.server.trash(copy.id);
    expect(await run(held)).toEqual([]);
    harness.server.edit(row.id, { note: "Again" });
    expect(kinds(await run(held))).toEqual([["updated", row.id]]);
  });
});

it.each(["active", "trashed"] as const)(
  "puts back the link of an %s item a person gave another's",
  async (state) => {
    const held = service();
    await run(held);
    const mine = await madeInMarfa(held);
    const link = `made-${mine.id}`;
    harness.server.edit(mine.id, { vendor_id: "v1" });
    if (state === "trashed") harness.server.trash(mine.id);
    const sent = await run(held);
    expect(harness.agreement(mine.id)).toMatchObject({ link });
    expect(harness.agreement(mine.id)).not.toHaveProperty("copy");
    expect(sent.map(({ item }) => item.properties["vendor_id"])).toEqual(
      state === "trashed" ? [link] : [],
    );
    if (state === "trashed") return;
    expect(harness.server.byId(mine.id).properties["vendor_id"]).toBe(link);
    expect(harness.server.rows).toHaveLength(2);
  },
);

describe("a purge that waits, whose item came back in a run that stopped after it read", () => {
  async function remade(): Promise<{ held: Vendor; row: Row; again: Row }> {
    const held = service();
    await run(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    harness.server.purgeById(row.id);
    held.entries[0] = {
      ...plan,
      properties: { ...plan.properties, title: "Edited there" },
      changed_at: new Date(
        Date.parse(row.updated_at) + 3_600_000,
      ).toISOString(),
    };
    held.failAfter = new Error("stopped");
    expect(await harness.twoWay(held)).toBe(1);
    held.failAfter = undefined;
    return { held, row, again: harness.server.row("a:1") };
  }

  it.each(["held", "missing"])(
    "is let go for the row made again, which is no copy, its agreement %s",
    async (agreement) => {
      const { held, row, again } = await remade();
      expect(again.id).not.toBe(row.id);
      if (agreement === "missing") {
        harness.server.agreements.delete(again.id);
        again.source_id = undefined;
      }
      expect(await run(held)).toEqual([]);
      expect(held.entries).toHaveLength(1);
      expect(harness.problems()[`purge-came-back:${row.id}`]).toContain(
        again.id,
      );
      expect(harness.agreement(again.id)?.["copy"]).toBeUndefined();
    },
  );
});

it("carries the purge of a row whose item is as it was, linked otherwise since", async () => {
  const held = service();
  await run(held);
  const row = harness.server.row("a:1");
  harness.server.trash(row.id);
  harness.server.purgeById(row.id);
  held.entries[0] = {
    ...plan,
    properties: { ...plan.properties, vendor_id: "v9" },
    changed_at: "2027-01-01T00:00:00.000Z",
  };
  expect(kinds(await run(held))).toEqual([["purged", row.id]]);
  expect(harness.server.rows).toEqual([]);
});

it("shows no link of a copy, and gives it none, where another field holds the link too", async () => {
  harness.server.installType({
    id: target,
    label: "Ticket",
    fields: {
      title: { type: "string" },
      note: { type: "string" },
      external_ref: { type: "string" },
    },
  });
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    fields: {
      title: { from: "title" },
      note: { from: "note" },
      external_ref: { from: "vendor_id" },
    },
  };
  const held = service();
  await run(held);
  const row = harness.server.row("a:1");
  expect(row.properties["external_ref"]).toBe("v1");
  const copy = marfaCopies();
  expect(await run(held)).toEqual([]);
  harness.server.edit(copy.id, { note: "Edited" });
  expect(await run(held)).toEqual([]);
  await syncs(held, copy, "Edited");
  harness.server.trash(copy.id);
  expect(await run(held)).toEqual([]);

  harness.server.edit(row.id, { note: "Mine" });
  held.declined = new Set([row.id]);
  held.keepCopy = true;
  await run(held);
  const kept = copies().find((one) => one.id !== copy.id);
  expect(kept?.properties["note"]).toBe("Mine");
  expect(Object.keys(kept?.properties ?? {}).sort()).toEqual(["note", "title"]);
});

describe("the purge of a known copy whose item no longer stands in Marfa", () => {
  const leave: [string, (held: Vendor, id: string) => Promise<void>][] = [
    [
      "was moved to another type",
      async (held, id) => {
        harness.server.installType({ id: "common.other", label: "Other" });
        harness.server.retype(id, "common.other");
        held.twoWayRead = () => Promise.resolve();
        await run(held);
      },
    ],
    [
      "was purged, which the vendor declined",
      async (held, id) => {
        held.declined = new Set([id]);
        harness.server.trash(id);
        harness.server.purgeById(id);
        held.twoWayRead = () => Promise.resolve();
        await run(held);
      },
    ],
  ];

  it.each(leave)("is not sent where the item %s", async (_, act) => {
    for (const [tagged, between] of [
      [false, true],
      [true, true],
      [true, false],
    ]) {
      await harness.close();
      harness = await Harness.create();
      harness.server.types.set(linkedType.id, { ...linkedType });
      harness.server.installType({
        id: target,
        label: "Ticket",
        fields: { title: { type: "string" }, note: { type: "string" } },
      });
      mapTo(target);
      const held = service();
      await run(held);
      const copy = marfaCopies();
      await run(held);
      if (tagged === false) harness.server.setTags(copy.id, []);
      await run(held);
      await act(held, harness.server.row("a:1").id);
      harness.server.trash(copy.id);
      if (between === true) expect(await run(held)).toEqual([]);
      harness.server.purgeById(copy.id);
      expect(await run(held)).toEqual([]);
      expect(held.entries).toHaveLength(1);
      const problem = harness.problems()[`purge-unvouched:${copy.id}`];
      if (tagged === false) expect(problem).toContain(copy.id);
      else expect(problem).toBeUndefined();
    }
  });
});

it.each([
  ["still tagged", true, false],
  ["whose tag was removed", false, false],
  ["known from when they were sent before", true, true],
])(
  "sends no copy from before its kind's changes were sent, %s",
  async (_, tagged, known) => {
    const held = service();
    held.conflictedCopy = undefined;
    if (!known) held.carries = [];
    await run(held);
    const copy = marfaCopies();
    if (!tagged) harness.server.setTags(copy.id, []);
    await run(held);
    held.carries = [];
    await run(held);
    if (known) harness.server.setTags(copy.id, []);
    held.carries = undefined;
    held.carriesFrom = "second";
    expect(await run(held)).toEqual([]);
    harness.server.setTags(copy.id, []);
    expect(await run(held)).toEqual([]);
    expect(await run(held)).toEqual([]);

    // The witness: a change made since is sent, as a create.
    harness.server.edit(copy.id, { note: "Since" });
    expect(kinds(await run(held))).toEqual([["created", copy.id]]);
  },
);

it("names the purge of a copy created as its own item where the log is read again", async () => {
  const held = service();
  held.conflictedCopy = undefined;
  await run(held);
  const copy = marfaCopies();
  harness.server.setTags(copy.id, []);
  const cursor = harness.kept()["cursor"];
  expect((await run(held)).map(({ kind }) => kind)).toEqual(["created"]);
  // As a run that ended before it saved the cursor leaves it.
  harness.kept()["cursor"] = cursor;
  harness.server.trash(copy.id);
  harness.server.purgeById(copy.id);
  expect(await run(held)).toEqual([]);
  expect(harness.problems()).toHaveProperty(`purge-unvouched:${copy.id}`);
});

it("lists as many rows as it is bound to, and counts no copy among them", async () => {
  const [one, copy, two] = ["v1", "v1", "v2"].map((link) =>
    harness.server.insert(undefined, { title: link, vendor_id: link }, target),
  );
  const map = new TypeMap([
    {
      name: "entry",
      own: linkedType.id,
      target,
      off: undefined,
      omitted: [],
      omittedTables: [],
      heldLink: "vendor_id",
      unfit: new Set(),
    },
  ]);
  map.sift = (rows) => {
    if (rows.some(({ id }) => id === copy?.id))
      map.copies.set(copy?.id ?? "", undefined);
    return Promise.resolve();
  };
  const marfa = new Marfa(() =>
    createClient({
      baseUrl: harness.server.url,
      credential: harness.server.key,
    }),
  ).withTypes(map);
  const listed = await marfa.ownRows(linkedType.id, "active", false, {
    most: 2,
    counts: (row) => row.properties["vendor_id"] !== undefined,
  });
  expect(listed.map(({ id }) => id)).toEqual([one?.id, copy?.id, two?.id]);
});
