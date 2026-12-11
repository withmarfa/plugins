import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import type { Row } from "./scripted-server.js";
import { Harness, vendor, type Vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

const one = {
  source_id: "a:1",
  properties: { title: "One", note: "first", vendor_id: "v1" },
};

function copies(): Row[] {
  return harness.server.rows.filter((row) =>
    (harness.server.tags.get(row.id) ?? []).includes("conflicted-copy"),
  );
}

function copyRequests(): number {
  return harness.server
    .requestsTo("POST", "/items")
    .filter((request) => request.body !== undefined).length;
}

function at(row: Row, ms: number): string {
  return new Date(Date.parse(row.updated_at) + ms).toISOString();
}

// A row the vendor made and a person then edited in Marfa, with the vendor's
// own change to the title made `ms` after the person's edit.
async function bothChanged(
  ms: number,
  options: Partial<Vendor> = {},
): Promise<{ held: Vendor; row: Row }> {
  const held = vendor([one]);
  Object.assign(held, options);
  await harness.twoWay(held);
  const row = harness.server.row("a:1");
  const edited = harness.server.edit(row.id, { title: "One, by a person" });
  held.entries = [
    {
      ...one,
      properties: { ...one.properties, title: "One, by the vendor" },
      changed_at: at(edited, ms),
    },
  ];
  held.changes.length = 0;
  return { held, row };
}

describe("an edit the vendor's later change replaces", () => {
  it("is kept as a conflicted copy where the kind keeps copies", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    const before = harness.server.requests.length;

    expect(await harness.twoWay(held)).toBe(0);

    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    const [copy, ...more] = copies();
    expect(more).toEqual([]);
    if (copy === undefined) throw new Error("no copy was kept");
    expect(copy.properties["title"]).toBe("One, by a person");
    expect(copy.properties["note"]).toBe("first");
    expect(harness.server.copiesAsked.get(copy.id)).toBe(row.id);
    expect(held.changes).toEqual([]);
    expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
      `kept in Marfa as the conflicted copy ${copy.id}`,
    );
    expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();

    // The copy is made before the vendor's value is written.
    const writes = harness.server.requests
      .slice(before)
      .map((request) => `${request.method} ${request.path}`)
      .filter((route) =>
        ["POST /items", `PATCH /items/${row.id}`].includes(route),
      );
    expect(writes).toEqual(["POST /items", `PATCH /items/${row.id}`]);

    // Nothing more happens on the next run.
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(copyRequests()).toBe(1);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
  });

  it("is replaced with no copy where the kind does not keep copies", async () => {
    const { held, row } = await bothChanged(60_000);

    expect(await harness.twoWay(held)).toBe(0);

    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    expect(copies()).toEqual([]);
    expect(copyRequests()).toBe(0);
    expect(harness.problems()[`conflict-lost:${row.id}`]).not.toContain(
      "conflicted copy",
    );
  });

  it("saves the copy's id first, so a run lost before the copy asks again under it", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    harness.server.refuseNext("POST /items", 503, "unavailable");

    expect(await harness.twoWay(held)).not.toBe(0);
    expect(copies()).toEqual([]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
    const saved = harness.agreement(row.id)?.["copying"] as { id: string };
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies().map((copy) => copy.id)).toEqual([saved.id]);
    expect(held.changes).toEqual([]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
  });

  it("makes no second copy where the run was lost after the copy and before the vendor's value", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    harness.server.refuseNext(`PATCH /items/${row.id}`, 503, "unavailable");

    expect(await harness.twoWay(held)).not.toBe(0);
    const [copy] = copies();
    expect(copy?.properties["title"]).toBe("One, by a person");
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies().map((one) => one.id)).toEqual([copy?.id]);
    expect(copyRequests()).toBe(2);
    expect(held.changes).toEqual([]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
  });

  it("writes neither side where Marfa refuses the copy, and carries nothing", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");

    await harness.twoWay(held);

    expect(copies()).toEqual([]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
    expect(held.changes).toEqual([]);
    expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
      "could not be kept as a conflicted copy",
    );

    // Once Marfa takes the copy, the vendor's value is written.
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies()).toHaveLength(1);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    expect(held.changes).toEqual([]);
  });
});

