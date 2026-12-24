import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TypeDefinition } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  labelledType,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

const agreed = { title: "Agreed", note: "Agreed note", vendor_id: "v1" };

const statuses = (
  ...words: [string, "not_started" | "in_progress" | "completed"][]
) => ({
  status: {
    type: "status" as const,
    status_values: words.map(([value, group]) => ({ value, group })),
  },
});
const withStatus: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    ...statuses(
      ["open", "not_started"],
      ["doing", "in_progress"],
      ["waiting", "in_progress"],
      ["done", "completed"],
    ),
  },
};

let harness: Harness;
let held: Vendor;

beforeEach(async () => {
  harness = await Harness.create();
  held = vendor();
  held.now = () => held.entries[0];
});
afterEach(async () => {
  await harness.close();
});

const at = (): string => {
  harness.server.advance(1_000);
  return new Date(harness.server.time).toISOString();
};

function holds(
  properties: Readonly<Record<string, unknown>>,
  changedAt = at(),
): void {
  held.entries = [
    {
      source_id: "a:1",
      properties: { ...agreed, ...properties },
      changed_at: changedAt,
    },
  ];
}

const row = () => harness.server.row("a:1");
const condition = () => harness.problems()[`unreachable:${row().id}`];

const cannotRead = (): void => {
  held.twoWayRead = () => Promise.resolve();
};
const canRead = (): void => {
  delete held.twoWayRead;
};

// What the vendor took, by the fields of each change it was sent.
let took: string[][];
beforeEach(() => {
  took = [];
  held.answer = (change) => {
    took.push([...change.changed]);
    const { properties } = change.item;
    holds({
      ...held.entries[0]?.properties,
      ...Object.fromEntries(
        [...change.changed].map((field) => [field, properties[field]]),
      ),
    });
    return held.entries[0];
  };
});

async function run(): Promise<void> {
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
}

async function first(
  properties: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  holds(properties);
  await run();
}

describe("an edit of a field the vendor has changed", () => {
  it("waits with a condition while no run reads the change, and gives way to it once one does", async () => {
    await first();
    harness.server.edit(row().id, { title: "Mine" });
    holds({ title: "Theirs" });
    cannotRead();
    for (let runs = 0; runs < 2; runs += 1) {
      await run();
      expect(took).toEqual([]);
      expect(condition()).toContain("title");
    }
    canRead();
    await run();
    expect(took).toEqual([]);
    expect(row().properties["title"]).toBe("Theirs");
    expect(condition()).toBeUndefined();
  });

  it("is sent once a run has read the change and kept the later edit", async () => {
    await first();
    holds({ title: "Theirs" });
    harness.server.advance(5_000);
    harness.server.edit(row().id, { title: "Mine" });
    cannotRead();
    await run();
    expect(took).toEqual([]);
    canRead();
    await run();
    expect(took).toEqual([["title"]]);
    expect(condition()).toBeUndefined();
  });

  it("waits where the vendor changed it after the run read the item", async () => {
    await first();
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = () => {
      holds({ title: "Theirs" });
    };
    await run();
    expect(took).toEqual([]);
    held.duringChange = undefined;
    await run();
    expect(took).toEqual([]);
    expect(row().properties["title"]).toBe("Theirs");
  });

  it.each([
    ["an archive", "active", "archived", ["archived", "archived"]],
    // The vendor's change since says that it has the item again.
    ["a restore", "archived", "active", ["restored"]],
  ] as const)(
    "takes %s with it until the change is read",
    async (_, before, after, kinds) => {
      await first();
      if (before !== row().state) harness.server.transition(row().id, before);
      await run();
      held.changes.length = 0;
      took.length = 0;
      harness.server.edit(row().id, { title: "Mine" });
      harness.server.transition(row().id, after);
      holds({ title: "Theirs" });
      cannotRead();
      await run();
      expect(took).toEqual([]);
      canRead();
      await run();
      expect(held.changes.map(({ kind }) => kind)).toEqual(kinds);
      expect(row()).toMatchObject({
        state: after,
        properties: { title: "Theirs" },
      });
    },
  );
});

