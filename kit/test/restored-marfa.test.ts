import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agreement } from "../src/agreement.js";
import type { Entry, Item } from "../src/define.js";
import type { StatusField } from "../src/mapping.js";
import type { Edge, TaggedRow } from "../src/marfa.js";
import { keyHash, packed } from "../src/holds.js";
import { packPositions } from "../src/purges.js";
import {
  asItStands,
  standingAt,
  stateBefore,
  takeOver,
  writtenSince,
  type Written,
} from "../src/restored.js";
import { Refused, type Spec } from "../src/rows.js";
import { settleRow } from "../src/settling.js";
import { fittedState, stateCap, type Kept } from "../src/store.js";
import {
  Harness,
  linkedType,
  noteType,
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

const restore = (): void => {
  harness.server.restoreElsewhere();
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
  // Marfa shows when it was done without its log.
  readonly dated?: true;
}
const deeds: readonly Deed[] = [
  {
    name: "an edit",
    act: (name) => harness.server.edit(id(name), { title: `My ${name}` }),
    sent: "updated v-x title",
    dated: true,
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
    dated: true,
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
    dated: true,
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
    dated: true,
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
        const here = doHere();
        codes.push(await stopAt(second, taken));
        expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
        expect(await harness.twoWay(held)).toBe(0);
        // A create that a run stopped after can be followed by its fields.
        const sent = asked().filter((one) => !one.startsWith("updated v-0190"));
        const at = `stopped at ${String(first)} and ${String(second)}`;
        expect([at, ...new Set(sent)]).toEqual([at, ...here]);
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
    expect(harness.problems()[`restored-binned:${own}`]).toContain(
      row("one").id,
    );
    harness.server.trash(row("two").id);
    harness.server.purgeById(row("two").id);
    harness.server.purgeById(row("one").id);
    held.entries = [];
    expect(await run()).toEqual(["purged v-two"]);
  });

  it.each([true, false])(
    "sends no trash from the backup of an item on a type that its kind left and is mapped back to (left by the backup: %s)",
    async (isLeft) => {
      await kinds("one", "two", "three");
      map(todo);
      rewrite();
      await run();
      harness.server.trash(row("one").id);
      const leave = (): void => {
        map(own);
        rewrite();
      };
      if (isLeft) {
        leave();
        held.unreachable = new Set([row("one").id]);
        await run();
        held.unreachable = undefined;
      }
      restore();
      if (!isLeft) leave();
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      map(todo);
      rewrite();
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      harness.server.trash(row("two").id);
      expect(await run()).toEqual(["trashed v-two"]);
    },
  );

  it("sends no tag from the backup of such an item, once it's out of the bin", async () => {
    await kinds("one");
    held.tagKind = { tags: true, favorite: true };
    held.entries = [{ ...at("one"), tags: ["a"], favorite: false }];
    await run();
    map(todo);
    rewrite();
    await run();
    const { id: one } = row("one");
    harness.server.setTags(one, ["a", "old"]);
    harness.server.trash(one);
    held.unreachable = new Set([one]);
    await run();
    held.unreachable = undefined;
    held.changes = [];
    restore();
    map(own);
    rewrite();
    expect(await run()).toEqual([]);
    map(todo);
    rewrite();
    expect(await run()).toEqual([]);
    harness.server.restore(one);
    expect(await run()).toEqual(["restored v-one"]);
    expect(await run()).toEqual([]);
    harness.server.setTags(one, ["a", "old", "new"]);
    expect(await run()).toEqual(["updated v-one +new"]);
  });

  it("settles such an item in the bin once, so an edit made there waits and is sent once it's out", async () => {
    await kinds("one");
    map(todo);
    rewrite();
    await run();
    const { id: one } = row("one");
    harness.server.trash(one);
    pass(hour);
    restore();
    pass(hour);
    for (const type of [own, todo]) {
      map(type);
      rewrite();
      expect(await run()).toEqual([]);
    }
    harness.server.edit(one, { note: "Mine" });
    for (let time = 0; time < 2; time += 1) {
      expect(await run()).toEqual([]);
      expect(harness.agreement(one)).toHaveProperty("waiting.note");
    }
    harness.server.restore(one);
    expect(await run()).toEqual(["restored v-one note"]);
  });

  it("sends the purge of an item on such a type that no run here had read", async () => {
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
    expect(await run()).toEqual(["purged v-one"]);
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
      expect(said()).not.toContain("restored-");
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

  // So that a status goes both ways there.
  const sameWords = (): void => {
    harness.server.types.set(
      todo,
      typed(todo, false, ["open", "not_started"], ["completed", "completed"]),
    );
  };
  it("sends nothing that waited as later rewrites move the items on and back", async () => {
    await kinds("one", "two");
    sameWords();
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

  it("sends what is done before the first run of items that this run moves, and nothing that waited", async () => {
    await kinds("one", "two", "three", "four", "end");
    sameWords();
    held.gone = new Map([[row("four").id, "v-again"]]);
    harness.server.trash(row("four").id);
    await run();
    harness.server.restore(row("four").id);
    held.remakeFail = { id: row("four").id, error: new Error("ended here") };
    expect(await harness.twoWay(held)).not.toBe(0);
    held.remakes = [];
    harness.server.edit(row("one").id, { status: "completed" });
    harness.server.edit(row("two").id, { note: "Old" });
    map(todo);
    rewrite();
    restore();
    pass(hour);
    harness.server.edit(row("two").id, { note: "Mine" });
    harness.server.edit(row("three").id, { status: "completed" });
    pass(hour);
    expect(await run()).toEqual([
      "updated v-three status",
      "updated v-two note",
    ]);
    expect(await run()).toEqual([]);
    expect(held.remakes).toEqual([]);
    expect(row("one").type).toBe(todo);
    expect(row("one").properties["status"]).toBe("completed");
    expect(said()).toContain(`status on ${row("one").id} waited in the backup`);
  });

  it("sends no remake that got no answer in the backup of an item that a rewrite there was moving", async () => {
    await kinds("one");
    const { id: moving } = row("one");
    held.gone = new Map([[moving, "v-again"]]);
    harness.server.trash(moving);
    await run();
    harness.server.restore(moving);
    held.remakeFail = { id: moving, error: new Error("ended here") };
    expect(await harness.twoWay(held)).not.toBe(0);
    map(todo);
    rewrite();
    for (let at = 1; harness.kept()["moving"] === undefined; at += 1) {
      let saves = 0;
      await harness.cutOff(held, ({ method, path }) => {
        if (method === "PUT" && path.endsWith("/state")) saves += 1;
        return saves > at;
      });
    }
    expect(harness.agreement(moving)).toHaveProperty("attempted");
    held.remakes = [];
    held.entries = [];
    restore();
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    expect(row("one").type).toBe(todo);
    expect(held.remakes).toEqual([]);
  });

  it.each([true, false])(
    "still says that a status waited in the backup where its item moves to a type with another word for it (settled first: %s)",
    async (settledFirst) => {
      await kinds("one");
      harness.server.edit(row("one").id, { status: "completed" });
      if (settledFirst) {
        restore();
        expect(await run()).toEqual([]);
      }
      map(todo);
      rewrite();
      if (!settledFirst) restore();
      for (const [type, word, says] of [
        [todo, "done", "mapping-status-back:entry"],
        [own, "completed", `status on ${row("one").id} waited in the backup`],
      ] as const) {
        if (type === own) {
          map(own);
          rewrite();
        }
        expect(await run()).toEqual([]);
        expect(await run()).toEqual([]);
        expect(row("one").properties["status"]).toBe(word);
        expect(said()).toContain(says);
      }
      harness.server.edit(row("one").id, { status: "open" });
      expect(await run()).toEqual([]);
    },
  );

  it.each([true, false])(
    "takes the vendor's status over one cleared in the backup as its item moves back, and sends a word set since (settled first: %s)",
    async (settledFirst) => {
      await kinds("one");
      map(todo);
      rewrite();
      await run();
      harness.server.edit(row("one").id, { status: null });
      restore();
      if (settledFirst) expect(await run()).toEqual([]);
      map(own);
      rewrite();
      expect(await run()).toEqual([]);
      expect(row("one")).toMatchObject({
        type: own,
        properties: { status: "open" },
      });
      expect(await run()).toEqual([]);
      expect(said()).not.toContain("waited in the backup");
      sameWords();
      for (const word of ["completed", "open"]) {
        harness.server.edit(row("one").id, { status: word });
        if (word === "open") {
          map(todo);
          rewrite();
        }
        expect([word, await run()]).toEqual([word, ["updated v-one status"]]);
        const { source_id, properties } = at("one");
        held.entries = [
          { source_id, properties: { ...properties, status: word } },
        ];
      }
    },
  );

  it("sends a status set here while a rewrite was moving its item, wherever that stopped, and none from the backup", async () => {
    let stops = 0;
    for (let at = 1; ; at += 1) {
      await harness.close();
      harness = await Harness.create();
      await kinds("one");
      sameWords();
      map(todo);
      rewrite();
      await run();
      harness.server.edit(row("one").id, { status: "completed" });
      restore();
      expect(await run()).toEqual([]);
      map(own);
      rewrite();
      let writes = 0;
      const code = await harness.cutOff(held, ({ method, path }) => {
        if (method !== "GET" && !/heartbeat|hold|runs|lookup/.test(path))
          writes += 1;
        return writes > at;
      });
      if (code === 0) break;
      stops += 1;
      pass(hour);
      harness.server.edit(row("one").id, { note: "Mine" });
      expect([at, asked(), await run()]).toEqual([
        at,
        [],
        ["updated v-one note"],
      ]);
      harness.server.edit(row("one").id, { status: "open" });
      expect(await run()).toEqual([]);
      harness.server.edit(row("one").id, { status: "completed" });
      expect([at, await run()]).toEqual([at, ["updated v-one status"]]);
    }
    expect(stops).toBeGreaterThan(3);
  });

  it.each([false, true])(
    "sends a trash made before the first run, also where that run stops and the kind then leaves its type (remapped: %s)",
    async (remapped) => {
      let stops = 0;
      for (let at = 1; ; at += 1) {
        await harness.close();
        harness = await Harness.create();
        await kinds("one", "two");
        map(todo);
        rewrite();
        await run();
        restore();
        pass(hour);
        harness.server.trash(row("one").id);
        if (remapped) {
          const { mapping } = harness.server;
          mapping.version += 1;
          mapping.kinds["entry"] = {
            enabled: true,
            target_type: todo,
            tier: "library",
          };
          harness.server.saveMapping();
        }
        let writes = 0;
        const code = await harness.cutOff(held, ({ method, path }) => {
          if (method === "PUT" || path.endsWith("/agreements")) writes += 1;
          return writes > at;
        });
        const sent = asked();
        if (code === 0) {
          expect(sent).toEqual(["trashed v-one"]);
          break;
        }
        // A run that goes further reads the trash as any run does.
        const isTakenOver = harness.kept()["restored"] !== undefined;
        if (isTakenOver && (harness.kept()["watched"] as string[]).length > 0)
          continue;
        stops += 1;
        const { id: gone } = row("two");
        harness.server.trash(gone);
        harness.server.purgeById(gone);
        held.entries = [];
        map(own);
        rewrite();
        expect([at, await run()]).toEqual([
          at,
          [...(isTakenOver ? ["purged v-two"] : []), "trashed v-one"],
        ]);
      }
      expect(stops).toBeGreaterThan(3);
    },
  );

  it("sends a trash made before the first run on a type whose kind the kit had stopped, once it leaves that type", async () => {
    await kinds("one", "two");
    map(todo);
    rewrite();
    await run();
    held.notes = [];
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["note"] = { enabled: true, target_type: todo };
    harness.server.saveMapping();
    restore();
    pass(hour);
    harness.server.trash(row("one").id);
    expect(await run()).toEqual([]);
    expect(said()).toContain("mapping-shared:entry");
    map(own);
    rewrite();
    expect(await run()).toEqual(["trashed v-one"]);
  });

  it("sends a status set here over one from the backup, as its item moves back", async () => {
    await kinds("one");
    const words: [string, string][] = [
      ["open", "not_started"],
      ["doing", "in_progress"],
      ["completed", "completed"],
    ];
    harness.server.types.set(own, typed(own, true, ...words));
    harness.server.types.set(todo, typed(todo, false, ...words));
    held.kindType = harness.server.types.get(own) as never;
    map(todo);
    rewrite();
    await run();
    harness.server.edit(row("one").id, { status: "completed" });
    restore();
    expect(await run()).toEqual([]);
    harness.server.edit(row("one").id, { status: "doing" });
    map(own);
    rewrite();
    expect(await run()).toEqual(["updated v-one status"]);
    expect(row("one")).toMatchObject({
      type: own,
      properties: { status: "doing" },
    });
  });

  it("sends a status here that undoes one from the backup, on another type", async () => {
    await kinds("one", "two");
    sameWords();
    map(todo);
    rewrite();
    await run();
    harness.server.edit(row("one").id, { status: "completed" });
    harness.kept()["outboundRetryAt"] = new Date(
      harness.clock.now().getTime() + hour,
    ).toISOString();
    restore();
    expect(await harness.twoWay(held)).not.toBe(0);
    pass(2 * hour);
    // The Marfa of the backup has sent it since.
    const [one, ...others] = held.entries;
    held.entries = [
      { ...at("one"), properties: { ...one?.properties, status: "completed" } },
      ...others,
    ];
    harness.server.edit(row("one").id, { status: "open" });
    expect(await run()).toEqual(["updated v-one status"]);
  });

  // Of an item that waits. The key can write no edit there, so one goes once
  // the item moves.
  const doing: readonly {
    readonly name: string;
    readonly before?: (name: string) => unknown;
    readonly act: (name: string) => unknown;
    readonly sent: string;
    readonly edits?: true;
    readonly dated?: true;
  }[] = [
    {
      name: "an edit",
      act: (name) => harness.server.edit(row(name).id, { note: "Mine" }),
      sent: "updated v-x note",
      edits: true,
      dated: true,
    },
    {
      name: "a tag",
      act: (name) => {
        harness.server.setTags(row(name).id, ["mine"]);
      },
      sent: "updated v-x +mine",
      edits: true,
    },
    {
      name: "a trash",
      act: (name) => harness.server.trash(row(name).id),
      sent: "trashed v-x",
      dated: true,
    },
    {
      name: "an item taken out of the bin",
      before: (name) => harness.server.trash(row(name).id),
      act: (name) => harness.server.restore(row(name).id),
      sent: "restored v-x",
    },
    {
      name: "an archive",
      act: (name) => harness.server.transition(row(name).id, "archived"),
      sent: "archived v-x",
    },
    {
      name: "an item taken out of the archive",
      before: (name) => harness.server.transition(row(name).id, "archived"),
      act: (name) => harness.server.transition(row(name).id, "active"),
      sent: "restored v-x",
    },
  ];
  const plan = "my.plan";
  // Where the item can go from the type that it waits on.
  const goes: [string, () => void][] = [
    [
      "back",
      () => {
        for (const one of harness.server.rows)
          if (one.type === todo && one.state !== "trashed")
            harness.server.edit(one.id, { status: "todo" });
      },
    ],
    [
      "on",
      () => {
        harness.server.types.set(
          plan,
          typed(
            plan,
            false,
            ["open", "not_started"],
            ["doing", "in_progress"],
            ["completed", "completed"],
          ),
        );
        map(plan);
        rewrite();
      },
    ],
  ];
  async function leftTagged(...names: string[]): Promise<void> {
    await kinds(...names);
    held.tagKind = { tags: true, favorite: true };
    held.entries = held.entries.map((one) => ({ ...one, tags: [] }));
    await run();
    held.changes = [];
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
  describe.each(goes)("an item that waits, and then moves %s", (_way, go) => {
    it.each(
      doing.flatMap((deed) =>
        [false, true].map((asked) => ({ ...deed, asked })),
      ),
    )(
      "sends nothing that waited, and what is done since: $name (asked: $asked)",
      async ({ asked: wasAsked, ...deed }) => {
        await leftTagged("old", "early", "late");
        for (const name of ["old", "early", "late"]) deed.before?.(name);
        await run();
        deed.act("old");
        if (wasAsked) {
          held.unreachable = new Set(harness.server.rows.map((one) => one.id));
          await run();
          held.unreachable = undefined;
        }
        held.changes = [];
        restore();
        pass(hour);
        deed.act("early");
        const sent = (name: string): string =>
          deed.sent.replace("v-x", `v-${name}`);
        const first = await run();
        deed.act("late");
        const second = await run();
        expect([first, second]).toEqual(
          deed.edits ? [[], []] : [[sent("early")], [sent("late")]],
        );
        go();
        const moved = await run();
        const after = await run();
        expect([...moved, ...after]).toEqual(
          deed.edits ? [sent("early"), sent("late")] : [],
        );
        expect(await run()).toEqual([]);
      },
    );

    it.each(
      doing.flatMap((deed) =>
        [false, true].map((later) => ({ ...deed, later })),
      ),
    )(
      "sends nothing done while the kind was off, and what is done since: $name (its type read only later: $later)",
      async ({ later, ...deed }) => {
        await leftTagged("old", "late");
        for (const name of ["old", "late"]) deed.before?.(name);
        await run();
        const { rewrites } = harness.server.mapping;
        map(own, false);
        if (later) rewrites.length = 0;
        await run();
        held.changes = [];
        deed.act("old");
        pass(hour);
        map(own);
        expect(await run()).toEqual([]);
        pass(hour);
        deed.act("late");
        if (later) rewrite();
        const sent = deed.sent.replace("v-x", "v-late");
        const read = await run();
        go();
        expect([read, await run(), await run()]).toEqual(
          deed.edits ? [[], [sent], []] : [[sent], [], []],
        );
        expect(said()).not.toContain("backup");
      },
    );
  });

  it("tells a tag set before its kind was turned on from one set since, where the item's type is read only later", async () => {
    await leftTagged("one");
    map(own, false);
    harness.server.mapping.rewrites.length = 0;
    await run();
    harness.server.setTags(row("one").id, ["old"]);
    pass(hour);
    map(own);
    expect(await run()).toEqual([]);
    pass(hour);
    harness.server.setTags(row("one").id, ["old", "mine"]);
    rewrite();
    expect(await run()).toEqual([]);
    harness.server.edit(row("one").id, { status: "todo" });
    expect(await run()).toEqual(["updated v-one +mine"]);
  });

  // `title` and `note` change places there.
  const swapped = {
    title: { from: "note" },
    note: { from: "title" },
    status: { from: "status" },
  };
  async function leftSwapped(...names: string[]): Promise<void> {
    await kinds(...names);
    held.entries = held.entries.map((one) => ({
      ...one,
      properties: { ...one.properties, note: "A note" },
    }));
    await run();
    map(todo);
    (harness.server.mapping.kinds["entry"] as { fields?: unknown }).fields =
      swapped;
    harness.server.saveMapping();
    rewrite();
    await run();
    for (const one of harness.server.rows)
      harness.server.edit(one.id, { status: "doing" });
    await run();
    map(own);
    rewrite();
    await run();
  }
  it("tells an edit in the backup from one made here by the mapping that the item waits under", async () => {
    await leftSwapped("one");
    const [{ id: one } = { id: "" }] = harness.server.rows;
    // The kind's note.
    harness.server.edit(one, { title: "Old" });
    restore();
    pass(hour);
    // The kind's title.
    harness.server.edit(one, { note: "Mine" });
    expect(await run()).toEqual([]);
    harness.server.edit(one, { status: "todo" });
    expect(await run()).toEqual(["updated v-one title"]);
    expect(harness.server.rows[0]).toMatchObject({
      type: own,
      properties: { title: "Mine", note: "Old" },
    });
    expect(said()).toContain(`note on ${one} waited in the backup`);
  });

  it("sends the trash of an item whose mapping no run kept, and settles its fields once a run can read them", async () => {
    await leftSwapped("one", "two", "three");
    const [one, two, three] = harness.server.rows.map(({ id }) => id) as [
      string,
      string,
      string,
    ];
    harness.server.edit(one, { title: "Old" });
    harness.server.trash(two);
    const kept = harness.kept();
    Reflect.deleteProperty(kept, "landedUnder");
    restore();
    pass(hour);
    harness.server.trash(three);
    expect(await run()).toEqual(["trashed v-three"]);
    harness.server.transition(one, "archived");
    expect(await run()).toEqual(["archived v-one"]);
    expect(await run()).toEqual([]);
    map(todo);
    (harness.server.mapping.kinds["entry"] as { fields?: unknown }).fields =
      swapped;
    harness.server.saveMapping();
    expect(await run()).toEqual([]);
    expect(said()).toContain(`note on ${one} waited in the backup`);
    expect(await run()).toEqual([]);
  });

  it("sends that an item is out of the bin here where it moves at once, and not its edit from the backup", async () => {
    await left("one", "two");
    harness.server.edit(row("one").id, { note: "Old" });
    harness.server.trash(row("one").id);
    restore();
    expect(await run()).toEqual([]);
    harness.server.restore(row("one").id);
    harness.server.edit(row("one").id, { status: "todo" });
    expect(await run()).toEqual(["restored v-one"]);
    expect(row("one").type).toBe(own);
    expect(await run()).toEqual([]);
    expect(said()).toContain(`note on ${row("one").id} waited in the backup`);
  });

  it("asks once for the trash of an item whose edit waited in the backup, where the vendor refuses it", async () => {
    await left("one");
    harness.server.edit(row("one").id, { note: "Old" });
    restore();
    pass(hour);
    harness.server.trash(row("one").id);
    held.refused = {
      get: () => "no",
      has: () => true,
    } as unknown as Map<string, string>;
    expect(await run()).toEqual(["trashed v-one"]);
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    held.refused = undefined;
    harness.server.restore(row("one").id);
    harness.server.edit(row("one").id, { status: "todo" });
    expect(await run()).toEqual([]);
    expect(said()).toContain(`note on ${row("one").id} waited in the backup`);
  });

  it("finishes a remake that got no answer before its kind was turned off, where the item's type is read only later", async () => {
    await left("one", "two");
    const { id } = row("one");
    harness.server.trash(id);
    expect(await run()).toEqual(["trashed v-one"]);
    held.gone = new Map([[id, "v-again"]]);
    harness.server.restore(id);
    held.remakeFail = { id, error: new Error("ended here") };
    expect(await harness.twoWay(held)).not.toBe(0);
    held.remakeFail = undefined;
    held.remakes = [];
    map(own, false);
    harness.server.mapping.rewrites.length = 0;
    await run();
    map(own);
    await run();
    rewrite();
    await run();
    expect(held.remakes).toHaveLength(1);
    harness.server.edit(id, { status: "todo" });
    await run();
    expect(row("one")).toMatchObject({
      id,
      type: own,
      properties: { vendor_id: "v-again" },
    });
    await run();
    expect(held.remakes).toHaveLength(1);
  });

  it("keeps an item that nothing was agreed for waiting for its word after its kind was off", async () => {
    await left("one", "two");
    const { id } = row("one");
    harness.server.agreements.delete(id);
    map(own, false);
    await run();
    map(own);
    for (let again = 0; again < 2; again += 1) {
      expect(await run()).toEqual([]);
      expect(row("one")).toMatchObject({
        type: todo,
        properties: { status: "doing" },
      });
    }
  });

  it.each([
    "restored",
    "turned off and on",
    "turned off and on before it left",
  ])(
    "keeps an item waiting for a word that a person chose, though it reads as the vendor's, where its kind is %s",
    async (how) => {
      await kinds("one");
      harness.server.types.set(
        todo,
        typed(
          todo,
          false,
          ["todo", "not_started"],
          ["later", "not_started"],
          ["done", "completed"],
        ),
      );
      map(todo);
      rewrite();
      await run();
      harness.server.edit(row("one").id, { status: "later" });
      await run();
      const offOn = async (type: string): Promise<void> => {
        for (const enabled of [false, true]) {
          map(type, enabled);
          await run();
        }
      };
      if (how === "turned off and on before it left") await offOn(todo);
      map(own);
      rewrite();
      await run();
      if (how === "restored") restore();
      if (how === "turned off and on") await offOn(own);
      for (let again = 0; again < 2; again += 1) {
        expect(await run()).toEqual([]);
        expect(row("one")).toMatchObject({
          type: todo,
          properties: { status: "later" },
        });
      }
      harness.server.edit(row("one").id, { status: "todo" });
      expect(await run()).toEqual([]);
      expect(row("one")).toMatchObject({
        type: own,
        properties: { status: "open" },
      });
    },
  );

  it("sends no status from the backup of an item that a rewrite moved out, wherever that stopped", async () => {
    let stops = 0;
    for (let at = 1; ; at += 1) {
      await harness.close();
      harness = await Harness.create();
      await kinds("one");
      harness.server.edit(row("one").id, { status: "completed" });
      restore();
      expect(await run()).toEqual([]);
      map(todo);
      rewrite();
      let asks = 0;
      const code = await harness.cutOff(held, () => (asks += 1) === at);
      const sent = [...asked(), ...(await run()), ...(await run())];
      map(own);
      rewrite();
      expect([at, ...sent, ...(await run()), ...(await run())]).toEqual([at]);
      expect(row("one").properties["status"]).toBe("completed");
      if (code === 0 && asks < at) break;
      stops += 1;
    }
    expect(stops).toBeGreaterThan(10);
  });

  describe.each(["was off", "came with the backup"])(
    "where a status was set while its kind %s",
    (how) => {
      async function completed(): Promise<void> {
        await kinds("one", "two");
        if (how === "was off") {
          map(own, false);
          await run();
        }
        harness.server.edit(row("one").id, { status: "completed" });
        if (how === "was off") map(own);
        else restore();
        expect(await run()).toEqual([]);
        // The vendor sends only what changed.
        held.entries = [];
      }

      it("keeps it, and names it, as rewrites move its item out and back", async () => {
        await completed();
        for (const [type, word] of [
          [todo, "done"],
          [own, "completed"],
        ] as const) {
          map(type);
          rewrite();
          for (let again = 0; again < 2; again += 1) {
            expect(await run()).toEqual([]);
            expect(row("one")).toMatchObject({
              type,
              properties: { status: word },
            });
          }
          expect(said()).toContain(row("one").id);
        }
      });
    },
  );

  it.each([
    ["entry", true],
    ["note", true],
    ["entry", false],
    ["note", false],
  ] as const)(
    "sends a purge on a type that two kinds were mapped onto as the first's, where %s leaves it first (both mapped by the backup: %s)",
    async (first, isShared) => {
      const list = "my.list";
      const { mapping } = harness.server;
      const onto = (kind: string, type: string): void => {
        mapping.version += 1;
        mapping.kinds[kind] = { enabled: true, target_type: type };
        harness.server.saveMapping();
        asks += 1;
        mapping.rewrites.push({
          number: asks,
          version: mapping.version,
          kinds: [kind],
          requested_at: "2026-09-25T09:00:00.000Z",
        });
      };
      harness.server.types.set(noteType.id, { ...noteType });
      harness.server.types.set(list, typed(list, false));
      harness.server.grants = {
        type_permissions: { [own]: "write", [noteType.id]: "write" },
      };
      held = vendor([at("one"), at("two")]);
      held.direction = "both";
      held.kindType = ownType as never;
      held.kindFields = [...testFields, "status"];
      held.notes = [
        { source_id: "n", properties: { title: "Note", vendor_id: "v-n" } },
      ];
      await run();
      onto("entry", list);
      await run();
      if (isShared) {
        onto("note", list);
        await run();
      }
      restore();
      expect(await run()).toEqual([]);
      if (!isShared) {
        onto("note", list);
        expect(await run()).toEqual([]);
      }
      const { id } = row("one");
      harness.server.trash(id);
      harness.server.purgeById(id);
      held.entries = [at("two")];
      expect(await run()).toEqual([]);
      const home = { entry: own, note: noteType.id };
      for (const kind of first === "entry"
        ? (["entry", "note"] as const)
        : (["note", "entry"] as const))
        onto(kind, home[kind]);
      const sent: string[] = [];
      for (let again = 0; again < 3; again += 1) {
        expect(await harness.twoWay(held)).toBe(0);
        sent.push(
          ...held.changes
            .splice(0)
            .map(
              ({ kind, item }) =>
                `${kind} ${item.type} ${String(item.properties["vendor_id"])}`,
            ),
        );
      }
      expect(sent).toEqual([`purged ${own} v-one`]);
    },
  );

  it("sends a purge here by the agreed link, not one that somebody typed in the backup on a type its kind left", async () => {
    await left("one", "two");
    harness.server.edit(row("one").id, { vendor_id: "v-other" });
    restore();
    expect(await run()).toEqual([]);
    for (const { id: each } of [row("one"), row("two")]) {
      harness.server.trash(each);
      harness.server.purgeById(each);
    }
    held.entries = [];
    expect(await run()).toEqual(["purged v-one", "purged v-two"]);
  });

  it("sends a purge here by the agreed link, whatever somebody typed in the backup on the type its kind is on", async () => {
    await kinds("one", "two");
    map(todo);
    rewrite();
    await run();
    harness.server.edit(row("one").id, { vendor_id: "v-other" });
    harness.kept()["outboundRetryAt"] = new Date(
      harness.clock.now().getTime() + hour,
    ).toISOString();
    restore();
    expect(await harness.twoWay(held)).not.toBe(0);
    pass(2 * hour);
    for (const { id: each } of [row("one"), row("two")]) {
      harness.server.trash(each);
      harness.server.purgeById(each);
    }
    held.entries = [];
    expect(await run()).toEqual(["purged v-one", "purged v-two"]);
  });

  it("sends a purge here by the agreed link once the kind leaves, where the kit had stopped the kind at the first run", async () => {
    await kinds("one", "two");
    map(todo);
    rewrite();
    await run();
    harness.server.edit(row("one").id, { vendor_id: "v-other" });
    held.notes = [];
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["note"] = { enabled: true, target_type: todo };
    harness.server.saveMapping();
    restore();
    pass(hour);
    expect(await run()).toEqual([]);
    const gone = [row("one").id, row("two").id];
    for (const each of gone) {
      harness.server.trash(each);
      harness.server.purgeById(each);
    }
    held.entries = [];
    map(own);
    rewrite();
    expect(await run()).toEqual(["purged v-one", "purged v-two"]);
  });

  it("sends a purge here by the agreed link where the kit stopped the kind after it left the type and came back", async () => {
    await kinds("one", "two");
    harness.server.types.set(noteType.id, { ...noteType });
    harness.server.grants = {
      type_permissions: { [own]: "write", [noteType.id]: "write" },
    };
    held.notes = [];
    const { mapping } = harness.server;
    const noteOnto = (type: string): void => {
      mapping.kinds["note"] = { enabled: true, target_type: type };
    };
    map(todo);
    rewrite();
    await run();
    // Neither moves home, which has no such word.
    harness.server.edit(row("one").id, { status: "doing" });
    harness.server.edit(row("two").id, { status: "doing" });
    await run();
    harness.server.edit(row("one").id, { vendor_id: "v-other" });
    restore();
    pass(hour);
    noteOnto(todo);
    map(own);
    rewrite();
    expect(await run()).toEqual([]);
    map(todo);
    expect(await run()).toEqual([]);
    for (const { id } of [row("one"), row("two")]) {
      harness.server.trash(id);
      harness.server.purgeById(id);
    }
    held.entries = [];
    noteOnto(noteType.id);
    map(own);
    rewrite();
    expect(await run()).toEqual(["purged v-one", "purged v-two"]);
  });

  it("sends an archive made after a first run that stopped, where the key doesn't read the kind's own type", async () => {
    await kinds("one");
    map(todo);
    rewrite();
    await run();
    harness.server.grants = { type_permissions: {}, edge_permissions: {} };
    harness.kept()["outboundRetryAt"] = new Date(
      harness.clock.now().getTime() + hour,
    ).toISOString();
    restore();
    expect(await harness.twoWay(held)).not.toBe(0);
    pass(2 * hour);
    harness.server.transition(row("one").id, "archived");
    expect(await run()).toEqual(["archived v-one"]);
  });

  it("vouches again for the items of a type once a run here has followed it", async () => {
    await left("one");
    // Marfa closes the type to the connector until a rewrite is asked for.
    harness.server.mapping.rewrites = [];
    restore();
    await run();
    map(todo);
    await run();
    // Read by no run since, so nothing but the log vouches for it.
    held.entries = [];
    await run();
    await run();
    map(own);
    await run();
    const { id: gone } = row("one");
    harness.server.trash(gone);
    harness.server.purgeById(gone);
    held.entries = [];
    rewrite();
    expect(await run()).toEqual(["purged v-one"]);
  });

  it.each([true, false])(
    "names a copy that waited in the backup to be made (a run had read it: %s)",
    async (isRead) => {
      held = vendor([
        {
          source_id: "one",
          properties: { title: "Thing one", vendor_id: "v" },
        },
      ]);
      held.direction = "both";
      held.conflictedCopy = {};
      held.vendorIdFor = (change) =>
        change.kind === "created" ? `v-${change.item.id}` : undefined;
      harness.server.installType({
        id: todo,
        label: "Todo",
        fields: { title: { type: "string" }, note: { type: "string" } },
      });
      map(todo);
      await run();
      const copy = harness.server.conflictedCopy(row("one").id, {
        note: "Lost",
      });
      harness.server.setTags(copy.id, []);
      if (isRead) {
        held.unreachable = new Set([copy.id]);
        await run();
        held.unreachable = undefined;
      }
      restore();
      expect(await run()).toEqual([]);
      expect(harness.problems()[`restored-made:${own}`]).toContain(copy.id);
      expect(await run()).toEqual([]);
    },
  );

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
  expect(said()).not.toContain("restored-");
  expect(await run()).toEqual([]);
  harness.server.restore(id("one"));
  harness.server.restore(id("two"));
  expect(await run()).toEqual(["restored v-one title", "restored v-two"]);
  expect(said()).toContain(`title on ${id("two")} waited in the backup`);
  expect(said()).not.toContain(`title on ${id("one")}`);
});

it("sends a trash made here of an item edited here once the vendor answers, after a run that it didn't", async () => {
  await things("one", "two");
  pass(hour);
  restore();
  pass(hour);
  act("an edit", "one");
  act("a trash", "one");
  held.unreachable = new Set([id("one")]);
  expect(await run()).toEqual(["trashed v-one"]);
  held.unreachable = undefined;
  expect(await run()).toEqual(["trashed v-one"]);
  expect(await run()).toEqual([]);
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

const hour = 3_600_000;
const pass = (ms: number): void => {
  harness.clock.advance(ms);
  harness.server.advance(ms);
};

describe("between the restore and the connector's first run", () => {
  const cuts = [
    { until: "the log still holds it", cut: () => undefined, times: false },
    {
      until: "the log no longer reaches back to the restore",
      cut: () => {
        harness.server.retired = harness.server.head;
      },
      times: true,
    },
  ];
  it.each(cuts.flatMap((one) => deeds.map((deed) => ({ ...one, ...deed }))))(
    "sends $name where $until, or names what isn't sent",
    async ({ cut, times, ...deed }) => {
      await things("one", "two", "end", "hub");
      harness.server.edit(id("two"), { note: "Old" });
      const one = id("one");
      pass(hour);
      restore();
      pass(hour);
      deed.act("one");
      pass(hour);
      cut();
      const isSent = deed.dated === true || !times;
      expect(await run()).toEqual(isSent ? [sentOf(deed, "one")] : []);
      const first = said();
      expect(first).toContain("restored: ");
      const names = new RegExp(
        `(edit-left|restored-|purges-left).*(${one}|v-one)`,
      );
      if (isSent) expect(first).not.toMatch(names);
      else expect(first).toMatch(names);
      expect(await run()).toEqual([]);
      expect(Object.keys(harness.problems())).not.toContain("restored");
      deed.act("two");
      expect(await run()).toEqual([sentOf(deed, "two")]);
    },
  );
});

describe("what is told apart by the log, whatever the times say", () => {
  const skews = [0, hour, -hour];
  // Something that waits in a backup from a machine whose clock was off.
  const waitingThen = async (
    skew: number,
    wait: () => unknown,
  ): Promise<void> => {
    await things("one", "two", "end", "hub");
    pass(skew);
    wait();
    pass(-skew);
    pass(60_000);
    restore();
    pass(60_000);
  };

  it.each(skews)(
    "sends a connection written with its item, and not the item's edit that waited (%i ms ahead)",
    async (skew) => {
      await waitingThen(skew, () => {
        act("an edit", "one");
      });
      const { version } = harness.server.row("one");
      harness.server.patchEdges(id("one"), () => {
        act("a connection", "one");
      });
      expect(harness.server.row("one").version).toBe(version);
      expect(await run()).toEqual(["updated v-one +connection"]);
      expect(said()).toContain(`title on ${id("one")} waited in the backup`);
    },
  );

  it.each(skews)(
    "sends a tag set here, and not one that waited on the same item (%i ms ahead)",
    async (skew) => {
      await waitingThen(skew, () => {
        harness.server.setTags(id("one"), ["b", "old"]);
      });
      harness.server.setTags(id("one"), ["b", "old", "new"]);
      expect(await run()).toEqual(["updated v-one +new"]);
      expect(await run()).toEqual([]);
    },
  );

  it.each(skews)(
    "makes no item that waited to be made for a write that changes nothing of it, and makes it once it changes (%i ms ahead)",
    async (skew) => {
      await waitingThen(skew, () => {
        act("a new item", "one");
      });
      const made = id("made-one");
      harness.server.edit(made, {});
      expect(await run()).toEqual([]);
      expect(harness.problems()[`restored-made:${own}`]).toContain(made);
      harness.server.edit(made, {});
      expect(await run()).toEqual([]);
      harness.server.edit(made, { note: "Mine" });
      expect(await run()).toEqual(["created v-one note title favorite:false"]);
    },
  );

  it.each(skews)(
    "purges nothing at the vendor of an item that the restore brought in the bin, and names it (%i ms ahead)",
    async (skew) => {
      await waitingThen(skew, () => {
        act("a trash", "one");
        act("a trash", "two");
      });
      harness.server.purge("one");
      expect(await run()).toEqual([]);
      expect(harness.problems()["purges-let-go:before"]).toContain("v-one");
      harness.server.purge("two");
      expect(await run()).toEqual([]);
      expect(harness.problems()["purges-let-go:before"]).toContain("v-two");
    },
  );

  it.each(skews)(
    "sends a trash here of an item that went to the bin with another in the backup (%i ms ahead)",
    async (skew) => {
      await waitingThen(skew, () => {
        act("a trash", "two");
        harness.server.cascadeTrash(id("one"), id("two"));
      });
      expect(await run()).toEqual([]);
      harness.server.restore(id("one"));
      act("a trash", "one");
      expect(await run()).toEqual(["trashed v-one"]);
    },
  );

  it("agrees with an item made here, though the clock was set back since the restore", async () => {
    await things("one", "end", "hub");
    pass(hour);
    restore();
    pass(-hour);
    await run();
    act("a new item", "one");
    expect(await run()).toEqual(["created v-one title favorite:false"]);
    harness.server.edit(id("made-one"), { note: "Mine" });
    held.unreachable = new Set([id("made-one")]);
    await run();
    held.unreachable = undefined;
    expect(await run()).toEqual([
      expect.stringMatching(/^updated .* note$/) as string,
    ]);
  });

  it("asks the log for what the restore brought only of an item that was changed here before a run settled it", async () => {
    await things("one", "two", "three", "end", "hub");
    act("an edit", "one");
    restore();
    const reads = async (): Promise<number> => {
      harness.server.requests = [];
      await run();
      return harness.server.requests.filter(
        ({ path, headers }) =>
          path === "/events" && headers["last-event-id"] === "0",
      ).length;
    };
    act("an edit", "two");
    expect(await reads()).toBe(1);
    act("an edit", "two");
    act("a purge", "three");
    act("a new item", "two");
    expect(await reads()).toBe(0);
  });

  const turn = (enabled: boolean): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled, target_type: own };
    harness.server.saveMapping();
  };

  it.each(skews)(
    "makes no item that waited to be made for what was done to it while its kind was off (%i ms ahead)",
    async (skew) => {
      await waitingThen(skew, () => {
        act("a new item", "one");
      });
      turn(false);
      await run();
      const made = id("made-one");
      harness.server.patchEdges(made, () => {
        harness.server.drawEdge(made, id("end"), blocks);
      });
      harness.server.setTags(made, ["mine"]);
      pass(60_000);
      turn(true);
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
    },
  );

  // Done as the run asks for the log a given time.
  const runWhile = async (
    done: () => void,
    isDue: (path: string, position: string | undefined) => boolean,
  ): Promise<string[]> => {
    let isDone = false;
    const code = await harness.cutOff(held, ({ path, headers }) => {
      if (!isDone && isDue(path, headers["last-event-id"])) {
        isDone = true;
        pass(1000);
        done();
      }
      return false;
    });
    expect([code, isDone]).toEqual([0, true]);
    return asked();
  };

  it("makes an item that waited to be made for an edit made as the run that turns its kind on goes on", async () => {
    await waitingThen(0, () => {
      act("a new item", "one");
    });
    turn(false);
    await run();
    pass(60_000);
    turn(true);
    const { cursor } = harness.kept();
    expect(
      await runWhile(
        () => {
          harness.server.edit(id("made-one"), { note: "Mine" });
        },
        (path, position) => path === "/events" && position === cursor,
      ),
    ).toEqual(["created v-one note title favorite:false"]);
  });

  it.each(["a connection", "a removed connection"])(
    "sends %s made as the first run settles its item",
    async (deed) => {
      await waitingThen(0, () => {
        act("an edit", "one");
      });
      let isLogRead = false;
      const sent = await runWhile(
        () => {
          act(deed, "two");
        },
        (path) => {
          const isDue = isLogRead && path.endsWith("/agreements/lookup");
          isLogRead ||= path === "/events";
          return isDue;
        },
      );
      const done = deeds.find(({ name }) => name === deed);
      expect([...sent, ...(await run())]).toEqual([
        done && sentOf(done, "two"),
      ]);
    },
  );

  it("goes by times where Marfa doesn't say where the restore ended", async () => {
    await things("one", "two", "three", "end", "hub");
    act("an edit", "one");
    pass(hour);
    harness.server.restoreElsewhere({ marks: false });
    pass(hour);
    act("an edit", "two");
    act("an archive", "three");
    expect(await run()).toEqual(["updated v-two title"]);
    expect(harness.problems()[`restored-changed:${own}`]).toContain(
      id("three"),
    );
    act("an archive", "two");
    expect(await run()).toEqual(["archived v-two"]);
  });

  it("goes by times for an item that the log no longer shows as the restore brought it", async () => {
    await things("one", "two", "end", "hub");
    act("an edit", "one");
    pass(hour);
    restore();
    harness.server.retired = harness.server.head;
    pass(hour);
    harness.server.edit(id("one"), { note: "New" });
    act("an archive", "two");
    expect(await run()).toEqual(["archived v-two", "updated v-one note"]);
    expect(said()).toContain(`title on ${id("one")} waited in the backup`);
  });
});

describe("what the restore says", () => {
  const restoredKeys = (): string[] =>
    Object.keys(harness.problems()).filter((key) => key.includes("restored"));

  it("names each item that it drops until a run has ended well", async () => {
    const names = Array.from({ length: 700 }, (_, at) => `t${String(at)}`);
    await things(...names, "end", "hub");
    const binned = ["t1", "t2", "t3", "t650"];
    for (const name of binned) harness.server.trash(id(name));
    act("an edit", "t4");
    act("an edit", "t660");
    harness.server.insert("made-a", { title: "Made" }, own, "me");
    restore();
    let batches = 0;
    const stopped = await harness.cutOff(held, ({ method, path }) => {
      if (method === "POST" && path.endsWith("/agreements")) batches += 1;
      return batches >= 2;
    });
    expect([stopped, batches]).toEqual([1, 2]);
    expect(await run()).toEqual([]);
    const problems = harness.problems();
    expect(problems[`restored-binned:${own}`]).toMatch(/^4 rows /);
    for (const name of binned)
      expect(problems[`restored-binned:${own}`]?.split(id(name))).toHaveLength(
        2,
      );
    expect(problems[`restored-changed:${own}`]).toMatch(/^2 rows /);
    expect(problems[`restored-made:${own}`]).toMatch(/^1 row /);
    await run();
    expect(restoredKeys()).toEqual([]);
    expect(harness.kept()["restored"]).not.toHaveProperty("dropped");
  }, 60_000);

  it("counts at least those that it drops after a run that stopped, where the state had no room to name them", async () => {
    const names = Array.from({ length: 550 }, (_, at) => `t${String(at)}`);
    await things(...names, "end", "hub");
    for (const name of names) harness.server.trash(id(name));
    restore();
    harness.kept()["state"] = { text: "x".repeat(stateCap - 2_000) };
    let batches = 0;
    const stopped = await harness.cutOff(held, ({ method, path }) => {
      if (method === "POST" && path.endsWith("/agreements")) batches += 1;
      return batches >= 2;
    });
    expect([stopped, batches]).toEqual([1, 2]);
    const binned = (): string | undefined =>
      harness.problems()[`restored-binned:${own}`];
    expect(harness.kept()["restored"]).not.toHaveProperty("dropped");
    expect(binned()).toMatch(/^550 rows /);
    expect(await run()).toEqual([]);
    expect(binned()).toMatch(/^at least 50 rows .* and 45 more\)/);
    await run();
    expect(restoredKeys()).toEqual([]);
  }, 60_000);

  it("ends once a run has said it, also while every kind is off", async () => {
    await things("one", "end", "hub");
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled: false, target_type: own };
    harness.server.saveMapping();
    await run();
    restore();
    await run();
    expect(restoredKeys()).toEqual(["restored"]);
    await run();
    expect(restoredKeys()).toEqual([]);
  });

  it("is only that the state came with a backup where the connector carries nothing", async () => {
    held = vendor([{ source_id: "one", properties: { title: "One" } }]);
    expect(await harness.once(held)).toBe(0);
    restore();
    expect(await harness.once(held)).toBe(0);
    expect(harness.problems()).toEqual({
      restored:
        "the connector's state came with the backup that this Marfa was restored from",
    });
    expect(await harness.once(held)).toBe(0);
    expect(harness.problems()).toEqual({});
  });

  it("leaves the connector's own conditions alone", async () => {
    await things("one", "end", "hub");
    restore();
    held.conditions = [["restored-songs", "a playlist was put back"]];
    await run();
    held.conditions = [];
    await run();
    expect(said()).toBe("");
  });
});

it("goes on past an agreement in the backup that can't be read", async () => {
  await things("one", "two", "end", "hub");
  act("an edit", "two");
  const broken = harness.server.agreements.get(id("one"));
  if (broken !== undefined) broken.record = { state: "active" };
  restore();
  expect(await run()).toEqual([]);
  act("a trash", "two");
  expect(await run()).toEqual(["trashed v-two"]);
});

it("keeps the tags of an item in the bin as they were agreed", async () => {
  await things("one", "end", "hub");
  harness.server.edit(id("one"), { note: "Old" });
  await restoreAsTheVendorWaits();
  act("a trash", "one");
  pass(2 * hour);
  expect(await run()).toEqual(["trashed v-one"]);
  pass(hour);
  expect(await run()).toEqual([]);
  expect(said()).not.toContain("restored-changed");
  harness.server.restore(id("one"));
  harness.server.setTags(id("one"), ["b"]);
  pass(hour);
  const sent = [...(await run()), ...(await run())];
  expect(sent).toContain("updated v-one -a");
});

describe("a kind that the kit had stopped at the first run", () => {
  const note = "test.note";
  const mapNote = (type: string): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["note"] = { enabled: true, target_type: type };
    harness.server.saveMapping();
  };
  const noted = (name: string): Entry => ({
    ...entry(name),
    connections: {},
    tags: [],
  });
  it("sends what is done here before it begins, and nothing from the backup", async () => {
    harness.server.grants = {
      type_permissions: { [own]: "write", [note]: "write" },
      edge_permissions: {},
    };
    held = vendor([noted("e1")]);
    held.notes = ["n1", "n2", "n3", "n4", "n5"].map(noted);
    await run();
    harness.server.transition(id("n1"), "archived");
    harness.server.transition(id("n4"), "archived");
    await run();
    harness.server.transition(id("n2"), "archived");
    mapNote("common.gone");
    restore();
    pass(hour);
    expect(await run()).toEqual([]);
    pass(hour);
    harness.server.transition(id("n3"), "archived");
    harness.server.transition(id("n4"), "active");
    harness.server.trash(id("n5"));
    harness.server.purge("n5");
    held.notes = held.notes.filter(({ source_id }) => source_id !== "n5");
    pass(hour);
    expect(await run()).toEqual([]);
    pass(hour);
    mapNote(note);
    expect(await run()).toEqual([
      "archived v-n3",
      "purged v-n5",
      "restored v-n4",
    ]);
    expect(said()).toContain(`restored-changed:${note}: 1 row `);
    expect(await run()).toEqual([]);
  });

  const stopEntry = (type: string): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled: true, target_type: type };
    harness.server.saveMapping();
  };
  it("sends what is done here before it begins, where it is the only kind", async () => {
    await things("one", "end", "hub");
    stopEntry("common.gone");
    restore();
    expect(await run()).toEqual([]);
    act("an archive", "one");
    expect(await run()).toEqual([]);
    stopEntry(own);
    expect(await run()).toEqual(["archived v-one"]);
  });

  it("sends a connection that is taken away before it begins", async () => {
    await things("one", "end", "hub");
    harness.server.grants = {
      type_permissions: { [own]: "write", [note]: "write" },
      edge_permissions: { [blocks]: "write" },
    };
    held.notes = [noted("n1")];
    await run();
    stopEntry("common.gone");
    restore();
    expect(await run()).toEqual([]);
    act("a removed connection", "one");
    expect(await run()).toEqual([]);
    stopEntry(own);
    expect(await run()).toEqual(["updated v-one -connection"]);
  });

  it("says what isn't sent where the log no longer holds what was done", async () => {
    harness.server.grants = {
      type_permissions: { [own]: "write", [note]: "write" },
      edge_permissions: {},
    };
    held = vendor([noted("e1")]);
    held.notes = [noted("n1")];
    await run();
    mapNote("common.gone");
    restore();
    await run();
    harness.server.transition(id("n1"), "archived");
    await run();
    harness.server.retired = harness.server.head;
    mapNote(note);
    expect(await run()).toEqual([]);
    expect(said()).toContain(`left-unread:${note}`);
    expect(harness.problems()[`restored-changed:${note}`]).toContain(id("n1"));
  });
});

