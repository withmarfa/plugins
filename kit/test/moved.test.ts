import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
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

const titles = () => ({
  marfa: row().properties["title"],
  vendor: held.entries[0]?.properties["title"],
});
const conditions = (): string[] =>
  Object.keys(harness.problems()).map((key) => key.split(":")[0] ?? key);
const refusing = (field: string, value: string): void => {
  harness.server.beforeAnswer = ({ method, path, body }) => {
    const { properties } = (body ?? {}) as Partial<Entry>;
    if (method === "PATCH" && properties?.[field] === value)
      harness.server.refuseNext(`PATCH ${path}`, 400, "invalid_properties");
  };
};

describe("an edit of a field the vendor has changed, in a run that reads nothing", () => {
  beforeEach(async () => {
    await first();
    cannotRead();
  });

  it("gives way to a later change, with nothing left to send and no other field read", async () => {
    harness.server.edit(row().id, { title: "Mine" });
    holds({ title: "Theirs", note: "Their note" });
    await run();
    expect(titles()).toEqual({ marfa: "Theirs", vendor: "Theirs" });
    expect(row().properties["note"]).toBe("Agreed note");
    expect(held.changes).toHaveLength(1);
    expect(conditions()).toEqual(["conflict-lost"]);
    canRead();
    await run();
    expect(row().properties["note"]).toBe("Their note");
    expect(held.changes).toHaveLength(1);
    expect(harness.problems()).toEqual({});
  });

  it("goes over an earlier change", async () => {
    holds({ title: "Theirs" });
    harness.server.advance(5_000);
    harness.server.edit(row().id, { title: "Mine" });
    await run();
    expect(took).toEqual([["title"]]);
    expect(titles()).toEqual({ marfa: "Mine", vendor: "Mine" });
    expect(conditions()).toEqual(["conflict-kept"]);
    await run();
    expect(harness.problems()).toEqual({});
  });

  it("goes with what is left of it", async () => {
    harness.server.edit(row().id, { title: "Mine", note: "My note" });
    holds({ title: "Theirs" });
    await run();
    expect(took).toEqual([["note"]]);
    expect(row().properties).toMatchObject({
      title: "Theirs",
      note: "My note",
    });
  });

  it("is kept as a conflicted copy where the kind keeps copies", async () => {
    held.conflictedCopy = { create: false };
    harness.server.edit(row().id, { title: "Mine" });
    holds({ title: "Theirs" });
    await run();
    const copies = harness.server.rows.filter(
      ({ id }) => harness.server.copiesAsked.get(id) === row().id,
    );
    expect(copies.map(({ properties }) => properties["title"])).toEqual([
      "Mine",
    ]);
    expect(titles()).toEqual({ marfa: "Theirs", vendor: "Theirs" });
  });

  it("sends nothing while Marfa may still take the copy", async () => {
    held.conflictedCopy = { create: false };
    harness.server.edit(row().id, { title: "Mine", link: "https://mine.test" });
    holds({ title: "Theirs" });
    harness.server.refuseNext("POST /items", 400, "validation_error");
    await run();
    expect(took).toEqual([]);
    expect(row().properties["title"]).toBe("Mine");
    expect(conditions()).toEqual(["conflict-lost"]);
    await run();
    expect(took).toEqual([["link"]]);
    expect(row().properties["title"]).toBe("Theirs");
  });

  it.each([
    ["an archive", "active", "archived"],
    ["a restore", "archived", "active"],
  ] as const)("leaves %s to go alone", async (_, before, after) => {
    if (before !== row().state) harness.server.transition(row().id, before);
    await run();
    held.changes.length = 0;
    took.length = 0;
    harness.server.edit(row().id, { title: "Mine" });
    harness.server.transition(row().id, after);
    holds({ title: "Theirs" });
    await run();
    expect(took).toEqual([[]]);
    expect(row()).toMatchObject({
      state: after,
      properties: { title: "Theirs" },
    });
    expect(harness.agreement(row().id)).toMatchObject({ state: after });
  });

  it("goes where Marfa refuses the vendor's value of another field", async () => {
    refusing("title", "Theirs");
    harness.server.edit(row().id, { title: "Mine" });
    holds({ title: "Theirs", note: "Their note" });
    harness.server.advance(5_000);
    harness.server.edit(row().id, { note: "My note" });
    // The title was edited before the vendor changed it, and the note after.
    await run();
    expect(took).toEqual([["note"]]);
    expect(titles()).toEqual({ marfa: "Mine", vendor: "Theirs" });
    expect(conditions()).toEqual(["conflict-kept", "conflict-held"]);
    await run();
    expect(took).toEqual([["note"]]);
    expect(conditions()).toEqual(["conflict-held"]);

    harness.server.beforeAnswer = undefined;
    await run();
    expect(titles()).toEqual({ marfa: "Theirs", vendor: "Theirs" });
    expect(took).toEqual([["note"]]);
  });

  it("takes an edit made in Marfa meanwhile over the vendor's change", async () => {
    harness.server.edit(row().id, { title: "Mine" });
    holds({ title: "Theirs" });
    let edited = false;
    harness.server.beforeAnswer = ({ method }) => {
      if (method !== "PATCH" || edited) return;
      edited = true;
      harness.server.advance(5_000);
      harness.server.edit(row().id, { title: "Mine, later" });
    };
    await run();
    expect(titles()).toEqual({
      marfa: "Mine, later",
      vendor: "Mine, later",
    });
  });

  it("waits with a condition where the vendor changes it again before the write", async () => {
    harness.server.edit(row().id, { title: "Mine" });
    let looks = 0;
    held.duringChange = () => {
      looks += 1;
      holds({ title: `Theirs ${String(looks)}` });
      harness.server.advance(1_000);
      harness.server.edit(row().id, { title: `Mine ${String(looks)}` });
    };
    await run();
    expect(looks).toBe(2);
    expect(took).toEqual([]);
    expect(condition()).toMatch(/title.*the next run settles them/);
    held.duringChange = undefined;
    await run();
    expect(condition()).toBeUndefined();
    expect(titles()).toEqual({ marfa: "Mine 2", vendor: "Mine 2" });
  });

  it("lets a trash that follows go first", async () => {
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = () => {
      holds({ title: `Theirs at ${at()}` });
      harness.server.edit(row().id, { title: `Mine at ${at()}` });
    };
    await run();
    held.duringChange = undefined;
    held.changes.length = 0;
    harness.server.trash(row().id);
    await run();
    expect(held.changes.map(({ kind }) => kind)).toEqual(["trashed"]);
    expect(harness.problems()).toEqual({});
  });

  it("loses neither side where the run is cut off between the two writes", async () => {
    harness.server.edit(row().id, { title: "Mine" });
    holds({ title: "Theirs", note: "Their note" });
    harness.server.advance(5_000);
    harness.server.edit(row().id, { note: "My note" });
    const { agreements } = harness.server;
    let kept: typeof agreements | undefined;
    held.duringChange = () => {
      if (row().properties["title"] !== "Theirs") return;
      kept = structuredClone(agreements);
      throw new Error("cut off");
    };
    expect(await harness.twoWay(held)).toBe(1);
    if (kept === undefined) throw new Error("the run was not cut off");
    // A run that is killed saves nothing after the last write it made.
    for (const [id, one] of kept) agreements.set(id, one);
    held.duringChange = undefined;
    expect(took).toEqual([]);
    await run();
    expect(took.flat()).toContain("note");
    expect(row().properties).toMatchObject({
      title: "Theirs",
      note: "My note",
    });
    expect(held.entries[0]?.properties).toMatchObject({
      title: "Theirs",
      note: "My note",
    });
  });

  it("leaves the rest of what the run read of the item as it is", async () => {
    held.tagKind = { tags: true };
    canRead();
    held.entries = held.entries.map((entry) => ({
      ...entry,
      tags: ["theirs"],
      readOnlyReason: "The vendor keeps it",
    }));
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = () => {
      holds({ title: "Theirs", vendor_id: "v2" });
    };
    await run();
    expect(row()).toMatchObject({
      properties: { title: "Theirs", vendor_id: "v1" },
      read_only_reason: "The vendor keeps it",
    });
    expect(harness.server.tags.get(row().id)).toEqual(["theirs"]);
    expect(harness.agreement(row().id)).toMatchObject({ link: "v1" });
  });

  it("goes where Marfa refuses every write to the row, which holds a retired field", async () => {
    held.kindFields = testFields.filter((field) => field !== "link");
    held.tagKind = { retired: ["link"] };
    harness.server.edit(row().id, { link: "https://old.test" });
    holds({ title: "Theirs" });
    harness.server.advance(5_000);
    harness.server.edit(row().id, { title: "Mine" });
    harness.server.refuseWhere(
      `PATCH /items/${row().id}`,
      () => true,
      400,
      "invalid_properties",
    );
    await run();
    expect(took).toEqual([["title"]]);
  });

  it("keeps what the connector reads back of the vendor's value", async () => {
    held.readsBack = ["title", "note"];
    canRead();
    await run();
    cannotRead();
    holds({ title: "Theirs", note: "Their note" });
    harness.server.advance(5_000);
    harness.server.edit(row().id, { title: "Mine" });
    held.duringChange = ({ kind }) => {
      if (kind === "updated" && took.length > 0) throw new Error("sent twice");
    };
    await run();
    expect(harness.agreement(row().id)?.["beside"]).toEqual({
      title: "Theirs",
      note: "Agreed note",
    });
  });
});

