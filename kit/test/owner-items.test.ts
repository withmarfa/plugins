import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineConnector, type Change, type Entry } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { start } from "./installed.js";
import {
  Harness,
  linkedType,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(linkedType.id, { ...linkedType });
  harness.server.installType({
    id: "common.ticket",
    label: "Ticket",
    fields: {
      title: { type: "string" },
      note: { type: "string" },
      label: { type: "string" },
    },
  });
  harness.server.installType({
    id: "common.ticket.task",
    label: "Task",
    parent: "common.ticket",
    fields: {},
  });
});
afterEach(async () => {
  await harness.close();
});

const target = "common.ticket.task";
// A source no connector holds: an app, a key or an import wrote the item.
const owner = "app";

function mapTo(ownerItems: boolean | undefined, version = 1): void {
  harness.server.mapping.version = version;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    ...(ownerItems !== undefined && { owner_items: ownerItems }),
  };
}

const theirs: Entry = {
  source_id: "a:1",
  properties: { title: "Theirs", vendor_id: "v1" },
};

interface Service extends Vendor {
  // The Marfa item each create at the service was made from, in order.
  made: string[];
}

// Before every time the scripted server stamps, so a test sets a later change.
let stamp = Date.parse("2026-09-24T00:00:00.000Z");
function at(): string {
  stamp += 1000;
  return new Date(stamp).toISOString();
}

// A service that keeps what the kit sends it. One that `closes` keeps an item
// it is told to delete, as an issue tracker closes an issue.
function service(entries: Entry[] = [theirs], closes = false): Service {
  const held: Service = { ...vendor(entries), made: [] };
  held.direction = "both";
  const holding = (change: Change): Entry | undefined =>
    held.entries.find(
      (entry) =>
        entry.properties["vendor_id"] === change.item.properties["vendor_id"],
    );
  held.vendorIdFor = (change) => {
    if (change.kind !== "created") return undefined;
    held.made.push(change.item.id);
    const id = `s${String(held.made.length)}`;
    held.entries.push({
      source_id: `a:${id}`,
      properties: { title: change.item.properties["title"], vendor_id: id },
      changed_at: at(),
    });
    return id;
  };
  held.answer = (change) => {
    if (change.kind === "created") return undefined;
    const entry = holding(change);
    if (entry === undefined) return undefined;
    if (change.kind === "purged" || change.kind === "trashed") {
      if (!closes) held.entries = held.entries.filter((one) => one !== entry);
      return closes ? { ...entry, changed_at: at() } : undefined;
    }
    const changed = Object.fromEntries(
      [...change.changed].map((field) => [
        field,
        change.item.properties[field],
      ]),
    );
    return structuredClone(changeAt(held, entry, changed, at()));
  };
  return held;
}

function changeAt(
  held: Vendor,
  entry: Entry,
  properties: Record<string, unknown>,
  changed_at: string,
): Entry {
  const next = {
    ...entry,
    properties: { ...entry.properties, ...properties },
    changed_at,
  };
  held.entries = held.entries.map((one) => (one === entry ? next : one));
  return next;
}

function serviceItem(held: Vendor, id: string): Entry | undefined {
  return held.entries.find((entry) => entry.properties["vendor_id"] === id);
}

function changesTo(held: Vendor, id: string): string[] {
  return held.changes
    .filter((change) => change.item.id === id)
    .map((change) => change.kind);
}

function connectorRows(): string[] {
  return harness.server.rows
    .filter((row) => row.source === "test")
    .map((row) => String(row.properties["vendor_id"]));
}

async function runs(held: Vendor, count = 2): Promise<void> {
  for (let run = 0; run < count; run += 1)
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
}