describe("what is undone here of a change that waited in the backup", () => {
  // The Marfa of the backup has sent it since.
  async function undone(
    wait: () => unknown,
    undo: () => unknown,
  ): Promise<string[]> {
    await things("one", "end", "hub");
    wait();
    await restoreAsTheVendorWaits();
    pass(2 * hour);
    undo();
    const sent = await run();
    const first = said();
    expect(await run()).toEqual([]);
    expect(first).not.toMatch(/edit-left|restored-/);
    return sent;
  }
  const edgeTo = (end: string): string =>
    harness.server.edges.find(
      ({ from_id, to_id }) => from_id === id("one") && to_id === id(end),
    )?.id ?? "";

  it.each<[string, () => unknown, () => unknown, string]>([
    [
      "an edit",
      () => {
        act("an edit", "one");
        const [first, ...others] = held.entries;
        if (first !== undefined)
          held.entries = [
            { ...first, properties: { ...first.properties, title: "My one" } },
            ...others,
          ];
        held.duringChange = () => {
          held.entries = [entry("one"), ...others];
        };
      },
      () => harness.server.edit(id("one"), { title: "Thing one" }),
      "updated v-one title",
    ],
    [
      "a trash",
      () => {
        act("a trash", "one");
      },
      () => harness.server.restore(id("one")),
      "restored v-one",
    ],
    [
      "an archive",
      () => {
        act("an archive", "one");
      },
      () => harness.server.transition(id("one"), "active"),
      "restored v-one",
    ],
    [
      "a connection",
      () => {
        act("a connection", "one");
      },
      () => {
        harness.server.removeEdge(edgeTo("end"));
      },
      "updated v-one -connection",
    ],
    [
      "a removed connection",
      () => {
        act("a removed connection", "one");
      },
      () => harness.server.drawEdge(id("one"), id("hub"), blocks),
      "updated v-one +connection",
    ],
  ])("is sent: %s", async (_what, wait, undo, sent) => {
    expect(await undone(wait, undo)).toEqual([sent]);
  });

  it("is sent of an item taken out of the bin there, and binned again here", async () => {
    await things("one", "end", "hub");
    act("a trash", "one");
    await run();
    harness.server.restore(id("one"));
    await restoreAsTheVendorWaits();
    pass(2 * hour);
    act("a trash", "one");
    expect(await run()).toEqual(["trashed v-one"]);
  });
});