it("keeps the vendor's entry that Marfa refused, with what was settled since", async () => {
  await first();
  refusing("title", "Too long");
  holds({ title: "Too long" });
  await run();
  expect(harness.kept()["waitingRows"]).toHaveLength(1);

  cannotRead();
  harness.server.edit(row().id, { note: "My note" });
  holds({ title: "Too long", note: "Their note" });
  await run();
  expect(row().properties).toMatchObject({
    title: "Agreed",
    note: "Their note",
  });
  expect(harness.kept()["waitingRows"]).toHaveLength(1);

  harness.server.beforeAnswer = undefined;
  await run();
  expect(row().properties).toMatchObject({
    title: "Too long",
    note: "Their note",
  });
  expect(took).toEqual([]);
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

  it.each<[string, { title?: string }, string[]]>([
    ["the kind merges the field", {}, []],
    [
      "the kind merges the field, once another that the vendor changed is settled",
      { title: "Theirs" },
      ["title"],
    ],
  ])("where %s", async (_, theirs, settled) => {
    held.kindType = labelledType;
    held.kindFields = [...testFields, "labels"];
    held.direction = "both";
    held.agreedBase = true;
    held.merges = ["labels"];
    harness.server.types.set(labelledType.id, labelledType);
    await first({ labels: ["a"] });
    harness.server.edit(row().id, {
      labels: ["a", "mine"],
      ...Object.fromEntries(settled.map((field) => [field, "Mine"])),
    });
    holds({ labels: ["a", "theirs"], ...theirs });
    cannotRead();
    await run();
    expect(took).toEqual([["labels"]]);
    expect(held.changes.at(-1)?.agreed).toEqual({ labels: ["a"] });
    expect(row().properties["title"]).toBe(theirs.title ?? "Agreed");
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

  it("as the rest of a create whose run stopped once the row was linked", async () => {
    const { id } = harness.server.insert(
      undefined,
      { title: "Mine", note: "My note" },
      linkedType.id,
    );
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "v1" : undefined);
    held.failAfterLink = { id, error: new Error("stopped") };
    cannotRead();
    expect(await harness.twoWay(held)).toBe(1);
    holds({ title: "Mine", note: "" });
    canRead();
    await run();
    expect(took).toEqual([["title", "note"]]);
    expect(harness.server.byId(id).properties["note"]).toBe("My note");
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

it("settles an edit of a field nothing was agreed for where the vendor has a value for it", async () => {
  await first({ note: undefined });
  harness.server.edit(row().id, { note: "Mine" });
  holds({ note: "Theirs" });
  cannotRead();
  await run();
  expect(took).toEqual([]);
  expect(row().properties["note"]).toBe("Theirs");
});

it.each([true, false])(
  "lets go of a journaled edit and settles it, whether the run reads the change: %s",
  async (reads) => {
    held.journaled = true;
    await first();
    const { id } = row();
    harness.server.edit(id, { title: "Mine" });
    held.unreachable = new Set([id]);
    await run();
    expect(harness.kept()["outbound"]).toHaveLength(1);

    held.unreachable = undefined;
    holds({ title: "Theirs" });
    if (!reads) cannotRead();
    await run();
    expect(took).toEqual([]);
    expect(harness.kept()["outbound"]).toBeUndefined();
    expect(row().properties["title"]).toBe("Theirs");
    expect(harness.problems()).toEqual({
      [`conflict-lost:${id}`]: expect.any(String) as string,
    });
  },
);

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
    expect(row().properties["name"]).toBe("Theirs");
  });

  it.each([
    ["reads nothing", "the edit", "done", []],
    ["reads the change", "the edit", "done", []],
    ["reads nothing", "the change", "doing", ["conflict-lost"]],
    ["reads the change", "the change", "doing", ["conflict-lost"]],
  ])(
    "takes the later of an edit and a change between two words that the row shows as one: a run that %s, %s later",
    async (reads, later, shown, said) => {
      holds({ status: "doing" });
      await run();
      const edits = () => harness.server.edit(row().id, { status: "done" });
      const changes = () => {
        holds({ status: "waiting" });
      };
      for (const step of later === "the edit"
        ? [changes, edits]
        : [edits, changes]) {
        harness.server.advance(60_000);
        step();
      }
      if (reads === "reads nothing") cannotRead();
      await run();
      expect(row().properties["status"]).toBe(shown);
      expect(took).toEqual(later === "the edit" ? [["status"]] : []);
      expect(conditions()).toEqual(expect.arrayContaining(said));
    },
  );

  it("is not held by a field the mapping leaves out", async () => {
    harness.server.edit(row().id, { name: "Mine" });
    holds({ note: "Theirs", status: "open" });
    cannotRead();
    await run();
    expect(took).toEqual([["title"]]);
  });

  it.each([
    ["another word", "open", "done", "doing", [], "doing"],
    [
      "another word that the row shows as the same",
      "doing",
      "done",
      "waiting",
      [],
      "doing",
    ],
    [
      "another word that the row shows as the one it holds",
      "open",
      "doing",
      "waiting",
      [],
      "doing",
    ],
    ["the word the row holds", "open", "doing", "doing", [["status"]], "doing"],
    ["nothing", "open", "done", "open", [["status"]], "done"],
  ])(
    "compares a status by the vendor's own word: %s",
    async (_, before, edit, after, sent, shown) => {
      holds({ status: before });
      await run();
      harness.server.edit(row().id, { status: edit });
      holds({ status: after });
      cannotRead();
      await run();
      expect(took).toEqual(sent);
      expect(row().properties["status"]).toBe(shown);
      expect(held.entries[0]?.properties["status"]).toBe(
        sent.length > 0 ? edit : after,
      );
      await run();
      expect(took).toEqual(sent);
    },
  );
});
