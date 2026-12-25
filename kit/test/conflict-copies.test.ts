import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import type { Row } from "./scripted-server.js";
import {
  Harness,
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
  it("is kept once though the row changed again before the vendor's value was written", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
      policy: () => ({ owned: true }),
    });
    harness.server.beforeAnswer = ({ method, path }) => {
      if (method !== "PATCH" || !path.endsWith(row.id)) return;
      harness.server.beforeAnswer = undefined;
      harness.server.edit(row.id, { note: "mine" });
    };
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    expect(copies()).toHaveLength(1);
  });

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

  it("writes neither value of the conflicted field where Marfa may take the copy later, and carries nothing", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    harness.server.refuseNext("POST /items", 422, "validation_failed");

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

  it("holds the state where Marfa may take the copy later, so the vendor's entry is read again", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    held.token = "after";
    harness.server.refuseNext("POST /items", 422, "validation_failed");

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes).toEqual([]);
    expect(harness.kept()["state"]).not.toEqual(
      expect.objectContaining({ token: "after" }),
    );
    expect(harness.problems()["held"]).toBeDefined();
    expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
      "validation_failed",
    );
  });

  describe("where Marfa refuses the copy for good", () => {
    // The vendor's later title, with its own change to the note beside it.
    async function refusedForGood(
      code = "type_not_permitted",
    ): Promise<{ held: Vendor; row: Row }> {
      const both = await bothChanged(60_000, {
        conflictedCopy: { create: false },
      });
      const [entry] = both.held.entries;
      if (entry === undefined) throw new Error("no entry");
      both.held.entries = [
        {
          ...entry,
          properties: { ...entry.properties, note: "second, by the vendor" },
        },
      ];
      both.held.token = "after";
      harness.server.refuseNext("POST /items", 403, code);
      expect(await harness.twoWay(both.held)).toBe(0);
      return both;
    }

    function lost(row: Row): string | undefined {
      return harness.problems()[`conflict-lost:${row.id}`];
    }

    it.each(["type_not_permitted", "type_mismatch"])(
      "writes the vendor's value and its other changes, and names the refusal %s",
      async (code) => {
        const { held, row } = await refusedForGood(code);

        const written = harness.server.byId(row.id).properties;
        expect(written["title"]).toBe("One, by the vendor");
        expect(written["note"]).toBe("second, by the vendor");
        expect(copies()).toEqual([]);
        expect(held.changes).toEqual([]);
        expect(harness.kept()["state"]).toEqual(
          expect.objectContaining({ token: "after" }),
        );
        expect(harness.problems()["held"]).toBeUndefined();
        expect(lost(row)).toBe(
          `the vendor's change to title on ${row.id} is the later one, so the change made in Marfa is not carried back; Marfa refused to keep it as a conflicted copy (${code}), so it is only in the item's history`,
        );
        expect(harness.agreement(row.id)?.["copying"]).toBeUndefined();
      },
    );

    it("carries nothing over the vendor's value afterwards, and raises the condition only in the run of the loss", async () => {
      const { held, row } = await refusedForGood();
      const version = harness.server.byId(row.id).version;

      // The vendor sends the same entry again, then nothing.
      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(lost(row)).toBeUndefined();
      held.entries = [];
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes).toEqual([]);
      expect(copyRequests()).toBe(1);
      expect(harness.server.byId(row.id).version).toBe(version);
      expect(harness.server.byId(row.id).properties["title"]).toBe(
        "One, by the vendor",
      );
      expect(lost(row)).toBeUndefined();
    });

    it("names both conflicts where the run loses another change on the row", async () => {
      const { held, row } = await bothChanged(60_000, {
        conflictedCopy: { create: false },
      });
      const edited = harness.server.edit(row.id, {
        note: "first, by a person",
      });
      const title = {
        ...one,
        properties: { ...one.properties, title: "One, by the vendor" },
        changed_at: at(edited, 60_000),
      };
      const note = {
        ...one,
        properties: { ...title.properties, note: "second, by the vendor" },
        changed_at: at(edited, 120_000),
      };
      held.twoWayRead = async (context) => {
        await context.upsert("test.entry", [title]);
        await context.upsert("test.entry", [note]);
      };
      harness.server.refuseNext("POST /items", 403, "type_not_permitted");

      expect(await harness.twoWay(held)).toBe(0);

      const written = harness.server.byId(row.id).properties;
      expect(written["title"]).toBe("One, by the vendor");
      expect(written["note"]).toBe("second, by the vendor");
      expect(held.changes).toEqual([]);
      const [copy, ...more] = copies();
      expect(more).toEqual([]);
      if (copy === undefined) throw new Error("no copy was kept");
      expect(lost(row)).toBe(
        `the vendor's change to title on ${row.id} is the later one, so the change made in Marfa is not carried back; Marfa refused to keep it as a conflicted copy (type_not_permitted), so it is only in the item's history; also, the vendor's change to note on ${row.id} is the later one, so the change made in Marfa is not carried back; it is kept in Marfa as the conflicted copy ${copy.id}`,
      );
    });

    it("writes the vendor's word to a mapped status field, and carries nothing over it", async () => {
      const status: TypeDefinition["fields"][string] = {
        type: "status",
        status_values: [
          { value: "open", group: "not_started" },
          { value: "doing", group: "in_progress" },
          { value: "done", group: "completed" },
        ],
      };
      const own: TypeDefinition = {
        ...linkedType,
        fields: { ...linkedType.fields, status },
      };
      const task: TypeDefinition = {
        ...linkedType,
        id: "common.ticket.task",
        label: "Task",
        fields: { ...linkedType.fields, status },
      };
      delete task.link_field;
      harness.server.types.set(own.id, { ...own });
      harness.server.types.set(task.id, { ...task });
      harness.server.mapping.version = 1;
      harness.server.mapping.kinds["entry"] = {
        enabled: true,
        target_type: task.id,
        tier: "feed",
        status_overrides: {},
        fields: {
          title: { from: "title" },
          note: { from: "note" },
          status: { from: "status" },
        },
      };
      const first = {
        source_id: "a:1",
        properties: { ...one.properties, status: "open" },
      };
      const held = vendor([first]);
      held.kindType = own;
      held.kindFields = [...testFields, "status"];
      held.conflictedCopy = { create: false };
      await harness.twoWay(held);
      const row = harness.server.row("a:1");
      expect(row.type).toBe(task.id);
      const edited = harness.server.edit(row.id, { status: "done" });
      held.entries = [
        {
          ...first,
          properties: { ...first.properties, status: "doing" },
          changed_at: at(edited, 60_000),
        },
      ];
      held.changes.length = 0;
      harness.server.refuseNext("POST /items", 403, "type_not_permitted");

      expect(await harness.twoWay(held)).toBe(0);

      expect(harness.server.byId(row.id).properties["status"]).toBe("doing");
      expect(held.changes).toEqual([]);
      expect(lost(row)).toContain(`status on ${row.id}`);
      expect(lost(row)).toContain("type_not_permitted");

      held.entries = [];
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.server.byId(row.id).properties["status"]).toBe("doing");
      expect(lost(row)).toBeUndefined();

      // A later move by the person is carried as any other.
      harness.server.edit(row.id, { status: "open" });
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes.map((change) => [...change.changed])).toEqual([
        ["status"],
      ]);
    });
  });

  it("keeps a row the vendor brought back from the bin restored where Marfa refuses the copy", async () => {
    const held = vendor([one]);
    held.revive = true;
    held.conflictedCopy = { create: false };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    await harness.twoWay(held);
    expect(held.changes.map((change) => change.kind)).toEqual(["trashed"]);
    const edited = harness.server.edit(row.id, { title: "One, by a person" });
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: "One, by the vendor" },
        changed_at: at(edited, 60_000),
      },
    ];
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).state).toBe("active");
    expect(harness.agreement(row.id)?.["state"]).toBe("active");

    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
  });

  it("keeps a row the vendor reopened active where Marfa refuses the copy", async () => {
    const held = vendor([one]);
    held.conflictedCopy = { create: false };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    held.archived = ["v1"];
    held.entries = [];
    await harness.twoWay(held);
    expect(harness.server.byId(row.id).state).toBe("archived");
    held.archived = [];
    const edited = harness.server.edit(row.id, { title: "One, by a person" });
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: "One, by the vendor" },
        changed_at: at(edited, 60_000),
      },
    ];
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(row.id).state).toBe("active");
    expect(harness.agreement(row.id)?.["state"]).toBe("active");

    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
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

  it("leaves room for a later refusal's reason", async () => {
    const held = vendor([one]);
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    const edited = harness.server.edit(row.id, { title: "One, by a person" });
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: "v".repeat(15_975) },
        changed_at: at(edited, -60_000),
      },
    ];
    const reason = "the vendor takes no title from Marfa";
    held.refused = new Map([[row.id, reason]]);

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes).toHaveLength(1);
    const refused = harness.agreement(row.id)?.["refused"] as
      { reason?: string } | undefined;
    expect(refused?.reason).toContain(reason);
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

  it("leaves the person's tags unagreed, raising nothing, and sends them once the vendor takes them", async () => {
    const held = bookmarks();
    await harness.twoWay(held);
    const row = harness.server.row("one");
    harness.server.setTags(row.id, ["a", "b", "m"]);
    held.declined = new Set([row.id]);
    held.leave = true;
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(tagChanges(held)).toHaveLength(2);
    expect(tagsOf(row.id)).toEqual(["a", "b", "m"]);
    expect(held.entry.tags).toEqual(["a", "b"]);
    expect(harness.problems()).toEqual({});

    held.declined = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.entry.tags).toEqual(["a", "b", "m"]);
    expect(tagsOf(row.id)).toEqual(["a", "b", "m"]);
    expect(harness.problems()).toEqual({});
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
  async function editedOnce(
    agreedBase = true,
  ): Promise<{ held: Vendor; row: Row }> {
    const held = vendor([one]);
    held.agreedBase = agreedBase;
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { title: "One, edited", note: null });
    held.changes.length = 0;
    return { held, row };
  }

  function historyReads(id: string): number {
    return harness.server.requestsTo("GET", `/items/${id}/versions`).length;
  }

  // The vendor takes each change, with the title as `shape` gives it, and
  // sends the row as it then holds it.
  function taking(held: Vendor, shape = (title: string) => title): void {
    held.answer = (change) => {
      const [entry] = held.entries;
      if (change.kind !== "updated" || entry === undefined) return undefined;
      const properties = { ...entry.properties };
      for (const field of change.changed) {
        const value = change.item.properties[field] ?? null;
        properties[field] =
          field === "title" && typeof value === "string" ? shape(value) : value;
      }
      const taken = { ...entry, properties };
      held.entries = [taken];
      return taken;
    };
  }

  it("is the vendor's own form of a value it took, where Marfa's history holds it", async () => {
    const held = vendor([
      { ...one, properties: { ...one.properties, title: "Two" } },
    ]);
    held.agreedBase = true;
    taking(held, (title) => title.trim());
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { title: "  Two  " });
    expect(await harness.twoWay(held)).toBe(0);
    // Marfa keeps the person's spacing, and the vendor holds "Two".
    expect(harness.server.byId(row.id).properties["title"]).toBe("  Two  ");
    harness.server.edit(row.id, { title: "Three" });
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.agreed)).toEqual([
      { title: "Two" },
    ]);
  });

  // The vendor's and the person's changes meet while the row's history holds
  // "earlier", from before the two agreed on "first".
  async function conflicted(note: string | undefined) {
    const noted = (note?: string) => ({
      ...one,
      properties: { ...one.properties, note },
    });
    const held = vendor([noted("earlier")]);
    held.agreedBase = true;
    await harness.twoWay(held);
    held.entries = [one];
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { note: "first, edited" });
    held.entries = [noted(note)];
    held.changes.length = 0;
    return { held, row };
  }

  it.each([
    ["that an older version holds", "earlier"],
    ["that is empty", undefined],
  ])(
    "is never the vendor's new value of a conflict, here one %s",
    async (_what, note) => {
      const { held } = await conflicted(note);

      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes.map((change) => change.agreed)).toEqual([
        { note: "first" },
      ]);
    },
  );

  it("is left out after a conflict where Marfa's history holds only the vendor's new value", async () => {
    const { held, row } = await conflicted("earlier");
    harness.server.snapshots.set(
      row.id,
      (harness.server.snapshots.get(row.id) ?? []).filter(
        (version) => version.properties["note"] !== "first",
      ),
    );

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.agreed)).toEqual([{}]);
  });

  it("is none where the two agreed on none, whatever the vendor holds since", async () => {
    const held = vendor([
      { ...one, properties: { ...one.properties, note: "earlier" } },
    ]);
    held.agreedBase = true;
    await harness.twoWay(held);
    const without = { title: "One", vendor_id: "v1" };
    held.entries = [{ ...one, properties: without }];
    await harness.twoWay(held);
    harness.server.edit(harness.server.row("a:1").id, { note: "mine" });
    held.entries = [{ ...one, properties: { ...without, note: "earlier" } }];
    held.changes.length = 0;

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.agreed)).toEqual([
      { note: null },
    ]);
  });

  it("is absent, and no history is read, where the kind does not ask for it", async () => {
    const { held, row } = await editedOnce(false);

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes.map((change) => change.item.id)).toEqual([row.id]);
    expect(held.changes[0]?.agreed).toBeUndefined();
    expect(historyReads(row.id)).toBe(0);
  });

  it("reads no history for a change whose refusal stands", async () => {
    const { held, row } = await editedOnce();
    held.refused = new Map([[row.id, "the vendor takes no such title"]]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toHaveLength(1);
    const reads = historyReads(row.id);

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes).toHaveLength(1);
    expect(historyReads(row.id)).toBe(reads);
  });

  it("reads no history for a declined change that waits", async () => {
    const { held, row } = await editedOnce();
    held.conflictedCopy = { create: false };
    held.keepCopy = true;
    held.declined = new Set([row.id]);
    // Marfa refuses the copy, so the declined change waits.
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toHaveLength(1);
    expect(harness.server.byId(row.id).properties["title"]).toBe("One, edited");
    const reads = historyReads(row.id);

    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes).toHaveLength(1);
    expect(historyReads(row.id)).toBe(reads);
  });

  it("reads no history while the vendor asks to wait", async () => {
    const { held, row } = await editedOnce();
    const retryAt = new Date(
      harness.clock.now().getTime() + 60_000,
    ).toISOString();
    held.duringChange = () => {
      throw new Unreachable("the vendor is down", { retryAt });
    };
    await harness.twoWay(held);
    expect(held.changes).toHaveLength(1);
    const reads = historyReads(row.id);

    await harness.twoWay(held);

    expect(held.changes).toHaveLength(1);
    expect(historyReads(row.id)).toBe(reads);
  });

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
    taking(held);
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
    held.agreedBase = true;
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