it("calls no trash the owner's that Marfa's own clean-up made, or that the vendor has", async () => {
  await things("one", "two", "end", "hub");
  act("a trash", "two");
  await run();
  harness.server.setTags(id("two"), ["mine"]);
  harness.server.trash(id("one"), null);
  restore();
  expect(await run()).toEqual([]);
  expect(Object.keys(harness.problems())).not.toContain(
    `restored-binned:${own}`,
  );
});

it("reads the versions only of what was changed here", async () => {
  await things("one", "two", "end", "hub");
  act("an edit", "one");
  restore();
  pass(hour);
  act("an edit", "two");
  const from = harness.server.requests.length;
  await run();
  expect(
    harness.server.requests
      .slice(from)
      .filter(({ path }) => path.includes("/versions"))
      .map(({ path }) => path.split("/")[2]),
  ).toEqual([id("two")]);
});

describe("what was done to an item since", () => {
  const kind = { twoWay: true, fields: ["title"] } as unknown as Spec;
  const version = (title: string, isReplaced = false, byKit = false) => ({
    properties: { title },
    byKit,
    isReplaced,
  });
  it.each<[string, Written[], string | undefined]>([
    ["nothing", [version("a"), version("b")], undefined],
    ["a write", [version("a", true), version("b")], "a"],
    [
      "two writes",
      [version("z"), version("a", true), version("b", true), version("c")],
      "a",
    ],
    [
      "the kit's own",
      [version("a", true), version("b", false, true)],
      undefined,
    ],
    [
      "the kit's own after a person's",
      [version("a", true), version("b", true), version("c", false, true)],
      "a",
    ],
  ])("goes by its versions: %s", (_what, versions, title) => {
    expect(writtenSince(kind, ["title"], versions).get("title")).toEqual(
      title === undefined ? undefined : { title },
    );
  });

  type State = "active" | "archived" | "trashed";
  const move = (event: string, state: State, at = "") => ({
    event,
    item: { state, updated_at: at } as Item,
  });
  const changed = (state: State, at?: string) =>
    move("item.state_changed", state, at);
  const binned = move("item.trashed", "trashed");
  const back = move("item.restored", "active");
  it.each<[string, State, State, ReturnType<typeof move>[], State | undefined]>(
    [
      [
        "nothing",
        "active",
        "active",
        [move("item.updated", "active")],
        undefined,
      ],
      ["an archive", "archived", "active", [changed("archived")], "active"],
      [
        "an archive undone",
        "active",
        "active",
        [changed("active")],
        "archived",
      ],
      [
        "an archive, and that undone",
        "active",
        "active",
        [changed("archived"), changed("active")],
        "active",
      ],
      [
        "an archive undone and made again",
        "archived",
        "active",
        [changed("active"), changed("archived")],
        "active",
      ],
      ["a trash", "trashed", "active", [binned], "active"],
      [
        "a trash of an archived one",
        "trashed",
        "archived",
        [binned],
        "archived",
      ],
      ["a trash undone", "active", "active", [back], "trashed"],
      [
        "a trash undone, told as a change of state too",
        "active",
        "active",
        [changed("active"), back],
        "trashed",
      ],
      [
        "a trash undone, to the archive",
        "archived",
        "active",
        [move("item.restored", "archived")],
        "trashed",
      ],
      [
        "a trash undone, to the archive, told as a change of state too",
        "archived",
        "active",
        [changed("archived"), move("item.restored", "archived")],
        "trashed",
      ],
      [
        "a trash undone, to the archive, and then made active",
        "active",
        "active",
        [move("item.restored", "archived"), changed("active", "later")],
        "trashed",
      ],
      [
        "an archive undone, then a trash and that undone",
        "active",
        "active",
        [changed("active", "earlier"), binned, back],
        "archived",
      ],
      [
        "a trash undone and made again",
        "trashed",
        "trashed",
        [back, binned],
        "active",
      ],
    ],
  )("goes by the log's moves: %s", (_what, state, agreed, frames, before) => {
    expect(stateBefore(state, agreed, frames, false)).toBe(before);
  });

  it.each([
    [false, undefined],
    [true, "active"],
  ] as const)(
    "goes by whether it went to the bin since where the log shows no move: %s",
    (isBinned, before) => {
      expect(stateBefore("trashed", "trashed", [], isBinned)).toBe(before);
    },
  );

  it("goes by when its connections were made and taken away", () => {
    const [earlier, later] = ["earlier", "later"];
    const edge = (to: string, created_at: string, updated_at = created_at) =>
      ({
        edge_type: blocks,
        from_id: "a",
        to_id: to,
        created_at,
        updated_at,
      }) as Edge;
    const agreement: Agreement = {
      vendor: {},
      marfa: {},
      state: "active",
      connections: { [blocks]: ["agreed", "placed"] },
    };
    expect(
      standingAt(
        {
          drawn: ({ created_at }) => created_at === later,
          moved: ({ updated_at }) => updated_at === later,
        },
        {
          [blocks]: {
            old: null,
            agreed: null,
            placed: null,
            made: null,
            moved: null,
          },
        },
        agreement,
        [
          edge("old", earlier),
          edge("agreed", later),
          edge("placed", earlier, later),
          edge("made", later),
          edge("moved", earlier, later),
        ],
        [
          { edge: edge("gone", earlier), gone: true, at: "3" },
          { edge: edge("brief", later), gone: true, at: "4" },
          { edge: edge("made", later), gone: false, at: "5" },
        ],
      ),
    ).toEqual({ [blocks]: { old: null, placed: null, gone: null } });
  });
});

