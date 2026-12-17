import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineConnector, type Entry } from "../src/define.js";
import { checkDefinition } from "../src/environment.js";
import { Harness, linkedType, vendor, type Vendor } from "./harness.js";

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

  it("fails the run for a name the kind does not declare", async () => {
    const given = held("high");
    expect(await harness.twoWay(given)).toBe(0);
    given.finer = () => ["notes"];
    expect(await quiet(given)).toBe(1);
    expect(harness.lastRun().error).toContain("undeclared finer field notes");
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
