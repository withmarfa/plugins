import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry } from "../src/define.js";
import type { StatusField } from "../src/mapping.js";
import { Refused } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Request, Row } from "./scripted-server.js";

let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const own = linkedType.id;
const blocks = "test.blocks";

const entry = (name: string): Entry => ({
  source_id: name,
  properties: { title: `Thing ${name}`, vendor_id: `v-${name}` },
  tags: ["a", "b"],
  favorite: false,
  connections: {
    [blocks]: ["end", "hub"].includes(name) ? [] : [{ type: own, id: "v-hub" }],
  },
});

const id = (name: string): string => harness.server.row(name).id;
const said = (): string =>
  Object.entries(harness.problems())
    .map(([key, message]) => `${key}: ${message}`)
    .join("\n");

// What each change asks of the vendor, by the thing it is of.
const asked = (): string[] =>
  held.changes
    .splice(0)
    .map(({ kind, item, changed, tags, favorite, connections }) =>
      [
        kind,
        item.properties["vendor_id"] ?? item.properties["title"],
        ...[...changed].sort(),
        ...(tags?.added ?? []).map((tag) => `+${tag}`),
        ...(tags?.removed ?? []).map((tag) => `-${tag}`),
        ...(favorite === undefined ? [] : [`favorite:${String(favorite)}`]),
        ...(connections?.[blocks]?.added ?? []).map(() => "+connection"),
        ...(connections?.[blocks]?.removed ?? []).map(() => "-connection"),
      ].join(" "),
    )
    .sort();

async function run(): Promise<string[]> {
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return asked();
}

// The archive's log and agreements stand as they are, under another name.
const restore = (): void => {
  harness.server.instanceId = "another-instance";
};

async function things(...names: string[]): Promise<void> {
  harness.server.grants = {
    type_permissions: { [own]: "write" },
    edge_permissions: { [blocks]: "write" },
  };
  held = vendor(names.map(entry));
  held.tagKind = { tags: true, favorite: true };
  held.connections = [
    {
      id: blocks,
      cardinality: "many-to-many",
      from_type_constraints: [own],
      to_type_constraints: [own],
    },
  ];
  held.vendorIdFor = (change) =>
    change.kind === "created" ? `v-${change.item.id}` : undefined;
  await run();
}

interface Deed {
  readonly name: string;
  readonly act: (name: string) => unknown;
  // Of the thing `x`.
  readonly sent: string;
}
const deeds: readonly Deed[] = [
  {
    name: "an edit",
    act: (name) => harness.server.edit(id(name), { title: `My ${name}` }),
    sent: "updated v-x title",
  },
  {
    name: "a tag",
    act: (name) => {
      harness.server.setTags(id(name), ["a", "b", "mine"]);
    },
    sent: "updated v-x +mine",
  },
  {
    name: "a favorite",
    act: (name) => {
      harness.server.setTags(id(name), ["a", "b", "favorite"]);
    },
    sent: "updated v-x favorite:true",
  },
  {
    name: "a connection",
    act: (name) => harness.server.drawEdge(id(name), id("end"), blocks),
    sent: "updated v-x +connection",
  },
  {
    name: "a removed connection",
    act: (name) => {
      const edge = harness.server.edges.find(
        ({ from_id, to_id }) => from_id === id(name) && to_id === id("hub"),
      );
      harness.server.removeEdge(edge?.id ?? "");
    },
    sent: "updated v-x -connection",
  },
  {
    name: "an archive",
    act: (name) => harness.server.transition(id(name), "archived"),
    sent: "archived v-x",
  },
  {
    name: "a trash",
    act: (name) => harness.server.trash(id(name)),
    sent: "trashed v-x",
  },
  {
    name: "a purge",
    act: (name) => {
      harness.server.trash(id(name));
      harness.server.purge(name);
      held.entries = held.entries.filter((one) => one.source_id !== name);
    },
    sent: "purged v-x",
  },
  {
    name: "a new item",
    act: (name) =>
      harness.server.insert(`made-${name}`, { title: `v-${name}` }, own, "me"),
    sent: "created v-x title favorite:false",
  },
];
const act = (deed: string, name: string): void => {
  deeds.find((one) => one.name === deed)?.act(name);
};
const sentOf = ({ sent }: Deed, name: string): string =>
  sent.replace("v-x", `v-${name}`);

