import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mark } from "../src/agreement.js";
import type { Entry, TypeDefinition } from "../src/define.js";
import { checkDefinition } from "../src/environment.js";
import type { FieldSource } from "../src/mapping.js";
import type { Row } from "./scripted-server.js";
import {
  Harness,
  linkedType,
  testType,
  twoWayConnector,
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

const agreed = { title: "One", note: "a", vendor_id: "v1" };
const later = "2099-01-01T00:00:00.000Z";
const earlier = "2000-01-01T00:00:00.000Z";

function entry(
  properties: Record<string, unknown> = {},
  changedAt?: string,
): Entry {
  return {
    source_id: "a:1",
    properties: { ...agreed, ...properties },
    ...(changedAt !== undefined && { changed_at: changedAt }),
  };
}

function merging(options: Partial<Vendor> = {}): Vendor {
  return {
    ...vendor([entry()]),
    direction: "both",
    agreedBase: true,
    merges: ["note"],
    conflictedCopy: { create: false },
    ...options,
  };
}

// A row agreed on, which a person then edited while the vendor changed it too.
async function bothChanged(
  given: Vendor,
  person: Record<string, unknown>,
  theirs: Record<string, unknown>,
  changedAt = later,
): Promise<Row> {
  expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
  const row = harness.server.row("a:1");
  harness.server.edit(row.id, person);
  given.entries = [entry(theirs, changedAt)];
  given.changes.length = 0;
  return row;
}

async function run(given: Vendor): Promise<void> {
  given.changes.length = 0;
  expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
}

function noConflict(): void {
  expect(harness.problems()).toEqual({});
  expect(harness.lastRun().summary).toMatch(/conflicts 0/);
  expect(
    harness.server.rows.filter((row) =>
      harness.server.tags.get(row.id)?.includes("conflicted-copy"),
    ),
  ).toEqual([]);
}

const carriedFields = (given: Vendor): string[][] =>
  given.changes.map((change) => [...change.changed].sort());

const noteOf = (id: string): unknown =>
  harness.server.byId(id).properties["note"];

describe("a field the kind merges", () => {
  it.each([
    ["the vendor's", later],
    ["Marfa's", earlier],
  ])(
    "is carried with its agreed base when both sides changed it, with %s the later",
    async (_whose, changedAt) => {
      const given = merging({ unreachable: new Set() });
      const { id } = await bothChanged(
        given,
        { note: "a, mine" },
        { note: "a, theirs" },
        changedAt,
      );
      given.unreachable?.add(id);

      await run(given);

      expect(noteOf(id)).toBe("a, mine");
      expect(carriedFields(given)).toEqual([["note"]]);
      expect(given.changes[0]?.item.properties["note"]).toBe("a, mine");
      expect(given.changes[0]?.agreed).toEqual({ note: "a" });
      expect(harness.agreement(id)).toMatchObject({
        vendor: { note: mark("a, theirs") },
        marfa: { note: mark("a") },
      });
      expect(Object.keys(harness.problems())).toEqual([`unreachable:${id}`]);
      expect(harness.lastRun().summary).toMatch(/conflicts 0/);
    },
  );

  it.each([
    ["a value", "a, mine, theirs"],
    ["nothing", undefined],
  ])(
    "lands the vendor's merge, here %s, on the read after an answer of what Marfa sent",
    async (_what, merged) => {
      const given = merging();
      const { id } = await bothChanged(
        given,
        { note: "a, mine" },
        { note: "a, theirs" },
      );
      given.answer = (change) => {
        given.entries = [entry({ note: merged }, later)];
        return entry({ note: change.item.properties["note"] });
      };

      await run(given);
      expect(carriedFields(given)).toEqual([["note"]]);
      noConflict();

      await run(given);
      expect(noteOf(id)).toBe(merged);
      expect(given.changes).toEqual([]);
      noConflict();

      await run(given);
      expect(noteOf(id)).toBe(merged);
      expect(given.changes).toEqual([]);
    },
  );

  it("keeps its base while the change waits and the vendor changes it again", async () => {
    const given = merging({ unreachable: new Set() });
    const { id } = await bothChanged(
      given,
      { note: "a, mine" },
      { note: "a, theirs" },
    );
    given.unreachable?.add(id);
    await run(given);
    given.entries = [entry({ note: undefined }, later)];
    await run(given);
    given.unreachable = undefined;

    await run(given);

    expect(given.changes.map((change) => change.agreed)).toEqual([
      { note: "a" },
    ]);
    expect(noteOf(id)).toBe("a, mine");
    noConflict();
  });

  it("takes the vendor's value when the person puts the agreed one back before it is carried", async () => {
    const given = merging({ unreachable: new Set() });
    const { id } = await bothChanged(
      given,
      { note: "a, mine" },
      { note: "a, theirs" },
    );
    given.unreachable?.add(id);
    await run(given);
    harness.server.edit(id, { note: "a" });

    await run(given);

    expect(noteOf(id)).toBe("a, theirs");
    expect(given.changes).toEqual([]);
    noConflict();
  });

  it("leaves another field of the row to the later change, which alone is reported and copied", async () => {
    const given = merging();
    const { id } = await bothChanged(
      given,
      { title: "Mine", note: "a, mine" },
      { title: "Theirs", note: "a, theirs" },
    );

    await run(given);

    expect(harness.server.byId(id).properties).toMatchObject({
      title: "Theirs",
      note: "a, mine",
    });
    expect(carriedFields(given)).toEqual([["note"]]);
    expect(given.changes[0]?.agreed).toEqual({ note: "a" });
    expect(harness.lastRun().summary).toMatch(/conflicts 1/);
    const said = harness.problems()[`conflict-lost:${id}`];
    expect(said).toContain("the vendor's change to title on");
    const copies = harness.server.rows.filter((row) =>
      harness.server.tags.get(row.id)?.includes("conflicted-copy"),
    );
    expect(copies.map((copy) => copy.properties["title"])).toEqual(["Mine"]);
  });

  it("is left out of the condition for another field Marfa's later change keeps", async () => {
    const given = merging();
    const { id } = await bothChanged(
      given,
      { title: "Mine", note: "a, mine" },
      { title: "Theirs", note: "a, theirs" },
      earlier,
    );

    await run(given);

    expect(carriedFields(given)).toEqual([["note", "title"]]);
    expect(harness.problems()[`conflict-kept:${id}`]).toContain(
      "the change made in Marfa to title on",
    );
  });

  it("is put back where the run carries nothing of the kind", async () => {
    const given = merging({ carries: [] });
    const { id } = await bothChanged(
      given,
      { note: "a, mine" },
      { note: "a, theirs" },
    );

    await run(given);

    expect(noteOf(id)).toBe("a, theirs");
    expect(given.changes).toEqual([]);
    expect(harness.problems()[`put-back:${id}`]).toBeDefined();
  });

  it.each([
    ["mirror", "a, theirs"],
    ["observe", "a, mine"],
  ] as const)(
    "keeps the rule of a policy that says %s",
    async (rule, expected) => {
      const given = merging({ policy: () => ({ fields: { note: rule } }) });
      const { id } = await bothChanged(
        given,
        { note: "a, mine" },
        { note: "a, theirs" },
      );

      await run(given);

      expect(noteOf(id)).toBe(expected);
      expect(given.changes).toEqual([]);
    },
  );
});

const statusWords = ["open", "doing", "done"].map((value) => ({
  value,
  group: value === "done" ? "completed" : "in_progress",
}));
const status = { type: "status" as const, status_values: statusWords };
const statusType = {
  ...linkedType,
  fields: { ...linkedType.fields, status },
} as TypeDefinition;

async function settledApart(given: Vendor): Promise<Row> {
  given.carries = [];
  await run(given);
  const row = harness.server.row("a:1");
  harness.server.edit(row.id, { note: "a, b" });
  given.carries = undefined;
  await run(given);
  return row;
}

// How a row comes to be agreed at "a, b" with a vendor that holds "a" and
// never changed it.
const apartBy: [string, (given: Vendor) => Promise<Row>][] = [
  ["settled as it stood when sending was turned on", settledApart],
  [
    "whose value the vendor reshaped",
    async (given) => {
      await run(given);
      const row = harness.server.row("a:1");
      harness.server.edit(row.id, { note: "a, b" });
      given.answer = () => entry();
      await run(given);
      given.answer = undefined;
      return row;
    },
  ],
];

describe.each([
  ["merges", ["note"]],
  ["doesn't merge", []],
])("a field a kind %s", (_kind, merges) => {
  const kind = (options: Partial<Vendor> = {}) =>
    merging({ merges, unreachable: new Set(), ...options });
  const bases = (given: Vendor) => given.changes.map((change) => change.agreed);

  describe.each(apartBy)("on a row %s", (_how, settle) => {
    it("is sent with the base the vendor holds", async () => {
      const given = kind();
      const { id } = await settle(given);
      expect(noteOf(id)).toBe("a, b");
      harness.server.edit(id, { note: "a, b, c" });

      await run(given);

      expect(bases(given)).toEqual([{ note: "a" }]);
    });

    it("keeps that base once the vendor changes it too", async () => {
      const given = kind();
      const { id } = await settle(given);
      harness.server.edit(id, { note: "a, b, c" });
      given.entries = [entry({ note: "a, theirs" }, earlier)];

      await run(given);

      expect(bases(given)).toEqual([{ note: "a" }]);
    });

    it("keeps the row's value when an edit that waits is undone", async () => {
      const given = kind();
      const { id } = await settle(given);
      given.unreachable?.add(id);
      harness.server.edit(id, { note: "a, b, c" });
      await run(given);
      expect(given.changes).toHaveLength(1);
      harness.server.edit(id, { note: "a, b" });

      await run(given);
      await run(given);

      expect(noteOf(id)).toBe("a, b");
      expect(given.changes).toEqual([]);

      given.entries = [entry({ note: "a, theirs" })];
      await run(given);
      expect(noteOf(id)).toBe("a, theirs");
    });
  });

  // The vendor changed the note while an edit of it waited, and Marfa's was
  // the later.
  async function waiting(given: Vendor, theirs: unknown): Promise<string> {
    const { id } = await bothChanged(
      given,
      { note: "a, mine" },
      { note: theirs },
      earlier,
    );
    given.unreachable?.add(id);
    await run(given);
    expect(noteOf(id)).toBe("a, mine");
    return id;
  }

  it.each([
    ["a value", "a, theirs"],
    ["a value over 8 KiB", "x".repeat(9000)],
    ["none", undefined],
  ])(
    "takes the vendor's change, here %s, once the edit it waited behind is undone",
    async (_what, theirs) => {
      const given = kind();
      const id = await waiting(given, theirs);
      harness.server.edit(id, { note: "a" });

      await run(given);

      expect(noteOf(id)).toBe(theirs);
      expect(given.changes).toEqual([]);
      expect(harness.agreement(id)).not.toHaveProperty("moved");
      await run(given);
      expect(noteOf(id)).toBe(theirs);
    },
  );

  it("takes it on a later read, where the first after the undo brings no entry", async () => {
    const given = kind();
    const id = await waiting(given, "a, theirs");
    harness.server.edit(id, { note: "a" });
    const { entries } = given;
    given.entries = [];
    await run(given);
    expect(noteOf(id)).toBe("a");

    given.entries = entries;
    await run(given);

    expect(noteOf(id)).toBe("a, theirs");
  });

  it("keeps the row's value where the vendor put its own back before the undo", async () => {
    const given = kind();
    const { id } = await settledApart(given);
    given.unreachable?.add(id);
    harness.server.edit(id, { note: "a, b, c" });
    given.entries = [entry({ note: "a, theirs" }, earlier)];
    await run(given);
    given.entries = [entry({}, earlier)];
    await run(given);
    expect(harness.agreement(id)).not.toHaveProperty("moved");
    harness.server.edit(id, { note: "a, b" });

    await run(given);

    expect(noteOf(id)).toBe("a, b");
    expect(given.changes).toEqual([]);
  });

  it("has its base from before the vendor's first change of several", async () => {
    const given = kind();
    const id = await waiting(given, "a, theirs");
    given.entries = [entry({ note: "a, theirs, more" }, earlier)];
    await run(given);
    given.unreachable = undefined;

    await run(given);

    expect(bases(given)).toEqual([{ note: "a" }]);
    expect(harness.agreement(id)).not.toHaveProperty("moved");
  });

  // The vendor goes back to "old", which an older version of the row holds, in
  // an answer to a change that didn't carry the note.
  it.each([
    ["an edit whose refusal stands, as the vendor takes a tag", false],
    ["an edit made while a journaled change had no answer", true],
  ])(
    "has its base from before an answer changed it, beside %s",
    async (_how, journaled) => {
      const old = entry({ note: "old" });
      const given = kind({
        journaled,
        tagKind: { tags: true },
        entries: [{ ...old, tags: [] }],
      });
      await run(given);
      given.entries = [{ ...entry(), tags: [] }];
      await run(given);
      const { id } = harness.server.row("a:1");
      if (journaled) {
        harness.server.edit(id, { title: "Mine" });
        given.unreachable?.add(id);
        await run(given);
        harness.server.edit(id, { note: "a, mine" });
      } else {
        harness.server.edit(id, { note: "a, mine" });
        given.refused = new Map([[id, "the note is full"]]);
        await run(given);
        harness.server.setTags(id, ["new"]);
      }
      given.unreachable = undefined;
      given.refused = undefined;
      given.answer = (change) => {
        const sent = change.item.properties;
        given.entries = [
          {
            ...entry({ title: sent["title"], note: "old" }),
            tags: journaled ? [] : ["new"],
          },
        ];
        return given.entries[0];
      };
      given.changes.length = 0;
      given.duringChange = () => {
        if (given.changes.length > 1) given.answer = undefined;
      };

      await run(given);
      await run(given);

      const notes = given.changes.filter((change) =>
        change.changed.has("note"),
      );
      expect(notes.map((change) => change.agreed?.["note"])).toEqual(
        // The refusal stands where the kind doesn't merge the note.
        journaled || merges.length > 0 ? ["a"] : [],
      );
    },
  );

  it("goes with the row when it is purged", async () => {
    const given = kind();
    const id = await waiting(given, "a, theirs");
    given.unreachable = undefined;
    harness.server.trash(id);
    harness.server.purge("a:1");

    await run(given);

    expect(given.changes.map((change) => change.kind)).toEqual(["purged"]);
    expect(harness.agreement(id)).toBeUndefined();
  });

  it("has the value a decline put back as its next base", async () => {
    const given = kind();
    const id = await waiting(given, "a, theirs");
    given.unreachable = undefined;
    given.declined = new Set([id]);
    await run(given);
    expect(noteOf(id)).toBe("a, theirs");
    given.declined = undefined;
    harness.server.edit(id, { note: "a, theirs, mine" });

    await run(given);

    expect(bases(given)).toEqual([{ note: "a, theirs" }]);
  });

  it("stands while another field of the row is carried", async () => {
    const given = kind();
    const id = await waiting(given, "a, theirs");
    given.entries = [];
    harness.server.edit(id, { note: "a" });
    await run(given);
    given.unreachable = undefined;
    harness.server.edit(id, { title: "Mine" });
    await run(given);
    expect(carriedFields(given)).toEqual([["title"]]);
    given.entries = [entry({ title: "Mine", note: "a, theirs" })];

    await run(given);

    expect(noteOf(id)).toBe("a, theirs");
  });

  it("gives way where the agreement has no room for it", async () => {
    const given = kind();
    const { id } = await bothChanged(
      given,
      { note: "a, mine" },
      { note: "a, theirs" },
      earlier,
    );
    const kept = harness.server.agreements.get(id);
    if (kept === undefined) throw new Error("nothing agreed");
    const room =
      16 * 1024 - Buffer.byteLength(JSON.stringify(kept.record)) - 150;
    kept.record = {
      ...kept.record,
      file: { key: "k".repeat(room), ref: "r", mime: "text/plain" },
    };
    given.unreachable?.add(id);

    await run(given);

    expect(harness.agreement(id)).toHaveProperty("waiting");
    expect(harness.agreement(id)).not.toHaveProperty("moved");
    expect(noteOf(id)).toBe("a, mine");
  });

  it("leaves nothing behind once the row is settled as it stands", async () => {
    const given = kind();
    const id = await waiting(given, "a, theirs");
    expect(harness.agreement(id)).toHaveProperty("moved");
    given.carriesFrom = "second";

    await run(given);

    expect(harness.agreement(id)).not.toHaveProperty("moved");
    expect(noteOf(id)).toBe("a, mine");
    expect(given.changes).toEqual([]);
  });
});

describe("a refused change of a merged field", () => {
  it.each([
    ["", false],
    [" the connector journals", true],
  ])(
    "is offered again once the vendor changes the field, and not before%s",
    async (_how, journaled) => {
      const given = merging({ journaled });
      const { id } = await bothChanged(
        given,
        { note: "a, mine" },
        { note: "a, theirs" },
      );
      given.refused = new Map([[id, "the note is full"]]);
      await run(given);
      expect(carriedFields(given)).toEqual([["note"]]);

      // Another field of the vendor's own is no reason to ask again.
      given.entries = [entry({ note: "a, theirs", link: "https://x.test/" })];
      await run(given);
      await run(given);
      expect(given.changes).toEqual([]);
      expect(harness.problems()[`change-refused:${id}`]).toContain(
        "the note is full",
      );

      given.refused = undefined;
      given.entries = [entry({ note: "theirs" }, later)];
      await run(given);
      expect(carriedFields(given)).toEqual([["note"]]);
      expect(given.changes[0]?.agreed).toEqual({ note: "a" });
      expect(harness.problems()).toEqual({});
    },
  );

  it("stands where the kind doesn't merge the field, until the row changes", async () => {
    const given = merging({ merges: [] });
    const { id } = await bothChanged(
      given,
      { note: "a, mine" },
      { note: "a, theirs" },
      earlier,
    );
    given.refused = new Map([[id, "the note is full"]]);
    await run(given);
    expect(carriedFields(given)).toEqual([["note"]]);
    given.entries = [entry({ note: "theirs" }, earlier)];

    await run(given);

    expect(given.changes).toEqual([]);
  });
});

describe("a merged field under an owner's mapping", () => {
  const target = "common.person";
  const map = (
    fields: Record<string, FieldSource>,
    more: Record<string, unknown> = {},
  ): void => {
    harness.server.installType({
      id: target,
      label: "Person",
      fields: {
        title: { type: "string" },
        summary: { type: "string" },
        ...more,
      },
      display_hints: { title_field: "title" },
    });
    harness.server.mapping.version = 1;
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
      status_overrides: {},
      fields,
    };
  };

  it("is found by the kind's own name where it lands on another", async () => {
    map({ title: { from: "title" }, summary: { from: "note" } });
    const given = merging();
    const { id } = await bothChanged(
      given,
      { summary: "a, mine" },
      { note: "a, theirs" },
    );

    await run(given);

    expect(harness.server.byId(id).properties["summary"]).toBe("a, mine");
    expect(carriedFields(given)).toEqual([["note"]]);
    noConflict();
  });

  // The vendor changed the note while an edit of it waited on the target.
  async function waiting(given: Vendor): Promise<string> {
    const { id } = await bothChanged(
      given,
      { summary: "a, mine" },
      { note: "a, theirs" },
    );
    given.unreachable?.add(id);
    await run(given);
    expect(harness.agreement(id)).toHaveProperty("moved");
    return id;
  }

  it("leaves no move behind once the mapping drops the field", async () => {
    map({ title: { from: "title" }, summary: { from: "note" } });
    const given = merging({ unreachable: new Set() });
    const id = await waiting(given);
    map({ title: { from: "title" } });
    harness.server.mapping.version = 2;

    await run(given);

    expect(harness.agreement(id)).not.toHaveProperty("moved");
    expect(given.changes).toEqual([]);
  });

  it.each([
    ["keeps the base of an edit that waits", "a, mine", "a, mine", [["note"]]],
    ["takes the vendor's change where it is undone", "a", "a, theirs", []],
  ])(
    "%s as the owner moves the row back onto the kind's type",
    async (_what, summary, expected, sent) => {
      const rewrite = (number: number): void => {
        harness.server.mapping.version = number;
        harness.server.mapping.rewrites = [
          {
            number,
            version: number,
            kinds: ["entry"],
            requested_at: "2026-11-22T00:00:00.000Z",
          },
        ];
      };
      const given = merging({ unreachable: new Set() });
      await run(given);
      map({ title: { from: "title" }, summary: { from: "note" } });
      rewrite(1);
      const id = await waiting(given);
      expect(harness.server.byId(id).type).toBe(target);
      given.unreachable = undefined;
      harness.server.edit(id, { summary });
      harness.server.mapping.kinds["entry"] = {
        enabled: true,
        target_type: linkedType.id,
      };
      rewrite(2);

      await run(given);

      expect(harness.server.byId(id).type).toBe(linkedType.id);
      expect(noteOf(id)).toBe(expected);
      expect(carriedFields(given)).toEqual(sent);
      expect(given.changes.map((change) => change.agreed)).toEqual(
        sent.map(() => ({ note: "a" })),
      );
      expect(harness.agreement(id)).not.toHaveProperty("moved");
    },
  );

  it("keeps a status both sides changed, for the connector to merge", async () => {
    harness.server.types.set(statusType.id, { ...statusType });
    map({ title: { from: "title" }, status: { from: "status" } }, { status });
    const given = merging({
      kindType: statusType,
      kindFields: Object.keys(statusType.fields),
      merges: ["status"],
      entries: [entry({ status: "open" })],
    });
    const { id } = await bothChanged(
      given,
      { status: "doing" },
      { status: "done" },
    );

    await run(given);

    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(carriedFields(given)).toEqual([["status"]]);
    noConflict();
  });

  it.each([
    ["the target, on a kind that merges it", ["status"], true],
    ["the target, on a kind that doesn't merge it", [], true],
    ["the kind's own type", ["status"], false],
  ])(
    "takes a status the vendor changed once the edit of it is undone on %s",
    async (_where, merges, mapped) => {
      harness.server.types.set(statusType.id, { ...statusType });
      if (mapped)
        map(
          { title: { from: "title" }, status: { from: "status" } },
          { status },
        );
      const given = merging({
        kindType: statusType,
        kindFields: Object.keys(statusType.fields),
        merges,
        entries: [entry({ status: "open" })],
        unreachable: new Set(),
      });
      const { id } = await bothChanged(
        given,
        { status: "doing" },
        { status: "done" },
        earlier,
      );
      given.unreachable?.add(id);
      await run(given);
      expect(harness.server.byId(id).properties["status"]).toBe("doing");
      harness.server.edit(id, { status: "open" });

      await run(given);
      await run(given);

      expect(harness.server.byId(id).properties["status"]).toBe("done");
      expect(given.changes).toEqual([]);
      expect(harness.agreement(id)).not.toHaveProperty("moved");
    },
  );

  it("leaves no move behind once a status the vendor has no word for is chosen", async () => {
    // "dropped" reads back as the vendor's "skipped", and is never sent as it.
    const skipped = { value: "skipped", group: "cancelled" };
    const dropped = { value: "dropped", group: "cancelled" };
    const words = { ...status, status_values: [...statusWords, skipped] };
    harness.server.types.set(statusType.id, {
      ...statusType,
      fields: { ...statusType.fields, status: words },
    });
    map(
      { title: { from: "title" }, status: { from: "status" } },
      {
        status: { ...words, status_values: [...words.status_values, dropped] },
      },
    );
    const given = merging({
      kindType: statusType,
      kindFields: Object.keys(statusType.fields),
      merges: ["status"],
      entries: [entry({ status: "open" })],
      unreachable: new Set(),
    });
    const { id } = await bothChanged(
      given,
      { status: "doing" },
      { status: "done" },
      earlier,
    );
    given.unreachable?.add(id);
    await run(given);
    expect(harness.agreement(id)).toHaveProperty("moved");
    harness.server.edit(id, { status: "dropped" });
    given.entries = [];

    await run(given);

    expect(harness.server.byId(id).properties["status"]).toBe("dropped");
    expect(harness.agreement(id)).not.toHaveProperty("moved");
  });

  it.each([
    ["a template", { template: "{{ note }}" }, "a, theirs"],
    ["a fixed value", { fixed: "set" }, "set"],
  ])(
    "is no field to merge where %s fills the target",
    async (_what, summary, expected) => {
      map({ title: { from: "title" }, summary });
      const given = merging();
      const { id } = await bothChanged(
        given,
        { summary: "a, mine" },
        { note: "a, theirs" },
      );

      await run(given);

      expect(harness.server.byId(id).properties["summary"]).toBe(expected);
      expect(given.changes).toEqual([]);
    },
  );
});

