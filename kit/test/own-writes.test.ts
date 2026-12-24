import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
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
afterEach(() => harness.close());

const row = (key = "a:1") => harness.server.row(key);
const entry = (
  properties: Record<string, unknown>,
  changedAt?: string,
  key = "1",
): Entry => ({
  source_id: `a:${key}`,
  properties: { title: "One", vendor_id: `v${key}`, ...properties },
  ...(changedAt !== undefined && { changed_at: changedAt }),
});
const sent = (held: Vendor) =>
  held.changes.map(({ item, changed }) =>
    Object.fromEntries(
      [...changed].map((field) => [field, item.properties[field]]),
    ),
  );
const conflicts = () =>
  Object.keys(harness.problems()).filter((key) =>
    /^(conflict-|put-back|replaced)/.test(key),
  );

// Stops the run after it wrote the row and before it saved what was agreed.
async function cutOff(held: Vendor, wrote: () => boolean): Promise<void> {
  harness.server.refuseWhere(
    "POST /connectors/connector-1/agreements",
    wrote,
    503,
    "unavailable",
  );
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
}

async function cutOffAt(changedAt?: string): Promise<Vendor> {
  const held = vendor([entry({ note: "first" })]);
  expect(await harness.twoWay(held)).toBe(0);
  held.entries = [entry({ note: "second" }, changedAt)];
  await cutOff(held, () => row().properties["note"] === "second");
  expect(row().properties["note"]).toBe("second");
  return held;
}

