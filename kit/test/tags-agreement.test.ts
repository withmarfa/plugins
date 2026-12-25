import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { Declined, Unreachable } from "../src/rows.js";
import {
  Harness,
  labelledType,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

type Tagged = Entry & { tags: string[]; favorite: boolean };

// Applies each tag change it is sent to its own list, as a connector must.
function bookmarks(
  start: Record<string, string[]>,
  declared: Vendor["tagKind"] = { tags: true, favorite: true },
): Vendor & { things: Map<string, Tagged> } {
  const things = new Map<string, Tagged>(
    Object.entries(start).map(([id, tags]) => [
      id,
      {
        source_id: id,
        properties: { title: `Thing ${id}`, vendor_id: `v-${id}` },
        tags,
        favorite: false,
      },
    ]),
  );
  const held = Object.assign(vendor([...things.values()]), {
    things,
    tagKind: declared,
  });
  held.answer = (change: Change) => {
    const thing = things.get(change.item.source_id ?? "");
    if (thing === undefined) return undefined;
    if (change.tags !== undefined) {
      thing.tags = [
        ...thing.tags.filter((tag) => !change.tags?.removed.includes(tag)),
        ...change.tags.added.filter((tag) => !thing.tags.includes(tag)),
      ];
    }
    if (change.favorite !== undefined) thing.favorite = change.favorite;
    return undefined;
  };
  return held;
}

function thing(held: { things: Map<string, Tagged> }, id: string): Tagged {
  const found = held.things.get(id);
  if (found === undefined) throw new Error(`no thing ${id}`);
  return found;
}

function tagsOf(id: string): string[] {
  return [...(harness.server.tags.get(id) ?? [])].sort();
}

function tagChanges(held: Vendor): Change[] {
  return held.changes.filter(
    (change) => change.tags !== undefined || change.favorite !== undefined,
  );
}

function raised(prefix: string): string[] {
  return Object.entries(harness.problems())
    .filter(([key]) => key.startsWith(prefix))
    .map(([, message]) => message);
}

function agreementRoute(): string {
  const write = harness.server.requests.find(
    (request) =>
      request.path.endsWith("/agreements") && request.method !== "GET",
  );
  if (write === undefined) throw new Error("no agreement was written");
  return `${write.method} ${write.path}`;
}

function stopAfterTagWrite(): void {
  const before = harness.server.tagWrites;
  harness.server.refuseWhere(
    agreementRoute(),
    () => harness.server.tagWrites > before,
    503,
    "unavailable",
  );
}

function stopAfterChange(held: Vendor): void {
  const before = held.changes.length;
  harness.server.refuseWhere(
    agreementRoute(),
    () => held.changes.length > before,
    503,
    "unavailable",
  );
}

it("records as agreed no tag the vendor's answer holds that Marfa does not", async () => {
  const held = bookmarks({ one: ["a"] });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  // Marfa adds "m"; the vendor's answer holds a tag of its own, "s", that
  // Marfa never had.
  harness.server.setTags(row.id, ["a", "m"]);
  held.answer = (change) => {
    if (change.tags === undefined) return undefined;
    const answered = thing(held, "one");
    answered.tags = ["a", "m", "s"];
    return { ...answered, tags: [...answered.tags] };
  };
  expect(await harness.twoWay(held)).toBe(0);
  held.answer = () => undefined;

  // The vendor's next entry still holds "s": it reaches Marfa and is never
  // removed at the vendor.
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "m", "s"]);
  expect(thing(held, "one").tags.sort()).toEqual(["a", "m", "s"]);
  expect(
    tagChanges(held).flatMap((change) => change.tags?.removed ?? []),
  ).toEqual([]);
});

it("records as agreed no favorite Marfa had no room for, and never unfavorites it at the vendor", async () => {
  const many = Array.from({ length: 100 }, (_, at) => `t${String(at)}`);
  const held = bookmarks({ one: many });
  thing(held, "one").favorite = true;
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(harness.server.tags.get(row.id)).toHaveLength(100);
  expect(harness.server.tags.get(row.id)).not.toContain("favorite");

  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(
    tagChanges(held).filter((change) => change.favorite === false),
  ).toEqual([]);
  expect(thing(held, "one").favorite).toBe(true);
});

it("starts from a union when tags are turned off and on again, removing no Marfa tag", async () => {
  const held = bookmarks({ one: ["old", "keep"] }, { tags: true });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["keep", "old"]);

  harness.server.mapping = {
    version: 1,
    kinds: { entry: { tags: "none" } },
    rewrites: [],
  };
  expect(await harness.twoWay(held)).toBe(0);
  thing(held, "one").tags = ["keep"];
  expect(await harness.twoWay(held)).toBe(0);

  harness.server.mapping = { version: 2, kinds: { entry: {} }, rewrites: [] };
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["keep", "old"]);
  // The union goes both ways: the vendor takes Marfa's tag again.
  expect(thing(held, "one").tags.sort()).toEqual(["keep", "old"]);
});

it("keeps the agreement through a mapping change that leaves the kind's tags and favorite as they are", async () => {
  const held = bookmarks({ one: ["a", "x"] });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  // The vendor drops the agreed "x", and the owner changes the mapping
  // elsewhere: the tier, not the tags or favorite.
  thing(held, "one").tags = ["a"];
  harness.server.mapping = {
    version: 1,
    kinds: { entry: { tier: "library" } },
    rewrites: [],
  };
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a"]);
  expect(thing(held, "one").tags).toEqual(["a"]);
  expect(tagChanges(held)).toEqual([]);

  // Marfa's own removal still reaches the vendor under the next version.
  harness.server.setTags(row.id, []);
  harness.server.mapping = { version: 2, kinds: { entry: {} }, rewrites: [] };
  expect(await harness.twoWay(held)).toBe(0);
  expect(thing(held, "one").tags).toEqual([]);
  expect(tagsOf(row.id)).toEqual([]);
});

