import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mark, type Agreement } from "../src/agreement.js";
import type { Entry, Item, TypeDefinition } from "../src/define.js";
import type { Spec } from "../src/rows.js";
import { statusAgain } from "../src/unsent.js";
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
const chore = typed("common.chore", [
  ["open", "not_started"],
  ["waiting", "not_started"],
  ["done", "completed"],
]);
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
  harness.server.installType({ ...chore, link_field: undefined });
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
const told = (word: string, id: string) =>
  new RegExp(`the status ${word}, since .*: 1 row holds one.* Held by ${id}$`);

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
      expect(untold()).toMatch(told("waiting", row().id));
    }
    map({ target_type: own });
    expect(await run([entry()])).toEqual([{ status: "waiting" }]);
    expect(problems()).toEqual({});
    expect(await run([entry({ status: "waiting" })])).toEqual([]);
    expect(row().properties["status"]).toBe("waiting");
  });

  it("is sent once the kind is on another type that has it", async () => {
    await run();
    map({ target_type: chore.id });
    expect(await run()).toEqual([{ status: "waiting" }]);
    expect(problems()).toEqual({});
  });

  it.each([
    ["reads back as", { readBack: { waiting: "open" } }],
    ["holds more coarsely as", { finer: () => ["status"] }],
  ])(
    "is sent once, with no conflict later, where the vendor %s the word it holds",
    async (_, holds) => {
      Object.assign(held, holds, { conflictedCopy: "keep" });
      held.answer = () => entry();
      await run();
      map({ target_type: own });
      expect(await run()).toEqual([{ status: "waiting" }]);
      for (const entries of [[], [entry()]])
        expect(await run(entries)).toEqual([]);
      await run([entry({ status: "done" })]);
      expect(row().properties["status"]).toBe("done");
      expect(harness.server.rows).toHaveLength(1);
      expect(problems()).toEqual({});
    },
  );

  it("waits for the restore of an item in the bin", async () => {
    await run();
    harness.server.trash(row().id);
    await run();
    map({ target_type: own });
    expect(await run()).toEqual([]);
    harness.server.restore(row().id);
    const sent = [...(await run()), ...(await run())];
    expect(sent).toContainEqual({ status: "waiting" });
    expect(problems()).toEqual({});
  });

  it.each(["before", "after"])(
    "isn't sent where it was set %s the kind was turned off, but named",
    async (when) => {
      if (when === "before") await run();
      map({ target_type: plan, enabled: false });
      await run();
      harness.server.edit(row().id, { status: "waiting" });
      map({ target_type: plan });
      await run();
      expect(untold()).toContain("the status waiting, since");
      map({ target_type: own });
      for (let runs = 0; runs < 2; runs += 1) {
        expect(await run([entry()])).toEqual([]);
        expect(problems()).toEqual({
          [`edit-left:${row().id}`]: expect.stringContaining(
            `to status on ${row().id} is from before`,
          ) as string,
        });
      }
    },
  );

  it("doesn't age the status that a person set since", async () => {
    await run();
    map({ target_type: own });
    const theirs = new Date(harness.server.time + 1).toISOString();
    harness.server.edit(row().id, { status: "done" });
    const { source_id, properties } = entry({ status: "waiting" });
    await run([{ source_id, properties, changed_at: theirs }]);
    expect(row().properties["status"]).toBe("done");
  });

  it("costs a run with nothing new no write", async () => {
    await run([entry()]);
    const writes = () =>
      harness.server.requestsTo("POST", "/connectors/connector-1/agreements")
        .length;
    const before = writes();
    await run();
    expect(untold()).toBeDefined();
    expect(writes()).toBe(before);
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
    expect(untold()).toContain("the status waiting, since");
    expect(left()).toBeUndefined();
  });
});

it.each([own, chore.id])(
  "tells of the status an item was made with, and sends it once the kind is on %s, which has it",
  async (to) => {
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
        "mapping-status-back:entry": expect.stringMatching(
          told("waiting", id),
        ) as string,
      });
    }
    map({ target_type: to });
    expect(await run()).toEqual([{ status: "waiting" }]);
    expect(problems()).toEqual({});
  },
);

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
  const isTold = async (): Promise<void> => {
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run()).toEqual([]);
      expect(Object.keys(problems())).toEqual(["mapping-status-back:entry"]);
      expect(untold()).toMatch(told(word, row().id));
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
    await isTold();
    harness.server.edit(row().id, { status: "open" });
    expect(await run()).toEqual([]);
    expect(problems()).toEqual({});
  });

  it("is said to give way once the item is restored, not while it's in the bin", async () => {
    const waiting = entry({ status: "waiting" });
    held.last = () => waiting;
    const { id } = row();
    harness.server.trash(id);
    await run([]);
    expect(harness.lines.join("\n")).not.toContain(`status on ${id} replaces`);
    harness.server.restore(id);
    await run([waiting]);
    expect(row().properties["status"]).toBe("open");
    expect(harness.lines.join("\n")).toContain(
      `the vendor's change to status on ${id} replaces ${word}, which`,
    );
  });

  it("gives way to the vendor's later change with no conflict", async () => {
    await isTold();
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
    await isTold();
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
    "mapping-status-back:entry": `the vendor is not told of the status dropped or finished, since the mapping has no exact pair for it: 10 rows hold one. To have a status sent, use the words of ${own} in ${plan}, in the same groups: open, waiting, and done. Held by ${rows.slice(0, 3).join(", ")} and 7 more`,
  });
  await run(all({ status: "done" }));
  expect(problems()).toEqual({});
  expect(harness.server.rows).toHaveLength(10);
  for (const { properties } of harness.server.rows)
    expect(properties["status"]).toBe("finished");
});