it("counts no connection as left here that was undone since, or that stands as agreed", () => {
  const kind = {
    twoWay: true,
    fields: [],
    readOnly: new Set(),
  } as unknown as Spec;
  const row = {
    item: { id: "a", type: own, state: "active", properties: {} },
    tags: [],
  } as unknown as TaggedRow;
  const agreement: Agreement = {
    vendor: {},
    marfa: {},
    state: "active",
    connections: { [blocks]: ["b"] },
    positions: { [blocks]: { b: 1 } },
  };
  const differs = (
    now: Record<string, number | null>,
    then: Record<string, number | null>,
  ): boolean =>
    settleRow(kind, row, agreement, { [blocks]: now }, () => undefined, {
      ...asItStands,
      connections: { [blocks]: then },
    }).differs;
  expect([
    differs({ b: 1 }, { b: 2 }),
    differs({ b: 2 }, { b: 2 }),
    differs({ b: 1 }, { b: 1, c: null }),
    differs({ b: 1, c: null }, { b: 1, c: null }),
    differs({ b: 1, c: null }, { b: 1 }),
  ]).toEqual([false, true, false, true, false]);
});

const year = 365 * 24 * hour;

describe("a backup from a machine whose clock ran ahead", () => {
  it.each(
    [hour, year].flatMap((ahead) => deeds.map((deed) => ({ ...deed, ahead }))),
  )(
    "doesn't send $name that waited in it ($ahead ms ahead)",
    async ({ ahead, ...deed }) => {
      await things("one", "two", "end", "hub");
      pass(ahead);
      deed.act("one");
      pass(-ahead);
      restore();
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      deed.act("two");
      expect(await run()).toEqual([sentOf(deed, "two")]);
    },
  );
});

