import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { Harness, labelledType, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

// Applies each tag change it is sent to its own list, as a connector must.
function bookmarks(
  tags: string[] = ["a", "b"],
  favorite = false,
  declared: Vendor["tagKind"] = { tags: true, favorite: true },
): Vendor & { entry: Entry & { tags: string[]; favorite: boolean } } {
  const entry = {
    source_id: "one",
    properties: { title: "Plan", vendor_id: "v-one" },
    tags,
    favorite,
  };
  const held = Object.assign(vendor([entry]), { entry, tagKind: declared });
  held.answer = (change: Change) => {
    if (change.tags !== undefined) {
      entry.tags = [
        ...entry.tags.filter((tag) => !change.tags?.removed.includes(tag)),
        ...change.tags.added.filter((tag) => !entry.tags.includes(tag)),
      ];
    }
    if (change.favorite !== undefined) entry.favorite = change.favorite;
    return undefined;
  };
  return held;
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

it("lands the vendor's tags and favorite as Marfa tags", async () => {
  const held = bookmarks(["a", "b"], true);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["a", "b", "favorite"]);
  expect(row.properties).not.toHaveProperty("tags");
  expect(tagChanges(held)).toEqual([]);
});

it("carries a tag-only change made in Marfa to the vendor, tag by tag", async () => {
  const held = bookmarks();
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  const version = row.version;

  harness.server.setTags(row.id, ["a", "m", "favorite", "conflicted-copy"]);
  expect(await harness.twoWay(held)).toBe(0);
  const [change] = tagChanges(held);
  expect(change?.changed.size).toBe(0);
  expect(change?.tags).toEqual({ added: ["m"], removed: ["b"] });
  expect(change?.favorite).toBe(true);
  expect(held.entry.tags.sort()).toEqual(["a", "m"]);
  expect(held.entry.favorite).toBe(true);
  // No field moved, and Marfa's conflicted-copy never reached the vendor.
  expect(harness.server.row("one").version).toBe(version);
  expect(tagsOf(row.id)).toEqual(["a", "conflicted-copy", "favorite", "m"]);

  // Settled: nothing is sent again.
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held)).toHaveLength(1);
});

it("lands a tag added or removed at the vendor, keeping Marfa's own", async () => {
  const held = bookmarks();
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.setTags(row.id, ["a", "b", "mine"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.entry.tags.sort()).toEqual(["a", "b", "mine"]);

  held.entry.tags = ["a", "mine", "new"];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "mine", "new"]);
  expect(tagChanges(held)).toHaveLength(1);
});

it("starts from a union when a row first agrees on tags, an empty vendor list wiping nothing", async () => {
  const held = bookmarks([], false, undefined);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.tags.set(row.id, ["mine", "favorite"]);

  held.tagKind = { tags: true, favorite: true };
  held.entry.tags = ["theirs"];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["favorite", "mine", "theirs"]);
  expect(held.entry.tags.sort()).toEqual(["mine", "theirs"]);
  expect(held.entry.favorite).toBe(true);
});

it("keeps out a vendor tag Marfa would refuse, names it, and never removes it at the vendor", async () => {
  const long = "x".repeat(143);
  const held = bookmarks(["a", "favorite", "conflicted-copy", long]);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["a"]);
  const [message] = raised("tags-vendor:");
  expect(message).toContain("favorite");
  expect(message).toContain("128 characters");

  harness.server.setTags(row.id, ["a", "m"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held).at(-1)?.tags).toEqual({ added: ["m"], removed: [] });
  expect(held.entry.tags).toContain(long);
  expect(held.entry.tags).toContain("favorite");
});

it("keeps the vendor's tags past Marfa's hundred at the vendor only", async () => {
  const many = Array.from({ length: 103 }, (_, at) => `t${String(at)}`);
  const held = bookmarks(many);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(harness.server.tags.get(row.id)).toHaveLength(100);
  expect(raised("tags-cap:")).toHaveLength(1);
  expect(held.entry.tags).toHaveLength(103);
  expect(tagChanges(held)).toEqual([]);
});

