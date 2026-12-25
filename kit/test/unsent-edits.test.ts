import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

const own = linkedType.id;
const plan = "common.plan";
const later = "2027-01-01T00:00:00.000Z";

const typed = (id: string, words: [string, string][]): TypeDefinition => ({
  ...linkedType,
  id,
  fields: {
    ...linkedType.fields,
    status: {
      type: "status",
      status_values: words.map(([value, group]) => ({ value, group })),
    } as never,
  },
});
const kindType = typed(own, [
  ["open", "not_started"],
  ["waiting", "not_started"],
  ["done", "completed"],
]);

let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(own, { ...kindType });
  harness.server.installType({
    ...typed(plan, [
      ["open", "not_started"],
      ["planned", "not_started"],
      ["finished", "completed"],
      ["dropped", "canceled"],
    ]),
    link_field: undefined,
  });
  held = {
    ...vendor([entry()]),
    kindType,
    kindFields: [...testFields, "status"],
  };
});
afterEach(() => harness.close());

const entry = (
  properties: Record<string, unknown> = {},
  id = "a:1",
): Entry => ({
  source_id: id,
  properties: {
    title: "One",
    note: "first",
    vendor_id: id,
    status: "open",
    ...properties,
  },
  changed_at: later,
});
const row = () => harness.server.row("a:1");
const problems = () => harness.problems();
const left = () => problems()[`edit-left:${row().id}`];

function map(to: Record<string, unknown>): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = { enabled: true, ...to };
  harness.server.saveMapping();
}

// Reads only what is handed over, and answers what each change carried.
async function run(entries: Entry[] = []): Promise<unknown[]> {
  held.entries = entries;
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(({ changed, item }) =>
    Object.fromEntries(
      [...changed].map((field) => [field, item.properties[field]]),
    ),
  );
}

// An edit made while the kind was off.
async function whileOff(properties: Record<string, unknown>): Promise<void> {
  await run([entry()]);
  map({ enabled: false });
  await run();
  harness.server.edit(row().id, properties);
  map({ enabled: true });
  expect(await run()).toEqual([]);
}

describe("a status that the type its kind is mapped onto has no word for", () => {
  it("is named until the kind is on a type that has it, and is sent then", async () => {
    await run([entry()]);
    map({ target_type: plan });
    await run();
    harness.server.edit(row().id, { status: "waiting" });
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run([entry()])).toEqual([]);
      expect(left()).toContain(
        `to status on ${row().id} is not sent while the kind's mapping has no exact pair for the word waiting`,
      );
    }
    map({ target_type: own });
    expect(await run([entry()])).toEqual([{ status: "waiting" }]);
    expect(problems()).toEqual({});
    expect(await run([entry({ status: "waiting" })])).toEqual([]);
    expect(row().properties["status"]).toBe("waiting");
  });

  it("gives way to a later change of the vendor's as its type has it again, which is said", async () => {
    await run([entry()]);
    map({ target_type: plan });
    await run();
    harness.server.edit(row().id, { status: "waiting" });
    await run();
    map({ target_type: own });
    expect(await run([entry({ status: "done" })])).toEqual([]);
    expect(row().properties["status"]).toBe("done");
    expect(Object.keys(problems())).toEqual([`conflict-lost:${row().id}`]);
  });

  it("is named once the kind is off and on, though the run that found it was cut off", async () => {
    await run([entry()]);
    map({ target_type: plan });
    await run();
    harness.server.edit(row().id, { status: "waiting", note: "mine" });
    held.entries = [entry()];
    held.answer = () => {
      harness.server.beforeAnswer = ({ method, path }) => {
        if (!path.endsWith("/hold"))
          harness.server.refuseWhere(
            `${method} ${path}`,
            () => true,
            503,
            "unavailable",
          );
      };
      return undefined;
    };
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.beforeAnswer = undefined;
    harness.server.stopRefusing();
    held.answer = undefined;
    for (const enabled of [false, true]) {
      map({ target_type: plan, enabled });
      await run([entry({ note: "mine" })]);
    }
    expect(left()).toContain("to status on");
    expect(left()).not.toContain("note");
  });
});