describe("a restoring Marfa whose clock ran ahead and was then set right", () => {
  it.each(deeds)(
    "sends $name made before the first run, or says that it isn't sent",
    async (deed) => {
      await things("one", "two", "end", "hub");
      pass(hour);
      restore();
      pass(-hour);
      const one = id("one");
      deed.act("one");
      const made = harness.server.rows.at(-1)?.id ?? "";
      const row = deed.name === "a new item" ? made : one;
      const sent = await run();
      if (sent.length > 0) expect(sent).toEqual([sentOf(deed, "one")]);
      else expect(said()).toContain(row);
    },
  );
});

describe("a clock set back since the restore", () => {
  it("settles what the backup held once, and sends what is done once it has caught up", async () => {
    await things("one", "two", "end", "hub");
    act("an edit", "two");
    restore();
    pass(-3 * hour);
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    expect(Object.keys(harness.problems())).toEqual([`edit-left:${id("two")}`]);
    harness.server.edit(id("one"), { note: "Mine" });
    expect(await run()).toEqual(["updated v-one note"]);
    pass(4 * hour);
    act("a trash", "two");
    act("an edit", "one");
    expect(await run()).toEqual(["trashed v-two", "updated v-one title"]);
  });
});

describe("whether a restore brought the state", () => {
  const said = (): boolean => "restored" in harness.problems();

  it.each<[string, () => void]>([
    [
      "names no instance",
      () => {
        Reflect.deleteProperty(harness.kept(), "instance");
      },
    ],
    [
      "names this one, whose own backup it is",
      () => {
        harness.kept()["instance"] = harness.server.instanceId;
      },
    ],
    [
      "is a first run's, which saved over it as the restore ended",
      () => {
        const kept = harness.kept();
        for (const key of Object.keys(kept)) Reflect.deleteProperty(kept, key);
        kept["instance"] = harness.server.instanceId;
      },
    ],
    [
      "came with an earlier restore too",
      () => {
        harness.kept()["restored"] = { at: "2026-09-01T00:00:00.000Z" };
      },
    ],
  ])("goes by Marfa's word where it %s", async (_which, make) => {
    await things("one", "two", "end", "hub");
    act("an edit", "one");
    harness.server.restoreElsewhere();
    make();
    act("a trash", "two");
    expect(await run()).toEqual(["trashed v-two"]);
    expect(said()).toBe(true);
    expect(await run()).toEqual([]);
    expect(said()).toBe(false);
  });

  it("goes by the instance's name alone where Marfa doesn't say", async () => {
    await things("one", "end", "hub");
    act("an edit", "one");
    harness.server.restoreElsewhere({ marks: false });
    Reflect.deleteProperty(harness.kept(), "instance");
    expect(await run()).toEqual(["updated v-one title"]);
    expect(said()).toBe(false);
  });

  it("reads the log from where the restore ended, also where the kit before this kept another place", async () => {
    await things("one", "two", "end", "hub");
    harness.server.restoreElsewhere();
    act("a trash", "one");
    const from = String(harness.server.head);
    expect(await run()).toEqual(["trashed v-one"]);
    Object.assign(harness.kept()["restored"] as object, { from });
    harness.server.purge("one");
    expect(await run()).toEqual(["purged v-one"]);
    expect(said()).toBe(false);
  });

  it.each<[string, () => Promise<void> | void]>([
    ["nothing else happened", () => undefined],
    [
      "it was deleted and written anew",
      async () => {
        harness.server.clearState();
        await run();
      },
    ],
  ])("is taken over once, also where %s", async (_when, make) => {
    await things("one", "two", "end", "hub");
    act("an edit", "one");
    harness.server.restoreElsewhere();
    expect(await run()).toEqual([]);
    await run();
    await make();
    act("an edit", "two");
    held.unreachable = new Set([id("two")]);
    expect(await run()).toEqual(["updated v-two title"]);
    held.unreachable = undefined;
    expect(await run()).toEqual(["updated v-two title"]);
    expect(said()).toBe(false);
  });
});