describe("an edit the vendor will not take yet, left in the row", () => {
  async function left() {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
      leave: true,
    });
    const vendorsEntries = held.entries;
    held.entries = [];
    held.declined = new Set([row.id]);
    return { held, row, vendorsEntries };
  }

  it("keeps the edit as a copy when the vendor's later change arrives, however often it was edited", async () => {
    const { held, row, vendorsEntries } = await left();

    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.problems()[`declined:${row.id}`]).toBeUndefined();
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
    expect(copies()).toEqual([]);

    harness.server.edit(row.id, { title: "One, edited again" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(copies()).toEqual([]);
    expect(harness.problems()[`declined:${row.id}`]).toBeUndefined();

    held.declined = undefined;
    held.entries = vendorsEntries;
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    const [copy, ...more] = copies();
    expect(more).toEqual([]);
    expect(copy?.properties["title"]).toBe("One, edited again");
    expect(held.changes).toEqual([]);
  });

  it("makes no copy when the vendor changed nothing, and sends the edit once it takes it", async () => {
    const { held, row } = await left();
    expect(await harness.twoWay(held)).toBe(0);

    held.declined = undefined;
    held.entries = [one];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toEqual([]);
    expect(held.changes.map((change) => change.item.id)).toEqual([row.id]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
  });
});