it("starts from a union when the favorite is turned off and on again", async () => {
  const held = bookmarks({ one: [] }, { favorite: true });
  thing(held, "one").favorite = true;
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["favorite"]);

  harness.server.mapping = {
    version: 1,
    kinds: { entry: { favorite: false } },
    rewrites: [],
  };
  expect(await harness.twoWay(held)).toBe(0);
  thing(held, "one").favorite = false;
  expect(await harness.twoWay(held)).toBe(0);

  harness.server.mapping = { version: 2, kinds: { entry: {} }, rewrites: [] };
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["favorite"]);
  expect(thing(held, "one").favorite).toBe(true);
});

it("keeps a tag re-added in Marfa after a stop between the vendor's removal landing and the agreement", async () => {
  const held = bookmarks({ one: ["a", "x"] });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  // The vendor drops the agreed "x"; Marfa's removal lands; the run stops
  // before the agreement is kept.
  thing(held, "one").tags = ["a"];
  stopAfterTagWrite();
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
  expect(tagsOf(row.id)).toEqual(["a"]);

  // The person adds "x" again in Marfa.
  harness.server.setTags(row.id, ["a", "x"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "x"]);
  expect(thing(held, "one").tags.sort()).toEqual(["a", "x"]);
  expect(tagChanges(held).at(-1)?.tags).toEqual({ added: ["x"], removed: [] });
});

it("keeps a tag re-added in Marfa after a stop between Marfa's removal reaching the vendor and the agreement", async () => {
  const held = bookmarks({ one: ["a", "y"] });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  // Marfa drops the agreed "y"; the vendor takes the removal; the run stops
  // before the agreement is kept.
  harness.server.setTags(row.id, ["a"]);
  stopAfterChange(held);
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
  expect(thing(held, "one").tags).toEqual(["a"]);

  harness.server.setTags(row.id, ["a", "y"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "y"]);
  expect(thing(held, "one").tags.sort()).toEqual(["a", "y"]);
});