const waits: [string, () => Promise<void>][] = [
  ["no run had read", () => Promise.resolve()],
  [
    "the vendor had not answered",
    async () => {
      held.unreachable = new Set(harness.server.rows.map((row) => row.id));
      for (const { item } of held.changes) held.unreachable.add(item.id);
      held.duringChange = ({ item }) => held.unreachable?.add(item.id);
      await run();
      held.unreachable = undefined;
      held.duringChange = undefined;
    },
  ],
  [
    "the vendor had refused",
    async () => {
      held.refused = {
        get: () => "no",
        has: () => true,
      } as unknown as Map<string, string>;
      await run();
      held.refused = undefined;
      harness.clock.advance(48 * 3_600_000);
      harness.server.advance(48 * 3_600_000);
    },
  ],
];

describe("on a Marfa restored from a backup", () => {
  describe.each(waits)("what %s", (_how, wait) => {
    it.each(
      deeds.flatMap((deed) =>
        [true, false].map((journaled) => ({ ...deed, journaled })),
      ),
    )(
      "is not sent: $name (journaled: $journaled)",
      async ({ journaled, ...deed }) => {
        await things("one", "two", "end", "hub");
        held.journaled = journaled;
        deed.act("one");
        await wait();
        held.changes = [];

        restore();
        expect(await run()).toEqual([]);
        const first = said();
        expect(await run()).toEqual([]);
        expect(first).toContain("backup");
        expect(first).not.toMatch(/mapped|turned on|no longer holds/);

        deed.act("two");
        expect(await run()).toEqual([sentOf(deed, "two")]);
      },
    );
  });

  // Waits in the backup, and is not the same row as what is done here since,
  // but for one with an edit of each.
  async function waiting(journaled: boolean): Promise<void> {
    await things(
      ...deeds.flatMap((_, at) => [`old${String(at)}`, `new${String(at)}`]),
      "both",
      "end",
      "hub",
    );
    held.journaled = journaled;
    for (const [at, deed] of deeds.entries()) deed.act(`old${String(at)}`);
    harness.server.edit(id("both"), { title: "Old" });
    await waits[1]?.[1]();
    held.changes = [];
    restore();
  }
  function doHere(): string[] {
    for (const [at, deed] of deeds.entries()) deed.act(`new${String(at)}`);
    harness.server.edit(id("both"), { note: "New" });
    return [
      ...deeds.map((deed, at) => sentOf(deed, `new${String(at)}`)),
      "updated v-both note",
    ].sort();
  }
  const isSave = ({ method, path }: Request): boolean =>
    path.endsWith("/state")
      ? method === "PUT"
      : method === "POST" && path.endsWith("/agreements");
  // Down from this save on, before or after Marfa took it.
  const stopAt = (at: number, taken: boolean): Promise<number> => {
    let saves = 0;
    return harness.cutOff(held, (request) => {
      if (isSave(request)) saves += 1;
      if (taken && saves === at && request.path.endsWith("/state")) {
        harness.server.loseStateAnswer = true;
        return false;
      }
      return saves > at || (saves === at && !taken);
    });
  };

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    "sends what is done here alone, wherever two runs stop (journaled: %s, the save landed: %s)",
    async (journaled, taken) => {
      const stopped = async (first: number, second: number) => {
        await harness.close();
        harness = await Harness.create();
        await waiting(journaled);
        const codes = [await stopAt(first, taken)];
        const isHere = harness.kept()["instance"] === "another-instance";
        const here = doHere();
        codes.push(await stopAt(second, taken));
        expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
        expect(await harness.twoWay(held)).toBe(0);
        // A create that a run stopped after can be followed by its fields.
        const sent = asked().filter((one) => !one.startsWith("updated v-0190"));
        const at = `stopped at ${String(first)} and ${String(second)}`;
        expect([at, ...new Set(sent)]).toEqual([at, ...(isHere ? here : [])]);
        return codes;
      };
      let first = 1;
      while ((await stopped(first, Infinity))[0] !== 0) first += 1;
      let second = 1;
      while ((await stopped(2, second))[1] !== 0) second += 1;
      expect(Math.min(first, second)).toBeGreaterThan(5);
    },
    60_000,
  );
});

