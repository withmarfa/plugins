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

  it("writes neither value of the conflicted field where Marfa refuses the copy, and carries nothing", async () => {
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
    async function refusedForGood(): Promise<{ held: Vendor; row: Row }> {
      const both = await bothChanged(60_000, {
        conflictedCopy: { create: false },
      });
      both.held.token = "after";
      harness.server.refuseNext("POST /items", 403, "type_not_permitted");
      expect(await harness.twoWay(both.held)).toBe(0);
      // A vendor read by token: nothing new to send.
      both.held.entries = [];
      both.held.changes.length = 0;
      return both;
    }

    it("carries nothing in a later run that reads no entry, and the condition stands", async () => {
      const { held, row } = await refusedForGood();

      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes).toEqual([]);
      expect(copyRequests()).toBe(1);
      expect(harness.server.byId(row.id).properties["title"]).toBe(
        "One, by a person",
      );
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "type_not_permitted",
      );
      expect(harness.problems()["held"]).toBeUndefined();
    });

    it("clears once the row holds the vendor's value", async () => {
      const { held, row } = await refusedForGood();
      harness.server.edit(row.id, { title: "One, by the vendor" });

      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes).toEqual([]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toBeUndefined();
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
    });

    it("carries the person's next edit, which is later than the vendor's", async () => {
      const { held, row } = await refusedForGood();
      harness.server.edit(row.id, { title: "One, settled by a person" });

      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes.map((change) => change.item.id)).toEqual([row.id]);
      expect(held.changes[0]?.item.properties["title"]).toBe(
        "One, settled by a person",
      );
      expect(harness.problems()[`conflict-lost:${row.id}`]).toBeUndefined();
    });

    it("writes the vendor's value once the vendor sends the row again and Marfa takes the copy", async () => {
      const { held, row } = await refusedForGood();
      held.entries = [
        {
          ...one,
          properties: { ...one.properties, title: "One, by the vendor again" },
          changed_at: at(harness.server.byId(row.id), 120_000),
        },
      ];

      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes).toEqual([]);
      expect(copies().map((copy) => copy.properties["title"])).toEqual([
        "One, by a person",
      ]);
      expect(harness.server.byId(row.id).properties["title"]).toBe(
        "One, by the vendor again",
      );
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "kept in Marfa as the conflicted copy",
      );
    });

    it("carries a trash of the row, and a restore after it without the conflicted field", async () => {
      const { held, row } = await refusedForGood();
      harness.server.trash(row.id);

      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes.map((change) => change.kind)).toEqual(["trashed"]);

      held.changes.length = 0;
      harness.server.restore(row.id);
      expect(await harness.twoWay(held)).toBe(0);
      expect(
        held.changes.map((change) => [change.kind, [...change.changed]]),
      ).toEqual([["restored", []]]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "type_not_permitted",
      );

      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "type_not_permitted",
      );
    });

    it("carries an archive of the row without the conflicted field", async () => {
      const { held, row } = await refusedForGood();
      harness.server.transition(row.id, "archived");

      expect(await harness.twoWay(held)).toBe(0);

      expect(
        held.changes.map((change) => [change.kind, [...change.changed]]),
      ).toEqual([["archived", []]]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "type_not_permitted",
      );
    });

    it("carries the person's edit to another field and holds the conflicted one", async () => {
      const { held, row } = await refusedForGood();
      harness.server.edit(row.id, { note: "first, edited by a person" });
      // The vendor answers with its own title, which must not agree the field.
      held.answer = (change) => ({
        source_id: "a:1",
        properties: {
          ...one.properties,
          title: "One, by the vendor",
          note: change.item.properties["note"],
        },
      });

      expect(await harness.twoWay(held)).toBe(0);

      expect(held.changes.map((change) => [...change.changed])).toEqual([
        ["note"],
      ]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "only title waits",
      );

      held.changes.length = 0;
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
        "type_not_permitted",
      );

      // The vendor's title still goes to a copy when the vendor sends it again.
      held.entries = [
        {
          ...one,
          properties: {
            ...one.properties,
            title: "One, by the vendor",
            note: "first, edited by a person",
          },
          changed_at: at(harness.server.byId(row.id), 120_000),
        },
      ];
      expect(await harness.twoWay(held)).toBe(0);
      expect(copies().map((copy) => copy.properties["title"])).toEqual([
        "One, by a person",
      ]);
      expect(harness.server.byId(row.id).properties["title"]).toBe(
        "One, by the vendor",
      );
      expect(held.changes).toEqual([]);
    });

    it("makes the row again with the person's value where a remake follows a restore", async () => {
      const { held, row } = await refusedForGood();
      harness.server.trash(row.id);
      expect(await harness.twoWay(held)).toBe(0);
      held.gone = new Map([[row.id, "v2"]]);
      held.changes.length = 0;

      harness.server.restore(row.id);
      expect(await harness.twoWay(held)).toBe(0);

      const [remade] = held.remakes ?? [];
      expect(remade?.change.item.properties["title"]).toBe("One, by a person");
      expect([...(remade?.change.changed ?? [])]).toContain("title");
      expect(harness.problems()[`conflict-lost:${row.id}`]).toBeUndefined();
      expect(harness.agreement(row.id)?.["withheld"]).toBeUndefined();

      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(harness.problems()[`conflict-lost:${row.id}`]).toBeUndefined();
    });
  });

  it("writes the vendor's other changes where Marfa refuses the copy for good, and holds only the conflicted field", async () => {
    const { held, row } = await bothChanged(60_000, {
      conflictedCopy: { create: false },
    });
    const [entry] = held.entries;
    if (entry === undefined) throw new Error("no entry");
    held.entries = [
      {
        ...entry,
        properties: { ...entry.properties, note: "second, by the vendor" },
      },
    ];
    held.token = "after";
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");

    expect(await harness.twoWay(held)).toBe(0);

    const written = harness.server.byId(row.id).properties;
    expect(written["title"]).toBe("One, by a person");
    expect(written["note"]).toBe("second, by the vendor");
    expect(held.changes).toEqual([]);
    expect(harness.kept()["state"]).toEqual(
      expect.objectContaining({ token: "after" }),
    );
    expect(harness.problems()["held"]).toBeUndefined();
    expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
      "type_not_permitted",
    );

    // The person takes the vendor's title, so both sides agree.
    held.entries = [];
    harness.server.edit(row.id, { title: "One, by the vendor" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);

    expect(held.changes).toEqual([]);
    expect(harness.server.byId(row.id).properties["note"]).toBe(
      "second, by the vendor",
    );
    expect(harness.problems()[`conflict-lost:${row.id}`]).toBeUndefined();
    expect(harness.agreement(row.id)?.["withheld"]).toBeUndefined();
    expect(harness.agreement(row.id)?.["waiting"]).toBeUndefined();
  });

  it("holds a conflicted status where Marfa refuses the copy for good, and writes the vendor's other changes", async () => {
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
    harness.server.types.set(linkedType.id, { ...kindType });
    const first = {
      source_id: "a:1",
      properties: {
        title: "One",
        note: "first",
        vendor_id: "v1",
        status: "open",
      },
    };
    const held = vendor([first]);
    held.kindType = kindType;
    held.kindFields = [...testFields, "status"];
    held.conflictedCopy = { create: false };
    await harness.twoWay(held);
    const row = harness.server.row("a:1");
    const edited = harness.server.edit(row.id, { status: "done" });
    held.entries = [
      {
        ...first,
        properties: {
          ...first.properties,
          status: "doing",
          note: "second, by the vendor",
        },
        changed_at: at(edited, 60_000),
      },
    ];
    held.changes.length = 0;
    harness.server.refuseNext("POST /items", 403, "type_not_permitted");

    expect(await harness.twoWay(held)).toBe(0);

    const written = harness.server.byId(row.id).properties;
    expect(written["status"]).toBe("done");
    expect(written["note"]).toBe("second, by the vendor");
    // The status stays paired as last agreed, not as the vendor's.
    expect(harness.agreement(row.id)?.["paired"]).toMatchObject({
      vendor: "open",
      base: "open",
    });
    expect(held.changes).toEqual([]);
    expect(harness.problems()[`conflict-lost:${row.id}`]).toContain(
      "only status waits",
    );

    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.server.byId(row.id).properties["status"]).toBe("done");

    // The person takes the vendor's status, so both sides agree.
    harness.server.edit(row.id, { status: "doing" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.problems()[`conflict-lost:${row.id}`]).toBeUndefined();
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
