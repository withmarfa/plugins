import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

const ownType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    status: {
      type: "status",
      status_values: [
        { value: "open", group: "not_started" },
        { value: "stuck", group: "in_progress" },
        { value: "done", group: "completed" },
      ],
    },
  },
};
const kindFields = [...testFields, "status"];
const target = "common.ticket.task";

type FieldSource = { from: string } | { fixed: unknown } | { template: string };

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(ownType.id, { ...ownType });
  harness.server.installType({
    id: target,
    label: "Task",
    fields: {
      title: { type: "string" },
      summary: { type: "string" },
      label: { type: "string" },
      body: { type: "string" },
      status: {
        type: "status",
        status_values: [
          { value: "not_started", group: "not_started" },
          { value: "open", group: "not_started" },
          { value: "completed", group: "completed" },
        ],
      },
    },
  });
});
afterEach(async () => {
  await harness.close();
});

function mapFields(fields: Record<string, FieldSource>, version = 1): void {
  harness.server.mapping.version = version;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    tier: "feed",
    fields,
  };
}

const whole: Entry = {
  source_id: "a:1",
  properties: {
    title: "One",
    note: "Hello",
    vendor_id: "v1",
    status: "done",
  },
};

// The vendor could not give the note or the status this time.
const unread = (title: string): Entry => ({
  source_id: "a:1",
  properties: { title, vendor_id: "v1" },
  keep: ["note", "status"],
});

function held(entries: Entry[] = [whole]): Vendor {
  return { ...vendor(entries), kindType: ownType, kindFields };
}

async function ran(given: Vendor): Promise<Record<string, unknown>> {
  expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
  return harness.server.row("a:1").properties;
}