describe("where a kind's items can't be settled at once", () => {
  const todo = "my.todo";
  const typed = (
    type: string,
    link: boolean,
    ...words: [string, string][]
  ): Record<string, unknown> => {
    const { link_field, ...rest } = linkedType;
    return {
      ...rest,
      ...(link && { link_field }),
      id: type,
      fields: {
        ...linkedType.fields,
        status: {
          type: "status",
          status_values: words.map(([value, group]) => ({ value, group })),
        } as unknown as StatusField,
      },
    };
  };
  const ownType = typed(
    own,
    true,
    ["open", "not_started"],
    ["completed", "completed"],
  );
  const at = (name: string): Entry => ({
    source_id: name,
    properties: {
      title: `Thing ${name}`,
      vendor_id: `v-${name}`,
      status: "open",
    },
  });
  const row = (name: string): Row => {
    const found = harness.server.rows.find(
      ({ properties }) => properties["title"] === `Thing ${name}`,
    );
    if (found === undefined) throw new Error(`no item for ${name}`);
    return found;
  };

  let asks = 0;
  function map(type: string, enabled = true): void {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled, target_type: type };
    harness.server.saveMapping();
  }
  function rewrite(): void {
    const { mapping } = harness.server;
    asks += 1;
    mapping.rewrites.push({
      number: asks,
      version: mapping.version,
      kinds: ["entry"],
      requested_at: "2026-09-25T09:00:00.000Z",
    });
  }
  async function kinds(...names: string[]): Promise<void> {
    held = vendor(names.map(at));
    held.kindType = ownType as never;
    held.kindFields = [...testFields, "status"];
    held.vendorIdFor = (change) =>
      change.kind === "created" ? `v-${change.item.id}` : undefined;
    harness.server.types.set(own, ownType);
    harness.server.types.set(
      todo,
      typed(
        todo,
        false,
        ["todo", "not_started"],
        ["doing", "in_progress"],
        ["done", "completed"],
      ),
    );
    await run();
  }
  // The kind's own type has no word for `doing`, so the item stays.
  async function left(...names: string[]): Promise<void> {
    await kinds(...names);
    map(todo);
    rewrite();
    await run();
    for (const name of names)
      harness.server.edit(row(name).id, { status: "doing" });
    await run();
    map(own);
    rewrite();
    await run();
    for (const name of names) expect(row(name).type).toBe(todo);
  }

  it("sends no edit from the backup of an item that waits on a type its kind left, once it moves, and one made since", async () => {
    await left("one", "two", "three");
    for (const name of ["one", "two", "three"])
      harness.server.edit(row(name).id, { note: "Old" });
    await run();
    held.entries = [
      at("one"),
      ...[at("two"), at("three")].map((one) => ({
        ...one,
        properties: { ...one.properties, note: "Newer" },
      })),
    ];
    restore();
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    harness.server.edit(row("one").id, { status: "todo" });
    harness.server.edit(row("two").id, { status: "todo", note: "Mine" });
    harness.server.edit(row("three").id, { status: "todo" });
    expect(await run()).toEqual(["updated v-two note"]);
    expect(row("one").type).toBe(own);
    expect(row("three").properties["note"]).toBe("Newer");
    expect(said()).toContain(`note on ${row("one").id} waited in the backup`);
    expect(await run()).toEqual([]);
    harness.server.edit(row("one").id, { note: "Mine too" });
    expect(await run()).toEqual(["updated v-one note"]);
  });

  it("says that the vendor may hold an item trashed on such a type, and sends no purge of it but one made since", async () => {
    await left("one", "two");
    harness.server.trash(row("one").id);
    restore();
    expect(await run()).toEqual([]);
    expect(said()).toContain(`${row("one").id} in the bin on ${todo}`);
    harness.server.trash(row("two").id);
    harness.server.purgeById(row("two").id);
    harness.server.purgeById(row("one").id);
    held.entries = [];
    expect(await run()).toEqual(["purged v-two"]);
  });

  it("says that it can't send the purge of an item on such a type that no run here had read", async () => {
    await left("one");
    // Marfa closes the type to the connector until a rewrite is asked for.
    harness.server.mapping.rewrites = [];
    restore();
    expect(await run()).toEqual([]);
    const { id: gone } = row("one");
    harness.server.trash(gone);
    harness.server.purgeById(gone);
    held.entries = [];
    rewrite();
    expect(await run()).toEqual([]);
    expect(said()).toContain(`the purge of ${gone} is not carried`);
  });

  it.each([true, false])(
    "sends nothing that waited of a kind that was off at the first run, once it is on (journaled: %s)",
    async (journaled) => {
      await kinds("one", "two", "three");
      held.journaled = journaled;
      const made = harness.server.insert("made", { title: "Made" }, own, "me");
      harness.server.edit(row("one").id, { note: "Old" });
      harness.server.trash(row("two").id);
      held.unreachable = new Set(harness.server.rows.map((one) => one.id));
      expect(await run()).toHaveLength(3);
      held.unreachable = undefined;
      map(own, false);
      restore();
      expect(await run()).toEqual([]);
      harness.server.edit(row("three").id, { note: "While off" });
      map(own);
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      expect(said()).toContain("from before the kind was last turned on");
      expect(said()).not.toContain("backup");
      harness.server.edit(made.id, { note: "Mine" });
      harness.server.edit(row("three").id, { note: "Mine" });
      expect((await run()).map((one) => one.split(" ")[0])).toEqual([
        "created",
        "updated",
      ]);
    },
  );

  it("sends nothing that waited as later rewrites move the items on and back", async () => {
    await kinds("one", "two");
    harness.server.types.set(
      todo,
      typed(todo, false, ["open", "not_started"], ["completed", "completed"]),
    );
    harness.server.edit(row("one").id, { status: "completed", note: "Old" });
    restore();
    expect(await run()).toEqual([]);
    for (const type of [todo, own]) {
      map(type);
      rewrite();
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      expect(row("one").type).toBe(type);
      expect(row("one").properties).toMatchObject({
        status: "completed",
        note: "Old",
      });
      expect(said()).toMatch(/to (note, status|status, note) on .* waited in/);
    }
  });

  const offAndOn = async (): Promise<void> => {
    map(todo, false);
    await run();
    map(todo);
  };
  it.each([
    [
      "in the backup",
      async () => {
        await Promise.resolve();
        restore();
      },
      "waited in the backup",
    ],
    ["before the kind was turned on", offAndOn, "is from before the kind"],
  ])(
    "sends no status held %s for want of a word, once the kind has it",
    async (_when, begin, why) => {
      await kinds("one", "two");
      map(todo);
      rewrite();
      await run();
      harness.server.edit(row("one").id, { status: "doing" });
      await run();
      expect(said()).toContain("mapping-status-back");
      await begin();
      expect(await run()).toEqual([]);
      harness.server.edit(row("two").id, { status: "doing" });
      expect(await run()).toEqual([]);
      harness.server.types.set(
        own,
        typed(
          own,
          true,
          ["open", "not_started"],
          ["doing", "in_progress"],
          ["completed", "completed"],
        ),
      );
      held.kindType = harness.server.types.get(own) as never;
      map(own);
      rewrite();
      expect(await run()).toEqual(["updated v-two status"]);
      expect(await run()).toEqual([]);
      expect(row("one").properties["status"]).toBe("doing");
      expect(said()).toContain(`status on ${row("one").id} ${why}`);
    },
  );
});