it("tells of a status that the vendor could hold more coarsely, and logs it once", async () => {
  held.finer = () => ["status"];
  map({ target_type: plan });
  await run([entry()]);
  map({ target_type: plan, enabled: false });
  await run();
  harness.server.edit(row().id, { status: "finished" });
  map({ target_type: plan });
  for (let runs = 0; runs < 3; runs += 1) {
    await run([entry()]);
    expect(untold()).toContain("the status finished, since");
  }
  expect(
    harness.lines.filter((line) =>
      line.includes("info the vendor is not told"),
    ),
  ).toHaveLength(1);
});

it("tells of a status that a person cleared, until the vendor's next replaces it", async () => {
  map({ target_type: plan });
  await run([entry()]);
  harness.server.edit(row().id, { status: null });
  expect(await run()).toEqual([]);
  expect(untold()).toMatch(told("none", row().id));
  await run([entry({ status: "done" })]);
  expect(row().properties["status"]).toBe("finished");
  expect(problems()).toEqual({});
});

it.each([true, false])(
  "tells of a status where the vendor holds none (set while the kind was on: %s)",
  async (on) => {
    const none = (): Entry => {
      const one = entry();
      Reflect.deleteProperty(one.properties, "status");
      return one;
    };
    map({ target_type: plan });
    await run([none()]);
    if (!on) map({ target_type: plan, enabled: false });
    if (!on) await run();
    harness.server.edit(row().id, { status: "dropped" });
    if (!on) map({ target_type: plan });
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run([none()])).toEqual([]);
      expect(untold()).toMatch(told("dropped", row().id));
    }
  },
);

it("sends nothing for a status set back to what the vendor's reads as, after two that could not be sent", async () => {
  map({ target_type: plan });
  await run([entry({ status: "waiting" })]);
  expect(row().properties["status"]).toBe("open");
  map({ target_type: plan, enabled: false });
  await run();
  harness.server.edit(row().id, { status: "finished" });
  map({ target_type: plan });
  await run();
  for (const status of ["dropped", "open"]) {
    harness.server.edit(row().id, { status });
    expect(await run()).toEqual([]);
  }
  expect(problems()).toEqual({});
});

it("tells of no status of an item that the vendor doesn't have", async () => {
  held.carries = [];
  map({ target_type: plan });
  await run([entry()]);
  harness.server.insert(
    undefined,
    { title: "By hand", note: "mine", status: "waiting" },
    own,
    "person",
  );
  held.carries = undefined;
  for (let runs = 0; runs < 2; runs += 1) {
    expect(await run([entry()])).toEqual([]);
    expect(Object.keys(problems())).toEqual(
      runs === 0 ? [`from-before:${own}`] : [],
    );
  }
});

it("sends nothing for the undo of a status set while its kind was off, where the vendor's reads as it", async () => {
  map({ target_type: plan });
  await run([entry({ status: "waiting" })]);
  map({ target_type: plan, enabled: false });
  await run();
  harness.server.edit(row().id, { status: "finished" });
  map({ target_type: plan });
  await run();
  harness.server.edit(row().id, { status: "open" });
  expect(await run()).toEqual([]);
  expect(problems()).toEqual({});
});

it("puts back the finer status the two sides agreed where the vendor declines another", async () => {
  held.finer = (item) => (item["status"] === "waiting" ? ["status"] : []);
  map({ target_type: chore.id });
  await run([entry()]);
  harness.server.edit(row().id, { status: "waiting" });
  expect(await run([entry()])).toEqual([{ status: "waiting" }]);
  await run([entry()]);
  held.unreachable = new Set([row().id]);
  harness.server.edit(row().id, { status: "done" });
  await run();
  held.unreachable = undefined;
  held.declined = new Set([row().id]);
  await run();
  expect(row().properties["status"]).toBe("waiting");
});