// As a vendor that writes each tag added into the entry's own title, as
// Apple Notes writes a tag's line into a note's text.
function tagWriting(): ReturnType<typeof bookmarks> {
  const held = bookmarks();
  const { entry } = held;
  const tagged = held.answer;
  held.answer = (change) => {
    tagged?.(change);
    const title = change.item.properties["title"];
    if (change.changed.has("title") && typeof title === "string")
      Object.assign(entry.properties, { title });
    if (change.tags === undefined) return undefined;
    for (const tag of change.tags.added)
      Object.assign(entry.properties, {
        title: `${String(entry.properties["title"])} #${tag}`,
      });
    return { ...entry, properties: { ...entry.properties } };
  };
  return held;
}

it("agrees a field the vendor's answer to a tag change holds, and writes it to the row", async () => {
  const held = tagWriting();
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.setTags(row.id, ["a", "b", "m"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.server.byId(row.id).properties["title"]).toBe("Plan #m");

  harness.server.edit(row.id, { title: "Plan #m, by a person" });
  expect(await harness.twoWay(held)).toBe(0);
  const carried = held.changes.at(-1);
  expect([...(carried?.changed ?? [])]).toEqual(["title"]);
  expect(held.entry.properties["title"]).toBe("Plan #m, by a person");
  expect(raised("conflict-lost:")).toEqual([]);
  expect(tagsOf(row.id)).toEqual(["a", "b", "m"]);
});

describe.each([
  ["plain", false],
  ["journaled", true],
])(
  "a %s tag change to a row the vendor did not name in that run",
  (_, journaled) => {
    async function starred() {
      const held = Object.assign(bookmarks(), { journaled });
      expect(await harness.twoWay(held)).toBe(0);
      const row = harness.server.row("one");
      held.entries = [];
      // Takes the first run's own writes out of the log, so nothing names the row.
      expect(await harness.twoWay(held)).toBe(0);
      const took = held.answer;
      held.answer = (change) => {
        took?.(change);
        return {
          ...held.entry,
          properties: { ...held.entry.properties, title: "Plan 2", note: "v2" },
        };
      };
      harness.server.setTags(row.id, ["a", "b", "favorite"]);
      return { held, id: row.id };
    }

    it("has what its answer changed written to the row", async () => {
      const { held, id } = await starred();
      expect(await harness.twoWay(held)).toBe(0);
      expect(tagChanges(held)).toHaveLength(1);
      expect(harness.server.byId(id).properties).toMatchObject({
        title: "Plan 2",
        note: "v2",
      });
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toHaveLength(1);
    });

    it("leaves a person's edit made meanwhile, and sends it", async () => {
      const { held, id } = await starred();
      held.duringChange = () => {
        held.duringChange = undefined;
        harness.server.edit(id, { title: "Plan, by a person" });
      };
      expect(await harness.twoWay(held)).toBe(0);
      expect(harness.server.byId(id).properties).toMatchObject({
        title: "Plan, by a person",
        note: "v2",
      });
      expect(await harness.twoWay(held)).toBe(0);
      expect([...(held.changes.at(-1)?.changed ?? [])]).toEqual(["title"]);
    });
  },
);

it("keeps a person's edit made while a tag change was sent, over the vendor's answer", async () => {
  const held = tagWriting();
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.setTags(row.id, ["a", "b", "m"]);
  held.duringChange = () => {
    held.duringChange = undefined;
    harness.server.edit(row.id, { title: "Plan, by a person" });
  };
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.server.byId(row.id).properties["title"]).toBe(
    "Plan, by a person",
  );

  expect(await harness.twoWay(held)).toBe(0);
  expect(held.entry.properties["title"]).toBe("Plan, by a person");
  expect(raised("conflict-lost:")).toEqual([]);
});