describe("a tag or favorite a run was about to write when it was cut off", () => {
  interface Request {
    method: string;
    path: string;
    body: unknown;
  }
  const tagWrite = ({ method, path }: Request) =>
    method === "PUT" && path.endsWith("/tags");
  const save = ({ method, path }: Request) =>
    `${method} ${path}` === agreementRoute();
  const inField = () => {
    harness.server.installType({ ...labelledType });
    harness.server.mapping = {
      version: 1,
      kinds: { entry: { tags: { field: "labels" } } },
      rewrites: [],
    };
  };
  const fieldWrite = ({ method, path, body }: Request) =>
    method === "PATCH" &&
    path.startsWith("/items/") &&
    JSON.stringify(body).includes('"labels"');

  // Refuses every request from the first this answers for.
  async function cutOff(
    held: Vendor,
    from: (request: Request) => boolean,
  ): Promise<void> {
    let down = false;
    harness.server.beforeAnswer = (request) => {
      if (request.path.endsWith("/hold")) return;
      down ||= from(request);
      if (down)
        harness.server.refuseWhere(
          `${request.method} ${request.path}`,
          () => true,
          503,
          "unavailable",
        );
    };
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.beforeAnswer = undefined;
    harness.server.stopRefusing();
  }
  const ran = async (held: Vendor) => {
    held.changes = [];
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
    return tagChanges(held).map(({ tags, favorite }) => ({
      ...tags,
      ...(favorite !== undefined && { favorite }),
    }));
  };
  const id = () => harness.server.row("one").id;
  const wrote = (): ((request: Request) => boolean) => {
    const before = harness.server.tagWrites;
    return (one) => save(one) && harness.server.tagWrites > before;
  };

  it.each([
    ["before Marfa took it", () => tagWrite],
    ["before it was agreed", wrote],
  ])("is not sent back where the service removed it, %s", async (_, when) => {
    const held = bookmarks({ one: ["a", "x"] });
    thing(held, "one").favorite = true;
    await ran(held);
    Object.assign(thing(held, "one"), { tags: ["a"], favorite: false });
    await cutOff(held, when());
    expect(await ran(held)).toEqual([]);
    expect(tagsOf(id())).toEqual(["a"]);
    expect(thing(held, "one")).toMatchObject({ tags: ["a"], favorite: false });
  });

  it("is removed in Marfa where the service added it and has since removed it", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    Object.assign(thing(held, "one"), { tags: ["a", "x"], favorite: true });
    await cutOff(held, wrote());
    expect(tagsOf(id())).toEqual(["a", "favorite", "x"]);
    Object.assign(thing(held, "one"), { tags: ["a"], favorite: false });
    expect(await ran(held)).toEqual([]);
    expect(tagsOf(id())).toEqual(["a"]);
  });

  it("is sent as removed where a person took it off since", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    Object.assign(thing(held, "one"), { tags: ["a", "x"], favorite: true });
    await cutOff(held, wrote());
    harness.server.setTags(id(), ["a"]);
    expect(await ran(held)).toEqual([
      { added: [], removed: ["x"], favorite: false },
    ]);
    expect(tagsOf(id())).toEqual(["a"]);
  });

  it("is agreed by what the row holds now where the log is lost", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    thing(held, "one").tags = ["a", "x"];
    await cutOff(held, wrote());
    thing(held, "one").tags = ["a"];
    harness.server.tooOld = true;
    expect(await ran(held)).toEqual([]);
    expect(tagsOf(id())).toEqual(["a"]);
  });

  it("still sends a favorite of a person's, which it did not write", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    harness.server.setTags(id(), ["a", "favorite"]);
    thing(held, "one").tags = ["a", "x"];
    held.unreachable = new Set([id()]);
    await cutOff(held, wrote());
    held.unreachable = undefined;
    expect(await ran(held)).toMatchObject([{ favorite: true }]);
    expect(tagsOf(id())).toEqual(["a", "favorite", "x"]);
  });

  it("goes by nothing the row held before the write", async () => {
    const held = bookmarks({ one: ["a", "x"] });
    await ran(held);
    harness.server.setTags(id(), ["a"]);
    harness.server.setTags(id(), ["a", "x"]);
    thing(held, "one").tags = ["a"];
    await cutOff(held, tagWrite);
    expect(tagsOf(id())).toEqual(["a", "x"]);
    expect(await ran(held)).toEqual([]);
    expect(tagsOf(id())).toEqual(["a"]);
  });

  it("holds for tags kept in a field", async () => {
    inField();
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    const labels = () => harness.server.row("one").properties["labels"];
    thing(held, "one").tags = ["a", "x"];
    await cutOff(
      held,
      (one) => save(one) && (labels() as string[]).includes("x"),
    );
    thing(held, "one").tags = ["a"];
    expect(await ran(held)).toEqual([]);
    expect(labels()).toEqual(["a"]);
    thing(held, "one").tags = [];
    await cutOff(held, fieldWrite);
    expect(await ran(held)).toEqual([]);
    expect(labels()).toEqual([]);
  });

  it.each([
    ["none", { tags: "none" as const, favorite: false }],
    ["the tags alone", { favorite: false }],
  ])(
    "holds once a choice of the owner's brings more than %s",
    async (_, before) => {
      harness.server.mapping = {
        version: 1,
        kinds: { entry: before },
        rewrites: [],
      };
      const held = bookmarks({ one: ["a"] });
      await ran(held);
      thing(held, "one").tags = ["a", "x"];
      harness.server.mapping = {
        version: 2,
        kinds: { entry: {} },
        rewrites: [],
      };
      await cutOff(held, wrote());
      expect(tagsOf(id())).toEqual(["a", "x"]);
      thing(held, "one").tags = ["a"];
      expect(await ran(held)).toEqual([]);
      expect(tagsOf(id())).toEqual(["a"]);
    },
  );

  it.each([
    ["before it was sent", (held: Vendor) => () => held.changes.length > 0],
    ["for the save alone", () => save],
  ])("is still sent as removed after a run cut off %s", async (_, when) => {
    const held = bookmarks({ one: ["a", "x"] });
    thing(held, "one").favorite = true;
    await ran(held);
    harness.server.setTags(id(), ["a"]);
    const { answer } = held;
    held.answer = () => {
      throw new Unreachable("not sent");
    };
    held.changes = [];
    await cutOff(held, when(held));
    held.answer = answer;
    expect(await ran(held)).toEqual([
      { added: [], removed: ["x"], favorite: false },
    ]);
    expect(tagsOf(id())).toEqual(["a"]);
    expect(thing(held, "one").tags).toEqual(["a"]);
  });

  it("gives way to an undo once the service took it without an answer", async () => {
    const held = bookmarks({ one: ["a", "x"] });
    await ran(held);
    const { answer } = held;
    held.answer = (change) => {
      answer?.(change);
      throw new Unreachable("no answer");
    };
    harness.server.setTags(id(), ["a", "y", "favorite"]);
    expect(await ran(held)).toHaveLength(1);
    expect(thing(held, "one")).toMatchObject({
      tags: ["a", "y"],
      favorite: true,
    });
    held.answer = answer;
    harness.server.setTags(id(), ["a", "x"]);
    expect(await ran(held)).toEqual([
      { added: ["x"], removed: ["y"], favorite: false },
    ]);
    expect(tagsOf(id())).toEqual(["a", "x"]);
    expect(thing(held, "one")).toMatchObject({
      tags: ["a", "x"],
      favorite: false,
    });
    await ran(held);
    expect(harness.agreement(id())?.["tags"]).not.toHaveProperty("sent");
  });

  it("gives way to an undo where a retry of it landed after a read that did not show it", async () => {
    const held = bookmarks({ one: ["a"] });
    held.journaled = true;
    await ran(held);
    harness.server.setTags(id(), ["a", "y", "favorite"]);
    held.unreachable = new Set([id()]);
    await ran(held);
    await ran(held);
    expect(thing(held, "one")).toMatchObject({ tags: ["a"], favorite: false });
    harness.server.setTags(id(), ["a"]);
    held.unreachable = undefined;
    const { answer } = held;
    held.answer = (change) => {
      answer?.(change);
      throw new Unreachable("no answer");
    };
    await ran(held);
    expect(thing(held, "one")).toMatchObject({
      tags: ["a", "y"],
      favorite: true,
    });
    held.answer = answer;
    await ran(held);
    await ran(held);
    expect(tagsOf(id())).toEqual(["a"]);
    expect(thing(held, "one")).toMatchObject({ tags: ["a"], favorite: false });
  });

  it("gives way to an undo that went by as a field was refused", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    const { answer, entries } = held;
    held.answer = (change) => {
      answer?.(change);
      throw new Unreachable("no answer");
    };
    harness.server.setTags(id(), ["a", "y"]);
    await ran(held);
    held.answer = answer;
    const { source_id, properties } = thing(held, "one");
    held.entries = [{ source_id, properties }];
    harness.server.setTags(id(), ["a"]);
    harness.server.edit(id(), { note: "mine" });
    held.refused = new Map([[id(), "no"]]);
    await ran(held);
    held.refused = undefined;
    held.entries = entries;
    expect(await ran(held)).toEqual([{ added: [], removed: ["y"] }]);
    expect(tagsOf(id())).toEqual(["a"]);
  });

  it("gives way to an undo that went by as another tag was sent", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    const { answer, entries } = held;
    held.answer = (change) => {
      answer?.(change);
      throw new Unreachable("no answer");
    };
    harness.server.setTags(id(), ["a", "y"]);
    await ran(held);
    held.answer = answer;
    const { source_id, properties } = thing(held, "one");
    held.entries = [{ source_id, properties }];
    harness.server.setTags(id(), ["a", "z"]);
    expect(await ran(held)).toEqual([{ added: ["z"], removed: [] }]);
    held.entries = entries;
    expect(await ran(held)).toEqual([{ added: [], removed: ["y"] }]);
    expect(tagsOf(id())).toEqual(["a", "z"]);
  });

  it("gives way to an undo however many agreed tags the row holds", async () => {
    const long = Array.from(
      { length: 90 },
      (_, at) => `${String(at).padStart(3, "0")}${"é".repeat(120)}`,
    );
    const held = bookmarks({ one: long });
    await ran(held);
    expect(harness.agreement(id())?.["tags"]).toHaveProperty("marks");
    const { answer } = held;
    held.answer = (change) => {
      answer?.(change);
      throw new Unreachable("no answer");
    };
    harness.server.setTags(id(), [...long.slice(1), "y"]);
    await ran(held);
    held.answer = answer;
    harness.server.setTags(id(), long);
    const one = thing(held, "one");
    one.tags = one.tags.filter((tag) => tag !== long[1]);
    expect(await ran(held)).toEqual([{ added: [long[0]], removed: ["y"] }]);
    await ran(held);
    const left = long.filter((tag) => tag !== long[1]);
    expect(tagsOf(id())).toEqual(left);
    expect([...one.tags].sort()).toEqual(left);
  });

  it("is saved in one request for all the rows, and nothing is written where that fails", async () => {
    const keys = Array.from({ length: 60 }, (_, at) => String(at + 1));
    const held = bookmarks(
      Object.fromEntries(keys.map((key) => [key, ["a", "x"]])),
    );
    await ran(held);
    await ran(held);
    const saves = (since: number) =>
      harness.server.requests.slice(since).filter(save).length;
    let since = harness.server.requests.length;
    await ran(held);
    const quiet = saves(since);
    for (const key of keys) thing(held, key).tags = ["a"];
    since = harness.server.requests.length;
    await ran(held);
    expect(saves(since)).toBe(quiet + 1);
    for (const key of keys) thing(held, key).tags = ["a", "y"];
    const writes = harness.server.tagWrites;
    await cutOff(
      held,
      (one) => save(one) && JSON.stringify(one.body).includes('"writing"'),
    );
    expect(harness.server.tagWrites).toBe(writes);
  });

  it("sends the others where a row was purged meanwhile", async () => {
    const keys = Array.from({ length: 5 }, (_, at) => String(at + 1));
    const held = bookmarks(
      Object.fromEntries(keys.map((key) => [key, ["a", "x"]])),
    );
    await ran(held);
    for (const key of keys)
      harness.server.setTags(harness.server.row(key).id, ["a"]);
    harness.server.beforeAnswer = (request) => {
      if (!JSON.stringify(request.body ?? "").includes('"sent"')) return;
      harness.server.beforeAnswer = undefined;
      harness.server.purge("3");
    };
    expect(await ran(held)).toHaveLength(4);
    expect(harness.problems()).toEqual({});
  });

  it("gives way to an undo of what was sent once another writer was met", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    thing(held, "one").tags = ["a", "x"];
    harness.server.beforeTagWrite = (row) => {
      harness.server.setTags(row, ["a", "m"]);
    };
    held.changes = [];
    await cutOff(held, () => held.changes.length > 0);
    expect(thing(held, "one").tags).toEqual(["a", "x", "m"]);
    harness.server.setTags(id(), ["a", "x"]);
    expect(await ran(held)).toEqual([{ added: [], removed: ["m"] }]);
    expect(tagsOf(id())).toEqual(["a", "x"]);
  });

  it("sends nothing from before its kind began to be carried anew", async () => {
    const held = bookmarks({ one: ["a"] });
    await ran(held);
    thing(held, "one").tags = ["a", "x"];
    await cutOff(held, wrote());
    harness.server.setTags(id(), ["a"]);
    held.carriesFrom = "a later version";
    expect(await ran(held)).toEqual([]);
    expect(await ran(held)).toEqual([]);
  });

  it("carries none of the tags kept in original_values", async () => {
    const service = Array.from({ length: 102 }, (_, at) => `t${String(at)}`);
    const held = bookmarks({ one: ["a"] });
    held.kindType = {
      ...linkedType,
      fields: { ...linkedType.fields, original_values: { type: "object" } },
    };
    held.kindFields = [...testFields, "original_values"];
    await ran(held);
    harness.server.setTags(id(), ["a", "mine"]);
    thing(held, "one").tags = ["a", ...service];
    const { version } = harness.server.row("one");
    // The entry's write, then the one for what the person's tag left no room for.
    await cutOff(
      held,
      (one) => save(one) && harness.server.row("one").version > version + 1,
    );
    held.entries = [];
    held.changes = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map(({ changed }) => [...changed])).not.toContainEqual([
      "original_values",
    ]);
    expect(raised("put-back:")).toEqual([]);
  });

  it("writes the tags of a row whose agreement has no room to say so", async () => {
    const tags = (first: string) =>
      Array.from({ length: 90 }, (_, at) =>
        `${first}${String(at)}`.padEnd(100, "-"),
      );
    const held = bookmarks({ one: tags("a") });
    await ran(held);
    thing(held, "one").tags = tags("b");
    expect(await ran(held)).toEqual([]);
    expect(tagsOf(id())).toEqual(tags("b").sort());
  });
});