describe("a field the entry keeps", () => {
  it("holds what the row holds, while the rest of the entry is written, and takes the vendor's again once it can be read", async () => {
    const given = held();
    await ran(given);
    given.entries = [unread("Two")];
    expect(await ran(given)).toMatchObject({
      title: "Two",
      note: "Hello",
      status: "done",
    });
    expect(await ran(given)).toMatchObject({ note: "Hello", status: "done" });
    expect(harness.problems()).toEqual({});

    given.entries = [
      {
        ...whole,
        properties: { ...whole.properties, note: "Later", status: "open" },
      },
    ];
    expect(await ran(given)).toMatchObject({ note: "Later", status: "open" });
    expect(given.changes).toEqual([]);
  });

  it("leaves a template that reads it as it is, though another value it reads changed, and writes fixed and other fields", async () => {
    mapFields({
      title: { from: "title" },
      summary: { template: "{{ title }}: {{ note }}" },
      body: { from: "note" },
      label: { fixed: "imported" },
      status: { from: "status" },
    });
    const given = held();
    await ran(given);
    harness.server.edit(harness.server.row("a:1").id, { label: "mine" });
    given.entries = [unread("Two")];
    expect(await ran(given)).toMatchObject({
      title: "Two",
      summary: "One: Hello",
      body: "Hello",
      label: "imported",
      status: "completed",
    });
    expect(
      Object.keys(harness.problems()).filter((key) =>
        key.startsWith("mapping-"),
      ),
    ).toEqual([]);

    given.entries = [
      { ...whole, properties: { ...whole.properties, title: "Two" } },
    ];
    expect(await ran(given)).toMatchObject({ summary: "Two: Hello" });
  });

  it("leaves a template that takes part of it, and gives an empty one nothing rather than []", async () => {
    mapFields({
      title: { from: "title" },
      summary: { template: "{{ note[:4] }}" },
      label: { template: "{{ note[:4] }}!" },
    });
    const given = held();
    await ran(given);
    given.entries = [unread("Two")];
    expect(await ran(given)).toMatchObject({
      title: "Two",
      summary: "Hell",
      label: "Hell!",
    });

    const another = { title: "Three", vendor_id: "v2" };
    given.entries = [
      { ...unread("Three"), source_id: "a:2", properties: another },
    ];
    await ran(given);
    const made = harness.server.row("a:2").properties;
    expect(made["label"]).toBe("!");
    expect(made).not.toHaveProperty("summary");
  });

  it("makes a new row without it, rendering a template with it empty, and takes it once it can be read with nothing to put back", async () => {
    mapFields({
      title: { from: "title" },
      summary: { template: "{{ note }} (read)" },
      body: { from: "note" },
    });
    const given = held([unread("One")]);
    const made = await ran(given);
    expect(made["summary"]).toBe(" (read)");
    expect(made).not.toHaveProperty("body");

    given.entries = [whole];
    expect(await ran(given)).toMatchObject({
      summary: "Hello (read)",
      body: "Hello",
    });
    expect(harness.problems()).toEqual({});
  });

  it("is no change at the vendor, so a row in the bin stays there", async () => {
    const given = { ...held(), revive: true };
    await ran(given);
    harness.server.trash(harness.server.row("a:1").id);
    await ran(given);
    given.entries = [unread("One")];
    await ran(given);
    expect(harness.server.row("a:1").state).toBe("trashed");
  });

  it("is told from a status word the mapping has no place for, which brings a row back from the bin once", async () => {
    mapFields({ title: { from: "title" }, status: { from: "status" } });
    const given = { ...held(), revive: true };
    await ran(given);
    const { id } = harness.server.row("a:1");
    harness.server.trash(id);
    await ran(given);
    given.entries = [
      { ...whole, properties: { ...whole.properties, status: "stuck" } },
    ];
    await ran(given);
    expect(harness.server.byId(id)).toMatchObject({
      state: "active",
      properties: { status: "completed" },
    });

    harness.server.trash(id);
    await ran(given);
    await ran(given);
    expect(harness.server.byId(id).state).toBe("trashed");
  });

  it("is sent only once a person changes it where nothing is agreed, and is said to be replaced by the vendor's", async () => {
    mapFields({
      title: { from: "title" },
      body: { from: "note" },
      status: { from: "status" },
    });
    const given = held();
    await ran(given);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { body: "Hello, by a person" });
    harness.server.agreements.delete(id);
    given.entries = [unread("One")];
    await ran(given);
    harness.server.edit(id, { status: "open" });
    await ran(given);

    given.entries = [
      {
        ...whole,
        properties: { ...whole.properties, note: "Later", status: "open" },
      },
    ];
    expect(await ran(given)).toMatchObject({
      body: "Later",
      status: "open",
    });
    expect(given.changes.map(({ changed }) => [...changed])).toEqual([
      ["status"],
    ]);
    expect(harness.problems()[`replaced:${ownType.id}:body`]).toContain(id);
  });

  it("goes back to what the row held where nothing is agreed and the vendor declines a person's change", async () => {
    const given = held();
    await ran(given);
    const { id } = harness.server.row("a:1");
    harness.server.agreements.delete(id);
    given.entries = [unread("One")];
    await ran(given);
    harness.server.edit(id, { note: "Mine" });
    given.declined = new Set([id]);
    expect(await ran(given)).toMatchObject({ note: "Hello" });
  });

  it("stands as a person's where nothing is agreed and the kind preserves what the row held", async () => {
    const given = {
      ...held(),
      policy: () => ({ firstAgreement: "preserve" as const }),
    };
    await ran(given);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { note: "Mine" });
    harness.server.agreements.delete(id);
    given.entries = [unread("One")];
    await ran(given);
    given.entries = [
      { ...whole, properties: { ...whole.properties, note: "Later" } },
    ];
    expect(await ran(given)).toMatchObject({ note: "Mine" });
    expect(given.changes.at(-1)?.changed).toContain("note");
  });

  it("is still sent to the vendor where a person changed it", async () => {
    const given = held();
    await ran(given);
    given.entries = [unread("One")];
    harness.server.edit(harness.server.row("a:1").id, { note: "Mine" });
    await ran(given);
    expect(given.changes.map(({ changed }) => [...changed])).toEqual([
      ["note"],
    ]);
    expect(harness.server.row("a:1").properties["note"]).toBe("Mine");
  });

  it("is not cleared by an answer that keeps it, which says nothing of what the vendor holds", async () => {
    const given = held();
    await ran(given);
    const { id } = harness.server.row("a:1");
    given.answer = () => ({
      source_id: "a:1",
      properties: { title: "Mine", vendor_id: "v1", note: null },
      keep: ["note"],
    });
    harness.server.edit(id, { title: "Mine" });
    given.entries = [];
    expect(await ran(given)).toMatchObject({ title: "Mine", note: "Hello" });
    expect(harness.agreement(id)?.["vendor"]).toHaveProperty("note");
  });

  it("is written again from a refused entry without being cleared", async () => {
    const given = held();
    await ran(given);
    const { id } = harness.server.row("a:1");
    given.entries = [unread("Two")];
    harness.server.refuseNext(`PATCH /items/${id}`, 400, "invalid_properties");
    await harness.twoWay(given);
    given.entries = [];
    expect(await ran(given)).toMatchObject({ title: "Two", note: "Hello" });
  });

  it("is not cleared from a refused entry by an answer that keeps it", async () => {
    const given = held();
    await ran(given);
    const { id } = harness.server.row("a:1");
    given.entries = [
      { ...whole, properties: { ...whole.properties, note: "Later" } },
    ];
    harness.server.refuseNext(`PATCH /items/${id}`, 400, "invalid_properties");
    await harness.twoWay(given);
    given.entries = [];
    given.answer = () => ({
      source_id: "a:1",
      properties: { title: "Mine", vendor_id: "v1", note: null },
      keep: ["note"],
    });
    harness.server.edit(id, { title: "Mine" });
    // The refusal still stands while the edit is sent.
    harness.server.refuseNext(`PATCH /items/${id}`, 400, "invalid_properties");
    await harness.twoWay(given);
    expect(given.changes).toHaveLength(1);
    expect(await ran(given)).toMatchObject({ title: "Mine", note: "Later" });
  });
});