it("keeps a sent field the vendor holds in another form when the tags change after it", async () => {
  const held = bookmarks();
  const { entry } = held;
  const tagged = held.answer;
  // As Reminders holds an urgent and a high priority both as 1.
  held.answer = (change) => {
    tagged?.(change);
    const title = change.item.properties["title"];
    if (change.changed.has("title") && typeof title === "string")
      Object.assign(entry.properties, { title: title.toUpperCase() });
    return { ...entry, properties: { ...entry.properties } };
  };
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.edit(row.id, { title: "Plan B" });
  harness.server.setTags(row.id, ["a", "b", "m"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.entry.properties["title"]).toBe("PLAN B");
  expect(held.entry.tags).toEqual(["a", "b", "m"]);
  expect(harness.server.byId(row.id).properties["title"]).toBe("Plan B");
});

it("reads again and merges again when another writer changes the tags first", async () => {
  const held = bookmarks();
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  held.entry.tags = ["a", "b", "v"];
  harness.server.beforeTagWrite = (id) =>
    harness.server.tags.set(id, ["a", "b", "other"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "b", "other", "v"]);
  expect(held.entry.tags.sort()).toEqual(["a", "b", "other", "v"]);
});

it("loses and doubles no tag when a run stops between Marfa's write and the agreement, both sides changing", async () => {
  const held = bookmarks(["a", "b", "c"]);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  const write = harness.server.requests.find(
    (request) =>
      request.path.endsWith("/agreements") && request.method !== "GET",
  );
  expect(write).toBeDefined();

  // The vendor adds "v" and drops "a"; Marfa drops "b". The agreement is
  // not kept.
  held.entry.tags = ["b", "c", "v"];
  harness.server.setTags(row.id, ["a", "c"]);
  harness.server.refuseWhere(
    `${write?.method ?? "PUT"} ${write?.path ?? ""}`,
    // Only the write that would keep the merged tags.
    (request) => /"held":\[[^\]]*"v"/.test(JSON.stringify(request.body)),
    503,
    "unavailable",
  );
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
  // Marfa's write landed before the run stopped.
  expect(tagsOf(row.id)).toEqual(["c", "v"]);

  // Both sides change again before the next run.
  held.entry.tags = [...held.entry.tags, "v2"];
  harness.server.setTags(row.id, [
    ...(harness.server.tags.get(row.id) ?? []),
    "m2",
  ]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["c", "m2", "v", "v2"]);
  expect(held.entry.tags.sort()).toEqual(["c", "m2", "v", "v2"]);
  expect(new Set(held.entry.tags).size).toBe(held.entry.tags.length);
});

it.each([
  ["as Marfa tags", undefined],
  ["in a field", { field: "labels" }],
] as const)(
  "sends once the tags changed in Marfa, kept %s, before a run that failed",
  async (_where, kept) => {
    harness.server.installType({ ...labelledType });
    harness.server.mapping = {
      version: 1,
      kinds: { entry: kept === undefined ? {} : { tags: kept } },
      rewrites: [],
    };
    const held = bookmarks();
    expect(await harness.twoWay(held)).toBe(0);
    const row = harness.server.row("one");
    if (kept === undefined) harness.server.setTags(row.id, ["a", "m"]);
    else harness.server.edit(row.id, { labels: ["a", "m"] });
    held.fail = new Error("the vendor's read broke");
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(await harness.twoWay(held)).not.toBe(0);
    expect(tagChanges(held)).toEqual([]);

    held.fail = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagChanges(held).map((change) => change.tags)).toEqual([
      { added: ["m"], removed: ["b"] },
    ]);
  },
);