describe("a restore with an edit the vendor will not take yet, left in the row", () => {
  // A row the vendor made, put in the bin and then restored and edited by a
  // person while the vendor cannot take it.
  async function restoredAndLeft() {
    const held = vendor([one]);
    held.conflictedCopy = { create: false };
    held.leave = true;
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    harness.server.trash(row.id);
    expect(await harness.twoWay(held)).toBe(0);
    held.declined = new Set([row.id]);
    harness.server.restore(row.id);
    const edited = harness.server.edit(row.id, { title: "One, by a person" });
    held.entries = [];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    return { held, row, edited };
  }

  it("settles the restore, keeps the edit and raises nothing", async () => {
    const { held, row } = await restoredAndLeft();

    expect(harness.server.byId(row.id).state).toBe("active");
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
    expect(harness.agreement(row.id)?.["state"]).toBe("active");
    expect(held.changes.map((change) => change.kind)).toContain("updated");
    expect(harness.problems()).toEqual({});
  });

  it("keeps the edit as a copy when the vendor's later change arrives", async () => {
    const { held, row, edited } = await restoredAndLeft();

    held.declined = undefined;
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: "One, by the vendor" },
        changed_at: at(edited, 60_000),
      },
    ];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    expect(copies().map((copy) => copy.properties["title"])).toEqual([
      "One, by a person",
    ]);
    expect(held.changes).toEqual([]);
  });

  it("sends the edit, with no copy, once the vendor takes it and changed nothing", async () => {
    const { held, row } = await restoredAndLeft();

    held.declined = undefined;
    held.entries = [one];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toEqual([]);
    expect(
      held.changes.map((change) => [change.item.id, [...change.changed]]),
    ).toEqual([[row.id, ["title"]]]);
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
  });
});

