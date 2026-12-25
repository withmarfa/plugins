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
const untold = () => problems()["mapping-status-back:entry"];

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
  beforeEach(async () => {
    await run([entry()]);
    map({ target_type: plan });
    await run();
    harness.server.edit(row().id, { status: "waiting" });
  });

  it("is told for its kind until the kind is on a type that has it, and is sent then", async () => {
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run([entry()])).toEqual([]);
      expect(Object.keys(problems())).toEqual(["mapping-status-back:entry"]);
      expect(untold()).toContain(`the status waiting on ${row().id}, since`);
    }
    map({ target_type: own });
    expect(await run([entry()])).toEqual([{ status: "waiting" }]);
    expect(problems()).toEqual({});
    expect(await run([entry({ status: "waiting" })])).toEqual([]);
    expect(row().properties["status"]).toBe("waiting");
  });

  it("gives way to a later change of the vendor's as its type has it again, which is said", async () => {
    await run();
    map({ target_type: own });
    expect(await run([entry({ status: "done" })])).toEqual([]);
    expect(row().properties["status"]).toBe("done");
    expect(problems()).toEqual({
      [`conflict-lost:${row().id}`]: `the vendor's change to status on ${row().id} replaced the change made in Marfa, which is not known to have been sent`,
    });
  });

  it("is told once the kind is off and on, though the run that found it was cut off", async () => {
    harness.server.edit(row().id, { note: "mine" });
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
    expect(untold()).toContain("the status waiting on");
    expect(left()).toBeUndefined();
  });
});

it("tells of the status an item was made with, and sends it once the kind is on a type that has it", async () => {
  map({ target_type: plan });
  await run();
  const { id } = harness.server.insert(
    undefined,
    { title: "One", status: "waiting" },
    own,
    "person",
  );
  held.vendorIdFor = () => "a:1";
  held.answer = () => entry();
  await run();
  held.answer = held.vendorIdFor = undefined;
  expect(held.changes.map(({ kind }) => kind)).toEqual(["created"]);
  for (let runs = 0; runs < 2; runs += 1) {
    expect(await run([entry()])).toEqual([]);
    expect(problems()).toEqual({
      "mapping-status-back:entry": expect.stringContaining(
        `the status waiting on ${id}, since`,
      ) as string,
    });
  }
  map({ target_type: own });
  expect(await run()).toEqual([{ status: "waiting" }]);
  expect(problems()).toEqual({});
});

describe.each([
  ["finished", "has a word for in its group"],
  ["dropped", "has no word for"],
])("the status %s, which the kind %s", (word) => {
  beforeEach(async () => {
    held.conflictedCopy = "keep" as never;
    map({ target_type: plan });
    await run([entry()]);
    harness.server.edit(row().id, { status: word });
  });
  const told = async (): Promise<void> => {
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run()).toEqual([]);
      expect(Object.keys(problems())).toEqual(["mapping-status-back:entry"]);
      expect(untold()).toContain(`the status ${word} on ${row().id}, since`);
    }
  };
  const gaveWay = (): void => {
    expect(row().properties["status"]).toBe("open");
    expect(harness.server.rows).toHaveLength(1);
    expect(problems()).toEqual({});
    expect(harness.lines.join("\n")).toContain(
      `the vendor's change to status on ${row().id} replaces ${word}, which`,
    );
  };

  it("is told until a person undoes it", async () => {
    await told();
    harness.server.edit(row().id, { status: "open" });
    expect(await run()).toEqual([]);
    expect(problems()).toEqual({});
  });

  it("gives way to the vendor's later change with no conflict", async () => {
    await told();
    expect(await run([entry({ status: "waiting" })])).toEqual([]);
    gaveWay();
  });

  it.each(["2027-02-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z", undefined])(
    "gives way to a change of the vendor's from %s, before a run has seen it",
    async (changed_at) => {
      const { source_id, properties } = entry({ status: "waiting" }, "b:1");
      await run([
        { ...entry({}, source_id), changed_at: "2000-01-01T00:00:00.000Z" },
      ]);
      const { id } = harness.server.row(source_id);
      harness.server.edit(id, { status: word });
      await run([
        {
          source_id,
          properties,
          ...(changed_at !== undefined && { changed_at }),
        },
      ]);
      expect(harness.server.row(source_id).properties["status"]).toBe("open");
      expect(Object.keys(problems())).toEqual(["mapping-status-back:entry"]);
      expect(untold()).not.toContain(id);
      expect(harness.server.rows).toHaveLength(2);
    },
  );

  it("is told and gives way as well where it is from before the kind was on", async () => {
    harness.server.edit(row().id, { status: "open" });
    await run();
    map({ target_type: plan, enabled: false });
    await run();
    harness.server.edit(row().id, { status: word });
    map({ target_type: plan });
    await run();
    await told();
    await run([entry({ status: "waiting" })]);
    gaveWay();
  });
});

