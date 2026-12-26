import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import type { KindMapping, StatusField } from "../src/mapping.js";
import {
  Harness,
  linkedType,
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

let asked = 0;
function carry(type: string, rewrite = true, more: Partial<KindMapping> = {}) {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = { enabled: true, target_type: type, ...more };
  harness.server.saveMapping();
  if (rewrite) ask();
}
function ask(): void {
  const { mapping } = harness.server;
  asked += 1;
  mapping.rewrites.push({
    number: asked,
    version: mapping.version,
    kinds: ["entry"],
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
    await ran(2);
    expect(sent()).toEqual([]);
    expect(said()).toContain(id);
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

  it("isn't sent by a link that a person typed", async () => {
    const { id } = await waiting();
    set("1", { vendor_id: "2" });
    await ran();
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${id}`]).toBeDefined();
    expect(only("2").type).toBe(own);
  });

  it("is sent once a rewrite is asked for, where the kind left with none", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    carry(own, false);
    // Read by what changed alone, so the item doesn't come in again meanwhile.
    held.entries = [];
    held.changes.length = 0;
    harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent()).toEqual([]);
    ask();
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent()).toEqual(["purged 1"]);
  });

  it("is sent once the kind is back on the type, where runs passed it meanwhile", async () => {
    await ran();
    carry(todo);
    await ran();
    const { id } = only("1");
    carry(own, false);
    // Read by what changed alone, so the item doesn't come in again meanwhile.
    held.entries = [];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent()).toEqual([]);
    carry(todo, false);
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent()).toEqual(["purged 1"]);
  });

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
  it("is kept by a service that declines its purge, and the reason is said", async () => {
    const { id } = await waiting();
    harness.server.trash(id);
    await ran();
    expect(said()).toContain(`${id} in the bin on ${todo}`);
    harness.server.purgeById(id);
    held.pushFail = { id, error: new Declined("it stays at the service") };
    await ran();
    expect(said()).toContain("it stays at the service");
    await ran();
    expect(titled("1")).toEqual([]);
    expect(harness.server.mapping.rewrites).toEqual([]);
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

  it.each([
    ["refused", new Refused("no")],
    ["limited", new Unreachable("later")],
  ] as const)(
    "holds it back where its trash was %s before the kind left",
    async (_, error) => {
      await ran();
      carry(todo);
      await ran();
      const { id } = only("1");
      harness.server.trash(id);
      held.pushFail = { id, error };
      await ran();
      carry(own);
      await ran(2);
      expect(said()).toContain(id);
      harness.server.purgeById(id);
      await ran();
      expect(sent()).toEqual(["purged 1"]);
      await ran();
      expect(harness.server.mapping.rewrites).toEqual([]);
    },
  );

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
  const forget = (): void => {
    harness.server.states.set("test", {
      ...harness.server.states.get("test"),
      leftRows: undefined,
      buried: undefined,
      agreedSince: undefined,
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

  it("isn't sent by a link that a person had typed", async () => {
    const id = await waited("2");
    harness.server.trash(id);
    harness.server.purgeById(id);
    await ran();
    expect(sent()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${id}`]).toBeDefined();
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

  it.each(["open", "completed"])(
    "waits, and moves with the service's word once it's set as the condition says, where the service holds %s",
    async (status) => {
      await ran();
      carry(todo);
      await ran();
      set("1", { status: "done" });
      await ran();
      service.set("1", entry("1", { status }));
      await ran();
      carry(own);
      await ran(2);
      expect(only("1")).toMatchObject({
        type: todo,
        properties: { status: "done" },
      });
      set("1", { status: way("1") });
      await ran(2);
      expect(only("1")).toMatchObject({ type: own, properties: { status } });
      expect(sent()).toEqual([]);
      expect(service.get("1")?.properties["status"]).toBe(status);
      expect(harness.problems()).toEqual({});
    },
  );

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
    for (let of = 4; of <= 6; of += 1)
      harness.server.trash(only(String(of)).id);
    await ran();
    expect(said()).toMatch(
      /: \S+, \S+ and 1 more in the bin on my\.todo .* of (\S+ \(doing\),? ){2}and 1 more\. To let one move/,
    );
    expect(said()).not.toContain("…");
  });

  it("waits where the new type has no status, and the rest move", async () => {
    harness.server.types.set("my.note", {
      ...linkedType,
      id: "my.note",
      link_field: undefined,
    });
    await ran();
    carry(todo);
    await ran();
    set("1", { status: "doing" });
    await ran();
    carry("my.note");
    await ran();
    expect([only("1").type, only("2").type]).toEqual([todo, "my.note"]);
    expect(only("2").properties["status"]).toBeUndefined();
    set("1", { status: way("1") });
    await ran();
    expect(only("1").type).toBe("my.note");
  });
});

describe("a status that is mapped onto text", () => {
  const text = "my.text";
  const mapped: Partial<KindMapping> = {
    fields: { title: { from: "title" }, progress: { from: "status" } },
  };
  beforeEach(() => {
    harness.server.types.set(text, {
      ...linkedType,
      id: text,
      link_field: undefined,
      fields: { title: { type: "string" }, progress: { type: "string" } },
    });
  });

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