describe("a tag or favorite that was sent and the service didn't take", () => {
  const sentOf = (key: string) =>
    (
      harness.agreement(harness.server.row(key).id)?.["tags"] as
        { sent?: unknown } | undefined
    )?.sent;
  const mine = ["a", "y", "favorite"];
  // Both items are tagged in Marfa, and the run gets no further than the first.
  const tagged = async (error: () => Error, code = 0) => {
    const held = bookmarks({ one: ["a"], two: ["a"] });
    await harness.twoWay(held);
    for (const key of ["one", "two"])
      harness.server.setTags(harness.server.row(key).id, mine);
    const { answer } = held;
    held.answer = () => {
      throw error();
    };
    held.changes = [];
    expect(await harness.twoWay(held)).toBe(code);
    held.answer = answer;
    held.changes = [];
    harness.clock.advance(60_000);
    return held;
  };
  // A person takes them off, and then the service's user sets the same.
  const setsTheSame = async (
    held: ReturnType<typeof bookmarks>,
    keys: string[],
  ) => {
    for (const key of ["one", "two"])
      harness.server.setTags(harness.server.row(key).id, ["a"]);
    for (const key of keys)
      Object.assign(thing(held, key), { tags: ["a", "y"], favorite: true });
    held.entries = keys.map((key) => thing(held, key));
    expect(await harness.twoWay(held)).toBe(0);
  };
  const limited = () =>
    new Unreachable("limited", {
      requestNotApplied: true,
      retryAt: new Date(harness.clock.now().getTime() + 1000).toISOString(),
    });

  it("is told from the service's own where the service was limited", async () => {
    const held = await tagged(limited);
    expect([sentOf("one"), sentOf("two")]).toEqual([undefined, undefined]);
    await setsTheSame(held, ["one", "two"]);
    expect(tagChanges(held)).toEqual([]);
    for (const key of ["one", "two"])
      expect(tagsOf(harness.server.row(key).id)).toEqual([...mine].sort());
  });

  it("is told from the service's own where the run ended at another item", async () => {
    const held = await tagged(() => new Error("no such change"), 1);
    expect(sentOf("two")).toBeUndefined();
    await setsTheSame(held, ["two"]);
    expect(
      tagChanges(held).filter(({ item }) => item.source_id === "two"),
    ).toEqual([]);
    expect(tagsOf(harness.server.row("two").id)).toEqual([...mine].sort());
  });

  it("is told from the service's own after a read that says nothing of the item", async () => {
    const held = await tagged(() => new Unreachable("no answer"));
    for (const key of ["one", "two"])
      harness.server.setTags(harness.server.row(key).id, ["a"]);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect([sentOf("one"), sentOf("two")]).toEqual([undefined, undefined]);
    await setsTheSame(held, ["one", "two"]);
    expect(tagChanges(held)).toEqual([]);
    expect(tagsOf(harness.server.row("one").id)).toEqual([...mine].sort());
  });

  it("gives way to an undo that a run ended before it carried, and that no later read shows", async () => {
    const held = bookmarks({ one: ["a"], two: ["a"] });
    await harness.twoWay(held);
    for (const key of ["one", "two"])
      harness.server.setTags(harness.server.row(key).id, mine);
    const { answer } = held;
    held.answer = (change) => {
      answer?.(change);
      throw new Unreachable("no answer");
    };
    expect(await harness.twoWay(held)).toBe(0);
    for (const key of ["one", "two"])
      harness.server.setTags(harness.server.row(key).id, ["a"]);
    held.answer = () => {
      throw new Error("no such change");
    };
    expect(await harness.twoWay(held)).toBe(1);
    held.answer = answer;
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagsOf(harness.server.row("two").id)).toEqual(["a"]);
    expect(thing(held, "two")).toMatchObject({ tags: ["a"], favorite: false });
  });

  it("can still have been taken after a read that didn't reach the item", async () => {
    const held = await tagged(() => new Unreachable("no answer"));
    for (const key of ["one", "two"])
      harness.server.setTags(harness.server.row(key).id, ["a"]);
    held.twoWayRead = (context) => {
      context.unread(linkedType.id);
      return Promise.resolve();
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    delete held.twoWayRead;
    await setsTheSame(held, ["one"]);
    expect(tagChanges(held)).toMatchObject([
      { tags: { added: [], removed: ["y"] }, favorite: false },
    ]);
    expect(tagsOf(harness.server.row("one").id)).toEqual(["a"]);
  });

  it("is told from the service's own after a run that read the item and was limited before an edit of it", async () => {
    const held = await tagged(() => new Unreachable("no answer"));
    for (const key of ["one", "two"])
      harness.server.edit(harness.server.row(key).id, { note: "mine" });
    const { answer } = held;
    held.answer = () => {
      throw limited();
    };
    expect(await harness.twoWay(held)).toBe(0);
    held.answer = answer;
    harness.clock.advance(60_000);
    expect([sentOf("one"), sentOf("two")]).toEqual([undefined, undefined]);
    held.changes = [];
    await setsTheSame(held, ["one", "two"]);
    expect(tagChanges(held)).toEqual([]);
    for (const key of ["one", "two"])
      expect(tagsOf(harness.server.row(key).id)).toEqual([...mine].sort());
  });

  it("is told from the service's own where the connector left it for later", async () => {
    const held = await tagged(() => new Declined("later", { leave: true }));
    expect([sentOf("one"), sentOf("two")]).toEqual([undefined, undefined]);
    await setsTheSame(held, ["one", "two"]);
    expect(tagChanges(held)).toEqual([]);
  });

  it("is told from the service's own where Marfa failed to save it before it was sent", async () => {
    const held = bookmarks({ one: ["a"] });
    await harness.twoWay(held);
    harness.server.setTags(harness.server.row("one").id, mine);
    harness.server.beforeAnswer = ({ method, path, body }) => {
      if (
        !path.endsWith("/agreements") ||
        !JSON.stringify(body ?? {}).includes('"sent"')
      )
        return;
      harness.server.beforeAnswer = undefined;
      harness.server.refuseNext(`${method} ${path}`, 500, "internal_error");
    };
    held.changes = [];
    expect(await harness.twoWay(held)).toBe(1);
    expect(held.changes).toEqual([]);
    expect(sentOf("one")).toBeUndefined();
  });

  it.each([
    ["without", ["a"], ["a", "y"]],
    ["with", ["a", "y"], ["a"]],
  ])(
    "is let go or agreed by a read that finds the service %s it while the item is in the bin",
    async (_, holds, next) => {
      const held = await tagged(() => new Unreachable("no answer"));
      for (const key of ["one", "two"])
        harness.server.trash(harness.server.row(key).id);
      for (const tags of [holds, next]) {
        thing(held, "one").tags = tags;
        expect(await harness.twoWay(held)).toBe(0);
        expect(sentOf("one")).toBeUndefined();
      }
      const { id } = harness.server.row("one");
      harness.server.restore(id);
      if (holds.length < next.length) harness.server.setTags(id, ["a"]);
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(tagsOf(id).filter((tag) => tag !== "favorite")).toEqual(next);
      expect(thing(held, "one").tags).toEqual(next);
    },
  );
});

