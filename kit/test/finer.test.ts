import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mark } from "../src/agreement.js";
import {
  defineConnector,
  type Entry,
  type TypeDefinition,
} from "../src/define.js";
import { checkDefinition } from "../src/environment.js";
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

const fine = (row: Record<string, unknown>, entry: Record<string, unknown>) =>
  row["note"] === "urgent" && entry["note"] === "high" ? ["note"] : [];

function entry(note: string, title = "One", changedAt?: string): Entry {
  return {
    source_id: "a:1",
    properties: { title, note, vendor_id: "v1" },
    ...(changedAt !== undefined && { changed_at: changedAt }),
  };
}

function held(note: string): Vendor {
  return { ...vendor([entry(note)]), finer: fine };
}

async function quiet(given: Vendor): Promise<number> {
  given.changes.length = 0;
  return harness.twoWay(given);
}

function patches(): number {
  return harness.server.requestsTo(
    "PATCH",
    `/items/${harness.server.row("a:1").id}`,
  ).length;
}

function noteOf(): unknown {
  return harness.server.row("a:1").properties["note"];
}

async function cleared(given: Vendor): Promise<void> {
  expect(await harness.twoWay(given)).toBe(0);
  harness.server.edit(harness.server.row("a:1").id, { note: "urgent" });
  given.changes.length = 0;
  harness.server.states.clear();
  harness.server.agreements.clear();
}