describe("the owner's items", () => {
  const target = "common.ticket.task";
  const mapTo = (ownerItems: boolean): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
      owner_items: ownerItems,
    };
    harness.server.saveMapping();
  };
  const mine = (name: string): string =>
    harness.server.insert(name, { title: name }, target, "app").id;
  async function mapped(ownerItems: boolean): Promise<void> {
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
      id: target,
      label: "Task",
      parent: "common.ticket",
      fields: {},
    });
    held = vendor([
      { source_id: "one", properties: { title: "One", vendor_id: "v-one" } },
    ]);
    held.direction = "both";
    held.vendorIdFor = (change) =>
      change.kind === "created" ? `v-${change.item.id}` : undefined;
    mapTo(ownerItems);
    await run();
  }

  it("are made at the vendor once the owner turns them on, where the backup's didn't sync", async () => {
    await mapped(false);
    mine("old");
    await run();
    pass(hour);
    restore();
    pass(hour);
    mine("since");
    expect(await run()).toEqual([]);
    mapTo(true);
    expect(await run()).toEqual(["created old title", "created since title"]);
    expect(said()).not.toContain("restored");
    expect(await run()).toEqual([]);
  });

  it("are named, and made once they change, where they may have waited in the backup", async () => {
    await mapped(true);
    const waited = mine("waited");
    pass(hour);
    restore();
    pass(hour);
    mapTo(false);
    expect(await run()).toEqual([]);
    expect(Object.keys(harness.problems())).toEqual(["restored"]);
    mine("since");
    mapTo(true);
    expect(await run()).toEqual(["created since title"]);
    expect(harness.problems()[`restored-made:${own}`]).toMatch(
      new RegExp(`^1 row of ${own} \\(${waited}\\)`),
    );
    harness.server.edit(waited, { note: "Mine" });
    expect(await run()).toEqual(["created waited note title"]);
    expect(await run()).toEqual([]);
  });

  it.each([[1], [600]])(
    "are named where the vendor hadn't answered their create and the owner then turned them off (%s of them)",
    async (count) => {
      await mapped(true);
      const waited = Array.from({ length: count }, (_, at) =>
        mine(`waited${String(at)}`),
      );
      held.unreachable = new Set(waited);
      await run();
      held.unreachable = undefined;
      mapTo(false);
      await run();
      held.changes = [];
      restore();
      expect(await run()).toEqual([]);
      expect(said()).toContain(`${String(count)} new item`);
      await run();
      mapTo(true);
      expect(await run()).toEqual([]);
      expect(harness.problems()[`restored-made:${own}`]).toMatch(
        new RegExp(`^${String(count)} rows? of ${own} \\(${waited[0] ?? ""}`),
      );
      harness.server.edit(waited[0] ?? "", { note: "Mine" });
      expect(await run()).toEqual(["created waited0 note title"]);
    },
    60_000,
  );

  it("are not sent a trash from the backup once the owner turns them on again", async () => {
    await mapped(true);
    const linked = mine("linked");
    const other = mine("other");
    await run();
    harness.server.trash(linked);
    pass(hour);
    restore();
    pass(hour);
    mapTo(false);
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    mapTo(true);
    expect(await run()).toEqual([]);
    expect(harness.problems()[`restored-binned:${own}`]).toContain(linked);
    harness.server.trash(other);
    expect(await run()).toEqual([`trashed v-${other}`]);
    harness.server.restore(linked);
    expect(await run()).toEqual([`restored v-${linked}`]);
  });

  it("are named too where a backup of the restored Marfa is restored in turn", async () => {
    await mapped(true);
    const waited = mine("waited");
    restore();
    mapTo(false);
    await run();
    await run();
    restore();
    harness.server.instanceId = "a-third-instance";
    expect(await run()).toEqual([]);
    mapTo(true);
    expect(await run()).toEqual([]);
    expect(harness.problems()[`restored-made:${own}`]).toContain(waited);
  });

  it("are named too where the kind was turned off and on since the restore", async () => {
    await mapped(true);
    const waited = mine("waited");
    restore();
    for (const enabled of [true, false, true]) {
      mapTo(false);
      Object.assign(harness.server.mapping.kinds["entry"] ?? {}, { enabled });
      await run();
    }
    mapTo(true);
    expect(await run()).toEqual([]);
    expect(harness.problems()[`restored-made:${own}`]).toContain(waited);
  });

  it("are named where the owner turned them on by the first run, which no run of the backup read", async () => {
    await mapped(false);
    const waited = mine("waited");
    mapTo(true);
    restore();
    expect(await run()).toEqual([]);
    expect(harness.problems()[`restored-made:${own}`]).toContain(waited);
  });
});

