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

  it("keeps a status both sides changed, for the connector to merge", async () => {
    const words = ["open", "doing", "done"].map((value) => ({
      value,
      group: value === "done" ? "completed" : "in_progress",
    }));
    const status = { type: "status" as const, status_values: words };
    const ownType = {
      ...linkedType,
      fields: { ...linkedType.fields, status },
    } as TypeDefinition;
    harness.server.types.set(ownType.id, { ...ownType });
    map({ title: { from: "title" }, status: { from: "status" } }, { status });
    const given = merging({
      kindType: ownType,
      kindFields: Object.keys(ownType.fields),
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