it.each([
  ["with the time", { changed_at: "2027-01-01T00:00:00.000Z" }],
  ["with nothing else", {}],
])(
  "brings a tag and a favorite that the service set while it refused the item's trash, once it is restored: %s",
  async (_, more) => {
    const held = bookmarks({ one: ["a"] });
    await harness.twoWay(held);
    const { id } = harness.server.row("one");
    harness.server.trash(id);
    held.refused = new Map([[id, "not allowed"]]);
    Object.assign(thing(held, "one"), {
      tags: ["a", "theirs"],
      favorite: true,
      ...more,
    });
    await harness.twoWay(held);
    held.refused = undefined;
    held.entries = [];
    const { answer } = held;
    held.answer = (change) => {
      answer?.(change);
      return structuredClone(thing(held, "one"));
    };
    harness.server.restore(id);
    await harness.twoWay(held);
    await harness.twoWay(held);
    expect(tagsOf(id)).toEqual(["a", "favorite", "theirs"]);
    expect(thing(held, "one").tags).toEqual(["a", "theirs"]);
  },
);

it("brings back a tag and a favorite that the service took off, and set again as it took another", async () => {
  const held = bookmarks({ one: ["a", "x"] });
  const one = thing(held, "one");
  one.favorite = true;
  expect(await harness.twoWay(held)).toBe(0);
  const { id } = harness.server.row("one");
  Object.assign(one, { tags: ["a"], favorite: false });
  harness.server.setTags(id, ["a", "x", "m", "favorite"]);
  held.answer = () =>
    Object.assign(one, { tags: ["a", "m", "x"], favorite: true });
  expect(await harness.twoWay(held)).toBe(0);
  held.changes = [];
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.changes).toEqual([]);
  expect(tagsOf(id)).toEqual(["a", "favorite", "m", "x"]);
});

