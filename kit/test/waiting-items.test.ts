import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import type { KindMapping, StatusField } from "../src/mapping.js";
import {
  Harness,
  linkedType,
  noteType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Row } from "./scripted-server.js";

const own = linkedType.id;
const todo = "my.todo";
const plan = "my.plan";

const typed = (
  id: string,
  link: boolean,
  ...words: [string, string][]
): Record<string, unknown> => {
  const type: Record<string, unknown> = {
    ...linkedType,
    id,
    fields: {
      ...linkedType.fields,
      status: {
        type: "status",
        status_values: words.map(([value, group]) => ({ value, group })),
      } as unknown as StatusField,
    },
  };
  if (!link) delete type["link_field"];
  return type;
};
const ownType = typed(
  own,
  true,
  ["open", "not_started"],
  ["completed", "completed"],
);

let harness: Harness;
let held: Vendor;
// The service's items, by the ID it knows each by.
let service: Map<string, Entry>;

const entry = (of: string, more: Record<string, unknown> = {}): Entry => ({
  source_id: `a:${of}`,
  properties: {
    title: `Entry ${of}`,
    vendor_id: of,
    status: "open",
    ...more,
  },
});
const linkOf = (change: Change): string =>
  String(change.item.properties["vendor_id"]);

async function fresh(): Promise<void> {
  harness = await Harness.create();
  service = new Map(["1", "2", "3"].map((of) => [of, entry(of)]));
  held = vendor();
  held.kindType = ownType as never;
  held.kindFields = [...testFields, "status"];
  held.duringChange = (change) => {
    if (change.kind === "trashed" || change.kind === "purged")
      service.delete(linkOf(change));
    else
      for (const field of change.changed) {
        const item = service.get(linkOf(change));
        if (item !== undefined)
          Object.assign(item.properties, {
            [field]: change.item.properties[field],
          });
      }
  };
  harness.server.types.set(own, ownType);
  harness.server.types.set(
    todo,
    typed(
      todo,
      false,
      ["todo", "not_started"],
      ["doing", "in_progress"],
      ["done", "completed"],
      ["shipped", "completed"],
    ),
  );
  harness.server.types.set(
    plan,
    typed(plan, false, ["planned", "not_started"], ["closed", "completed"]),
  );
}
beforeEach(fresh);
afterEach(async () => {
  await harness.close();
});

const text = "my.text";
const mapped: Partial<KindMapping> = {
  fields: { title: { from: "title" }, progress: { from: "status" } },
};
const note = "my.note";
const mapNote = (): void => {
  harness.server.types.set(note, {
    ...linkedType,
    id: note,
    link_field: undefined,
  });
};
const mapText = (): void => {
  harness.server.types.set(text, {
    ...linkedType,
    id: text,
    link_field: undefined,
    fields: { title: { type: "string" }, progress: { type: "string" } },
  });
};

let asked = 0;
function carry(type: string, rewrite = true, more: Partial<KindMapping> = {}) {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = { enabled: true, target_type: type, ...more };
  harness.server.saveMapping();
  if (rewrite) ask();
}
function ask(kind = "entry"): void {
  const { mapping } = harness.server;
  asked += 1;
  mapping.rewrites.push({
    number: asked,
    version: mapping.version,
    kinds: [kind],
    requested_at: "2026-09-25T09:00:00.000Z",
  });
}

async function run(): Promise<number> {
  held.changes.length = 0;
  held.entries = [...service.values()];
  return harness.twoWay(held);
}
async function ran(times = 1): Promise<void> {
  for (let at = 0; at < times; at += 1)
    expect(await run(), harness.lines.join("\n")).toBe(0);
}
// The service gives only what changed, which is nothing.
async function quiet(times = 1): Promise<void> {
  held.entries = [];
  for (let at = 0; at < times; at += 1) {
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
  }
}

const titled = (of: string): Row[] =>
  harness.server.rows.filter(
    ({ properties }) => properties["title"] === `Entry ${of}`,
  );
const only = (of: string): Row => {
  const [row, ...others] = titled(of);
  expect(others).toEqual([]);
  if (row === undefined) throw new Error(`no item for entry ${of}`);
  return row;
};
const set = (of: string, properties: Record<string, unknown>): Row =>
  harness.server.edit(only(of).id, properties);
const said = (): string => Object.values(harness.problems()).join("\n");
const sent = (): string[] =>
  held.changes.map((change) => `${change.kind} ${linkOf(change)}`);

// Entry 1 waits on the owner's type, since the kind's own has no such word.
async function waiting(back = own): Promise<Row> {
  await ran();
  carry(todo);
  await ran();
  set("1", { status: "doing" });
  await ran();
  carry(back);
  await ran();
  const row = only("1");
  expect(row.type).toBe(todo);
  expect(said()).toContain(row.id);
  return row;
}

// Another waits too, so the request stays open whatever becomes of the first.
async function twoWait(): Promise<Row> {
  await ran();
  carry(todo);
  await ran();
  for (const of of ["1", "2"]) set(of, { status: "doing" });
  await ran();
  carry(own);
  await ran();
  expect([only("1").type, only("2").type]).toEqual([todo, todo]);
  return only("1");
}