describe("the owner's items of a kind's target", () => {
  it("are left alone while the mapping does not name owner_items, as an older mapping does not", async () => {
    mapTo(undefined);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    expect(held.made).toEqual([]);
    expect(harness.server.byId(mine.id).version).toBe(mine.version);

    // Marfa answers them to a run that read the mapping before the owner
    // turned the choice on.
    harness.server.ownerItemsAnswered = true;
    const edited = harness.server.edit(mine.id, { title: "Mine, edited" });
    await runs(held);
    expect(held.made).toEqual([]);
    expect(held.changes).toEqual([]);
    expect(harness.agreement(mine.id)).toBeUndefined();
    expect(harness.server.byId(mine.id)).toMatchObject({
      source: owner,
      version: edited.version,
      properties: { title: "Mine, edited" },
    });
    expect(connectorRows()).toEqual(["v1"]);
  });

  it("reach the service once the choice is on, those already there and those made later, keeping the owner's source", async () => {
    mapTo(false);
    const held = service();
    await runs(held);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    await runs(held);
    expect(held.made).toEqual([]);

    mapTo(true, 2);
    await runs(held);
    expect(held.made).toEqual([mine.id]);
    expect(harness.server.byId(mine.id)).toMatchObject({
      source: owner,
      type: target,
      properties: { title: "Mine", vendor_id: "s1" },
    });
    expect(serviceItem(held, "s1")?.properties["title"]).toBe("Mine");

    const later = harness.server.insert(
      undefined,
      { title: "Later" },
      target,
      owner,
    );
    await runs(held);
    expect(held.made).toEqual([mine.id, later.id]);
    expect(harness.server.byId(later.id).source).toBe(owner);
    // The service's copies are found as the owner's items, never made again
    // as the connector's own.
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.rows).toHaveLength(3);
  });

  it("stop being touched once the choice is turned off, with nothing deleted on either side, and sync again once it is back on", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    expect(held.made).toEqual([mine.id]);
    held.changes.length = 0;

    mapTo(false, 2);
    harness.server.edit(mine.id, { title: "Mine, edited while off" });
    const copy = serviceItem(held, "s1");
    if (copy === undefined) throw new Error("the service lost the copy");
    changeAt(held, copy, { title: "Theirs, edited while off" }, at());
    await runs(held, 3);
    expect(changesTo(held, mine.id)).toEqual([]);
    expect(harness.server.byId(mine.id)).toMatchObject({
      source: owner,
      state: "active",
      properties: { title: "Mine, edited while off", vendor_id: "s1" },
    });
    expect(serviceItem(held, "s1")?.properties["title"]).toBe(
      "Theirs, edited while off",
    );
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.rows).toHaveLength(2);

    mapTo(true, 3);
    await runs(held);
    expect(held.made).toEqual([mine.id]);
    expect(connectorRows()).toEqual(["v1"]);
    const both = harness.server.byId(mine.id).properties["title"];
    expect(serviceItem(held, "s1")?.properties["title"]).toBe(both);
  });

  it("meet a change on both sides as any row does: the later one wins", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    const copy = (): Entry => {
      const found = serviceItem(held, "s1");
      if (found === undefined) throw new Error("the service lost the copy");
      return found;
    };

    const edited = harness.server.edit(mine.id, { title: "Mine, by a person" });
    changeAt(
      held,
      copy(),
      { title: "Mine, by the service" },
      new Date(Date.parse(edited.updated_at) + 60_000).toISOString(),
    );
    held.changes.length = 0;
    await runs(held, 1);
    expect(harness.server.byId(mine.id)).toMatchObject({
      source: owner,
      properties: { title: "Mine, by the service" },
    });
    expect(held.changes).toEqual([]);
    expect(harness.lastRun().summary).toMatch(/conflicts 1/);

    const again = harness.server.edit(mine.id, { title: "Mine, once more" });
    changeAt(
      held,
      copy(),
      { title: "Mine, by the service again" },
      new Date(Date.parse(again.updated_at) - 60_000).toISOString(),
    );
    await runs(held, 1);
    expect(harness.server.byId(mine.id).properties["title"]).toBe(
      "Mine, once more",
    );
    expect(changesTo(held, mine.id)).toEqual(["updated"]);
    expect(copy().properties["title"]).toBe("Mine, once more");
  });

  it("carry a purge in Marfa to the service, and the service's copy never comes back as the connector's own row", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    harness.server.trash(mine.id);
    harness.server.purgeById(mine.id);
    await runs(held, 3);
    expect(changesTo(held, mine.id)).toEqual(["created", "purged"]);
    expect(serviceItem(held, "s1")).toBeUndefined();
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.rows).toHaveLength(1);
  });

  it("stay at the service where the feed window takes them, and its copy never comes back as the connector's own row", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    harness.server.trash(mine.id, null);
    await runs(held);
    harness.server.purgeById(mine.id);
    await runs(held);
    expect(changesTo(held, mine.id)).toEqual(["created"]);
    expect(serviceItem(held, "s1")).toBeDefined();
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.rows).toHaveLength(1);
  });

  it("carry a purge once to a service that keeps what it is told to delete, and make no row of what it keeps", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service([theirs], true);
    await runs(held);
    harness.server.trash(mine.id);
    harness.server.purgeById(mine.id);
    await runs(held, 3);
    expect(changesTo(held, mine.id)).toEqual(["created", "purged"]);
    expect(serviceItem(held, "s1")).toBeDefined();
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.rows).toHaveLength(1);
    expect(Object.keys(harness.problems())).not.toContainEqual(
      expect.stringMatching(/^purge-/),
    );

    // Past the choice turned off too, the service's copy is the owner's.
    mapTo(false, 2);
    await runs(held);
    expect(connectorRows()).toEqual(["v1"]);
  });

  it("keep the link of one purged after the state gave it up, so the service's copy is never the connector's own row", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service([theirs], true);
    await runs(held);
    // As a state with no room left for it keeps it.
    const kept = harness.server.states.get("test");
    expect(kept).toHaveProperty("ownerLinks");
    if (kept !== undefined) delete kept["ownerLinks"];
    harness.server.trash(mine.id);
    harness.server.purgeById(mine.id);
    await runs(held, 3);
    expect(changesTo(held, mine.id)).toEqual(["created", "purged"]);
    expect(serviceItem(held, "s1")).toBeDefined();
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.problems()["owner-items-copies"]).toMatch(/^1 entry/);
  });

  it("carry no purge made while the choice is off, and keep the service's copy the owner's after it is back on", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);

    mapTo(false, 2);
    harness.server.trash(mine.id);
    harness.server.purgeById(mine.id);
    await runs(held);
    mapTo(true, 3);
    await runs(held);
    expect(changesTo(held, mine.id)).toEqual(["created"]);
    expect(serviceItem(held, "s1")).toBeDefined();
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.rows).toHaveLength(1);
    expect(harness.problems()["owner-items-copies"]).toMatch(/^1 entry/);
  });

  it("have a purge named that was made while the choice was off", async () => {
    mapTo(true);
    const { id } = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    mapTo(false, 2);
    harness.server.trash(id);
    harness.server.purgeById(id);
    await runs(held, 1);
    expect(harness.problems()["purges-left"]).toContain("s1");
  });

  it("have a purge of one go without a word where another item holds its link", async () => {
    mapTo(true);
    const { id } = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    harness.server.insert(
      "a:s1",
      { title: "Mine", vendor_id: "s1" },
      target,
      "test",
    );
    harness.server.trash(id);
    harness.server.purgeById(id);
    await runs(held, 1);
    expect(changesTo(held, id)).toEqual(["created"]);
    expect(Object.keys(harness.problems())).not.toContain("purges-left");
  });

  describe("made before the kind was turned off and on", () => {
    const turn = (enabled: boolean, ownerItems: boolean): void => {
      mapTo(ownerItems, harness.server.mapping.version + 1);
      Object.assign(harness.server.mapping.kinds["entry"] ?? {}, { enabled });
    };
    const make = (title: string): string =>
      harness.server.insert(undefined, { title }, target, owner).id;

    it("reach the service once the choice is on", async () => {
      mapTo(false);
      const mine = make("Mine");
      const held = service();
      await runs(held);
      turn(false, false);
      await runs(held);
      turn(true, false);
      await runs(held);
      expect(held.made).toEqual([]);
      turn(true, true);
      await runs(held);
      expect(held.made).toEqual([mine]);
      expect(harness.problems()).toEqual({});
    });

    it("reach the service where the choice is made with the kind's return", async () => {
      mapTo(false);
      const mine = make("Mine");
      const held = service();
      await runs(held);
      turn(false, false);
      await runs(held);
      turn(true, true);
      await runs(held);
      expect(held.made).toEqual([mine]);
    });

    it.each([true, false])(
      "are made once where the create had no answer before (journaled: %s)",
      async (journaled) => {
        mapTo(true);
        const mine = make("Mine");
        const held = service();
        held.journaled = journaled;
        const { vendorIdFor } = held;
        held.vendorIdFor = (change) => {
          if (change.kind !== "created") return undefined;
          vendorIdFor?.(change);
          throw new Unreachable("no answer");
        };
        await runs(held, 1);
        turn(false, true);
        await runs(held);
        turn(true, false);
        await runs(held);
        expect(connectorRows()).toEqual(["v1", "s1"]);
        turn(true, true);
        // Killed once the state says that the owner's items sync.
        let isPassed = false;
        await harness.cutOff(held, () => {
          const was = isPassed;
          isPassed = JSON.stringify(harness.kept()["watched"]).includes(
            "+owner",
          );
          return was;
        });
        expect(isPassed).toBe(true);
        for (let run = 0; run < 2; run += 1) {
          await runs(held, 1);
          expect(harness.problems()).toEqual({
            [`declined:${mine}`]: expect.stringMatching(
              /never said whether it made .* change it in Marfa to make it there$/,
            ) as unknown,
          });
        }
        expect(held.made).toEqual([mine]);
        held.vendorIdFor = vendorIdFor;
        harness.server.edit(mine, { note: "Make it" });
        await runs(held);
        expect(held.made).toEqual([mine, mine]);
        expect(harness.server.byId(mine).properties["vendor_id"]).toBe("s2");
        expect(harness.problems()).toEqual({});
      },
    );

    it("stay where the choice was on all along, and are counted", async () => {
      mapTo(true);
      const held = service();
      await runs(held);
      turn(false, true);
      await runs(held);
      const mine = make("Mine");
      turn(true, true);
      await runs(held, 1);
      expect(held.made).toEqual([]);
      expect(harness.problems()["from-before:test.entry"]).toMatch(/^1 row/);
      harness.server.edit(mine, { title: "Mine again" });
      await runs(held);
      expect(held.made).toEqual([mine]);
    });
  });

  it("are archived, never deleted, when the service deletes its copy", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    held.entries = held.entries.filter(
      (entry) => entry.properties["vendor_id"] !== "s1",
    );
    held.archived = ["s1"];
    await runs(held);
    expect(harness.server.byId(mine.id)).toMatchObject({
      source: owner,
      state: "archived",
      properties: { title: "Mine", vendor_id: "s1" },
    });
    expect(changesTo(held, mine.id)).toEqual(["created"]);
  });

  it("each reach the service once across a run that fails partway and the run after it", async () => {
    mapTo(false);
    const held = service();
    await runs(held, 1);
    const first = harness.server.insert(
      undefined,
      { title: "First" },
      target,
      owner,
    );
    const second = harness.server.insert(
      undefined,
      { title: "Second" },
      target,
      owner,
    );
    mapTo(true, 2);
    held.failAfterLink = {
      id: first.id,
      error: new Error("the service hung up after it answered"),
    };
    held.pushFail = {
      id: second.id,
      error: new Error("the service is down"),
    };
    // Each fault fails the run it meets.
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(await harness.twoWay(held)).not.toBe(0);
    await runs(held);
    expect([...held.made].sort()).toEqual([first.id, second.id].sort());
    expect(held.entries).toHaveLength(3);
    expect(harness.server.byId(first.id).source).toBe(owner);
    expect(harness.server.byId(second.id).source).toBe(owner);
    expect(connectorRows()).toEqual(["v1"]);
  });

  it("keep the owner's values where one already names a service item nothing was agreed for", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine", vendor_id: "v1" },
      target,
      owner,
    );
    const held = service();
    await runs(held);
    expect(held.made).toEqual([]);
    expect(harness.server.byId(mine.id).properties["title"]).toBe("Mine");
    expect(serviceItem(held, "v1")?.properties["title"]).toBe("Mine");
    expect(connectorRows()).toEqual([]);
  });

  it("are left alone where one names a service item a row of the connector holds, and its purge never reaches the service", async () => {
    mapTo(true);
    const held = service();
    await runs(held);
    const theirsRow = harness.server.rows.find((row) => row.source === "test");
    if (theirsRow === undefined) throw new Error("no row of the connector");
    const copy = harness.server.insert(
      undefined,
      { title: "A copy", vendor_id: "v1" },
      target,
      owner,
    );
    await runs(held);
    expect(changesTo(held, copy.id)).toEqual([]);
    expect(serviceItem(held, "v1")?.properties["title"]).toBe("Theirs");
    expect(harness.server.byId(copy.id)).toMatchObject({
      version: copy.version,
      properties: { title: "A copy", vendor_id: "v1" },
    });
    expect(harness.problems()[`owner-item-link-held:${copy.id}`]).toContain(
      theirsRow.id,
    );

    // The connector's row still syncs.
    const copyAt = serviceItem(held, "v1");
    if (copyAt === undefined) throw new Error("the service lost v1");
    changeAt(held, copyAt, { title: "Theirs, edited" }, at());
    await runs(held);
    expect(harness.server.byId(theirsRow.id).properties["title"]).toBe(
      "Theirs, edited",
    );

    harness.server.trash(copy.id);
    harness.server.purgeById(copy.id);
    await runs(held, 3);
    expect(changesTo(held, copy.id)).toEqual([]);
    expect(changesTo(held, theirsRow.id)).toEqual([]);
    expect(serviceItem(held, "v1")).toBeDefined();
    expect(connectorRows()).toEqual(["v1"]);
    expect(harness.server.byId(theirsRow.id).state).toBe("active");
    expect(
      harness.problems()[`owner-item-link-held:${copy.id}`],
    ).toBeUndefined();
  });

  it("keep the service item a purged row of the connector shared with one, and sync with it from then on", async () => {
    mapTo(true);
    const held = service();
    await runs(held);
    const theirsRow = harness.server.rows.find((row) => row.source === "test");
    if (theirsRow === undefined) throw new Error("no row of the connector");
    const copy = harness.server.insert(
      undefined,
      { title: "A copy", vendor_id: "v1" },
      target,
      owner,
    );
    await runs(held);
    expect(harness.problems()[`owner-item-link-held:${copy.id}`]).toContain(
      theirsRow.id,
    );

    harness.server.trash(theirsRow.id);
    harness.server.purgeById(theirsRow.id);
    await runs(held, 3);
    expect(changesTo(held, theirsRow.id)).toEqual([]);
    expect(serviceItem(held, "v1")).toBeDefined();
    expect(harness.server.byId(copy.id)).toMatchObject({
      source: owner,
      state: "active",
      properties: { vendor_id: "v1" },
    });
    expect(connectorRows()).toEqual([]);
    expect(
      harness.problems()[`owner-item-link-held:${copy.id}`],
    ).toBeUndefined();
    // Nothing was agreed for the owner's item, so its values stand.
    expect(serviceItem(held, "v1")?.properties["title"]).toBe("A copy");
    expect(changesTo(held, copy.id)).toEqual(["updated"]);

    // The owner's item now syncs with the service item both ways.
    const at1 = serviceItem(held, "v1");
    if (at1 === undefined) throw new Error("the service lost v1");
    changeAt(held, at1, { title: "Theirs, edited" }, at());
    await runs(held);
    expect(harness.server.byId(copy.id).properties["title"]).toBe(
      "Theirs, edited",
    );
    harness.server.edit(copy.id, { title: "Mine, edited" });
    await runs(held);
    expect(serviceItem(held, "v1")?.properties["title"]).toBe("Mine, edited");
    expect(changesTo(held, copy.id)).toEqual(["updated", "updated"]);
    expect(harness.server.byId(copy.id).state).toBe("active");
  });

  it("keep their own values in the fields the vendor alone says or the mapping fills", async () => {
    mapTo(true);
    const kind = harness.server.mapping.kinds["entry"];
    if (kind === undefined) throw new Error("no kind mapped");
    kind.fields = {
      title: { from: "title" },
      note: { from: "note" },
      label: { fixed: "Imported" },
    };
    const mine = harness.server.insert(
      undefined,
      { title: "Mine", note: "My note", label: "My label" },
      target,
      owner,
    );
    const held = service();
    held.readOnly = ["note"];
    await runs(held);
    expect(held.made).toEqual([mine.id]);
    expect(harness.server.byId(mine.id).properties).toEqual({
      title: "Mine",
      note: "My note",
      label: "My label",
      vendor_id: "s1",
    });

    harness.server.edit(mine.id, { label: "Relabeled", note: "Noted" });
    const copy = serviceItem(held, "s1");
    if (copy === undefined) throw new Error("the service lost the copy");
    changeAt(held, copy, { title: "Retitled", note: "Their note" }, at());
    await runs(held);
    expect(harness.server.byId(mine.id).properties).toEqual({
      title: "Retitled",
      note: "Noted",
      label: "Relabeled",
      vendor_id: "s1",
    });

    // The witness: the connector's own row takes both from the mapping and
    // the vendor.
    const theirsRow = harness.server.rows.find((row) => row.source === "test");
    expect(theirsRow?.properties).toMatchObject({ label: "Imported" });
  });

  it.each([["in"], ["out"], [undefined]] as const)(
    "are left alone by a kind whose direction is %s",
    async (direction) => {
      mapTo(true);
      const mine = harness.server.insert(
        undefined,
        { title: "Mine" },
        target,
        owner,
      );
      const held = service();
      if (direction === undefined) delete held.direction;
      else held.direction = direction;
      await runs(held);
      harness.server.edit(mine.id, { title: "Mine, edited" });
      await runs(held);
      expect(held.made).toEqual([]);
      expect(held.changes).toEqual([]);
      expect(harness.agreement(mine.id)).toBeUndefined();
      expect(harness.server.byId(mine.id).properties).toEqual({
        title: "Mine, edited",
      });
    },
  );

  it("are left alone by a run that carries nothing back, which could not carry the owner's edits", async () => {
    mapTo(true);
    const mine = harness.server.insert(
      undefined,
      { title: "Mine", vendor_id: "v1" },
      target,
      owner,
    );
    const held = service();
    const readOnly = defineConnector({
      ...twoWayConnector(held),
      carries: () => [],
    });
    for (let run = 0; run < 2; run += 1)
      expect(
        await start(readOnly, harness.runtime(["--once"])),
        harness.lines.join("\n"),
      ).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.server.byId(mine.id)).toMatchObject({
      version: mine.version,
      properties: { title: "Mine", vendor_id: "v1" },
    });
    expect(connectorRows()).toEqual([]);
  });
});