describe("a finer value", () => {
  it("stays where nothing is agreed, with both sides agreed as they stand", async () => {
    const given = held("high");
    await cleared(given);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(noteOf()).toBe("urgent");
    expect(given.changes).toEqual([]);
    const agreed = harness.agreement(harness.server.row("a:1").id) as {
      vendor: Record<string, string>;
      marfa: Record<string, string>;
    };
    expect(agreed.vendor["note"]).toBeDefined();
    expect(agreed.marfa["note"]).toBeDefined();
    expect(agreed.marfa["note"]).not.toBe(agreed.vendor["note"]);
  });

  it("is written by the vendor's value when the kind says nothing is finer", async () => {
    const given = held("high");
    given.finer = undefined;
    await cleared(given);
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("high");
  });

  it("is not written again by the next unchanged read", async () => {
    const given = held("high");
    await cleared(given);
    expect(await quiet(given)).toBe(0);
    const before = patches();
    expect(await quiet(given)).toBe(0);
    expect(await quiet(given)).toBe(0);
    expect(patches()).toBe(before);
    expect(noteOf()).toBe("urgent");
    expect(given.changes).toEqual([]);
  });

  it("gives way to a real change at the vendor", async () => {
    const given = held("high");
    await cleared(given);
    expect(await quiet(given)).toBe(0);
    given.entries = [entry("low")];
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("low");
    expect(given.changes).toEqual([]);
  });

  it("still sends an edit waiting in Marfa, and a change to another field", async () => {
    const given = held("high");
    await cleared(given);
    expect(await quiet(given)).toBe(0);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { title: "Mine" });
    expect(await quiet(given)).toBe(0);
    expect(given.changes.map((change) => [...change.changed])).toEqual([
      ["title"],
    ]);
    expect(noteOf()).toBe("urgent");

    harness.server.edit(id, { note: "medium" });
    expect(await quiet(given)).toBe(0);
    expect(given.changes.map((change) => [...change.changed])).toEqual([
      ["note"],
    ]);
    expect(noteOf()).toBe("medium");
  });

  it.each([
    ["the vendor's", "2099-01-01T00:00:00.000Z", "vendor", "low"],
    ["Marfa's", "2000-01-01T00:00:00.000Z", "Marfa", "medium"],
  ])(
    "leaves a conflict to the later change, here %s",
    async (_later, changedAt, _who, kept) => {
      const given = held("high");
      await cleared(given);
      expect(await quiet(given)).toBe(0);
      harness.server.edit(harness.server.row("a:1").id, { note: "medium" });
      given.entries = [entry("low", "One", changedAt)];
      expect(await quiet(given)).toBe(0);
      expect(noteOf()).toBe(kept);
      expect(given.changes.map((change) => [...change.changed])).toEqual(
        kept === "medium" ? [["note"]] : [],
      );
    },
  );

  it.each([
    [
      "the vendor's",
      "2099-01-01T00:00:00.000Z",
      "high",
      [],
      /the vendor's change/,
    ],
    [
      "Marfa's",
      "2000-01-01T00:00:00.000Z",
      "urgent",
      [["note"]],
      /the change made in Marfa/,
    ],
  ])(
    "leaves a conflict over a covered word to the later change, here %s",
    async (_later, changedAt, kept, carried, said) => {
      const given = held("low");
      expect(await harness.twoWay(given)).toBe(0);
      harness.server.edit(harness.server.row("a:1").id, { note: "urgent" });
      given.entries = [entry("high", "One", changedAt)];
      given.changes.length = 0;
      expect(await harness.twoWay(given)).toBe(0);
      expect(noteOf()).toBe(kept);
      expect(given.changes.map((change) => [...change.changed])).toEqual(
        carried,
      );
      expect(harness.lastRun().summary).toMatch(/conflicts 1/);
      expect(harness.lastRun().summary).toMatch(said);
    },
  );

  it("stays through the vendor's coarser reading of the word it was sent", async () => {
    const given = held("low");
    expect(await harness.twoWay(given)).toBe(0);
    harness.server.edit(harness.server.row("a:1").id, { note: "urgent" });
    expect(await quiet(given)).toBe(0);
    expect(given.changes.map((change) => [...change.changed])).toEqual([
      ["note"],
    ]);
    given.entries = [entry("high")];
    const before = patches();
    expect(await quiet(given)).toBe(0);
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("urgent");
    expect(given.changes).toEqual([]);
    expect(patches()).toBe(before);
  });

  it("gives way to a vendor change where it was agreed on another word than the row's", async () => {
    const given = held("high");
    await cleared(given);
    expect(await quiet(given)).toBe(0);
    const record = harness.agreement(harness.server.row("a:1").id) as {
      vendor: Record<string, string>;
    };
    record.vendor["note"] = mark("low");
    expect(noteOf()).toBe("urgent");
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("high");
    expect(given.changes).toEqual([]);
  });

  it("fails the run for a name the kind does not declare", async () => {
    const given = held("high");
    expect(await harness.twoWay(given)).toBe(0);
    given.finer = () => ["notes"];
    expect(await quiet(given)).toBe(1);
    expect(harness.lastRun().error).toContain("undeclared finer field notes");
  });

  it("is not overwritten by a coarser answer to a change of another field", async () => {
    const coarse = (note: unknown): string =>
      note === "urgent" ? "high" : String(note);
    const given = held("low");
    given.answer = (change) =>
      entry(
        coarse(change.item.properties["note"]),
        String(change.item.properties["title"]),
      );
    expect(await harness.twoWay(given)).toBe(0);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { note: "urgent" });
    given.entries = [entry("high")];
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("urgent");

    harness.server.edit(id, { title: "Mine" });
    expect(await quiet(given)).toBe(0);
    given.entries = [entry("high", "Mine")];
    expect(given.changes.map((change) => [...change.changed])).toEqual([
      ["title"],
    ]);
    expect(noteOf()).toBe("urgent");

    const before = patches();
    expect(await quiet(given)).toBe(0);
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("urgent");
    expect(given.changes).toEqual([]);
    expect(patches()).toBe(before);
    expect(
      (harness.agreement(id) as { vendor: Record<string, string> }).vendor[
        "note"
      ],
    ).toBe(mark("high"));
  });

  it("stays where an answer leaves the field out", async () => {
    const given = held("low");
    given.answer = (change) => ({
      source_id: "a:1",
      properties: { title: change.item.properties["title"], vendor_id: "v1" },
    });
    expect(await harness.twoWay(given)).toBe(0);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { note: "urgent" });
    expect(await quiet(given)).toBe(0);
    given.entries = [entry("high")];
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("urgent");

    harness.server.edit(id, { title: "Mine" });
    expect(await quiet(given)).toBe(0);
    given.entries = [entry("high", "Mine")];
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("urgent");

    given.entries = [entry("medium", "Mine")];
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("medium");
  });

  it("is judged by the whole answer to a change of tags", async () => {
    const given = held("low");
    given.tagKind = { tags: true };
    given.finer = (row, said) =>
      said["title"] === undefined ? [] : fine(row, said);
    given.entries = [{ ...entry("low"), tags: [] }];
    expect(await harness.twoWay(given)).toBe(0);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { note: "urgent" });
    expect(await quiet(given)).toBe(0);

    given.entries = [{ ...entry("urgent"), tags: [] }];
    given.answer = () => ({ ...entry("high"), tags: ["work"] });
    harness.server.setTags(id, ["work"]);
    expect(await quiet(given)).toBe(0);
    expect(noteOf()).toBe("urgent");
  });

  it("is open to a kind at an end of child-of, which a policy is refused for", () => {
    const connector = defineConnector({
      name: "test",
      source: "test",
      types: [
        {
          type: linkedType,
          fields: ["title", "note", "vendor_id"],
          finer: fine,
        },
      ],
      connections: [
        {
          id: "child-of",
          label: "Child of",
          cardinality: "many-to-one",
          cascade_on_delete: "cascade",
          from_type_constraints: [linkedType.id],
          to_type_constraints: [linkedType.id],
        },
      ],
      async run() {
        await Promise.resolve();
      },
    });
    expect(() => {
      checkDefinition(connector);
    }).not.toThrow();
  });
});