it("tells of the statuses the vendor has no word for in one condition, whatever their number", async () => {
  held.conflictedCopy = "keep" as never;
  map({ target_type: plan });
  const ids = Array.from({ length: 10 }, (_, at) => `b:${String(at)}`);
  const all = (properties = {}) => ids.map((id) => entry(properties, id));
  await run(all());
  const rows = ids.map((id) => harness.server.row(id).id);
  for (const [at, id] of rows.entries())
    harness.server.edit(id, { status: at < 6 ? "dropped" : "finished" });
  await run(all());
  const logged = harness.lines.join("\n");
  for (const id of rows)
    expect(logged).toMatch(new RegExp(`status .* on ${id}`));
  await run(all());
  expect(problems()).toEqual({
    "mapping-status-back:entry": `the vendor is not told of the status dropped or finished on 10 rows (${rows.slice(0, 3).join(", ")} and 7 more), since the mapping has no exact pair for it; to have a status sent, use the words of ${own} in ${plan}, in the same groups: open, waiting, and done`,
  });
  await run(all({ status: "done" }));
  expect(problems()).toEqual({});
  expect(harness.server.rows).toHaveLength(10);
  for (const { properties } of harness.server.rows)
    expect(properties["status"]).toBe("finished");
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
  expect(problems()).toEqual({});
});

describe("an edit made while its kind was off", () => {
  beforeEach(() => whileOff({ title: "Mine", note: "mine" }));

  it("is named for as long as it is not sent", async () => {
    for (const entries of [[], [entry()]]) {
      expect(await run(entries)).toEqual([]);
      expect(left()).toBe(
        `the change made in Marfa to title, note on ${row().id} is from before the kind was last turned on or mapped, so it is not sent unless it is changed to another value`,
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
  expect(untold()).toContain("the status waiting on");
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

it("sends the undo of a status set while its kind was off, once a restore made the item again with it", async () => {
  const other = "common.errand";
  harness.server.installType({
    ...typed(other, [
      ["open", "not_started"],
      ["done", "completed"],
    ]),
    link_field: undefined,
  });
  map({ target_type: other });
  await run([entry()]);
  map({ target_type: other, enabled: false });
  await run();
  harness.server.edit(row().id, { status: "done" });
  map({ target_type: other });
  await run([entry()]);
  harness.server.trash(row().id);
  await run();
  harness.server.restore(row().id);
  held.gone = new Map([[row().id, "again"]]);
  await run();
  harness.server.edit(row().id, { status: "open" });
  expect(await run()).toEqual([{ status: "open" }]);
});

it.each([
  ["reads back as", { readBack: { waiting: "open" } }],
  ["holds more coarsely as", { finer: () => ["status"] }],
])(
  "says nothing of a status made while its kind was off that the vendor %s the word it holds",
  async (_, holds) => {
    Object.assign(held, holds);
    await whileOff({ status: "waiting" });
    await run();
    expect(problems()).toEqual({});
    await run([entry({ status: "done" })]);
    expect(row().properties["status"]).toBe("done");
    expect(problems()).toEqual({});
  },
);

it("says nothing of an edit that waits to be sent again", async () => {
  await whileOff({ note: "mine" });
  held.unreachable = new Set([row().id]);
  harness.server.edit(row().id, { note: "newer" });
  await run();
  harness.server.edit(row().id, { note: "mine" });
  await run([entry({ note: "newer" })]);
  expect(left()).toBeUndefined();
  held.unreachable = undefined;
  expect(await run()).toEqual([{ note: "mine" }]);
  expect(left()).toBeUndefined();
});