it("sends a favorite left by a run that stopped among the tags, and no row's twice", async () => {
  const entries = ["one", "two"].map((id) => ({
    source_id: id,
    properties: { title: id, vendor_id: `v-${id}` },
    favorite: false,
  }));
  const held = Object.assign(vendor(entries), { tagKind: { favorite: true } });
  expect(await harness.twoWay(held)).toBe(0);
  const [one, two] = entries.map(
    (entry) => harness.server.row(entry.source_id).id,
  );
  harness.server.setTags(one ?? "", ["favorite"]);
  harness.server.setTags(two ?? "", ["favorite"]);
  held.pushFail = { id: two ?? "", error: new Error("the connector broke") };
  // The vendor says nothing of either row from here on.
  held.entries = [];
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(tagChanges(held).map((change) => change.item.id)).toEqual([one, two]);

  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held).map((change) => change.item.id)).toEqual([
    one,
    two,
    two,
  ]);
});

it("keeps a tag added in Marfa and sends nothing where the kind does not carry changes back", async () => {
  const held = bookmarks(["a"]);
  expect(await harness.once(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.setTags(row.id, ["a", "mine"]);
  held.entry.tags = ["a", "new"];
  expect(await harness.once(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "mine", "new"]);

  // Marfa's removal of a vendor tag is put back; the vendor's is taken.
  harness.server.setTags(row.id, ["mine", "new"]);
  expect(await harness.once(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "mine", "new"]);
  held.entry.tags = ["new"];
  expect(await harness.once(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["mine", "new"]);
});

it("writes no tag where the owner maps tags to none, and still carries the favorite", async () => {
  harness.server.mapping = {
    version: 1,
    kinds: { entry: { tags: "none" } },
    rewrites: [],
  };
  const held = bookmarks(["a"], true);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["favorite"]);

  harness.server.setTags(row.id, ["mine"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held).at(-1)).toMatchObject({ favorite: false });
  expect(tagChanges(held).at(-1)?.tags).toBeUndefined();
  expect(held.entry.tags).toEqual(["a"]);
  expect(tagsOf(row.id)).toEqual(["mine"]);
});

it("keeps the tags in a field where the owner maps them to one, and removes no Marfa tag on the switch", async () => {
  harness.server.installType({ ...labelledType });
  harness.server.mapping = {
    version: 1,
    kinds: { entry: { tags: { field: "labels" } } },
    rewrites: [],
  };
  const held = bookmarks(["a", "b"]);
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(row.properties["labels"]).toEqual(["a", "b"]);
  expect(tagsOf(row.id)).toEqual([]);

  // Back to Marfa tags: a union, and the field keeps what it holds.
  harness.server.mapping = { version: 2, kinds: { entry: {} }, rewrites: [] };
  harness.server.tags.set(row.id, ["mine"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "b", "mine"]);
  expect(held.entry.tags.sort()).toEqual(["a", "b", "mine"]);
});

it("reads a row's policy with the entry the vendor sent, so tags land where the policy owns a row only while it is written", async () => {
  const held = bookmarks(["a"]);
  // Owned while an entry is written, as a connector that mirrors some rows.
  held.policy = (_item, entry) => (entry === undefined ? { owned: false } : {});
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  expect(tagsOf(row.id)).toEqual(["a"]);

  held.entry.tags = ["a", "b"];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["a", "b"]);

  // The policy owns nothing without an entry, so a change made in Marfa
  // with no entry of the vendor's in that run waits.
  harness.server.setTags(row.id, ["a", "b", "mine"]);
  held.entries = [];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held)).toEqual([]);
});

it("reads in full when the choice changes, through written", async () => {
  const held = bookmarks();
  const seen: string[][] = [];
  held.read = async (context) => {
    seen.push([...context.written("test.entry")]);
    await context.upsert("test.entry", held.entries);
  };
  expect(await harness.once(held)).toBe(0);
  harness.server.mapping = {
    version: 1,
    kinds: { entry: { favorite: false } },
    rewrites: [],
  };
  expect(await harness.once(held)).toBe(0);
  expect(seen[0]).toEqual(expect.arrayContaining(["@tags", "@favorite"]));
  expect(seen[1]).toContain("@tags");
  expect(seen[1]).not.toContain("@favorite");
});