describe("an edit goes", () => {
  it.each<
    [string, Record<string, unknown>, Record<string, unknown>, string[]?]
  >([
    ["another field", { title: "Mine" }, { note: "Theirs" }],
    [
      "a field the write does not send",
      { title: "Mine", note: "Mine" },
      { note: "Theirs" },
      ["title"],
    ],
    ["the field to the same value", { title: "Both" }, { title: "Both" }],
  ])("where the vendor changed %s", async (_, edit, theirs, sends) => {
    await first();
    harness.server.edit(row().id, edit);
    holds(theirs);
    if (sends !== undefined) held.sends = sends;
    cannotRead();
    await run();
    expect(took).toEqual([Object.keys(edit)]);
    expect(condition()).toBeUndefined();
  });

  it("where the vendor holds what an earlier try sent, though it never answered", async () => {
    await first();
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = ({ item }) => {
      holds({ title: "Mine" });
      held.duringChange = undefined;
      throw new Unreachable(`${item.id} got no answer`);
    };
    cannotRead();
    await run();
    await run();
    expect(took).toEqual([["title"]]);
  });

  it("where the vendor's item is older than what was agreed", async () => {
    await first();
    const stale = held.entries;
    holds({ title: "Newer" });
    await run();
    harness.server.edit(row().id, { title: "Mine" });
    held.now = () => stale[0];
    await run();
    expect(took).toEqual([["title"]]);
  });

  it("where the vendor keeps a sent value in a form of its own", async () => {
    await first();
    held.answer = (change) => {
      took.push([...change.changed]);
      holds({ title: String(change.item.properties["title"]).trim() });
      return held.entries[0];
    };
    cannotRead();
    for (const title of ["Mine ", "Mine again "]) {
      harness.server.edit(row().id, { title });
      await run();
    }
    expect(took).toEqual([["title"], ["title"]]);
  });

  it("where the kind merges the field", async () => {
    held.kindType = labelledType;
    held.kindFields = [...testFields, "labels"];
    held.direction = "both";
    held.agreedBase = true;
    held.merges = ["labels"];
    harness.server.types.set(labelledType.id, labelledType);
    await first({ labels: ["a"] });
    harness.server.edit(row().id, { labels: ["a", "mine"] });
    holds({ labels: ["a", "theirs"] });
    cannotRead();
    await run();
    expect(took).toEqual([["labels"]]);
  });

  it("where the vendor holds the row's word as a coarser one", async () => {
    harness.server.types.set(withStatus.id, withStatus);
    held.kindType = withStatus;
    held.kindFields = [...testFields, "status"];
    held.readBack = { waiting: "doing" };
    await first({ status: "open" });
    harness.server.edit(row().id, { status: "waiting" });
    holds({ status: "doing" });
    cannotRead();
    await run();
    expect(took).toEqual([["status"]]);
  });

  it("as a create, whatever the vendor already holds", async () => {
    await first();
    const made = harness.server.insert(
      undefined,
      { title: "Mine" },
      linkedType.id,
    );
    held.vendorIdFor = () => "v2";
    await run();
    expect(held.changes.map(({ kind }) => kind)).toEqual(["created"]);
    expect(harness.server.byId(made.id).properties["vendor_id"]).toBe("v2");
  });

  it("as a trash, whatever the vendor changed", async () => {
    await first();
    harness.server.edit(row().id, { title: "Mine" });
    harness.server.trash(row().id);
    holds({ title: "Theirs" });
    cannotRead();
    await run();
    expect(held.changes.map(({ kind }) => kind)).toEqual(["trashed"]);
    expect(took).toEqual([[]]);
  });
});

it("holds an edit of a field nothing was agreed for where the vendor has a value for it", async () => {
  await first({ note: undefined });
  harness.server.edit(row().id, { note: "Mine" });
  holds({ note: "Theirs" });
  cannotRead();
  await run();
  expect(took).toEqual([]);
  canRead();
  await run();
  expect(row().properties["note"]).toBe("Theirs");
});

it("lets go of a journaled edit, so that the run reads the vendor's change", async () => {
  held.journaled = true;
  await first();
  const { id } = row();
  harness.server.edit(id, { title: "Mine" });
  held.unreachable = new Set([id]);
  await run();
  expect(harness.kept()["outbound"]).toHaveLength(1);

  held.unreachable = undefined;
  holds({ title: "Theirs" });
  await run();
  expect(took).toEqual([]);
  expect(harness.kept()["outbound"]).toBeUndefined();
  expect(row().properties["title"]).toBe("Theirs");
  expect(harness.problems()).toEqual({
    [`conflict-lost:${id}`]: expect.any(String) as string,
  });
});

it("sends a journaled edit again where the vendor holds what it sent", async () => {
  held.journaled = true;
  await first();
  const { id } = row();
  harness.server.edit(id, { title: "Mine" });
  held.unreachable = new Set([id]);
  await run();
  held.unreachable = undefined;
  holds({ title: "Mine" });
  await run();
  expect(took).toEqual([["title"]]);
  expect(harness.kept()["outbound"]).toBeUndefined();
});

describe("on a mapped kind", () => {
  const target = "common.ticket.task";
  beforeEach(async () => {
    const there: TypeDefinition = {
      id: target,
      label: "Task",
      fields: {
        name: { type: "string" },
        ...statuses(
          ["open", "not_started"],
          ["doing", "in_progress"],
          ["done", "completed"],
        ),
      },
    };
    harness.server.types.set(withStatus.id, withStatus);
    harness.server.types.set(target, there);
    harness.server.mapping.version = 1;
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
      fields: { name: { from: "title" }, status: { from: "status" } },
    };
    held.kindType = withStatus;
    held.kindFields = [...testFields, "status"];
    await first({ status: "open" });
    expect(row().type).toBe(target);
  });

  it("compares a field by the place the mapping gives it", async () => {
    harness.server.edit(row().id, { name: "Mine" });
    holds({ title: "Theirs", status: "open" });
    cannotRead();
    await run();
    expect(took).toEqual([]);
    expect(condition()).toContain("title");
  });

  it("is not held by a field the mapping leaves out", async () => {
    harness.server.edit(row().id, { name: "Mine" });
    holds({ note: "Theirs", status: "open" });
    cannotRead();
    await run();
    expect(took).toEqual([["title"]]);
  });

  it.each([
    ["another word", "open", "doing", []],
    ["another word that the row shows as the same", "doing", "waiting", []],
    ["nothing", "open", "open", [["status"]]],
  ])(
    "compares a status by the vendor's own word: %s",
    async (_, before, after, sent) => {
      holds({ status: before });
      await run();
      harness.server.edit(row().id, { status: "done" });
      holds({ status: after });
      cannotRead();
      await run();
      expect(took).toEqual(sent);
      canRead();
      await run();
      expect(row().properties["status"]).toBe(
        after === "waiting" ? "doing" : sent.length > 0 ? "done" : after,
      );
    },
  );
});