describe("a declined change Marfa's later edit kept", () => {
  it("puts back the vendor's current value, and the row is then agreed", async () => {
    const { held, row } = await bothChanged(-60_000);
    held.declined = new Set([row.id]);

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.item.id)).toEqual([row.id]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );

    held.changes.length = 0;
    const version = harness.server.byId(row.id).version;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.server.byId(row.id).version).toBe(version);
  });

  it("keeps the person's version as a copy and puts back the vendor's", async () => {
    const { held, row } = await bothChanged(-60_000, {
      conflictedCopy: { create: false },
      keepCopy: true,
    });
    held.declined = new Set([row.id]);

    expect(await harness.twoWay(held)).toBe(0);

    const [copy] = copies();
    expect(copy?.properties["title"]).toBe("One, by a person");
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
  });

  it("puts back the vendor's value in a later run that reads nothing from the vendor", async () => {
    const { held, row } = await bothChanged(-60_000);
    held.unreachable = new Set([row.id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );

    // The vendor sends nothing new, and now declines.
    held.entries = [];
    held.unreachable = undefined;
    held.declined = new Set([row.id]);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.item.id)).toEqual([row.id]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
  });
});

describe("a declined change whose vendor value the agreement cannot hold", () => {
  it("puts back the agreed value, and the next read writes the vendor's", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    const edited = harness.server.edit(row.id, { title: "One, by a person" });
    const long = "v".repeat(20_000);
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: long },
        changed_at: at(edited, -60_000),
      },
    ];
    held.unreachable = new Set([row.id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.agreement(row.id)?.["theirs"]).toBeUndefined();

    held.unreachable = undefined;
    held.declined = new Set([row.id]);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");

    // The vendor sends the row again, unchanged since.
    held.declined = undefined;
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: long },
        changed_at: at(edited, -60_000),
      },
    ];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe(long);
    expect(held.changes).toEqual([]);
  });
});

// A vendor of tagged rows that applies each tag change it takes to its own
// list.
function bookmarks(): Vendor & { entry: Entry & { tags: string[] } } {
  const entry = {
    source_id: "one",
    properties: { title: "Plan", vendor_id: "v-one" },
    tags: ["a", "b"],
    favorite: false,
  };
  const held = Object.assign(vendor([entry]), {
    entry,
    tagKind: { tags: true, favorite: true },
  });
  held.answer = (change: Change) => {
    if (change.tags !== undefined) {
      entry.tags = [
        ...entry.tags.filter((tag) => !change.tags?.removed.includes(tag)),
        ...change.tags.added.filter((tag) => !entry.tags.includes(tag)),
      ];
    }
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

describe("a declined change of tags", () => {
  it("puts the vendor's tags and favorite back, and the tags then agree", async () => {
    const held = bookmarks();
    await harness.twoWay(held);
    const row = harness.server.row("one");
    harness.server.setTags(row.id, ["a", "m", "favorite"]);
    held.declined = new Set([row.id]);
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);

    expect(tagChanges(held)).toHaveLength(1);
    expect(tagsOf(row.id)).toEqual(["a", "b"]);
    expect(held.entry.tags).toEqual(["a", "b"]);
    expect(harness.problems()[`tags-declined:${row.id}`]).toContain(
      "is not the vendor's to take",
    );

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagChanges(held)).toEqual([]);
    expect(tagsOf(row.id)).toEqual(["a", "b"]);
    expect(harness.problems()[`tags-declined:${row.id}`]).toBeUndefined();
  });

  it("keeps the person's tags on a copy first where the decline asks for one", async () => {
    const held = bookmarks();
    held.conflictedCopy = { create: false };
    held.keepCopy = true;
    await harness.twoWay(held);
    const row = harness.server.row("one");
    harness.server.setTags(row.id, ["a", "m"]);
    held.declined = new Set([row.id]);
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);

    const [copy, ...more] = copies();
    expect(more).toEqual([]);
    if (copy === undefined) throw new Error("no copy was kept");
    expect(tagsOf(copy.id)).toEqual(["a", "conflicted-copy", "m"]);
    expect(tagsOf(row.id)).toEqual(["a", "b"]);
    expect(harness.problems()[`tags-declined:${row.id}`]).toContain(
      `kept in Marfa as the conflicted copy ${copy.id}`,
    );

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copyRequests()).toBe(1);
    expect(tagsOf(row.id)).toEqual(["a", "b"]);
  });

  it("makes no second copy where the run was lost before the tags went back", async () => {
    const held = bookmarks();
    held.conflictedCopy = { create: false };
    held.keepCopy = true;
    await harness.twoWay(held);
    const row = harness.server.row("one");
    harness.server.setTags(row.id, ["a", "m"]);
    held.declined = new Set([row.id]);
    held.changes.length = 0;
    harness.server.refuseNext(`PUT /items/${row.id}/tags`, 503, "unavailable");

    expect(await harness.twoWay(held)).not.toBe(0);
    expect(copies()).toHaveLength(1);
    expect(tagsOf(row.id)).toEqual(["a", "m"]);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies()).toHaveLength(1);
    expect(tagsOf(row.id)).toEqual(["a", "b"]);
  });
});