it.each([false, true])(
  "hands a remake the row's tags and favorite, and keeps them once the vendor sends the row it made (journaled: %s)",
  async (journaled) => {
    const held = bookmarks(["keep"], true);
    held.journaled = journaled;
    expect(await harness.twoWay(held)).toBe(0);
    const row = harness.server.row("one");
    expect(tagsOf(row.id)).toEqual(["favorite", "keep"]);
    harness.server.trash(row.id);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);

    harness.server.restore(row.id);
    held.gone = new Map([[row.id, "v-again"]]);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    const [remade] = held.remakes ?? [];
    expect(remade?.change.tags).toEqual({ added: ["keep"], removed: [] });
    expect(remade?.change.favorite).toBe(true);
    expect(harness.agreement(row.id)?.["tags"]).toMatchObject({
      held: ["keep"],
      favorite: true,
    });

    // The vendor holds what the remake made, and no tag change follows.
    held.entry = {
      ...held.entry,
      properties: { ...held.entry.properties, vendor_id: "v-again" },
    };
    held.entry.tags = ["keep"];
    held.entry.favorite = true;
    held.entries = [held.entry];
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagsOf(row.id)).toEqual(["favorite", "keep"]);
    expect(tagChanges(held)).toEqual([]);
  },
);

it("takes a journaled remake's answer as the tags the vendor holds", async () => {
  const held = bookmarks(["keep", "long"], false);
  held.journaled = true;
  expect(await harness.twoWay(held)).toBe(0);
  // Passes the log's frame of the tags landing, so the trash leaves none due.
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.trash(row.id);
  held.entries = [];
  expect(await harness.twoWay(held)).toBe(0);

  harness.server.restore(row.id);
  held.gone = new Map([[row.id, "v-again"]]);
  held.remakeAnswer = {
    source_id: "one",
    properties: { title: "Plan", vendor_id: "v-again" },
    tags: ["keep"],
    favorite: false,
  };
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.remakes?.[0]?.change.tags?.added.toSorted()).toEqual([
    "keep",
    "long",
  ]);
  expect(harness.agreement(row.id)?.["tags"]).toMatchObject({
    held: ["keep"],
  });

  // The tag the vendor did not take is sent again, never removed in Marfa.
  held.entry = {
    ...held.entry,
    properties: { ...held.entry.properties, vendor_id: "v-again" },
  };
  held.entry.tags = ["keep"];
  held.entries = [held.entry];
  held.changes.length = 0;
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(row.id)).toEqual(["keep", "long"]);
  expect(tagChanges(held).at(-1)?.tags).toEqual({
    added: ["long"],
    removed: [],
  });
});

it("sends tags and a favorite set just before a trash once the vendor brings the row back", async () => {
  const held = bookmarks(["a"], false);
  held.revive = true;
  const answer = held.answer;
  held.answer = (change) => {
    if (change.kind !== "trashed") return answer?.(change);
    held.entries = [];
    return undefined;
  };
  expect(await harness.twoWay(held)).toBe(0);
  const row = harness.server.row("one");
  harness.server.setTags(row.id, ["a", "m", "favorite"]);
  harness.server.trash(row.id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held)).toEqual([]);

  held.entry.properties = { ...held.entry.properties, title: "Plan again" };
  held.entries = [held.entry];
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.server.row("one").state).toBe("active");
  expect(held.entry.tags.sort()).toEqual(["a", "m"]);
  expect(held.entry.favorite).toBe(true);
  expect(tagsOf(row.id)).toEqual(["a", "favorite", "m"]);
});