it("sends what waited where the same Marfa is restored over itself or moved", async () => {
  await things("one", "two", "three", "end", "hub");
  held.journaled = true;
  act("an edit", "one");
  harness.server.trash(id("two"));
  held.unreachable = new Set(harness.server.rows.map((row) => row.id));
  await run();
  held.unreachable = undefined;
  // It answers under its own name, as it did.
  const waited = await run();
  expect(waited).toContain("updated v-one title");
  expect(waited).toContain("trashed v-two");
  expect(said()).not.toContain("backup");
});

// The first run on the restored Marfa stops before it reads a row.
async function restoreAsTheVendorWaits(): Promise<void> {
  harness.kept()["outboundRetryAt"] = new Date(
    harness.clock.now().getTime() + 3_600_000,
  ).toISOString();
  restore();
  expect(await harness.twoWay(held)).not.toBe(0);
}

it("sends an edit made here of an item then trashed, once it's restored, and none from the backup", async () => {
  await things("one", "two");
  act("an edit", "two");
  await restoreAsTheVendorWaits();
  act("an edit", "one");
  act("a trash", "one");
  act("a trash", "two");
  harness.clock.advance(2 * 3_600_000);
  expect(await run()).toEqual(["trashed v-one", "trashed v-two"]);
  expect(await run()).toEqual([]);
  harness.server.restore(id("one"));
  harness.server.restore(id("two"));
  expect(await run()).toEqual(["restored v-one title", "restored v-two"]);
  expect(said()).toContain(`title on ${id("two")} waited in the backup`);
  expect(said()).not.toContain(`title on ${id("one")}`);
});

it("goes on as before where the vendor's wait stops the first run", async () => {
  await things("one", "two");
  await restoreAsTheVendorWaits();
  act("an edit", "one");
  act("a trash", "two");
  harness.clock.advance(2 * 3_600_000);
  expect(await run()).toEqual(["trashed v-two", "updated v-one title"]);
});

it("says a refusal from the backup as what waited there", async () => {
  await things("one");
  act("an edit", "one");
  held.pushFail = { id: id("one"), error: new Refused("no") };
  await run();
  held.pushFail = undefined;
  restore();
  await run();
  await run();
  expect(said()).toBe(
    `edit-left:${id("one")}: the change made in Marfa to title on ${id("one")} waited in the backup that this Marfa was restored from, so it is not sent unless it is changed to another value`,
  );
});