describe("a refused change of tags", () => {
  it("keeps its condition standing until Marfa and the vendor agree", async () => {
    const held = bookmarks();
    await harness.twoWay(held);
    const row = harness.server.row("one");
    harness.server.setTags(row.id, ["a", "b", "m"]);
    held.refused = new Map([[row.id, "the vendor takes no tag named m"]]);
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);
    const key = `tags-change-refused:${row.id}`;
    expect(harness.problems()[key]).toContain(
      "the vendor takes no tag named m",
    );
    expect(tagsOf(row.id)).toEqual(["a", "b", "m"]);

    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagChanges(held)).toEqual([]);
    expect(harness.problems()[key]).toContain(
      "the vendor takes no tag named m",
    );

    // Once the person takes the tag off, they agree and the condition goes.
    harness.server.setTags(row.id, ["a", "b"]);
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagChanges(held)).toEqual([]);
    expect(harness.problems()[key]).toBeUndefined();
  });
});

describe("the agreed base a change carries", () => {
  async function editedOnce(): Promise<{ held: Vendor; row: Row }> {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { title: "One, edited", note: null });
    held.changes.length = 0;
    return { held, row };
  }

  it("is the last agreed value of each changed field, across restarts", async () => {
    const { held, row } = await editedOnce();
    held.unreachable = new Set([row.id]);

    // Each run starts the connector again, holding nothing from the last.
    await harness.twoWay(held);
    await harness.twoWay(held);

    expect(held.changes.map((change) => change.agreed)).toEqual([
      { title: "One", note: "first" },
      { title: "One", note: "first" },
    ]);
  });

  it("moves to what was carried once the vendor takes it", async () => {
    const { held, row } = await editedOnce();
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.edit(row.id, { title: "One, edited again" });
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.agreed)).toEqual([
      { title: "One, edited" },
    ]);
  });

  it("stays the last agreed value after a declined change", async () => {
    const { held, row } = await editedOnce();
    held.declined = new Set([row.id]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One");
    held.declined = undefined;
    harness.server.edit(row.id, { title: "One, edited again" });
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.agreed)).toEqual([
      { title: "One" },
    ]);
  });

  it("leaves out a field whose agreed value Marfa's history no longer holds", async () => {
    const { held, row } = await editedOnce();
    harness.server.snapshots.set(row.id, []);

    expect(await harness.twoWay(held)).toBe(0);

    const [change] = held.changes;
    expect(change?.changed).toEqual(new Set(["title", "note"]));
    expect(change?.agreed).toEqual({});
  });

  it("is absent from a create", async () => {
    const held = vendor([]);
    await harness.twoWay(held);
    harness.server.insert(
      undefined,
      { title: "Made in Marfa" },
      "test.entry",
      "person",
    );

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.kind)).toEqual(["created"]);
    expect(held.changes[0]?.agreed).toBeUndefined();
  });
});