describe.each([
  ["finished", "has a word for in its group"],
  ["dropped", "has no word for"],
])("the status %s, which the kind %s", (word) => {
  beforeEach(async () => {
    map({ target_type: plan });
    await run([entry()]);
    harness.server.edit(row().id, { status: word });
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run()).toEqual([]);
      expect(left()).toContain(`no exact pair for the word ${word}`);
    }
  });

  it("is named until a person undoes it", async () => {
    harness.server.edit(row().id, { status: "open" });
    expect(await run()).toEqual([]);
    expect(problems()).toEqual({});
  });

  it("is said to be replaced by a vendor's change of unknown time", async () => {
    harness.server.edit(row().id, { status: "planned" });
    await run();
    harness.server.edit(row().id, { status: word });
    const { source_id, properties } = entry({ status: "waiting" });
    await run([{ source_id, properties }]);
    expect(row().properties["status"]).toBe("open");
    expect(Object.keys(problems())).toContain(`conflict-lost:${row().id}`);
    expect(problems()).not.toHaveProperty(`conflict-kept:${row().id}`);
  });

  it("is said to be replaced by the vendor's later change", async () => {
    harness.server.edit(row().id, { title: "Two" });
    expect(await run()).toEqual([{ title: "Two" }]);
    expect(await run([entry({ title: "Two", status: "waiting" })])).toEqual([]);
    expect(row().properties["status"]).toBe("open");
    expect(problems()[`conflict-lost:${row().id}`]).toContain(
      `change to status on ${row().id}`,
    );
    expect(left()).toBeUndefined();
    await run();
    expect(problems()).toEqual({});
  });
});

it("says nothing of a status that the vendor's word already reads as", async () => {
  map({ target_type: plan });
  await run([entry()]);
  harness.server.edit(row().id, { status: "planned" });
  expect(await run()).toEqual([]);
  expect(problems()).toEqual({});
  harness.server.edit(row().id, { status: "finished" });
  await run();
  await run([entry({ status: "done" })]);
  expect(row().properties["status"]).toBe("finished");
  expect(left()).toBeUndefined();
});

describe("an edit made while its kind was off", () => {
  beforeEach(() => whileOff({ title: "Mine", note: "mine" }));

  it("is named for as long as it is not sent", async () => {
    for (const entries of [[], [entry()]]) {
      expect(await run(entries)).toEqual([]);
      expect(left()).toBe(
        `the change made in Marfa to title, note on ${row().id} is from before the kind was last turned on or mapped, so it is not sent unless it is changed again`,
      );
    }
    harness.server.edit(row().id, { title: "Mine again" });
    expect(await run()).toEqual([{ title: "Mine again" }]);
    expect(left()).toContain(`to note on ${row().id}`);
    expect(await run([entry({ title: "Mine again", note: "mine" })])).toEqual(
      [],
    );
    expect(problems()).toEqual({});
  });

  it("is named again where another edit of the field was undone before it was sent", async () => {
    held.unreachable = new Set([row().id]);
    harness.server.edit(row().id, { note: "later" });
    await run();
    expect(left()).toContain(`to title on ${row().id}`);
    held.unreachable = undefined;
    harness.server.edit(row().id, { note: "mine" });
    expect(await run()).toEqual([]);
    expect(left()).toContain(`to title, note on ${row().id}`);
  });

  it("is said to be replaced by the vendor's later change", async () => {
    await run([entry({ note: "second" })]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "second" });
    expect(problems()).toEqual({
      [`conflict-lost:${row().id}`]: expect.stringContaining(
        `change to note on ${row().id}`,
      ) as string,
      [`edit-left:${row().id}`]: expect.stringContaining(
        `to title on ${row().id}`,
      ) as string,
    });
  });

  it("is said to be replaced though the run that did it was cut off", async () => {
    harness.server.refuseWhere(
      "POST /connectors/connector-1/agreements",
      () => row().properties["note"] === "second",
      503,
      "unavailable",
    );
    held.entries = [entry({ note: "second" })];
    expect(await harness.twoWay(held)).not.toBe(0);
    harness.server.stopRefusing();
    expect(row().properties["note"]).toBe("second");
    await run();
    expect(problems()[`conflict-lost:${row().id}`]).toContain("note");
  });

  it("outlives the vendor's answer to another change", async () => {
    held.answer = () => entry({ link: "https://a.example/", note: "second" });
    harness.server.edit(row().id, { link: "https://a.example/" });
    expect(await run()).toEqual([{ link: "https://a.example/" }]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "mine" });
    await run([entry({ link: "https://a.example/", note: "second" })]);
    expect(row().properties).toMatchObject({ title: "Mine", note: "second" });
    expect(problems()[`conflict-lost:${row().id}`]).toContain("to note on");
  });

  it("is not named while its item is in the bin, and is once restored", async () => {
    harness.server.trash(row().id);
    await run();
    await run();
    expect(problems()).toEqual({});
    harness.server.restore(row().id);
    await run();
    await run();
    expect(left()).toContain(`to title, note on ${row().id}`);
  });
});