it("removes in Marfa a tag the service took off as it took another", async () => {
  const held = bookmarks({ one: ["a", "x"] });
  thing(held, "one").favorite = true;
  await harness.twoWay(held);
  const { id } = harness.server.row("one");
  harness.server.setTags(id, ["a", "x", "m", "favorite"]);
  held.answer = () => {
    Object.assign(thing(held, "one"), { tags: ["a", "m"], favorite: false });
    return thing(held, "one");
  };
  expect(await harness.twoWay(held)).toBe(0);
  held.changes = [];
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.changes).toEqual([]);
  expect(tagsOf(id)).toEqual(["a", "m"]);
});

it("lands a checkpointed page's tags though a later page fails", async () => {
  const held = bookmarks({ one: ["a", "b"], two: ["c"] });
  held.twoWayRead = async (context) => {
    const scope = context.forScope("pages");
    if (scope.state.get("page") === undefined) {
      await scope.upsert(linkedType.id, [thing(held, "one")]);
      expect(await scope.state.checkpoint("page", 1)).toEqual({
        committed: true,
      });
      throw new Error("the second page failed");
    }
    await scope.upsert(linkedType.id, [thing(held, "two")]);
  };
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(harness.server.row("one").id)).toEqual(["a", "b"]);
  expect(tagsOf(harness.server.row("two").id)).toEqual(["c"]);
});

it("merges again on a later run, with no new entry, tags Marfa kept changing", async () => {
  const held = bookmarks({ one: ["a"] });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  thing(held, "one").tags = ["a", "v"];
  let writes = 0;
  const meddle = (id: string): void => {
    writes += 1;
    harness.server.tags.set(id, ["a", `other${String(writes)}`]);
    harness.server.beforeTagWrite = meddle;
  };
  harness.server.beforeTagWrite = meddle;
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.beforeTagWrite = undefined;
  expect(raised("tags-stale:")).toHaveLength(1);
  expect(tagsOf(row.id)).not.toContain("v");

  // A reader that sends only what changed sends nothing now.
  held.entries = [];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toContain("v");
  expect(raised("tags-stale:")).toEqual([]);
});