describe("an archive with an edit the vendor will not take yet, left in the row", () => {
  // A row the vendor made, edited and archived by a person while the vendor
  // cannot take it.
  async function archivedAndLeft() {
    const held = vendor([one]);
    held.conflictedCopy = { create: false };
    held.leave = true;
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    held.declined = new Set([row.id]);
    const edited = harness.server.edit(row.id, { title: "One, by a person" });
    harness.server.transition(row.id, "archived");
    held.entries = [];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    return { held, row, edited };
  }

  it("settles the archive, keeps the edit and raises nothing", async () => {
    const { held, row } = await archivedAndLeft();

    expect(harness.server.byId(row.id).state).toBe("archived");
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
    expect(harness.agreement(row.id)?.["state"]).toBe("archived");
    expect(held.changes.map((change) => change.kind)).toContain("archived");
    expect(harness.problems()).toEqual({});
  });

  it("keeps the edit as a copy when the vendor's later change arrives", async () => {
    const { held, row, edited } = await archivedAndLeft();

    held.declined = undefined;
    held.entries = [
      {
        ...one,
        properties: { ...one.properties, title: "One, by the vendor" },
        changed_at: at(edited, 60_000),
      },
    ];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(harness.server.byId(row.id)).toMatchObject({ state: "archived" });
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by the vendor",
    );
    expect(copies().map((copy) => copy.properties["title"])).toEqual([
      "One, by a person",
    ]);
    expect(held.changes).toEqual([]);
  });

  it("sends the edit, with no copy, once the vendor takes it and changed nothing", async () => {
    const { held, row } = await archivedAndLeft();

    held.declined = undefined;
    held.entries = [one];
    held.changes.length = 0;
    expect(await harness.twoWay(held)).toBe(0);

    expect(copies()).toEqual([]);
    expect(
      held.changes.map((change) => [change.item.id, [...change.changed]]),
    ).toEqual([[row.id, ["title"]]]);
    expect(harness.server.byId(row.id)).toMatchObject({ state: "archived" });
    expect(harness.server.byId(row.id).properties["title"]).toBe(
      "One, by a person",
    );
    expect(harness.problems()).toEqual({});
  });
});