it("lets go of all that names another instance's log or waited to be sent", () => {
  const item = { id: "a", type: own } as never;
  const target = "my.todo";
  const kept: Kept = {
    state: {},
    conditions: { "change-refused:a": "no" },
    instance: "one",
    restored: { at: "then", creates: packed([keyHash("", "c")]) },
    cursor: "9",
    watched: [own],
    earlier: { agreedSince: "AAAAAAAAAAA=" },
    uncleared: "AAAAAAAAAAA=",
    purges: [{ id: "p", type: own } as never],
    loggedPurges: [{ type: own, at: packPositions([3, 4]) }],
    purgedWith: { [own]: packPositions([5]) },
    outbound: [
      { change: { kind: "created", item }, operation: "change" },
    ] as never,
    leftRows: { [own]: { past: { from: "7", renamed: "AAAAAAAAAAA=" } } },
    onTypes: { [own]: { counted: { binned: 1 }, [target]: { binned: 0 } } },
    unanswered: {
      sent: { a: "then", b: "then" },
      more: { count: 3, sent: "x" },
    },
  };
  takeOver(kept, {
    instance: "two",
    at: "now",
    from: "2",
    owners: [],
    carries: true,
    kinds: [{ type: own, carriesFrom: "sync", target }],
  });
  const { conditions, ...rest } = kept;
  expect(rest).toEqual({
    state: {},
    instance: "two",
    cursor: "2",
    watched: [],
    onTypes: { [own]: { counted: { binned: 1 }, [target]: { binned: 0 } } },
    leftRows: {
      [own]: {
        past: { from: "2", unproven: true, renamed: "AAAAAAAAAAA=" },
        counted: { from: "2", unproven: true },
        [target]: { unproven: true },
      },
    },
    carried: { [own]: { on: false, key: "sync", since: "now" } },
    restored: {
      at: "now",
      creates: packed(["c", "a", "b"].map((one) => keyHash("", one))),
      dropped: { waited: { carries: true, purges: 3, creates: 5 } },
    },
  });
  expect(Object.keys(conditions)).toEqual([
    "restored",
    "purges-let-go:restored",
    "creates-let-go:restored",
  ]);
  expect(conditions["purges-let-go:restored"]).toMatch(/^3 purges /);
  expect(conditions["creates-let-go:restored"]).toContain("5 new items");
});