it("tells of no conflicted copy's status", async () => {
  held.conflictedCopy = { create: false };
  map({ target_type: plan });
  await run([entry()]);
  map({ target_type: plan, enabled: false });
  await run();
  harness.server.edit(row().id, { note: "mine", status: "dropped" });
  map({ target_type: plan });
  await run([entry({ note: "second", status: "done" })]);
  for (let runs = 0; runs < 2; runs += 1) {
    const copy = harness.server.rows.find(({ id }) => id !== row().id);
    expect(copy?.properties["status"]).toBe("dropped");
    expect(untold()).toBeUndefined();
    await run();
  }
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
    for (const note of ["mine", "third"]) {
      expect(await run([entry({ title: "Mine again", note })])).toEqual([]);
      expect(problems()).toEqual({});
    }
    expect(harness.agreement(row().id)).not.toHaveProperty("unsent");
  });

  it("is not named for another that the vendor refused since", async () => {
    harness.server.edit(row().id, { note: "later" });
    held.refused = new Map([[row().id, "too long"]]);
    for (let runs = 0; runs < 2; runs += 1) {
      await run();
      expect(left()).toContain(`to title on ${row().id} is`);
    }
  });

  it("is not named where nothing says what the two sides had agreed", async () => {
    map({ enabled: false });
    await run();
    harness.server.agreements.clear();
    map({ enabled: true });
    for (let runs = 0; runs < 2; runs += 1) await run();
    expect(left()).toBeUndefined();
  });

  it("is not named once the kind is no longer carried back", async () => {
    held.carries = [];
    await run([entry()]);
    expect(problems()).toEqual({});
  });

  it("is a person's to a mapping that moves the kind onto a type without its field", async () => {
    harness.server.installType({
      id: "my.title",
      fields: { title: { type: "string" } },
    });
    map({ target_type: "my.title" });
    const { mapping } = harness.server;
    mapping.rewrites = [
      {
        number: mapping.version,
        version: mapping.version,
        kinds: ["entry"],
        requested_at: later,
      },
    ];
    await run();
    expect(row().properties["title"]).toBe("Mine");
    expect(problems()[`rewrite-left:${own}:note`]).toContain(row().id);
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

  it("outlives the vendor's answer to another change where it is a status", async () => {
    await whileOff({ status: "waiting" });
    held.answer = () => entry({ title: "Two", status: "done" });
    harness.server.edit(row().id, { title: "Two" });
    expect(await run()).toEqual([{ title: "Two" }]);
    expect(row().properties["status"]).toBe("waiting");
    await run([entry({ title: "Two", status: "done" })]);
    expect(row().properties["status"]).toBe("done");
    expect(problems()[`conflict-lost:${row().id}`]).toContain("to status on");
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
  expect(untold()).toContain("the status waiting, since");
  harness.server.edit(row().id, { status: "done" });
  expect(await run([entry()])).toEqual([{ status: "done" }]);
  expect(problems()).toEqual({});
});

it.each(["with", "with no"])(
  "sends a status that waited as its item went to the bin with the restore, %s other never sent before it",
  async (other) => {
    map({ target_type: chore.id });
    await run([entry()]);
    if (other === "with") {
      map({ target_type: chore.id, enabled: false });
      await run();
      harness.server.edit(row().id, { status: "waiting" });
      map({ target_type: chore.id });
      await run();
    }
    harness.server.edit(row().id, { status: "done" });
    held.unreachable = new Set([row().id]);
    await run();
    held.unreachable = undefined;
    harness.server.trash(row().id);
    await run();
    harness.server.restore(row().id);
    expect([...(await run()), ...(await run())]).toContainEqual({
      status: "done",
    });
    expect(problems()).toEqual({});
  },
);

it("sends a status set before a trash with the restore, where the vendor had changed it as it took the trash", async () => {
  map({ target_type: chore.id });
  await run([entry()]);
  const theirs = entry({ status: "waiting" });
  Reflect.deleteProperty(theirs, "changed_at");
  held.answer = ({ kind }) => (kind === "trashed" ? theirs : undefined);
  harness.server.edit(row().id, { status: "done" });
  harness.server.trash(row().id);
  await run();
  harness.server.restore(row().id);
  held.now = () => theirs;
  expect([...(await run()), ...(await run())]).toEqual([{ status: "done" }]);
  expect(row().properties["status"]).toBe("done");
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

it("says nothing of an edit that a person changed as the run went on", async () => {
  await whileOff({ note: "mine" });
  held.answer = ({ item }) =>
    entry({ link: item.properties["link"], title: "Theirs" });
  held.duringChange = () => {
    harness.server.edit(row().id, { note: "later" });
  };
  harness.server.edit(row().id, { link: "https://a.example/" });
  await run();
  held.duringChange = held.answer = undefined;
  expect(row().properties).toMatchObject({ title: "Theirs", note: "later" });
  expect(problems()).toEqual({});
  expect(await run()).toEqual([{ note: "later" }]);
});

it("sends no status in place of the one that a person has set since", () => {
  const agreement: Agreement = {
    vendor: { status: mark("open") },
    marfa: { status: mark("waiting") },
    state: "active",
    paired: { vendor: "open", row: "waiting", type: own, base: "open" },
    unsent: { status: { mark: mark("waiting"), at: later } },
  };
  const again = (status: string) =>
    statusAgain(
      {
        type: own,
        fields: ["status"],
        statusField: "status",
        twoWay: true,
        readOnly: new Set<string>(),
      } as unknown as Spec,
      { state: "active", properties: { status } } as unknown as Item,
      agreement,
    );
  expect(again("waiting").waiting).toEqual({ status: later });
  expect(again("done")).toBe(agreement);
});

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