function madeInMarfa(
  held: Vendor,
  tags: string[],
  { took = true, answers = false } = {},
): { id: string; made: Entry & { tags: string[]; favorite: boolean } } {
  const row = harness.server.insert(
    undefined,
    { title: "Made in Marfa" },
    "test.entry",
    "person",
  );
  harness.server.setTags(row.id, tags);
  const made = {
    source_id: "v-mine",
    properties: { title: "Made in Marfa", vendor_id: "v-mine" },
    tags: [] as string[],
    favorite: false,
  };
  const before = held.answer;
  held.vendorIdFor = (change) =>
    change.kind === "created" ? "v-mine" : undefined;
  held.answer = (change) => {
    if (change.item.id !== row.id) return before?.(change);
    if (change.kind === "created") {
      if (took) {
        made.tags = [...(change.tags?.added ?? [])];
        made.favorite = change.favorite ?? false;
      }
      return answers ? structuredClone(made) : undefined;
    }
    if (change.tags !== undefined)
      made.tags = [
        ...made.tags.filter((tag) => !change.tags?.removed.includes(tag)),
        ...change.tags.added.filter((tag) => !made.tags.includes(tag)),
      ];
    if (change.favorite !== undefined) made.favorite = change.favorite;
    return undefined;
  };
  return { id: row.id, made };
}

it("creates a row made in Marfa with its tags and favorite, and both sides then hold them", async () => {
  const held = bookmarks([], false);
  expect(await harness.twoWay(held)).toBe(0);
  const { id, made } = madeInMarfa(held, ["keep", "favorite"]);

  expect(await harness.twoWay(held)).toBe(0);
  const create = held.changes.find((change) => change.kind === "created");
  expect(create?.tags).toEqual({ added: ["keep"], removed: [] });
  expect(create?.favorite).toBe(true);
  // With no answer, the vendor holds what the create sent.
  expect(harness.agreement(id)?.["tags"]).toMatchObject({
    held: ["keep"],
    favorite: true,
  });

  // The vendor's first entry for it holds what the create made.
  held.entries = [...held.entries, made];
  held.changes.length = 0;
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(id)).toEqual(["favorite", "keep"]);
  expect(made.tags).toEqual(["keep"]);
  expect(made.favorite).toBe(true);
  expect(tagChanges(held)).toEqual([]);
});

it("sends a created row's tags again where the create's answer shows the vendor did not take them", async () => {
  const held = bookmarks([], false);
  expect(await harness.twoWay(held)).toBe(0);
  const { id, made } = madeInMarfa(held, ["keep", "favorite"], {
    took: false,
    answers: true,
  });

  // The answer shows the tags missing, so the run sends them after the
  // create.
  expect(await harness.twoWay(held)).toBe(0);
  const [change] = tagChanges(held).filter((one) => one.kind === "updated");
  expect(change?.tags).toEqual({ added: ["keep"], removed: [] });
  expect(change?.favorite).toBe(true);
  expect(made.tags).toEqual(["keep"]);
  expect(made.favorite).toBe(true);
  expect(harness.agreement(id)?.["tags"]).toMatchObject({
    held: ["keep"],
    favorite: true,
  });
  held.entries = [...held.entries, made];
  // Nothing is removed in Marfa.
  expect(tagsOf(id)).toEqual(["favorite", "keep"]);

  held.changes.length = 0;
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagChanges(held)).toEqual([]);
});

it("joins a row made in Marfa to tag syncing from the vendor's first entry for it", async () => {
  const held = bookmarks([], false);
  expect(await harness.twoWay(held)).toBe(0);
  const { id, made } = madeInMarfa(held, ["keep"]);
  expect(await harness.twoWay(held)).toBe(0);

  // A tag added on each side after the create reaches the other.
  harness.server.setTags(id, ["keep", "mine"]);
  made.tags = [...made.tags, "theirs"];
  held.entries = [...held.entries, made];
  expect(await harness.twoWay(held)).toBe(0);
  expect(tagsOf(id)).toEqual(["keep", "mine", "theirs"]);
  expect(made.tags.toSorted()).toEqual(["keep", "mine", "theirs"]);
});