describe("a purge of an item that waits for a rewrite", () => {
  it.each([own, plan])(
    "is sent, and nothing comes in again (%s)",
    async (to) => {
      const { id } = await waiting(to);
      harness.server.trash(id);
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual(["purged 1"]);
      expect(titled("1")).toEqual([]);
      await ran();
      expect(sent()).toEqual([]);
      expect(titled("1")).toEqual([]);
      expect(harness.server.mapping.rewrites).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("is sent where a run saw the item in the bin first", async () => {
    const { id } = await waiting();
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 1"]);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    await ran();
    expect(harness.server.mapping.rewrites).toEqual([]);
    expect(titled("1")).toEqual([]);
    expect(harness.problems()).toEqual({});
  });
});

describe("a purge of an item on a type that its kind has left", () => {
  it("is sent where the kind left just after the item's last change, however it was then edited", async () => {
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    set("1", { title: "Entry 1", note: "mine" });
    const { id } = only("1");
    harness.server.trash(id);
    harness.server.purgeById(id);
    carry(own);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    expect(titled("1")).toEqual([]);
    expect([only("2").type, only("3").type]).toEqual([own, own]);
    expect(harness.server.mapping.rewrites).toEqual([]);
  });

  it("is sent after an edit that no run could send", async () => {
    const { id } = await waiting();
    set("1", { note: "mine" });
    await ran();
    set("1", { note: "mine again" });
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
  });

  it("is sent by the agreed link, never by one that a person typed", async () => {
    const { id } = await waiting();
    set("1", { vendor_id: "2" });
    await ran();
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    expect(service.has("2")).toBe(true);
    expect(only("2").type).toBe(own);
  });

  it("is sent once a rewrite is asked for, where the kind left with none", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    carry(own, false);
    harness.server.trash(id);
    harness.server.purgeById(id);
    // Read by what changed alone, so the item doesn't come in again meanwhile.
    await quiet();
    expect(sent()).toEqual([]);
    ask();
    await quiet();
    expect(sent()).toEqual(["purged 1"]);
  });

  it.each([0, 2])(
    "is sent once the kind is back on the type, where %d runs passed it meanwhile",
    async (runs) => {
      await ran();
      carry(todo);
      await ran();
      const { id } = only("1");
      carry(own, false);
      // Read by what changed alone, so the item doesn't come in again meanwhile.
      await quiet(2);
      harness.server.trash(id);
      harness.server.purgeById(id);
      await quiet(runs);
      expect(sent()).toEqual([]);
      carry(todo, false);
      await quiet();
      expect(sent()).toEqual(["purged 1"]);
    },
  );

  it.each([
    [own, false],
    [plan, true],
  ])(
    "is sent by the agreed link where a person typed another as they trashed it (onto %s, the log goes back that far: %s)",
    async (to, isKept) => {
      await ran();
      carry(todo);
      await ran();
      const { id } = set("1", { vendor_id: "2" });
      harness.server.trash(id);
      held.pushFail = { id, error: new Refused("no") };
      await ran();
      carry(to);
      harness.server.tooOld = !isKept;
      await ran();
      harness.server.tooOld = false;
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual(["purged 1"]);
      expect(only("2").type).toBe(to);
    },
  );

  it("is sent where the run that moved the item there was cut off at any request, and the kind left again", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      await fresh();
      await ran();
      carry(todo);
      held.entries = [...service.values()];
      let asked = 0;
      const code = await harness.cutOff(held, () => (asked += 1) === at);
      const { id } = only("1");
      harness.server.trash(id);
      harness.server.purgeById(id);
      carry(own);
      await ran(2);
      expect(service.has("1"), `cut off at ${String(at)}`).toBe(false);
      expect(titled("1"), `cut off at ${String(at)}`).toEqual([]);
      if (code !== 0) continue;
      expect(at).toBeGreaterThan(10);
      break;
    }
  }, 120_000);

  it("is sent where the kind goes back to the type before the next run", async () => {
    const { id } = await waiting();
    harness.server.trash(id);
    harness.server.purgeById(id);
    carry(todo);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    await ran();
    expect(titled("1")).toEqual([]);
    expect([only("2").type, only("3").type]).toEqual([todo, todo]);
  });

  it("is sent once, whichever request the run that reads it is cut off at", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      await fresh();
      const { id } = await waiting();
      harness.server.trash(id);
      harness.server.purgeById(id);
      held.changes.length = 0;
      held.entries = [...service.values()];
      let asked = 0;
      const code = await harness.cutOff(held, () => (asked += 1) === at);
      if (code === 0) {
        expect(at).toBeGreaterThan(10);
        break;
      }
      await run();
      await ran(2);
      expect(service.has("1"), `cut off at ${String(at)}`).toBe(false);
      expect(titled("1"), `cut off at ${String(at)}`).toEqual([]);
      expect(harness.server.mapping.rewrites).toEqual([]);
    }
  }, 120_000);

  it("waits while the key can't read the type, and is sent then", async () => {
    const { id } = await waiting();
    harness.server.withheldReach.add(todo);
    harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await run()).not.toBe(0);
    expect(sent()).toEqual([]);
    harness.server.withheldReach.clear();
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    expect(titled("1")).toEqual([]);
  });

  it("isn't known where the log no longer goes back that far, and a condition says so", async () => {
    const { id } = await waiting();
    const other = harness.server.rows.find((row) => row.type === own);
    harness.server.trash(id);
    harness.server.purgeById(id);
    harness.server.tooOld = true;
    await ran();
    harness.server.tooOld = false;
    expect(sent()).toEqual([]);
    expect(harness.problems()[`left-unread:${todo}`]).toContain(todo);
    expect(other).toBeDefined();
  });

  it("isn't sent for a copy whose tag was removed", async () => {
    const { id } = await waiting();
    const copy = harness.server.conflictedCopy(id, { title: "Copy" });
    await ran();
    harness.server.setTags(copy.id, []);
    harness.server.trash(copy.id);
    harness.server.purgeById(copy.id);
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${copy.id}`]).toBeDefined();
    expect(only("1")).toMatchObject({ id, type: todo });
  });
});

describe("an item in the bin on a type that its kind has left", () => {
  it("is kept by a service that declines its trash, and the reason is said", async () => {
    held.duringChange = undefined;
    const { id } = await waiting();
    harness.server.trash(id);
    held.pushFail = { id, error: new Declined("it stays at the service") };
    await ran();
    expect(said()).toContain("it stays at the service");
    await ran();
    expect(harness.server.mapping.rewrites).toEqual([]);
    harness.server.purgeById(id);
    await ran();
    expect(service.has("1")).toBe(true);
    expect(titled("1")).toEqual([]);
  });

  it("goes to the bin at the service though the log no longer goes back to its trash", async () => {
    const { id } = await waiting();
    harness.server.trash(id);
    harness.server.tooOld = true;
    await ran();
    harness.server.tooOld = false;
    expect(sent()).toEqual(["trashed 1"]);
  });

  it("stays out once it's purged, though the service changed it while it was there", async () => {
    held.direction = "in";
    held.carries = [];
    await ran();
    carry(todo);
    await ran();
    const { id } = set("2", { status: "doing" });
    harness.server.trash(only("1").id);
    service.set("1", {
      ...entry("1", { note: "news" }),
      changed_at: new Date(harness.server.time + 500).toISOString(),
    });
    harness.server.advance(1000);
    carry(own);
    await ran();
    expect(said()).toContain(id);
    harness.server.purgeById(titled("1")[0]?.id ?? "");
    await ran(2);
    expect(titled("1")).toEqual([]);
  });

  it("is moved by the rewrite that waits, once it's restored", async () => {
    const { id } = await waiting();
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    set("1", { status: "todo" });
    await ran(2);
    expect(only("1")).toMatchObject({ id, type: own, state: "active" });
    expect(harness.problems()).toEqual({});
  });

  it("holds no rewrite back where the service has taken its trash, and doesn't come in again once it's purged", async () => {
    held.duringChange = undefined;
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 1"]);
    carry(own);
    await ran();
    expect(harness.server.mapping.rewrites).toEqual([]);
    harness.server.purgeById(id);
    await ran(2);
    expect(titled("1")).toEqual([]);
    service.set("1", {
      ...entry("1", { note: "news" }),
      changed_at: "2099-01-01T00:00:00.000Z",
    });
    await ran();
    expect(only("1").properties["note"]).toBe("news");
  });

  async function leftBinned(error: Error): Promise<string> {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    held.pushFail = { id, error };
    await ran();
    carry(own);
    await ran();
    return id;
  }

  it("holds it back where its trash was refused before the kind left", async () => {
    const id = await leftBinned(new Refused("no"));
    await ran();
    expect(sent()).toEqual([]);
    expect(said()).toContain(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    await ran();
    expect(harness.server.mapping.rewrites).toEqual([]);
  });

  it("is sent there once the service takes it again, where it was limited before the kind left", async () => {
    await leftBinned(new Unreachable("later"));
    expect(sent()).toEqual(["trashed 1"]);
    await ran();
    expect(harness.server.mapping.rewrites).toEqual([]);
  });

  it("is restored at the service once a rewrite has moved it", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    await ran();
    carry(own);
    await ran();
    harness.server.restore(id);
    held.gone = new Map([[id, "9"]]);
    service.set("9", entry("9", { title: "Entry 1" }));
    ask();
    await ran(2);
    expect(only("1")).toMatchObject({ id, type: own });
    expect(held.remakes).toHaveLength(1);
  });
});

describe("where an item that waits stands", () => {
  const again = (id: string, as = "9"): void => {
    held.gone = new Map([[id, as]]);
    // Asked again where a stopped run kept nothing of what it made.
    held.duringRemake = () => {
      held.gone = new Map([[id, as]]);
    };
    held.remaking = () => {
      service.set(as, entry(as, { title: "Entry 1" }));
    };
  };

  it("is sent as it goes to the bin, and holds nothing back then", async () => {
    const { id } = await waiting();
    set("1", { note: "mine" });
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 1"]);
    expect([...(held.changes[0]?.changed ?? [])]).toEqual([]);
    expect(harness.problems()).toEqual({});
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.server.mapping.rewrites).toEqual([]);
    expect(only("1")).toMatchObject({ id, type: todo, state: "trashed" });
  });

  it("is made again at the service once it's restored, stays one item, and moves with its new link", async () => {
    const { id } = await twoWait();
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 1"]);
    harness.server.restore(id);
    again(id);
    await ran(2);
    expect(held.remakes).toHaveLength(1);
    expect(sent()).toEqual([]);
    expect(service.has("9")).toBe(true);
    expect(only("1")).toMatchObject({
      id,
      type: todo,
      state: "active",
      properties: { status: "doing", vendor_id: "1" },
    });
    set("1", { status: "todo" });
    await ran();
    expect(only("1")).toMatchObject({
      id,
      type: own,
      properties: { vendor_id: "9", status: "open" },
    });
    expect(Object.keys(harness.problems())).toEqual([
      expect.stringMatching(/^rewrite:/),
    ]);
  });

  it.each([false, true])(
    "is made again with the status that the service gave it just before the trash (after a remake that stopped: %s)",
    async (stopped) => {
      harness.server.types.set(
        todo,
        typed(
          todo,
          false,
          ["open", "not_started"],
          ["doing", "in_progress"],
          ["completed", "completed"],
        ),
      );
      const { id } = await twoWait();
      held.last = () => entry("1", { status: "completed" });
      harness.server.trash(id);
      await ran();
      harness.server.restore(id);
      held.journaled = stopped;
      if (stopped) {
        held.unreachable = new Set([id]);
        await ran();
        held.unreachable = undefined;
      }
      again(id);
      await ran();
      const { change } = held.remakes?.at(-1) ?? {};
      expect(change?.item.properties["status"]).toBe("completed");
      expect(service.has("9")).toBe(true);
      expect(Object.keys(harness.problems())).toEqual([
        expect.stringMatching(/^rewrite:/),
      ]);
    },
  );

  it("goes by the link that the service gave it since", async () => {
    const { id } = await twoWait();
    for (const as of ["9", "12"]) {
      harness.server.trash(id);
      await ran();
      harness.server.restore(id);
      again(id, as);
      await ran();
    }
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 12"]);
    harness.server.purgeById(id);
    await ran(2);
    expect(titled("1")).toEqual([]);
    expect(harness.server.mapping.rewrites).toHaveLength(1);
  });

  it.each([
    ["the service's answer named, though its title found it since", "id", true],
    ["only its title found", "likeness", false],
  ] as const)("is deleted by a link that %s", async (_, foundBy, isDeleted) => {
    held.journaled = true;
    const { id } = await twoWait();
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    again(id);
    held.foundBy = () => foundBy;
    held.failAfterLink = { id, error: new Unreachable("no answer") };
    await ran();
    expect(harness.agreement(id)).toMatchObject({ link: "9" });
    held.foundBy = () => "likeness";
    await ran();
    expect(held.remakes).toHaveLength(2);
    expect(harness.kept()).not.toHaveProperty("outbound");
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(isDeleted ? ["trashed 9"] : []);
  });

  it("is purged at the service by that link, whether a run saw it in the bin", async () => {
    const { id } = await twoWait();
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    again(id);
    await ran();
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual(["purged 9"]);
    await ran();
    expect(titled("1")).toEqual([]);
  });

  it("is restored where the service has it still, without what changed beside", async () => {
    held.duringChange = undefined;
    const { id } = await twoWait();
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    set("1", { note: "mine" });
    await ran();
    expect(sent()).toEqual(["restored 1"]);
    expect([...(held.changes[0]?.changed ?? [])]).toEqual([]);
    await ran();
    expect(sent()).toEqual([]);
    set("1", { status: "todo" });
    await ran();
    expect(sent()).toEqual(["updated 1"]);
    expect([...(held.changes[0]?.changed ?? [])]).toEqual(["note"]);
  });

  it("keeps its link from an item whose create the service answers with it", async () => {
    const { id } = await twoWait();
    const mine = harness.server.insert(
      undefined,
      { title: "Mine" },
      own,
      "person",
    );
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "1" : undefined);
    await ran();
    expect(
      harness.server.byId(mine.id).properties["vendor_id"],
    ).toBeUndefined();
    expect(harness.problems()[`change-refused:${mine.id}`]).toContain(id);
  });

  it("isn't given the link of another that waits", async () => {
    const { id } = await twoWait();
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    held.gone = new Map([[id, "2"]]);
    await ran();
    expect(harness.agreement(id)).toMatchObject({ link: "1" });
    expect(harness.problems()[`change-refused:${id}`]).toContain(only("2").id);
  });

  it("goes to the service by the agreed link where a person typed another", async () => {
    const { id } = await twoWait();
    set("1", { vendor_id: "3" });
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 1"]);
    expect(service.has("3")).toBe(true);
  });

  it("moves with the agreed link where a person typed another, and says so", async () => {
    const { id } = await twoWait();
    set("1", { vendor_id: "3", status: "todo" });
    await ran();
    expect(only("1")).toMatchObject({
      id,
      type: own,
      properties: { vendor_id: "1" },
    });
    expect(harness.problems()[`link-put-back:${id}`]).toBeDefined();
  });

  it("goes to the archive and out of it at the service", async () => {
    const { id } = await twoWait();
    harness.server.transition(id, "archived");
    await ran();
    expect(sent()).toEqual(["archived 1"]);
    harness.server.transition(id, "active");
    await ran();
    expect(sent()).toEqual(["restored 1"]);
    await ran();
    expect(sent()).toEqual([]);
  });

  it.each([
    ["cleared it", null, true],
    ["cleared it", null, false],
    ["typed another", "3", true],
  ])(
    "is purged at the service by the agreed link where a person %s (%s) and a run saw that (in the bin too: %s)",
    async (_, to, inBin) => {
      const { id } = await twoWait();
      set("1", { vendor_id: to });
      await ran();
      harness.server.trash(id);
      if (inBin) await ran();
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual(["purged 1"]);
      await ran();
      expect(sent()).toEqual([]);
      expect(titled("1")).toEqual([]);
      expect(service.has("3")).toBe(true);
    },
  );

  it.each([null, "3"])(
    "is purged at the service by the agreed link where no run saw a person change it (to %s)",
    async (to) => {
      const { id } = await twoWait();
      set("1", { vendor_id: to });
      harness.server.trash(id);
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual(["purged 1"]);
      expect(titled("1")).toEqual([]);
    },
  );

  it("says nothing of a changed link where nobody changed it, whichever request its remake is cut off at", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      await fresh();
      held.journaled = true;
      const { id } = await twoWait();
      harness.server.trash(id);
      await ran();
      harness.server.restore(id);
      again(id);
      held.changes.length = 0;
      held.entries = [...service.values()];
      let requests = 0;
      const code = await harness.cutOff(held, () => (requests += 1) === at);
      await ran(2);
      set("1", { status: "todo" });
      await ran();
      expect(only("1"), String(at)).toMatchObject({
        id,
        type: own,
        properties: { vendor_id: "9" },
      });
      expect(Object.keys(harness.problems()), String(at)).toEqual([
        expect.stringMatching(/^rewrite:/),
      ]);
      if (code === 0) break;
    }
  });

  it("moves with the link that it was made again under before its kind left", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    again(id);
    await ran();
    held.gone = new Map();
    carry(plan);
    await ran();
    expect(only("1")).toMatchObject({
      type: plan,
      properties: { vendor_id: "9" },
    });
    expect(harness.problems()).toEqual({});
  });

  it.each([
    ["refused", new Refused("no")],
    ["not answered", new Unreachable("later")],
  ] as const)(
    "is named where its trash is %s, and holds the rewrite back",
    async (_, error) => {
      const { id } = await waiting();
      harness.server.trash(id);
      held.duringChange = undefined;
      held.pushFail = { id, error };
      await ran();
      expect(said()).toContain(`${id} in the bin on ${todo} may still be`);
      expect(service.has("1")).toBe(true);
      harness.server.restore(id);
      set("1", { status: "todo" });
      await ran(2);
      expect(only("1")).toMatchObject({ id, type: own, state: "active" });
      expect(service.has("1")).toBe(true);
      expect(harness.problems()).toEqual({});
    },
  );

  it("goes to the bin at the service though an edit from before its kind left got no answer", async () => {
    held.journaled = true;
    await ran();
    carry(todo);
    await ran();
    const { id } = set("1", { status: "doing", note: "mine" });
    held.pushFail = { id, error: new Unreachable("no answer") };
    await ran();
    held.pushFail = undefined;
    carry(own);
    await ran();
    expect(harness.problems()[`outbound-pending:${id}`]).toContain(
      `waits for a rewrite to move it, as the condition \`rewrite:${String(asked)}\` says`,
    );
    harness.server.trash(id);
    await ran(2);
    expect(service.has("1")).toBe(false);
    expect(said()).not.toContain(id);
    expect(harness.server.mapping.rewrites).toEqual([]);
  });

  it("is said to wait where an edit of it got no answer and no rewrite was asked for", async () => {
    held.journaled = true;
    await ran();
    carry(todo);
    await ran();
    const { id } = set("1", { title: "Mine" });
    held.pushFail = { id, error: new Unreachable("no answer") };
    await ran();
    carry(plan, false);
    await ran();
    const pending = (): string | undefined =>
      harness.problems()[`outbound-pending:${id}`];
    expect(harness.problems()).toHaveProperty("mapping-former:entry");
    expect(pending()).toContain("the condition `mapping-former:entry` says");
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(pending() ?? "is gone from Marfa").toContain("is gone from Marfa");
  });

  it.each([
    ["from", "once it moves"],
    ["to", "at once"],
  ])(
    "stops no run where a person draws a connection %s it, which is sent %s",
    async (end) => {
      const near = "test.near";
      held.connections = [
        {
          id: near,
          cardinality: "many-to-many",
          from_type_constraints: [own],
          to_type_constraints: [own],
        },
      ];
      harness.server.grants.edge_permissions = { [near]: "write" };
      const nearTo = (of: string, ...links: string[]): void => {
        service.set(of, {
          ...entry(of),
          connections: { [near]: links.map((id) => ({ type: own, id })) },
        });
      };
      for (const of of ["1", "2"]) nearTo(of);
      const drawn: string[] = [];
      held.duringChange = (change) => {
        for (const { properties } of change.connections?.[near]?.added ?? []) {
          const link = String(properties["vendor_id"]);
          drawn.push(`${linkOf(change)} to ${link}`);
          nearTo(linkOf(change), link);
        }
      };
      const { id } = await waiting();
      const [from, to] = end === "from" ? ["1", "2"] : ["2", "1"];
      harness.server.drawEdge(only(from).id, only(to).id, near);
      service.set("3", entry("3", { note: "theirs" }));
      await ran(2);
      expect(only("3").properties["note"]).toBe("theirs");
      expect(said()).toContain(id);
      expect(only("1").type).toBe(todo);
      expect(drawn).toEqual(end === "from" ? [] : ["2 to 1"]);
      set("1", { status: "todo" });
      await ran(2);
      expect(only("1").type).toBe(own);
      expect(drawn).toEqual([`${from} to ${to}`]);
      expect(harness.server.edges).toHaveLength(1);
      expect(harness.problems()).toEqual({});
    },
  );

  it("is offered to `preflight` with the rest", async () => {
    const { id } = await twoWait();
    const offered: string[] = [];
    held.preflight = ({ trashes }) => {
      offered.push(...trashes.map(({ item }) => item.id));
    };
    harness.server.trash(id);
    await ran();
    expect(offered).toEqual([id]);
  });

  it("isn't sent where the kind was off as it went to the bin", async () => {
    const { id } = await twoWait();
    const turn = (enabled: boolean): void => {
      const { mapping } = harness.server;
      mapping.version += 1;
      mapping.kinds["entry"] = { enabled, target_type: own };
      harness.server.saveMapping();
    };
    turn(false);
    await ran();
    harness.server.trash(id);
    harness.server.trash(only("3").id);
    await ran();
    turn(true);
    const before = `from-before:${own}`;
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[before]).toMatch(
      /^2 rows of test\.entry hold changes from before its changes were sent/,
    );
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[before]).toBeUndefined();
    expect(service.has("1")).toBe(true);
    expect(said()).not.toContain(id);
    harness.server.restore(id);
    await ran();
    harness.server.trash(id);
    await ran();
    expect(sent()).toEqual(["trashed 1"]);
  });

  it("is named where the kind was off as it went to the bin, and no rewrite was asked for until later", async () => {
    const { id } = await twoWait();
    harness.server.mapping.rewrites.length = 0;
    await ran();
    const { mapping } = harness.server;
    for (const enabled of [false, true]) {
      if (enabled) harness.server.trash(id);
      mapping.version += 1;
      mapping.kinds["entry"] = { enabled, target_type: own };
      harness.server.saveMapping();
      await ran(2);
    }
    expect(harness.problems()[`from-before:${own}`]).toBeUndefined();
    ask();
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`from-before:${own}`]).toMatch(/^1 row /);
    await ran();
    expect(harness.problems()[`from-before:${own}`]).toBeUndefined();
  });

  it.each(["trash", "restore"])(
    "is sent once, whichever request the run that sends the %s is cut off at",
    async (move) => {
      for (let at = 1; ; at += 1) {
        await harness.close();
        await fresh();
        held.journaled = true;
        const { id } = await twoWait();
        harness.server.trash(id);
        if (move === "restore") {
          await ran();
          harness.server.restore(id);
          again(id);
        }
        held.entries = [...service.values()];
        let asked = 0;
        const code = await harness.cutOff(held, () => (asked += 1) === at);
        await run();
        await ran(2);
        const how = `cut off at ${String(at)}`;
        expect(only("1"), how).toMatchObject({ id, type: todo });
        expect(service.has("1"), how).toBe(false);
        expect(service.has("9"), how).toBe(move === "restore");
        set("2", { status: "todo" });
        if (move === "restore") set("1", { status: "todo" });
        await ran(3);
        expect(harness.server.mapping.rewrites, how).toEqual([]);
        expect(only("1"), how).toMatchObject({
          type: move === "restore" ? own : todo,
          properties: { vendor_id: move === "restore" ? "9" : "1" },
        });
        if (code !== 0) continue;
        expect(at).toBeGreaterThan(10);
        break;
      }
    },
    240_000,
  );

  it("is known where the log no longer goes back to its purge, so it doesn't come in again", async () => {
    const { id } = await waiting();
    harness.server.trash(id);
    harness.server.purgeById(id);
    harness.server.tooOld = true;
    await ran();
    harness.server.tooOld = false;
    expect(harness.problems()[`left-unread:${todo}`]).toBeDefined();
    await ran(2);
    expect(titled("1")).toEqual([]);
    expect(harness.server.mapping.rewrites).toEqual([]);
    expect(harness.problems()["remembered"]).toContain("1 entry");
  });
});