it("sends no remake that got no answer in the backup", async () => {
  await things("one", "two", "end", "hub");
  held.gone = new Map([[id("one"), "v-again"]]);
  act("a trash", "one");
  await run();
  harness.server.restore(id("one"));
  held.remakeFail = { id: id("one"), error: new Error("ended here") };
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(harness.agreement(id("one"))).toHaveProperty("attempted");
  held.remakes = [];
  held.entries = [];
  restore();
  expect(await run()).toEqual([]);
  expect(await run()).toEqual([]);
  expect(held.remakes).toEqual([]);
  expect(harness.agreement(id("one"))).not.toHaveProperty("attempted");
});

it("makes an item once that waited in the backup to be made, and was changed here", async () => {
  await things("one", "end", "hub");
  const made = harness.server.insert("made", { title: "Old" }, own, "me");
  held.unreachable = new Set([made.id]);
  await run();
  held.unreachable = undefined;
  restore();
  pass(hour);
  harness.server.edit(made.id, { title: "Mine" });
  expect(await run()).toEqual(["created Mine title favorite:false"]);
  expect(await run()).toEqual([]);
  expect(await run()).toEqual([]);
});

it("settles an item once whose agreement has no room to say when", async () => {
  held = vendor([
    { source_id: "one", properties: { title: "One", vendor_id: "v-one" } },
  ]);
  await run();
  const agreed = harness.server.agreements.get(id("one"));
  if (agreed === undefined) throw new Error("nothing agreed");
  const room = 16 * 1024 - Buffer.byteLength(JSON.stringify(agreed.record));
  Object.assign(agreed.record, { filler: "x".repeat(room - 45) });
  restore();
  expect(await run()).toEqual([]);
  expect(harness.agreement(id("one"))).toMatchObject({ settled: "" });
});

it("sends a purge here by the agreed link, whatever somebody typed in the backup", async () => {
  await things("one", "two", "end", "hub");
  harness.server.edit(id("one"), { vendor_id: "v-other" });
  await restoreAsTheVendorWaits();
  pass(2 * hour);
  act("a purge", "one");
  act("a purge", "two");
  expect(await run()).toEqual(["purged v-one", "purged v-two"]);
});

it.each([
  ["a trash", "trashed v-one"],
  ["an archive", "archived v-one"],
])(
  "sends %s that is made again here before a run has settled the item",
  async (deed, sent) => {
    await things("one", "end", "hub");
    act(deed, "one");
    await restoreAsTheVendorWaits();
    pass(2 * hour);
    if (deed === "a trash") harness.server.restore(id("one"));
    else harness.server.transition(id("one"), "active");
    act(deed, "one");
    expect(await run()).toEqual([sent]);
    expect(said()).not.toContain("restored-");
  },
);

it("says of an edit that it waited in the backup, also once its kind was turned off and on", async () => {
  await things("one", "end", "hub");
  act("an edit", "one");
  restore();
  await run();
  const { mapping } = harness.server;
  for (const enabled of [false, true]) {
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled, target_type: own };
    harness.server.saveMapping();
    expect(await run()).toEqual([]);
  }
  expect(said()).toContain(`title on ${id("one")} waited in the backup`);
});

it("keeps what the restore says before other conditions where not all fit", async () => {
  await things("one", "end", "hub");
  act("a trash", "one");
  restore();
  held.conditions = Array.from({ length: 250 }, (_, at): [string, string] => [
    `own-${String(at)}`,
    "said",
  ]);
  await run();
  const keys = Object.keys(harness.problems());
  expect(keys).toHaveLength(200);
  expect(keys.slice(0, 2)).toEqual(["restored", `restored-binned:${own}`]);
});

it("keeps when Marfa was restored in a state with no room for what it names", () => {
  const restored = { at: "now", from: "2" };
  const kept: Kept = {
    state: { text: "x".repeat(stateCap - 200) },
    conditions: {},
    restored: {
      ...restored,
      dropped: {
        rows: { [`made:${own}`]: { first: [], ids: "A".repeat(400) } },
      },
    },
  };
  expect(fittedState(kept).restored).toEqual(restored);
  const buried = { ...kept, state: {}, buried: { now: "x".repeat(stateCap) } };
  expect(fittedState(buried).restored).toEqual(kept.restored);
});