it("sends again on a later run, with no new entry, a tag change the vendor could not be reached for", async () => {
  const held = bookmarks({ one: ["a"] });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  harness.server.setTags(row.id, ["a", "m"]);
  held.unreachable = new Set([row.id]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(thing(held, "one").tags).toEqual(["a"]);

  held.unreachable = undefined;
  held.entries = [];
  expect(await harness.twoWay(held)).toBe(0);
  expect(thing(held, "one").tags.sort()).toEqual(["a", "m"]);
});

it("sends a restore before a tag changed after it, where the trash before it was cut off", async () => {
  const held = Object.assign(bookmarks({ one: ["a"] }), { journaled: true });
  expect(await harness.twoWay(held)).toBe(0);
  held.entries = [];
  const { id } = harness.server.row("one");
  harness.server.trash(id);
  const { answer } = held;
  held.answer = (change) => {
    harness.server.beforeAnswer = ({ method, path, body }) => {
      if (path.endsWith("/hold")) return;
      if (method === "PUT" && JSON.stringify(body).includes("acknowledged"))
        return;
      harness.server.refuseWhere(
        `${method} ${path}`,
        () => true,
        503,
        "unavailable",
      );
    };
    return answer?.(change);
  };
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.beforeAnswer = undefined;
  harness.server.stopRefusing();
  held.answer = answer;
  harness.server.restore(id);
  harness.server.setTags(id, ["a", "m"]);
  held.changes.length = 0;
  for (let runs = 0; runs < 3; runs += 1)
    expect(await harness.twoWay(held)).toBe(0);
  expect(held.changes[0]?.kind).toBe("restored");
  expect(thing(held, "one").tags).toEqual(["a", "m"]);
  expect(harness.problems()).toEqual({});
});

it("leaves a refused restore as it stands where a tag changed since is sent", async () => {
  const held = bookmarks({ one: ["a"] });
  expect(await harness.twoWay(held)).toBe(0);
  held.entries = [];
  const { id } = harness.server.row("one");
  harness.server.trash(id);
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.restore(id);
  held.refused = new Map([[id, "not allowed"]]);
  expect(await harness.twoWay(held)).toBe(0);
  held.refused = undefined;
  harness.server.setTags(id, ["a", "m"]);
  for (let runs = 0; runs < 2; runs += 1) {
    expect(await harness.twoWay(held)).toBe(0);
    expect(raised("change-refused:")).toHaveLength(1);
  }
  expect(thing(held, "one").tags).toEqual(["a", "m"]);
});

it("keeps what was agreed of the tags of a kind that is off", async () => {
  const held = bookmarks({ one: ["a", "b", "c", "d"] });
  const one = thing(held, "one");
  const { mapping } = harness.server;
  const turn = async (enabled: boolean) => {
    mapping.version += 1;
    mapping.kinds["entry"] = { enabled };
    harness.server.saveMapping();
    expect(await harness.twoWay(held)).toBe(0);
  };
  const tags = () => harness.server.tags.get(harness.server.row("one").id);
  expect(await harness.twoWay(held)).toBe(0);
  await turn(false);
  harness.server.setTags(harness.server.row("one").id, ["b", "c", "d", "m"]);
  one.tags = ["a", "b", "c"];
  held.entries = [];
  await turn(true);
  one.tags = ["a", "b"];
  held.entries = [one];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tags()).toEqual(["b", "m"]);
  expect(one.tags).toEqual(["a", "b"]);
  expect(held.changes).toEqual([]);
});

it("sends on a later run a tag changed while a write of its item waited", async () => {
  const kindType: TypeDefinition = {
    ...linkedType,
    fields: {
      ...linkedType.fields,
      status: {
        type: "status",
        status_values: [
          { value: "open", group: "not_started" },
          { value: "doing", group: "in_progress" },
          { value: "done", group: "completed" },
        ],
      },
    },
  };
  harness.server.types.set(kindType.id, { ...kindType });
  const held = Object.assign(bookmarks({ one: ["a"] }), {
    kindType,
    kindFields: [...testFields, "status"],
    journaled: true,
  });
  const one = thing(held, "one");
  Object.assign(one, { properties: { ...one.properties, status: "open" } });
  expect(await harness.twoWay(held)).toBe(0);
  held.entries = [];
  const row = harness.server.row("one");
  const turn = (status: string) => harness.server.edit(row.id, { status });
  turn("done");
  held.unreachable = new Set([row.id]);
  expect(await harness.twoWay(held)).toBe(0);
  held.unreachable = undefined;

  turn("doing");
  harness.server.setTags(row.id, ["a", "m"]);
  // A person changes it again each time the write is saved to be sent again.
  harness.server.beforeAnswer = ({ method, body }) => {
    if (method === "PUT" && JSON.stringify(body).includes('"outbound"'))
      turn(row.properties["status"] === "doing" ? "done" : "doing");
  };
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.beforeAnswer = undefined;
  expect(raised("outbound-pending:")).toHaveLength(1);
  expect(thing(held, "one").tags).toEqual(["a"]);

  expect(await harness.twoWay(held)).toBe(0);
  expect(thing(held, "one").tags).toEqual(["a", "m"]);
  expect(harness.problems()).toEqual({});
});