describe("a rewrite", () => {
  it.each([
    [403, "forbidden"],
    [409, "conflict"],
    [500, "internal_error"],
  ])(
    "that is done and that Marfa won't clear (%i) is said on each run until it does",
    async (status, code) => {
      await waiting();
      set("1", { status: "todo" });
      harness.server.refuseWhere(
        "POST /plugins/test/connector/mapping/rewrite/done",
        () => true,
        status,
        code,
      );
      for (let at = 0; at < 2; at += 1) {
        harness.lines.length = 0;
        await ran();
        expect(only("1").type).toBe(own);
        expect(harness.problems()).toEqual({
          [`rewrite:${String(asked)}`]: expect.stringContaining(
            "could not be cleared",
          ) as unknown,
        });
        expect(harness.lastRun().summary).toContain("could not be cleared");
        expect(harness.lines.join("\n")).not.toContain("cleared: ");
      }
      harness.server.stopRefusing();
      await ran();
      expect(harness.server.mapping.rewrites).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("that waits still says why where another can't reach its type", async () => {
    held.notes = [
      { source_id: "n:1", properties: { title: "Note", vendor_id: "n1" } },
    ];
    harness.server.types.set(noteType.id, { ...noteType });
    harness.server.grants = {
      type_permissions: { [own]: "write", [noteType.id]: "write" },
    };
    const { mapping } = harness.server;
    mapping.kinds["note"] = { enabled: true, target_type: plan };
    const { id } = await waiting();
    const waits = asked;
    mapping.version += 1;
    mapping.kinds["note"] = { enabled: true, target_type: noteType.id };
    harness.server.saveMapping();
    ask("note");
    harness.server.withheldReach.add(plan);
    expect(await run()).toBe(1);
    const { summary } = harness.lastRun();
    expect(summary).toContain(`the rewrite ${String(waits)} of entry`);
    expect(summary).toContain(id);
    expect(summary).toContain(`the rewrite ${String(asked)} of note`);
  });
});

it("isn't held back by a conflicted copy in the bin", async () => {
  const { id } = await waiting();
  const copy = harness.server.conflictedCopy(id, { title: "Copy" });
  await ran();
  harness.server.trash(copy.id);
  await ran();
  expect(said()).not.toContain(copy.id);
  set("1", { status: "todo" });
  await ran();
  expect(only("1")).toMatchObject({ id, type: own });
  expect(harness.server.mapping.rewrites).toEqual([]);
});

describe("a purge of an item that waited before the state said how the type's items stand", () => {
  const forget = (more: Record<string, unknown> = {}): void => {
    harness.server.states.set("test", {
      ...harness.server.states.get("test"),
      leftRows: undefined,
      buried: undefined,
      uncleared: undefined,
      ...more,
    });
  };
  async function waited(typed?: string): Promise<string> {
    const { id } = await waiting();
    if (typed !== undefined) set("1", { vendor_id: typed });
    forget();
    await ran();
    return id;
  }

  it.each([false, true])(
    "is sent (a run saw it in the bin: %s)",
    async (isSeen) => {
      const id = await waited();
      harness.server.trash(id);
      if (isSeen) await ran();
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual(["purged 1"]);
      await ran();
      expect(titled("1")).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("isn't sent for one that the connector didn't make", async () => {
    await waiting();
    const { id } = harness.server.insert(
      "b:2",
      { title: "Theirs", vendor_id: "2", status: "doing" },
      todo,
      undefined,
      { kind: "key", id: "key-2", name: "another app" },
    );
    harness.server.edit(id, { note: "theirs" });
    forget();
    await ran();
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${id}`]).toBeDefined();
  });

  it("is sent by the agreed link where a person had typed another", async () => {
    const id = await waited("2");
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual(["purged 1"]);
  });
});

it("doesn't bring in again an item of a kind that only comes in, once it's purged there", async () => {
  held.direction = "in";
  held.carries = [];
  await ran();
  carry(todo);
  await ran();
  carry(plan, false);
  await ran();
  const { id } = only("1");
  ask();
  harness.server.trash(id);
  harness.server.purgeById(id);
  await ran(2);
  expect(titled("1")).toEqual([]);
  expect(only("2").type).toBe(plan);
});

it.each([own, plan])(
  "doesn't bring in again an item that was purged on the type before its kind left (onto %s)",
  async (to) => {
    held.direction = "in";
    held.carries = [];
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    carry(to);
    await ran(2);
    expect(titled("1")).toEqual([]);
    expect(only("2").type).toBe(to);
    expect(harness.server.mapping.rewrites).toEqual([]);
    service.set("1", {
      ...entry("1", { note: "changed" }),
      changed_at: "2031-01-01T00:00:00.000Z",
    });
    await ran();
    expect(only("1").type).toBe(to);
  },
);

it("moves the rest, and keeps the one that waits, where a rewrite was cut off at any request", async () => {
  for (let at = 1; ; at += 1) {
    await harness.close();
    await fresh();
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    service.set("2", entry("2", { status: "completed" }));
    await ran();
    carry(own);
    held.entries = [...service.values()];
    let asked = 0;
    const code = await harness.cutOff(held, () => (asked += 1) === at);
    if (code === 0) {
      expect(at).toBeGreaterThan(10);
      break;
    }
    await run();
    await ran(2);
    const how = `cut off at ${String(at)}`;
    expect(only("1"), how).toMatchObject({
      type: todo,
      properties: { status: "doing" },
    });
    expect(only("2"), how).toMatchObject({
      type: own,
      properties: { status: "completed" },
    });
    expect(only("3").type, how).toBe(own);
    expect(service.get("2")?.properties["status"], how).toBe("completed");
    expect(service.get("1")?.properties["status"], how).toBe("open");
  }
}, 120_000);

describe("an item made again at the service that can't move back", () => {
  async function madeAgain(rewrite = true): Promise<string> {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    service.set("9", entry("9", { title: "Entry 1" }));
    held.gone = new Map([[id, "9"]]);
    await ran();
    if (rewrite) set("1", { status: "doing" });
    carry(own, rewrite);
    await ran(2);
    return id;
  }

  it("stays one item, and moves once its word is changed", async () => {
    const id = await madeAgain();
    expect(only("1")).toMatchObject({ id, type: todo });
    expect(said()).toContain(id);
    set("1", { status: "todo" });
    await ran(2);
    expect(only("1")).toMatchObject({ id, type: own });
    expect(harness.problems()).toEqual({});
  });

  it("stays one item where it was made again before its kind was mapped, and no rewrite was asked for", async () => {
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    service.set("9", entry("9", { title: "Entry 1" }));
    held.gone = new Map([[id, "9"]]);
    await ran();
    carry(todo);
    await ran(2);
    carry(own, false);
    await ran();
    expect(only("1")).toMatchObject({ id, type: todo });
  });

  it("comes in anew once the service changes it after its purge, where no rewrite was asked for", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    harness.server.trash(id);
    await ran();
    harness.server.restore(id);
    held.gone = new Map([[id, "9"]]);
    await quiet(2);
    harness.server.trash(id);
    harness.server.purgeById(id);
    await quiet();
    expect(sent()).toEqual(["purged 9"]);
    carry(own, false);
    await quiet();
    harness.server.advance(60_000);
    service.set("9", {
      ...entry("9", { title: "Entry 1" }),
      changed_at: new Date(harness.server.time).toISOString(),
    });
    await ran();
    expect(only("1").type).toBe(own);
  });

  it("stays one item where no rewrite was asked for", async () => {
    const id = await madeAgain(false);
    expect(only("1")).toMatchObject({ id, type: todo });
    ask();
    await ran();
    expect(only("1")).toMatchObject({ id, type: own });
  });

  it("stays one item where the kind left with no rewrite after a run that was cut off at any request", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      await fresh();
      held.journaled = true;
      await ran();
      carry(todo);
      await ran();
      const { id } = only("1");
      harness.server.trash(id);
      await ran();
      harness.server.restore(id);
      held.gone = new Map([[id, "9"]]);
      held.remaking = () => {
        service.set("9", entry("9", { title: "Entry 1" }));
      };
      held.entries = [...service.values()];
      let asked = 0;
      const code = await harness.cutOff(held, () => (asked += 1) === at);
      carry(own, false);
      await ran(2);
      expect(only("1"), `cut off at ${String(at)}`).toMatchObject({ id });
      if (code !== 0) continue;
      expect(at).toBeGreaterThan(10);
      break;
    }
  }, 120_000);
});

it("stays one item where the service has moved it to another ID", async () => {
  const { id } = await waiting();
  service.delete("1");
  service.set("9", { ...entry("9", { title: "Entry 1" }), movedFrom: "1" });
  await ran(2);
  expect(only("1")).toMatchObject({ id, type: todo });
  set("1", { status: "todo" });
  await ran(2);
  expect(only("1")).toMatchObject({ id, type: own });
  expect(only("1").properties["vendor_id"]).toBe("9");
});

describe("a purge of an item that the service moved to another ID while it waited", () => {
  const moveTo = (to: string, ...from: string[]): void => {
    for (const of of from) service.delete(of);
    service.set(to, { ...entry(to, { title: "Entry 1" }), movedFrom: from });
  };
  const purge = (id: string): void => {
    harness.server.trash(id);
    harness.server.purgeById(id);
  };

  it.each([
    ["once", ["9"]],
    ["twice", ["9", "12"]],
  ])("is sent by the last one (%s)", async (_, ids) => {
    const { id } = await waiting();
    let from = ["1"];
    for (const to of ids) {
      moveTo(to, ...from);
      await ran();
      from = [to];
    }
    purge(id);
    await ran();
    expect(sent()).toEqual([`purged ${ids.at(-1) ?? ""}`]);
    // One that the service still gives under what it was.
    service.set("1", entry("1"));
    await ran(2);
    expect(titled("1")).toEqual([]);
    expect(harness.server.mapping.rewrites).toEqual([]);
  });

  it("is sent by it where no rewrite was asked for until then", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    carry(own, false);
    moveTo("9", "1");
    await ran();
    purge(id);
    await ran();
    expect(titled("1")).toEqual([]);
    ask();
    await ran();
    expect(sent()).toEqual(["purged 9"]);
  });

  it("is sent by it where the kind goes back to the type", async () => {
    const { id } = await waiting();
    moveTo("9", "1");
    await ran();
    purge(id);
    carry(todo);
    // Read by what changed alone, so the item doesn't come in again first.
    await quiet();
    expect(sent()).toEqual(["purged 9"]);
  });

  it("names the item once where the service moves it later", async () => {
    const { id } = await waiting();
    purge(id);
    held.duringChange = undefined;
    await ran();
    expect(sent()).toEqual(["purged 1"]);
    moveTo("9", "1");
    await ran();
    expect(titled("1")).toEqual([]);
    expect(harness.problems()["remembered"]).toContain("1 entry");
  });
});

it("says that an item isn't brought back where its kind was off as it was purged", async () => {
  const { id } = await waiting();
  const turn = (enabled: boolean): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled, target_type: own };
    harness.server.saveMapping();
  };
  turn(false);
  await ran();
  harness.server.trash(id);
  harness.server.purgeById(id);
  await ran();
  turn(true);
  await ran(2);
  expect(titled("1")).toEqual([]);
  expect(harness.problems()["remembered"]).toContain("1 entry");
});

it("stays one item where the answer to its remake was lost before its kind left", async () => {
  await ran();
  carry(todo);
  await ran();
  const { id } = only("1");
  harness.server.trash(id);
  await ran();
  harness.server.restore(id);
  held.journaled = true;
  held.gone = new Map([[id, "9"]]);
  held.remakeFail = { id, error: new Unreachable("no answer") };
  await ran();
  set("1", { status: "doing" });
  carry(own);
  await ran();
  expect(only("1")).toMatchObject({ id, type: todo });
  service.set("9", entry("9", { title: "Entry 1" }));
  await ran(2);
  expect(only("1")).toMatchObject({ id, type: todo });
  set("1", { status: "todo" });
  await ran(2);
  expect(only("1")).toMatchObject({ id, type: own });
  expect(only("1").properties["vendor_id"]).toBe("9");
});

describe("an item whose status word the new type lacks", () => {
  const way = (of: string): string => {
    const [, word] =
      new RegExp(`${only(of).id} .*?set it to (\\w+)`).exec(said()) ?? [];
    if (word === undefined) throw new Error(`no way is named: ${said()}`);
    return word;
  };

  async function done(status: string): Promise<void> {
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "done" });
    await ran();
    service.set("1", entry("1", { status }));
    await ran();
  }

  it("waits, and moves with the service's word once it's set as the condition says", async () => {
    await done("open");
    carry(own);
    await ran(2);
    expect(only("1")).toMatchObject({
      type: todo,
      properties: { status: "done" },
    });
    set("1", { status: way("1") });
    await ran(2);
    expect(only("1")).toMatchObject({
      type: own,
      properties: { status: "open" },
    });
    expect(sent()).toEqual([]);
    expect(service.get("1")?.properties["status"]).toBe("open");
    expect(harness.problems()).toEqual({});
  });

  it("moves at once with the service's word where both sides hold it as finished", async () => {
    await done("completed");
    carry(own);
    await ran();
    expect(only("1")).toMatchObject({
      type: own,
      properties: { status: "completed" },
    });
    expect(sent()).toEqual([]);
    await ran();
    expect(sent()).toEqual([]);
    expect(service.get("1")?.properties["status"]).toBe("completed");
    expect(harness.server.mapping.rewrites).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("waits where a person changed it since both sides held it as finished", async () => {
    await done("completed");
    set("1", { status: "doing" });
    carry(own);
    await ran(2);
    expect(only("1").type).toBe(todo);
    expect(way("1")).toBe("done");
    set("1", { status: "done" });
    await ran();
    expect(only("1")).toMatchObject({
      type: own,
      properties: { status: "completed" },
    });
    expect(sent()).toEqual([]);
  });

  it("waits where a person chose it over the word that the service's lands as", async () => {
    await ran();
    carry(todo);
    await ran();
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    set("1", { status: "shipped" });
    await ran();
    carry(own);
    await ran();
    expect(only("1")).toMatchObject({
      type: todo,
      properties: { status: "shipped" },
    });
    expect(way("1")).toBe("done");
  });

  it("is told of the words that both types have, and moves with one", async () => {
    harness.server.types.set(
      todo,
      typed(
        todo,
        false,
        ["todo", "not_started"],
        ["doing", "in_progress"],
        ["completed", "completed"],
      ),
    );
    await waiting();
    expect(said()).toContain("or set it to completed");
    set("1", { status: "completed" });
    await ran();
    expect(only("1").type).toBe(own);
    expect(service.get("1")?.properties["status"]).toBe("completed");
  });

  it("is counted with the others that wait, and with those in the bin", async () => {
    for (let of = 4; of <= 9; of += 1)
      service.set(String(of), entry(String(of)));
    await ran();
    carry(todo);
    await ran();
    for (let of = 1; of <= 6; of += 1) set(String(of), { status: "doing" });
    await ran();
    carry(own);
    await ran();
    expect(said()).toMatch(
      /lacks the status of (\S+ \(doing\),? ){3}and 3 more/,
    );
    held.refused = new Map();
    for (let of = 4; of <= 6; of += 1) {
      const { id } = only(String(of));
      harness.server.trash(id);
      held.refused.set(id, "no");
    }
    await ran();
    expect(said()).toMatch(
      /of (\S+ \(doing\),? ){2}and 1 more\. To let one move, .*; \S+, \S+ and 1 more in the bin on my\.todo/,
    );
    expect(said()).not.toContain("…");
  });

  it("waits where the new type has no status, and the rest move", async () => {
    mapNote();
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    carry(note);
    await ran();
    expect([only("1").type, only("2").type]).toEqual([todo, note]);
    expect(only("2").properties["status"]).toBeUndefined();
    set("1", { status: way("1") });
    await ran();
    expect(only("1").type).toBe(note);
  });
});

// Each sentence is one that the condition says, done as it says.
describe("what a condition says to do with an item that waits", () => {
  const ways = (): string => / move, ([^;]*)$/.exec(said())?.[1] ?? said();
  const clearStatus = (of: string): void => {
    const properties = { ...only(of).properties };
    delete properties["status"];
    harness.server.rewrite(`a:${of}`, properties);
  };
  const lacksGroups = (): void => {
    harness.server.types.set(plan, typed(plan, false, ["idea", "in_progress"]));
  };
  const moved = async (to: string, status: string | null): Promise<void> => {
    await ran(2);
    expect(only("1").type, said()).toBe(to);
    expect(only("1").properties["status"] ?? null).toBe(status);
    expect(harness.server.mapping.rewrites).toEqual([]);
  };

  // A word finer than the service's, which the target has no place for.
  async function finer(): Promise<void> {
    harness.server.types.set(
      own,
      typed(
        own,
        true,
        ["open", "not_started"],
        ["started", "in_progress"],
        ["completed", "completed"],
      ),
    );
    held.kindType = harness.server.types.get(own) as never;
    held.readBack = { started: "open" };
    await ran();
    set("1", { status: "started" });
    await ran();
    service.set("1", entry("1"));
    await ran();
    carry(plan);
    await ran(2);
    expect(only("1").type).toBe(own);
    expect(ways()).toBe(
      `set it to open or completed, or give started a word of ${plan} in the mapping's status_overrides`,
    );
  }

  it.each([
    ["open", "planned"],
    ["completed", "closed"],
  ])("moves one on the kind's own type once it's %s", async (word, lands) => {
    await finer();
    set("1", { status: word });
    await moved(plan, lands);
    expect(service.get("1")?.properties["status"]).toBe("open");
  });

  it("moves one on the kind's own type once the mapping has a place for its word", async () => {
    await finer();
    carry(plan, false, { status_overrides: { started: "planned" } });
    await moved(plan, "planned");
    expect(harness.problems()).toEqual({});
  });

  it("moves one whose word the service gave without it, and says what the mapping has no place for", async () => {
    lacksGroups();
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    carry(todo);
    await ran();
    expect(only("1").properties["status"]).toBe("done");
    carry(plan, true, { status_overrides: { open: "idea" } });
    await moved(plan, null);
    expect(said()).toContain("the status word completed of a:1");
  });

  it("moves one that the person finished, and changes nothing at the service", async () => {
    for (const [id, doing, done] of [
      [todo, "waiting", "completed"],
      [plan, "doing", "done"],
    ] as const)
      harness.server.types.set(
        id,
        typed(
          id,
          false,
          ["open", "not_started"],
          [doing, "in_progress"],
          [done, "completed"],
        ),
      );
    await ran();
    carry(todo);
    await ran(2);
    set("1", { status: "completed" });
    await ran(2);
    expect(service.get("1")?.properties["status"]).toBe("completed");
    carry(plan);
    await moved(plan, "done");
    expect(sent()).toEqual([]);
    expect(service.get("1")?.properties["status"]).toBe("completed");
    expect(said()).toBe("");
  });

  it("moves one that no word of its type would, once it's cleared", async () => {
    lacksGroups();
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    carry(plan, true, { status_overrides: { open: "idea" } });
    await ran(2);
    expect(ways()).toBe("clear its status, and set it again once it has moved");
    clearStatus("1");
    await moved(plan, null);
    set("1", { status: "idea" });
    await ran();
    expect(only("1").properties["status"]).toBe("idea");
  });

  it.each(["open", "completed"])(
    "moves one whose text is no word of the service's once it's %s",
    async (word) => {
      mapText();
      await ran();
      carry(text, true, mapped);
      await ran();
      set("1", { progress: "ask Sam" });
      await ran();
      carry(own);
      await ran(2);
      expect(ways()).toBe(
        "set it to open, and it takes the vendor's status, or set it to completed",
      );
      set("1", { progress: word });
      await moved(own, word);
      expect(service.get("1")?.properties["status"]).toBe(word);
    },
  );

  it("moves one that the service gives no status, once it's cleared", async () => {
    service.set("1", entry("1", { status: null }));
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    carry(own);
    await ran(2);
    expect(ways()).toBe("clear it, and it takes the vendor's status");
    clearStatus("1");
    await moved(own, null);
  });

  it("moves one to a type with no status", async () => {
    mapNote();
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    carry(note);
    await ran(2);
    expect(ways()).toBe("set it to todo");
    set("1", { status: "todo" });
    await moved(note, null);
  });
});

// The mapping says that the service isn't told of such a clear.
describe("a status that a person clears under a mapping that doesn't send it", () => {
  const clear = (): Row => set("1", { status: null });
  const seen: string[] = [];
  const runs = async (times: number): Promise<void> => {
    for (let at = 0; at < times; at += 1) {
      await ran();
      seen.push(...sent());
    }
  };
  // The service holds the item as finished.
  async function finished(status?: string): Promise<void> {
    seen.length = 0;
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    carry(todo);
    await ran();
    if (status !== undefined) {
      set("1", { status });
      await ran();
    }
  }
  const moved = (to: string, status: string): void => {
    expect(only("1"), said()).toMatchObject({
      type: to,
      properties: { status },
    });
    expect(seen).toEqual([]);
    expect(service.get("1")?.properties["status"]).toBe("completed");
    expect(harness.server.mapping.rewrites).toEqual([]);
    expect(harness.problems()).toEqual({});
  };

  it.each([
    [own, "completed", true],
    [own, "completed", false],
    [plan, "closed", true],
    [plan, "closed", false],
  ])(
    "takes the service's word as its kind is mapped onto %s (%s), where a run saw it cleared: %s",
    async (to, lands, isSeen) => {
      await finished();
      clear();
      if (isSeen) {
        await runs(2);
        expect(said()).toContain("not told of the status none");
      }
      carry(to);
      await runs(3);
      moved(to, lands);
      expect(harness.lines.join("\n")).toContain(
        `the vendor's status on ${only("1").id} replaces none`,
      );
    },
  );

  it.each([true, false])(
    "takes the service's word where the item waited, and a condition had said how it moves: %s",
    async (isSaid) => {
      await finished("doing");
      carry(own);
      if (isSaid) {
        await runs(2);
        expect(said()).toContain("(doing)");
      }
      clear();
      await runs(3);
      moved(own, "completed");
    },
  );

  it.each([own, plan])(
    "takes the service's word on %s, whichever request the rewrite is cut off at",
    async (to) => {
      for (let at = 1; ; at += 1) {
        await harness.close();
        await fresh();
        await ran();
        carry(todo);
        await ran();
        clear();
        await ran();
        service.set("1", entry("1", { status: "completed" }));
        carry(to);
        held.entries = [...service.values()];
        held.changes.length = seen.length = 0;
        let requests = 0;
        const code = await harness.cutOff(held, () => (requests += 1) === at);
        seen.push(...sent());
        await runs(2);
        moved(to, to === own ? "completed" : "closed");
        if (code === 0) break;
      }
    },
    120_000,
  );

  it("takes the service's word where that changed as a person emptied the text that held it", async () => {
    seen.length = 0;
    mapText();
    await ran();
    carry(text, true, mapped);
    await ran();
    set("1", { progress: null });
    service.set("1", entry("1", { status: "completed" }));
    await runs(2);
    expect(only("1").properties["progress"]).toBeUndefined();
    carry(own);
    await runs(1);
    moved(own, "completed");
    carry(todo);
    await runs(1);
    carry(own);
    await runs(1);
    moved(own, "completed");
  });

  it("follows the service's next change", async () => {
    await finished();
    clear();
    await runs(1);
    carry(own);
    await runs(1);
    service.set("1", entry("1", { status: "open" }));
    await runs(2);
    expect(only("1").properties["status"]).toBe("open");
    expect(seen).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it.each([
    ["todo", ""],
    ["open", ", or set it to open"],
  ])(
    "is offered as the way that sends nothing where no agreed word is known, beside a word of both types (%s)",
    async (first, or) => {
      harness.server.types.set(
        todo,
        typed(
          todo,
          false,
          [first, "not_started"],
          ["doing", "in_progress"],
          ["done", "completed"],
        ),
      );
      await finished("doing");
      const { paired } = harness.agreement(only("1").id) as {
        paired: Record<string, unknown>;
      };
      delete paired["base"];
      carry(own);
      await runs(2);
      expect(said().split(" move, ")[1]).toBe(
        `clear its status, and set it again once it has moved${or}`,
      );
      clear();
      await runs(3);
      moved(own, "completed");
    },
  );
});

describe("a status that a person clears under a mapping that sends it", () => {
  beforeEach(() => {
    harness.server.types.set(
      todo,
      typed(todo, false, ["open", "not_started"], ["completed", "completed"]),
    );
  });

  it.each([true, false])(
    "is cleared at the service, and stays so on the kind's own type, where a run sent it first: %s",
    async (isSent) => {
      service.set("1", entry("1", { status: "completed" }));
      await ran();
      carry(todo);
      await ran();
      set("1", { status: null });
      if (isSent) {
        await ran();
        expect(sent()).toEqual(["updated 1"]);
      }
      carry(own);
      await ran();
      expect(sent()).toEqual(isSent ? [] : ["updated 1"]);
      await ran();
      expect(sent()).toEqual([]);
      expect(only("1").type).toBe(own);
      expect(only("1").properties["status"] ?? null).toBeNull();
      expect(service.get("1")?.properties["status"] ?? null).toBeNull();
      expect(harness.problems()).toEqual({});
    },
  );

  it("moves onto a type with no status", async () => {
    mapNote();
    await ran();
    carry(todo);
    await ran();
    set("1", { status: null });
    carry(note);
    await ran(2);
    expect(only("1").type).toBe(note);
    expect(harness.server.mapping.rewrites).toEqual([]);
  });
});

it("says a way that works though the rewrite before was cut off at any request", async () => {
  const board = "my.board";
  for (let at = 1; ; at += 1) {
    await harness.close();
    await fresh();
    harness.server.types.set(
      board,
      typed(board, false, ["planned", "not_started"], ["doing", "in_progress"]),
    );
    mapNote();
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    carry(board);
    held.entries = [...service.values()];
    let asked = 0;
    const code = await harness.cutOff(held, () => (asked += 1) === at);
    if (only("1").type === board) set("1", { status: "planned" });
    carry(note);
    await ran(2);
    const [, status] = / move, set it to (\w+)$/.exec(said()) ?? [];
    const properties: Record<string, unknown> = {
      ...only("1").properties,
      status,
    };
    if (status === undefined) delete properties["status"];
    harness.server.rewrite("a:1", properties);
    await ran(2);
    expect(only("1").type, `cut off at ${String(at)}`).toBe(note);
    if (code !== 0) continue;
    expect(at).toBeGreaterThan(10);
    break;
  }
}, 120_000);

describe("a status set just before its kind is first mapped", () => {
  async function completed(): Promise<void> {
    await ran();
    set("1", { status: "completed" });
    carry(todo);
    await ran(2);
  }

  it("lands as the mapping says, and the condition says that it isn't sent", async () => {
    await completed();
    expect(only("1")).toMatchObject({
      type: todo,
      properties: { status: "done" },
    });
    expect(harness.server.mapping.rewrites).toEqual([]);
    expect(sent()).toEqual([]);
    expect(harness.problems()["mapping-status-back:entry"]).toContain(
      only("1").id,
    );
  });

  it("is left out where the type has no status, and a condition says so", async () => {
    mapNote();
    await ran();
    set("1", { status: "completed" });
    carry(note);
    await ran();
    expect(only("1").type).toBe(note);
    expect(harness.problems()[`rewrite-left:${own}:status`]).toContain(
      only("1").id,
    );
  });

  it.each([
    ["at once", 0],
    ["later", 2],
  ])("is sent once the kind is back on its own type %s", async (_, runs) => {
    await ran();
    set("1", { status: "completed" });
    carry(todo);
    await ran(1 + runs);
    expect(only("1").properties["status"]).toBe("done");
    carry(plan);
    await ran(1 + runs);
    expect(only("1").properties["status"]).toBe("closed");
    expect(sent()).toEqual([]);
    carry(own);
    await ran(2);
    expect(only("1")).toMatchObject({
      type: own,
      properties: { status: "completed" },
    });
    expect(service.get("1")?.properties["status"]).toBe("completed");
    expect(harness.problems()).toEqual({});
  });

  it("gives way to the service's later change", async () => {
    await completed();
    service.set("1", {
      ...entry("1", { status: "completed" }),
      changed_at: new Date(harness.server.time + 1000).toISOString(),
    });
    await ran();
    service.set("1", {
      ...entry("1", { status: "open" }),
      changed_at: new Date(harness.server.time + 2000).toISOString(),
    });
    await ran();
    expect(only("1").properties["status"]).toBe("todo");
    carry(own);
    await ran(2);
    expect(only("1")).toMatchObject({
      type: own,
      properties: { status: "open" },
    });
    expect(service.get("1")?.properties["status"]).toBe("open");
  });
});

it("waits where a person chose again a word that the connector had written, and says how it moves", async () => {
  harness.server.types.set(
    todo,
    typed(todo, false, ["open", "not_started"], ["finished", "completed"]),
  );
  await ran();
  carry(todo);
  await ran();
  service.set("1", entry("1", { status: "completed" }));
  await ran();
  set("1", { status: "open" });
  await ran();
  expect(service.get("1")?.properties["status"]).toBe("open");
  set("1", { status: "finished" });
  await ran();
  expect(harness.problems()["mapping-status-back:entry"]).toContain(
    only("1").id,
  );
  carry(own);
  await ran(2);
  expect(only("1")).toMatchObject({
    type: todo,
    properties: { status: "finished" },
  });
  expect(said()).toContain("set it to open, and it takes the vendor's status");
  expect(service.get("1")?.properties["status"]).toBe("open");
});

it.each([todo, text])(
  "takes the status that the service set before a trash, where the restore had to wait and the kind was mapped meanwhile (%s)",
  async (to) => {
    mapText();
    held.duringChange = undefined;
    held.answer = (change) => structuredClone(service.get(linkOf(change)));
    await ran();
    const { id } = only("1");
    service.set("1", entry("1", { status: "completed" }));
    harness.server.trash(id);
    await quiet();
    harness.server.restore(id);
    held.pushFail = { id, error: new Unreachable("limited") };
    await ran();
    held.pushFail = undefined;
    carry(to, true, to === text ? mapped : {});
    await ran(2);
    const { type, properties } = only("1");
    expect([type, properties["status"] ?? properties["progress"]]).toEqual([
      to,
      to === text ? "completed" : "done",
    ]);
    expect(service.get("1")?.properties["status"]).toBe("completed");
  },
);

describe("a status that is mapped onto text", () => {
  beforeEach(mapText);

  it("is sent where the text is a word of the service's", async () => {
    carry(text, false, mapped);
    await ran();
    set("1", { progress: "completed" });
    await ran();
    expect(sent()).toEqual(["updated 1"]);
    expect(service.get("1")?.properties["status"]).toBe("completed");
    await ran();
    expect(sent()).toEqual([]);
  });

  it.each(["completed", "ask Sam"])(
    "is put back as any field is, where the kind only comes in and %s is typed over it",
    async (typed) => {
      held.direction = "in";
      held.carries = [];
      carry(text, false, mapped);
      await ran();
      const { id } = set("1", { progress: typed });
      await ran();
      expect(only("1").properties["progress"]).toBe("open");
      expect(harness.problems()).toHaveProperty([`put-back:${id}`]);
      await ran();
      expect(harness.problems()).toEqual({});
    },
  );

  it("is named where it isn't, and where the service replaces it", async () => {
    carry(text, false, mapped);
    await ran();
    const { id } = set("1", { progress: "ask Sam" });
    await ran(2);
    expect(sent()).toEqual([]);
    expect(said()).toContain(id);
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    expect(only("1").properties["progress"]).toBe("completed");
    expect(harness.problems()[`conflict-lost:${id}`]).toBeDefined();
    await ran();
    expect(harness.problems()).toEqual({});
  });

  it("goes back with the item to the kind's own type, with what changed there meanwhile", async () => {
    await ran();
    carry(text, true, mapped);
    await ran();
    service.set("1", entry("1", { status: "completed" }));
    set("2", { progress: "ask Sam" });
    await ran();
    expect(only("1").properties["progress"]).toBe("completed");
    set("3", { progress: "completed" });
    carry(own);
    await ran();
    expect(sent()).toEqual(["updated 3"]);
    await ran();
    for (const of of ["1", "3"]) {
      expect(only(of)).toMatchObject({
        type: own,
        properties: { status: "completed" },
      });
      expect(service.get(of)?.properties["status"]).toBe("completed");
    }
    expect(only("2")).toMatchObject({
      type: text,
      properties: { progress: "ask Sam" },
    });
    expect(said()).not.toContain("Sam");
  });

  it("takes what the service changed before the rewrite, which was cut off at any request", async () => {
    for (let at = 1; ; at += 1) {
      await harness.close();
      await fresh();
      mapText();
      await ran(2);
      service.set("1", entry("1", { status: "completed" }));
      carry(text, true, mapped);
      held.entries = [...service.values()];
      let asked = 0;
      const code = await harness.cutOff(held, () => (asked += 1) === at);
      await ran(3);
      expect(only("1"), `cut off at ${String(at)}`).toMatchObject({
        type: text,
        properties: { progress: "completed" },
      });
      expect(service.get("1")?.properties["status"]).toBe("completed");
      if (code !== 0) continue;
      expect(at).toBeGreaterThan(10);
      break;
    }
  }, 120_000);

  it("goes back as the service has it where the text was written before the kit read it as a status", async () => {
    await ran();
    carry(text, true, mapped);
    await ran();
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    const kept = harness.server.agreements.get(only("1").id);
    expect(kept?.record).toHaveProperty("paired");
    Reflect.deleteProperty(kept?.record ?? {}, "paired");
    carry(own);
    await ran(2);
    expect(only("1")).toMatchObject({
      type: own,
      properties: { status: "completed" },
    });
    expect(service.get("1")?.properties["status"]).toBe("completed");
  });

  it("is sent and named the same way where the kind's own status is an enum", async () => {
    const enumType = {
      ...ownType,
      fields: {
        ...(ownType["fields"] as Record<string, unknown>),
        status: { type: "enum", enum_values: ["open", "closed"] },
      },
    };
    held.kindType = enumType as never;
    harness.server.types.set(own, enumType);
    await ran();
    carry(text, true, mapped);
    await ran();
    set("1", { progress: "closed" });
    set("2", { progress: "waiting" });
    await ran();
    expect(sent()).toEqual(["updated 1"]);
    expect(service.get("1")?.properties["status"]).toBe("closed");
    expect(service.get("2")?.properties["status"]).toBe("open");
    expect(said()).toContain(only("2").id);
    expect(said()).toContain("write it as it is there: open or closed.");
    set("2", { progress: "closed" });
    carry(own);
    await ran(2);
    expect(["1", "2"].map((of) => only(of))).toMatchObject([
      { type: own, properties: { status: "closed" } },
      { type: own, properties: { status: "closed" } },
    ]);
    expect(service.get("2")?.properties["status"]).toBe("closed");
  });

  it("isn't sent where it's cleared", async () => {
    carry(text, false, mapped);
    service.set("1", entry("1", { status: "completed" }));
    await ran();
    const { id, properties } = only("1");
    const rest = { ...properties };
    delete rest["progress"];
    harness.server.rewrite("a:1", rest);
    await ran();
    expect(sent()).toEqual([]);
    expect(said()).toContain(id);
  });
});

it("says nothing of the service's word on an item that its kind's mapping would give another", async () => {
  harness.server.types.set(
    own,
    typed(
      own,
      true,
      ["open", "not_started"],
      ["completed", "completed"],
      ["canceled", "completed"],
    ),
  );
  held.kindType = harness.server.types.get(own) as never;
  service.set("1", entry("1", { status: "canceled" }));
  await ran();
  carry(todo, false);
  await ran(2);
  expect(only("1")).toMatchObject({
    type: own,
    properties: { status: "canceled" },
  });
  expect(harness.problems()).toEqual({});
  ask();
  await ran(2);
  expect(only("1")).toMatchObject({
    type: todo,
    properties: { status: "done" },
  });
  expect(harness.problems()).toEqual({});
});

it("keeps a finer status than the service's on the kind's own type where the new type has no place for it", async () => {
  harness.server.types.set(
    own,
    typed(
      own,
      true,
      ["open", "not_started"],
      ["started", "in_progress"],
      ["completed", "completed"],
    ),
  );
  held.kindType = harness.server.types.get(own) as never;
  held.readBack = { started: "open" };
  await ran();
  set("1", { status: "started" });
  await ran();
  service.set("1", entry("1"));
  await ran();
  carry(plan);
  await ran();
  expect(only("1")).toMatchObject({
    type: own,
    properties: { status: "started" },
  });
  expect(only("2")).toMatchObject({
    type: plan,
    properties: { status: "planned" },
  });
});

it("goes on where another item's link was typed on an archived one, whose status was set while its kind was off", async () => {
  const { server, clock } = harness;
  const later = async (times = 1): Promise<void> => {
    for (let at = 0; at < times; at += 1) {
      await ran();
      server.advance(60_000);
      clock.advance(60_000);
    }
  };
  await later();
  const { id } = only("2");
  carry(own, false, { enabled: false });
  await later();
  set("2", { status: "completed" });
  await later();
  carry(own, false);
  await later();
  service.delete("2");
  server.transition(id, "archived");
  await later();
  carry(todo);
  await later(2);
  set("2", { vendor_id: "1" });
  carry(own);
  await later(4);
  expect(only("2")).toMatchObject({
    id,
    type: own,
    state: "archived",
    properties: { status: "completed", vendor_id: "2" },
  });
  expect(only("1").properties["vendor_id"]).toBe("1");
  expect(harness.problems()).toHaveProperty([`edit-left:${id}`]);
});

// An earlier beginning settled the item but for what no run could then read.
describe("an item that waits and was settled in part, once its kind is turned off and on again", () => {
  const pass = (): void => {
    harness.server.advance(60_000);
    harness.clock.advance(60_000);
  };
  const passed = async (): Promise<void> => {
    await ran();
    pass();
  };
  const off = async (): Promise<void> => {
    carry(own, false, { enabled: false });
    await passed();
  };
  async function inPart(way: string, isRestored: boolean): Promise<string> {
    const { id } = await twoWait();
    pass();
    const isBinned = way === "in the bin with an edit";
    if (isBinned) {
      if (!isRestored) await off();
      harness.server.edit(id, { note: "mine" });
      harness.server.trash(id);
    } else Reflect.deleteProperty(harness.kept(), "landedUnder");
    if (isRestored) harness.server.restoreElsewhere();
    else {
      if (!isBinned) await off();
      carry(own, false);
    }
    pass();
    await passed();
    if (isBinned) {
      harness.server.restore(id);
      await passed();
      expect(sent()).toEqual(["restored 1"]);
    }
    expect(harness.agreement(id)?.["settled"]).toMatch(/^fields/);
    return id;
  }
  const act = {
    "a trash": (id: string) => harness.server.trash(id),
    "an archive": (id: string) => harness.server.transition(id, "archived"),
  };
  const ways = ["in the bin with an edit", "under a mapping that no run kept"];

  it.each(
    ways.flatMap((way) =>
      [false, true].flatMap((isRestored) =>
        (["a trash", "an archive"] as const).map(
          (deed) => [way, isRestored, deed] as const,
        ),
      ),
    ),
  )(
    "keeps what was done meanwhile in Marfa alone, and says so (%s, after a restore: %s, %s)",
    async (way, isRestored, deed) => {
      const id = await inPart(way, isRestored);
      await off();
      act[deed](id);
      carry(own, false);
      for (let at = 0; at < 2; at += 1) {
        await passed();
        expect(sent()).toEqual([]);
        expect(`from-before:${own}` in harness.problems()).toBe(at === 0);
      }
    },
  );

  it.each(ways)(
    "keeps it there too, and sends what is done once it's settled, whichever request the run that turns it on is cut off at (%s)",
    async (way) => {
      let settledBy = 0;
      for (let at = 1; ; at += 1) {
        await harness.close();
        await fresh();
        const id = await inPart(way, false);
        await off();
        act["an archive"](id);
        carry(own, false);
        let requests = 0;
        held.changes.length = 0;
        const code = await harness.cutOff(held, () => (requests += 1) === at);
        expect([at, sent()]).toEqual([at, []]);
        if (code === 0) break;
        pass();
        const isSettled = harness.agreement(id)?.["state"] === "archived";
        if (isSettled) {
          settledBy += 1;
          harness.server.trash(id);
        }
        await passed();
        expect([at, sent()]).toEqual([at, isSettled ? ["trashed 1"] : []]);
      }
      expect(settledBy).toBeGreaterThan(0);
    },
  );
});