describe("after a run that wrote the service's change and was cut off", () => {
  it.each([
    ["with no time of change", undefined],
    ["from before the write", 1],
  ])(
    "takes the service's next change %s, and sends nothing",
    async (_, after) => {
      const held = vendor([entry({ note: "first" })]);
      await harness.twoWay(held);
      const made = Date.parse(row().updated_at);
      const at = (ms: number) =>
        after === undefined ? undefined : new Date(made + ms).toISOString();
      held.entries = [entry({ note: "second" }, at(1))];
      await cutOff(held, () => row().properties["note"] === "second");
      held.entries = [entry({ note: "third" }, at(2))];
      expect(await harness.twoWay(held)).toBe(0);
      expect(row().properties["note"]).toBe("third");
      expect(sent(held)).toEqual([]);
      expect(conflicts()).toEqual([]);
    },
  );

  it("takes the value from before, where the service went back to it", async () => {
    const held = await cutOffAt();
    held.entries = [entry({ note: "first" })];
    expect(await harness.twoWay(held)).toBe(0);
    expect(row().properties["note"]).toBe("first");
    expect(sent(held)).toEqual([]);
  });

  it("sends a person's later edit of the same field", async () => {
    const held = await cutOffAt();
    harness.server.edit(row().id, { note: "mine" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held)).toEqual([{ note: "mine" }]);
    expect(conflicts()).toEqual([]);
  });

  it("settles a person's later edit of the same field as a conflict", async () => {
    const held = await cutOffAt();
    const edited = harness.server.edit(row().id, { note: "mine" });
    const later = new Date(Date.parse(edited.updated_at) + 1).toISOString();
    held.entries = [entry({ note: "third" }, later)];
    expect(await harness.twoWay(held)).toBe(0);
    expect(row().properties["note"]).toBe("third");
    expect(sent(held)).toEqual([]);
    expect(conflicts()).toEqual([`conflict-lost:${row().id}`]);
  });

  it("sends only the field a person edited", async () => {
    const held = await cutOffAt();
    harness.server.edit(row().id, { title: "Mine" });
    held.entries = [entry({ note: "third" })];
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held)).toEqual([{ title: "Mine" }]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "third" });
    expect(conflicts()).toEqual([]);
  });

  it("sends the edit it had read before it was cut off, and only that", async () => {
    const held = vendor([entry({ note: "first" })]);
    await harness.twoWay(held);
    harness.server.edit(row().id, { title: "Mine" });
    held.entries = [entry({ note: "second" })];
    await cutOff(held, () => row().properties["note"] === "second");
    held.entries = [entry({ note: "third" })];
    held.changes = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held)).toEqual([{ title: "Mine" }]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "third" });
  });

  it("sends the value from before, where a person put it back", async () => {
    const held = await cutOffAt();
    harness.server.edit(row().id, { note: "first" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held)).toEqual([{ note: "first" }]);
  });

  it("takes the service's next change to a status", async () => {
    const statusType: TypeDefinition = {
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
    harness.server.types.set(statusType.id, { ...statusType });
    const held = vendor([entry({ status: "open" })]);
    held.kindType = statusType;
    held.kindFields = [...testFields, "status"];
    await harness.twoWay(held);
    held.entries = [entry({ status: "doing" })];
    await cutOff(held, () => row().properties["status"] === "doing");
    held.entries = [entry({ status: "done" })];
    expect(await harness.twoWay(held)).toBe(0);
    expect(row().properties["status"]).toBe("done");
    expect(sent(held)).toEqual([]);
    expect(conflicts()).toEqual([]);
  });

  it.each(["preserve", "hold"] as const)(
    "takes the service's next change to a row it made, where the kind is to %s what Marfa holds",
    async (firstAgreement) => {
      const held = vendor();
      held.policy = () => ({ firstAgreement });
      await harness.twoWay(held);
      held.entries = [entry({ note: "first" })];
      await cutOff(held, () => harness.server.rows.length === 1);
      held.entries = [entry({ note: "second" })];
      expect(await harness.twoWay(held)).toBe(0);
      expect(row().properties["note"]).toBe("second");
      expect(sent(held)).toEqual([]);
    },
  );

  it("takes the service's next change to a field that is only observed", async () => {
    const held = vendor([entry({ note: "first" })]);
    held.policy = () => ({ fields: { note: "observe" } });
    await harness.twoWay(held);
    held.entries = [entry({ note: "second" })];
    await cutOff(held, () => row().properties["note"] === "second");
    held.entries = [entry({ note: "third" })];
    expect(await harness.twoWay(held)).toBe(0);
    expect(row().properties["note"]).toBe("third");
  });

  it.each([
    ["knows a key the host replaced since", ["key-old"], []],
    [
      "keeps the value as an edit where it does not know the key",
      [],
      [{ note: "second" }],
    ],
  ])("%s", async (_, ownKeys, sends) => {
    const held = await cutOffAt();
    harness.server.setWriter(row().id, "key-old");
    harness.kept()["ownKeys"] = ownKeys;
    held.entries = [entry({ note: "third" })];
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held)).toEqual(sends);
  });

  it("keeps the edit where the item's history has a gap", async () => {
    const held = await cutOffAt();
    harness.server.edit(row().id, { note: "mine" });
    harness.server.edit(row().id, { title: "Mine" });
    harness.server.snapshots.set(row().id, []);
    expect(await harness.twoWay(held)).toBe(0);
    expect(sent(held)).toEqual([{ note: "mine", title: "Mine" }]);
  });

  it("asks nothing for each row, however many it wrote", async () => {
    const keys = Array.from({ length: 150 }, (_, at) => String(at + 1));
    const all = (note: string) =>
      keys.map((key) => entry({ note }, undefined, key));
    const held = vendor(all("first"));
    await harness.twoWay(held);
    held.entries = all("second");
    await cutOff(held, () => row("a:150").properties["note"] === "second");
    held.entries = all("third");
    const before = harness.server.requests.length;
    expect(await harness.twoWay(held)).toBe(0);
    const asked = harness.server.requests
      .slice(before)
      .filter(
        ({ method, path }) =>
          path.includes("/versions") ||
          (method === "GET" && path.startsWith("/items/")) ||
          path.startsWith("/items/bulk-get"),
      );
    expect(asked.map(({ path }) => path)).toEqual([
      "/items/bulk-get",
      "/items/bulk-get",
    ]);
    expect(sent(held)).toEqual([]);
    expect(row("a:77").properties["note"]).toBe("third");
  });
});