describe("a word the vendor reads back as another", () => {
  const later = "2099-01-01T00:00:00.000Z";
  const said = (status: string, title = "One", changedAt?: string): Entry => ({
    ...entry("low", title, changedAt),
    properties: { ...entry("low", title).properties, status },
  });
  const statusOf = (): unknown =>
    harness.server.row("a:1").properties["status"];
  const type: TypeDefinition = {
    ...linkedType,
    fields: {
      ...linkedType.fields,
      status: {
        type: "status",
        status_values: [
          { value: "open", group: "not_started" },
          { value: "done", group: "completed" },
          { value: "dropped", group: "canceled" },
        ],
      },
    },
  };
  let given: Vendor;
  beforeEach(async () => {
    harness.server.types.set(type.id, { ...type });
    given = {
      ...vendor([said("open")]),
      kindType: type,
      kindFields: [...testFields, "status"],
      readBack: { dropped: "done" },
    };
    expect(await harness.twoWay(given)).toBe(0);
  });

  it("stays, as no conflict, where the vendor took it and its answer was lost", async () => {
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { status: "dropped" });
    given.unreachable = new Set([id]);
    expect(await quiet(given)).toBe(0);
    given.unreachable = undefined;
    given.entries = [said("done", "Theirs", later)];
    expect(await quiet(given)).toBe(0);
    expect(harness.server.row("a:1").properties).toMatchObject({
      status: "dropped",
      title: "Theirs",
    });
    expect(given.changes).toEqual([]);
    expect(harness.lastRun().summary).toMatch(/conflicts 0/);
    expect(harness.agreement(id)).toMatchObject({
      vendor: { status: mark("done") },
      marfa: { status: mark("dropped") },
    });

    given.entries = [said("open", "Theirs", later)];
    expect(await quiet(given)).toBe(0);
    expect(statusOf()).toBe("open");
  });

  it("loses to another word the vendor says later", async () => {
    harness.server.edit(harness.server.row("a:1").id, { status: "done" });
    given.entries = [said("dropped", "One", later)];
    expect(await quiet(given)).toBe(0);
    expect(statusOf()).toBe("dropped");
    expect(harness.lastRun().summary).toMatch(/conflicts 1/);
  });

  it("is no change at the vendor where the agreement holds the row's word as the vendor's", async () => {
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { status: "dropped" });
    expect(await quiet(given)).toBe(0);
    expect(harness.agreement(id)).toMatchObject({
      vendor: { status: mark("dropped") },
    });
    harness.server.edit(id, { status: "open" });
    given.entries = [said("done", "One", later)];
    expect(await quiet(given)).toBe(0);
    expect(statusOf()).toBe("open");
    expect(given.changes.map((change) => [...change.changed])).toEqual([
      ["status"],
    ]);
    expect(harness.lastRun().summary).toMatch(/conflicts 0/);
  });
});