it("carries a Marfa-only edit however many agreed tags the row holds", async () => {
  const long = Array.from(
    { length: 60 },
    (_, at) => `${String(at).padStart(3, "0")}${"t".repeat(100)}`,
  );
  const held = bookmarks({ one: long });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(harness.server.tags.get(row.id)).toHaveLength(60);

  const [dropped, ...rest] = long;
  harness.server.setTags(row.id, [...rest, "m"]);
  held.entries = [];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held).at(-1)?.tags).toEqual({
    added: ["m"],
    removed: [dropped],
  });
  expect(thing(held, "one").tags.sort()).toEqual([...rest, "m"].sort());
});

it("sends no tag or favorite for a kind that moves only in", async () => {
  const held = bookmarks({ one: ["a"] });
  held.direction = "in";
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");

  harness.server.setTags(row.id, ["a", "m", "favorite"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held)).toEqual([]);
  expect(tagsOf(row.id)).toEqual(["a", "favorite", "m"]);
});

it("lands an entry's tags when it leaves out the favorite, and its favorite when it leaves out the tags", async () => {
  const held = bookmarks({ one: [] });
  const one = thing(held, "one");
  held.entries = [
    {
      source_id: one.source_id,
      properties: one.properties,
      tags: ["a", "b"],
    },
  ];
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["a", "b"]);

  harness.server.setTags(row.id, ["a", "b", "mine"]);
  held.entries = [
    { source_id: one.source_id, properties: one.properties, favorite: true },
  ];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "b", "favorite", "mine"]);
});

it("keeps every tag past Marfa's hundred in original_values", async () => {
  const many = Array.from({ length: 103 }, (_, at) => `t${String(at)}`);
  const held = bookmarks({ one: many });
  held.kindType = {
    ...linkedType,
    fields: { ...linkedType.fields, original_values: { type: "object" } },
  };
  held.kindFields = [...testFields, "original_values"];
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  const landed = harness.server.tags.get(row.id) ?? [];
  expect(landed).toHaveLength(100);
  const kept = (row.properties["original_values"] as { tags?: string[] }).tags;
  expect([...(kept ?? [])].sort()).toEqual(
    many.filter((tag) => !landed.includes(tag)).sort(),
  );
});

it("keeps in original_values each vendor tag the person's own tags leave no room for", async () => {
  const held = bookmarks({ one: [] });
  held.kindType = {
    ...linkedType,
    fields: { ...linkedType.fields, original_values: { type: "object" } },
  };
  held.kindFields = [...testFields, "original_values"];
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  const originals = (): unknown =>
    (
      harness.server.row("one").properties["original_values"] as
        { tags?: string[] } | undefined
    )?.tags;

  // The person holds three tags of their own; the service then holds 98.
  harness.server.setTags(row.id, ["p1", "p2", "p3"]);
  const service = Array.from({ length: 98 }, (_, at) => `t${String(at)}`);
  thing(held, "one").tags = [...service];
  expect(await harness.twoWay(held)).toBe(0);
  const landed = harness.server.tags.get(row.id) ?? [];
  expect(landed).toHaveLength(100);
  expect(landed).not.toContain("t97");
  expect(raised("tags-cap:")).toHaveLength(1);
  expect(originals()).toEqual(["t97"]);
  // Nothing at the vendor was removed for want of room.
  expect(thing(held, "one").tags).toContain("t97");

  // The vendor now holds the person's tags too; once it has said so, a run
  // that changes nothing keeps original_values, with no write and nothing
  // put back.
  expect(await harness.twoWay(held)).toBe(0);
  expect(originals()).toEqual(["t97"]);
  const version = harness.server.row("one").version;
  expect(await harness.twoWay(held)).toBe(0);
  expect(originals()).toEqual(["t97"]);
  expect(harness.server.row("one").version).toBe(version);
  expect(raised("put-back:")).toEqual([]);

  // The person removes one of theirs: the left-out tag lands, and
  // original_values no longer holds it.
  harness.server.setTags(
    row.id,
    landed.filter((tag) => tag !== "p1"),
  );
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.server.tags.get(row.id)).toContain("t97");
  expect(originals()).toBeUndefined();
});

it("keeps the left-out tags in original_values through an answer that states it", async () => {
  const held = bookmarks({ one: ["favorite", "x"] });
  held.kindType = {
    ...linkedType,
    fields: { ...linkedType.fields, original_values: { type: "object" } },
  };
  held.kindFields = [...testFields, "original_values"];
  const originals = { cover: "//bad cover" };
  Object.assign(thing(held, "one").properties, { original_values: originals });
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  const kept = { ...originals, tags: ["favorite"] };
  expect(row.properties["original_values"]).toEqual(kept);
  held.entries = [];
  expect(await harness.twoWay(held)).toBe(0);
  const took = held.answer;
  held.answer = (change) => {
    took?.(change);
    return thing(held, "one");
  };
  harness.server.setTags(row.id, ["x", "y"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(thing(held, "one").tags).toContain("y");
  expect(harness.server.row("one").properties["original_values"]).toEqual(kept);
});

it("reads no item singly for its tags on a full read that changed nothing", async () => {
  const held = bookmarks(
    Object.fromEntries(
      Array.from({ length: 40 }, (_, at) => [`r${String(at)}`, ["a", "b"]]),
    ),
  );
  expect(await harness.twoWay(held)).toBe(0);
  const singly = (): number =>
    harness.server.requests.filter(
      (request) =>
        request.method === "GET" && /^\/items\/[^/]+$/u.test(request.path),
    ).length;
  for (let run = 0; run < 2; run += 1) {
    const before = singly();
    expect(await harness.twoWay(held)).toBe(0);
    expect(singly() - before).toBe(0);
  }
  expect(tagChanges(held)).toEqual([]);
});