it("is not named while a journaled write that got no answer is to send it again", async () => {
  await run([entry()]);
  held.journaled = true;
  held.unreachable = new Set([row().id]);
  harness.server.edit(row().id, { note: "mine", link: "https://a.example/1" });
  await run();
  map({ enabled: false });
  await run();
  harness.server.edit(row().id, { note: "later" });
  map({ enabled: true });
  await run();
  expect(left()).toContain(`to note on ${row().id} is`);
  held.unreachable = undefined;
  expect(await run()).toEqual([{ note: "mine", link: "https://a.example/1" }]);
  expect(left()).toContain(`to note on ${row().id} is`);
});

it("sends a status set again once another that could not be sent replaced it", async () => {
  const other = "common.errand";
  harness.server.installType({
    ...typed(other, [
      ["open", "not_started"],
      ["done", "completed"],
    ]),
    link_field: undefined,
  });
  await whileOff({ status: "done" });
  await run([entry()]);
  map({ target_type: other });
  await run([entry()]);
  harness.server.edit(row().id, { status: "waiting" });
  expect(await run([entry()])).toEqual([]);
  expect(left()).toContain("no exact pair for the word waiting");
  harness.server.edit(row().id, { status: "done" });
  expect(await run([entry()])).toEqual([{ status: "done" }]);
  expect(problems()).toEqual({});
});

it("keeps a conflicted copy of an edit made while its kind was off, where the kind asks for one", async () => {
  held.conflictedCopy = "keep" as never;
  await whileOff({ note: "mine" });
  await run([entry({ note: "second" })]);
  expect(row().properties["note"]).toBe("second");
  const [copy] = harness.server.rows.filter(({ id }) => id !== row().id);
  expect(copy?.properties["note"]).toBe("mine");
  expect(problems()[`conflict-lost:${row().id}`]).toContain(copy?.id);
});

it("names five edits and counts the rest", async () => {
  const ids = Array.from({ length: 7 }, (_, at) => `b:${String(at)}`);
  await run(ids.map((id) => entry({}, id)));
  map({ enabled: false });
  await run();
  for (const id of ids)
    harness.server.edit(harness.server.row(id).id, { title: "Mine" });
  map({ enabled: true });
  await run();
  await run();
  expect(problems()).toEqual({
    "edits-left": expect.stringMatching(
      /^7 rows .* title on \S+, (title on \S+,? ){3}title on \S+ and 2 more;/,
    ) as string,
  });
});