describe("a kind that names fields to merge", () => {
  const defined = (options: Partial<Vendor>, change = true) => {
    const connector = { ...twoWayConnector(merging(options)) };
    if (!change) Reflect.deleteProperty(connector, "onChange");
    return () => {
      checkDefinition(connector);
    };
  };

  it("is accepted with an agreed base, onChange and both directions", () => {
    expect(defined({})).not.toThrow();
  });

  it.each([
    ["the note", { note: "Mine" }, "a", {}],
    [
      "the note, where there was none",
      { note: "Mine" },
      undefined,
      { note: null },
    ],
    ["the title, which isn't merged", { title: "Mine" }, "a", undefined],
  ])(
    "tells a trash that it overtook an edit of %s",
    async (_, edited, note, agreed) => {
      const given = merging({ entries: [entry({ note })] });
      await run(given);
      const { id } = harness.server.row("a:1");
      harness.server.edit(id, edited);
      harness.server.trash(id);
      await run(given);
      expect(given.changes.map((one) => [one.kind, one.agreed])).toEqual([
        ["trashed", agreed],
      ]);
    },
  );

  it("sends an edit without its base where the row goes to the bin just before the base is read", async () => {
    const given = merging();
    const { id } = await bothChanged(given, { note: "Mine" }, {});
    harness.server.beforeAnswer = ({ path }) => {
      if (path !== `/items/${id}/versions`) return;
      harness.server.beforeAnswer = undefined;
      harness.server.trash(id);
    };
    await run(given);
    expect(given.changes.map((one) => [one.kind, one.agreed])).toEqual([
      ["updated", {}],
    ]);
    await run(given);
    expect(given.changes.map(({ kind }) => kind)).toEqual(["trashed"]);
  });

  it("is refused without an agreed base, onChange or both directions", () => {
    const said = /merges fields/;
    expect(defined({ agreedBase: false })).toThrow(said);
    expect(defined({ direction: "out" })).toThrow(said);
    expect(defined({}, false)).toThrow(said);
  });

  it.each(["notes", "link", "title", "vendor_id", "tags", "favorite"])(
    "is refused for %s",
    (name) => {
      expect(
        defined({
          merges: ["note", name],
          kindFields: Object.keys(testType.fields).concat("tags", "favorite"),
          readOnly: ["link", "title"],
          derived: ["title"],
        }),
      ).toThrow(
        `test.entry's merged fields among those it carries back, where ${name} is not`,
      );
    },
  );
});
