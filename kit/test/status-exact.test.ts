import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, TypeDefinition } from "../src/define.js";
import { mark, type PairedStatus } from "../src/agreement.js";
import { keptEntry } from "../src/inbound-retry.js";
import { FieldMap, type StatusField } from "../src/mapping.js";
import { Unreachable } from "../src/rows.js";
import {
  narrowStatus,
  statusLiteralKey,
  statusVendorKey,
} from "../src/status.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

const kindFields = [...testFields, "status"];

type FieldSource = { from: string } | { fixed: unknown } | { template: string };

type Word = readonly [string, StatusField["words"][number]["group"]];

const words = (listed: readonly Word[]): StatusField["words"] =>
  listed.map(([value, group]) => ({ value, group }));

function statusType(
  id: string,
  label: string,
  listed: readonly Word[],
  extra: Record<string, { type: string }> = {},
  link = true,
): TypeDefinition {
  const type: TypeDefinition = {
    ...linkedType,
    id,
    label,
    fields: {
      ...linkedType.fields,
      ...extra,
      status: { type: "status", status_values: [...words(listed)] },
    },
  };
  // A target that names the kind's link as its own makes the kit drop the
  // link from the entry. The kind still holds it, so the target must not.
  if (!link) delete type.link_field;
  return type;
}

// Same words on both sides: every declared word is an exact pair.
const identityOwn = statusType("test.entry", "Entry", [
  ["open", "not_started"],
  ["doing", "in_progress"],
  ["done", "completed"],
]);
const mixedTarget = statusType(
  "common.ticket.task",
  "Task",
  [
    ["open", "not_started"],
    ["doing", "in_progress"],
    ["done", "completed"],
    ["later", "completed"],
  ],
  {},
  false,
);
const identityTarget = statusType(
  "common.ticket.task",
  "Task",
  [
    ["open", "not_started"],
    ["doing", "in_progress"],
    ["done", "completed"],
  ],
  {},
  false,
);
// `waiting` and `doing` both land on `in_progress`.
const collapseOwn = statusType("test.entry", "Entry", [
  ["open", "not_started"],
  ["doing", "in_progress"],
  ["waiting", "in_progress"],
  ["done", "completed"],
]);
const collapseTarget = statusType(
  "common.ticket.task",
  "Task",
  [
    ["not_started", "not_started"],
    ["backlog", "not_started"],
    ["in_progress", "in_progress"],
    ["blocked", "in_progress"],
    ["canceled", "canceled"],
  ],
  {},
  false,
);
const namedTarget = statusType(
  "common.ticket.task",
  "Task",
  [
    ["open", "not_started"],
    ["doing", "in_progress"],
    ["done", "completed"],
  ],
  { state: { type: "string" } },
  false,
);
const overrideOwn = statusType("test.entry", "Entry", [
  ["waiting", "in_progress"],
  ["doing", "in_progress"],
]);
const overrideTarget = statusType(
  "common.ticket.task",
  "Task",
  [
    ["doing", "in_progress"],
    ["later", "completed"],
  ],
  {},
  false,
);

const target = "common.ticket.task";
const plain: Record<string, FieldSource> = {
  title: { from: "title" },
  note: { from: "note" },
  status: { from: "status" },
};

const base = {
  title: "One",
  note: "first",
  link: "https://vendor.test/1",
  vendor_id: "v1",
};

function entry(status: string | undefined, title = "One"): Entry {
  const properties: Record<string, unknown> = { ...base, title };
  if (status !== undefined) properties["status"] = status;
  return { source_id: "a:1", properties };
}

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

function use(own: TypeDefinition, there: TypeDefinition): void {
  harness.server.types.set(own.id, { ...own });
  harness.server.types.set(there.id, { ...there });
}

function mapFields(
  fields: Record<string, FieldSource>,
  options: {
    overrides?: Record<string, string>;
    type?: string;
    version?: number;
  } = {},
): void {
  harness.server.mapping.version = options.version ?? 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: options.type ?? target,
    tier: "feed",
    status_overrides: options.overrides ?? {},
    fields,
  };
}

function held(own: TypeDefinition, entries: Entry[]): Vendor {
  return { ...vendor(entries), kindType: own, kindFields };
}

async function quiet(given: Vendor): Promise<number> {
  given.changes.length = 0;
  return harness.twoWay(given);
}

function paired(id: string): PairedStatus | undefined {
  return (harness.agreement(id) as { paired?: PairedStatus } | undefined)
    ?.paired;
}

function sent(given: Vendor): string[][] {
  return given.changes.map((change) => [...change.changed]);
}

function rewrite(number: number, version: number, at: string): void {
  harness.server.mapping.rewrites = [
    { number, version, kinds: ["entry"], requested_at: at },
  ];
}

function mapBack(version: number): void {
  harness.server.mapping.version = version;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: linkedType.id,
  };
  rewrite(version, version, "2026-11-22T01:00:00.000Z");
}

describe("exact pairs", () => {
  const ownStatus: StatusField = {
    field: "status",
    words: words([
      ["open", "not_started"],
      ["doing", "in_progress"],
      ["done", "completed"],
    ]),
  };
  const targetStatus: StatusField = {
    field: "status",
    words: words([
      ["open", "not_started"],
      ["soon", "not_started"],
      ["doing", "in_progress"],
      ["done", "completed"],
      ["later", "completed"],
    ]),
  };

  function mapped(overrides: Record<string, string> = {}): FieldMap {
    return new FieldMap({
      label: "entry",
      own: "test.entry",
      target,
      kindFields,
      fields: { status: { from: "status" }, title: { from: "title" } },
      overrides,
      ownStatus,
      targetStatus,
      heldLink: "vendor_id",
    });
  }

  it("treats a word both types hold in one group as itself both ways, and does not pass an unknown word through", () => {
    const map = mapped();
    expect(map.word("nope")).toBeUndefined();
    expect(map.word("done")).toBe("done");
    expect(map.wordBack("later")).toBe("done");
    expect(map.exactPair("open", "open")).toBe(true);
    expect(map.exactPair("doing", "doing")).toBe(true);
    expect(map.exactPair("done", "done")).toBe(true);
    expect(map.exactLiteral("later")).toBe(false);
    expect(map.statusIdentity()).toBe(false);
    expect(mapped({ open: "soon" }).exactLiteral("doing")).toBe(true);
    expect(mapped({ open: "soon" }).exactLiteral("open")).toBe(false);
    const crossed = mapped({ open: "done" });
    expect(crossed.word("open")).toBe("done");
    expect(crossed.wordBack("done")).toBe("done");
    expect(crossed.exactLiteral("done")).toBe(true);
    expect(mapped({ doing: "doing" }).exactLiteral("doing")).toBe(true);

    const renamed = mapped({ waiting: "later" });
    expect(renamed.word("waiting")).toBe("later");
    expect(renamed.exactPair("waiting", "later")).toBe(false);
    expect(renamed.exactPair("waiting", "waiting")).toBe(false);
    expect(renamed.statusIdentity()).toBe(false);

    const same = new FieldMap({
      label: "entry",
      own: "test.entry",
      target,
      kindFields,
      fields: { status: { from: "status" } },
      overrides: { done: "done" },
      ownStatus,
      targetStatus: ownStatus,
      heldLink: undefined,
    });
    expect(same.statusIdentity()).toBe(true);
    expect(same.exactLiteral("done")).toBe(true);
  });
});

describe("an exact status", () => {
  beforeEach(() => {
    use(identityOwn, identityTarget);
  });

  it("sends an exact word both ways, including a clear", async () => {
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.type).toBe(target);
    expect(row.properties["status"]).toBe("open");
    expect(given.changes).toEqual([]);
    expect(paired(row.id)?.choice).toBeUndefined();
    expect(paired(row.id)?.vendor).toBe("open");

    harness.server.edit(row.id, { status: "doing" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(paired(row.id)?.choice).toBeUndefined();

    given.entries = [entry(undefined)];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties).not.toHaveProperty("status");
    expect(given.changes).toEqual([]);

    given.entries = [];
    harness.server.edit(row.id, { status: "done" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("done");

    const cleared = { ...harness.server.row("a:1").properties };
    Reflect.deleteProperty(cleared, "status");
    harness.server.rewrite("a:1", cleared);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes[0]?.changed.has("status")).toBe(true);
    expect(given.changes[0]?.item.properties["status"]).toBeUndefined();
  });

  it("carries a pre-pull edit of an exact word when the first agreement preserves it", async () => {
    mapFields(plain);
    harness.server.insert("a:1", { ...base, status: "doing" }, target, "test");
    const given = held(identityOwn, [entry("open")]);
    given.policy = () => ({ firstAgreement: "preserve" });
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["status"]).toBe("doing");
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
    // The send settles the exact word. The vendor's own word stays until a
    // later observation says something else.
    expect(paired(row.id)?.choice).toBeUndefined();
    expect(paired(row.id)?.vendor).toBe("open");
    expect(paired(row.id)?.base).toBe("doing");
  });

  it("does not send a read-only exact word", async () => {
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.readOnly = ["status"];
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { status: "doing", title: "Renamed" });
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["title"]]);
    expect(given.changes[0]?.changed.has("status")).toBe(false);
  });

  it("does not send an observed exact word, and still takes the vendor's", async () => {
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.policy = () => ({ fields: { status: "observe" } });
    expect(await harness.twoWay(given)).toBe(0);
    given.entries = [entry("doing")];
    expect(await quiet(given)).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(given.changes).toEqual([]);
    harness.server.edit(harness.server.row("a:1").id, { status: "done" });
    given.entries = [entry("open")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(harness.server.row("a:1").properties["status"]).toBe("done");
  });

  it.each([false, true])(
    "keeps the row's word where the policy adopts status by name, edited=%s, and sends what is not yet carried",
    async (edited) => {
      mapFields(plain);
      const given = held(identityOwn, [entry("open")]);
      expect(await harness.twoWay(given)).toBe(0);
      const { id } = harness.server.row("a:1");
      if (edited) harness.server.edit(id, { status: "done" });
      const { status } = harness.server.row("a:1").properties;
      given.entries = [entry("doing")];
      given.policy = (_item, one) =>
        one === undefined ? {} : { adopt: ["status"] };
      expect(await quiet(given)).toBe(0);
      expect(await harness.twoWay(given)).toBe(0);
      expect(harness.server.row("a:1").properties["status"]).toBe(status);
      expect(sent(given)).toEqual(edited ? [["status"]] : []);

      const later = edited ? "open" : "done";
      harness.server.edit(id, { status: later });
      expect(await quiet(given)).toBe(0);
      expect(sent(given)).toEqual([["status"]]);
      expect(given.changes[0]?.item.properties["status"]).toBe(later);
    },
  );

  it("does not send an unreadable exact word, and still sends one it can read", async () => {
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.unreadable = (field, value) => field === "status" && value === "done";
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { status: "done" });
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    harness.server.edit(harness.server.row("a:1").id, { status: "doing" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it("does not take a text edit of another field filled from status as a status choice", async () => {
    use(identityOwn, namedTarget);
    mapFields({
      state: { from: "status" },
      status: { from: "status" },
      title: { from: "title" },
      note: { from: "note" },
    });
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["status"]).toBe("doing");
    expect(row.properties["state"]).toBe("doing");
    harness.server.edit(row.id, { state: "a note" });
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
    expect(paired(row.id)?.choice).toBeUndefined();
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");

    harness.server.edit(row.id, { status: "open" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("open");
  });
});

describe("a one-way status", () => {
  beforeEach(() => {
    use(collapseOwn, collapseTarget);
  });

  it("keeps a local word when the same vendor word returns, and writes a different vendor word that lands on the same target word", async () => {
    mapFields(plain);
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["status"]).toBe("in_progress");
    expect(paired(row.id)).toMatchObject({
      vendor: "waiting",
      base: "in_progress",
    });
    expect(paired(row.id)?.choice).toBeUndefined();

    harness.server.edit(row.id, { status: "blocked" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(harness.server.row("a:1").properties["status"]).toBe("blocked");
    expect(paired(row.id)?.choice).toBe("blocked");
    expect(paired(row.id)?.vendor).toBe("waiting");

    given.entries = [entry("waiting", "Renamed")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("blocked");
    expect(harness.server.row("a:1").properties["title"]).toBe("Renamed");
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
    const written = harness.server
      .requestsTo("PATCH", `/items/${row.id}`)
      .map(
        (request) => request.body as { properties?: Record<string, unknown> },
      );
    expect(written.at(-1)?.properties?.["status"]).toBe("blocked");

    given.entries = [entry("doing", "Renamed")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("in_progress");
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
    expect(paired(row.id)?.vendor).toBe("doing");
    expect(paired(row.id)?.choice).toBeUndefined();
  });

  it("keeps a populated one-way word on the first observation and sends nothing", async () => {
    mapFields(plain);
    const inserted = harness.server.insert(
      "a:1",
      { ...base, status: "blocked" },
      target,
      "test",
    );
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(inserted.id).properties["status"]).toBe(
      "blocked",
    );
    expect(given.changes).toEqual([]);
    expect(paired(inserted.id)).toMatchObject({
      vendor: "waiting",
      row: "blocked",
      base: "blocked",
    });
    expect(paired(inserted.id)?.choice).toBeUndefined();
  });

  it("does not treat an old projected mark as a baseline", async () => {
    mapFields(plain);
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    const record = harness.agreement(row.id);
    expect(record).toBeDefined();
    Reflect.deleteProperty(record ?? {}, "paired");
    harness.server.agreements.set(row.id, {
      waiting: false,
      updated_at: row.updated_at,
      record: record ?? {},
    });
    harness.server.edit(row.id, { status: "blocked" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("blocked");
    expect(given.changes).toEqual([]);
    expect(paired(row.id)?.vendor).toBe("waiting");
    expect(paired(row.id)?.choice).toBeUndefined();
  });

  it("says that a word the service wasn't told of is replaced by the answer to a restore", async () => {
    use(identityOwn, mixedTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.answer = () => entry("done");
    expect(await harness.twoWay(given)).toBe(0);
    const { id } = harness.server.row("a:1");
    given.entries = [];
    harness.server.edit(id, { status: "later" });
    harness.server.trash(id);
    expect(await harness.twoWay(given)).toBe(0);
    harness.server.restore(id);
    expect(await harness.twoWay(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
    expect(harness.lines.join("\n")).toContain(
      `the vendor's change to status on ${id} replaces later, which the vendor was not told of`,
    );
  });

  it("does not send an extra target word, and sends the shared word of its group chosen after it, tried again until it lands", async () => {
    use(identityOwn, mixedTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { status: "later", note: "edited" });
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["note"]]);
    expect(harness.server.row("a:1").properties["status"]).toBe("later");
    expect(paired(row.id)?.choice).toBe("later");

    harness.server.edit(row.id, { status: "done" });
    given.entries = [entry("open")];
    given.unreachable = new Set([row.id]);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    given.unreachable = undefined;
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("done");
    expect(harness.server.row("a:1").properties["status"]).toBe("done");
    given.entries = [entry("done")];
    expect(await quiet(given)).toBe(0);
    expect(given.changes).toEqual([]);
  });

  it("does not set a choice when a mapping change makes the current word exact", async () => {
    const crowded = statusType(
      target,
      "Task",
      [
        ["open", "not_started"],
        ["soon", "not_started"],
        ["doing", "in_progress"],
        ["done", "completed"],
      ],
      {},
      false,
    );
    use(identityOwn, crowded);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["status"]).toBe("open");
    expect(paired(row.id)?.choice).toBeUndefined();

    harness.server.types.set(target, { ...identityTarget });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(paired(row.id)?.choice).toBeUndefined();
    expect(harness.server.row("a:1").properties["status"]).toBe("open");

    harness.server.edit(row.id, { status: "doing" });
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it("sends nothing and raises no conflict for a word nobody changed that another vendor word lands on", async () => {
    const own = statusType("test.entry", "Entry", [
      ["waiting", "in_progress"],
      ["doing", "in_progress"],
      ["done", "completed"],
    ]);
    use(own, identityTarget);
    mapFields(plain);
    const given = held(own, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const { id } = harness.server.row("a:1");
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    // Agreed while `doing` still read as `waiting`.
    const agreed = harness.agreement(id) as { marfa: Record<string, string> };
    agreed.marfa["status"] = mark("waiting");
    given.entries = [entry("done")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
    expect(harness.lastRun().summary).toMatch(/conflicts 0/);
  });

  it.each([[[]], [[entry("open")]]])(
    "does not send a word nobody changed since a new mapping reads it as another, with %j read",
    async (read) => {
      use(identityOwn, mixedTarget);
      mapFields(plain, { overrides: { doing: "done", done: "later" } });
      const given = held(identityOwn, [entry("open")]);
      expect(await harness.twoWay(given)).toBe(0);
      const { id } = harness.server.row("a:1");
      harness.server.edit(id, { status: "done" });
      expect(await quiet(given)).toBe(0);
      expect(given.changes).toEqual([]);

      mapFields(plain, { version: 2 });
      given.entries = read;
      harness.server.edit(id, { title: "Mine" });
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(await harness.twoWay(given)).toBe(0);
      expect(sent(given)).toEqual([["title"]]);
      expect(harness.server.byId(id).properties["status"]).toBe("done");

      harness.server.edit(id, { status: "doing" });
      expect(await quiet(given)).toBe(0);
      expect(sent(given)).toEqual([["status"]]);
    },
  );

  it.each(["done", "later"])(
    "sends an edit made after the log was read from %s, where the first try got no answer",
    async (was) => {
      use(identityOwn, mixedTarget);
      mapFields(plain);
      const two = {
        ...entry("open", "Two"),
        source_id: "a:2",
      };
      two.properties = { ...two.properties, vendor_id: "v2" };
      const given = held(identityOwn, [entry("open"), two]);
      given.policy = () => ({});
      expect(await harness.twoWay(given)).toBe(0);
      const [first, second] = ["a:1", "a:2"].map(
        (source) => harness.server.row(source).id,
      ) as [string, string];
      harness.server.edit(second, { status: was });
      given.entries = [];
      expect(await quiet(given)).toBe(0);
      harness.server.edit(first, { title: "First" });
      harness.server.edit(second, { title: "Second" });
      given.unreachable = new Set([second]);
      given.duringChange = (change) => {
        if (change.item.id === first)
          harness.server.edit(second, {
            status: was === "done" ? "open" : "done",
          });
      };
      expect(await quiet(given)).toBe(0);
      expect(harness.agreement(second)).toHaveProperty(
        "edited.status",
        mark(was === "done" ? "open" : "done"),
      );
      given.unreachable = undefined;
      given.duringChange = undefined;
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(sent(given)).toEqual([["title", "status"]]);
    },
  );

  it("lands a renaming override, including across groups, and does not send it back", async () => {
    use(overrideOwn, overrideTarget);
    mapFields(plain, { overrides: { waiting: "later" } });
    const given = held(overrideOwn, [entry("waiting")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["status"]).toBe("later");
    harness.server.edit(row.id, { note: "edited", status: "later" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["note"]]);
    expect(given.changes[0]?.changed.has("status")).toBe(false);
    expect(harness.server.row("a:1").properties["status"]).toBe("later");
  });

  it("does not write an unknown word or a word whose group the target lacks, and raises the condition", async () => {
    mapFields(plain);
    const given = held(collapseOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("not_started");

    given.entries = [entry("nope", "Still")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("not_started");
    expect(harness.server.row("a:1").properties["title"]).toBe("Still");
    expect(harness.problems()["mapping-status:entry:nope"]).toContain(
      "holds no word in its group",
    );

    given.entries = [entry("done", "Kept")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("not_started");
    expect(harness.problems()["mapping-status:entry:done"]).toContain(
      "holds no word in its group",
    );
  });

  it("keeps a word on the kind's own type, and writes a different declared kind word there", async () => {
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("waiting");
    mapFields(plain);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").type).toBe(linkedType.id);
    expect(harness.server.row("a:1").properties["status"]).toBe("waiting");
    expect(given.changes).toEqual([]);

    given.entries = [entry("doing")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").type).toBe(linkedType.id);
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(given.changes).toEqual([]);
  });

  it("sends nothing for a move that lands an exact word nobody chose", async () => {
    use(identityOwn, mixedTarget);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1]);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(given.changes).toEqual([]);
    expect(paired(id)?.choice).toBeUndefined();
    expect(await quiet(given)).toBe(0);
    expect(given.changes).toEqual([]);
  });

  it("keeps an exact edit made while a refused move was still open, and sends it", async () => {
    use(identityOwn, identityTarget);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(given.changes).toEqual([]);

    mapBack(2);
    harness.server.refuseNext("PATCH /items/" + id, 409, "version_conflict");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(harness.server.rewritesDone).toEqual([1]);
    expect(paired(id)?.choice).toBeUndefined();
    expect(given.changes).toEqual([]);

    harness.server.edit(id, { status: "open" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1, 2]);
    const after = harness.server.byId(id);
    expect(after.type).toBe(linkedType.id);
    expect(after.properties["status"]).toBe("open");
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("open");
  });

  it("leaves a move pending when it would erase a choice the destination cannot hold", async () => {
    mapFields(plain);
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("in_progress");
    harness.server.edit(id, { status: "blocked" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(paired(id)?.choice).toBe("blocked");

    mapBack(2);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.byId(id).properties["status"]).toBe("blocked");
    expect(harness.server.rewritesDone).not.toContain(2);
    expect(harness.problems()["rewrite:2"]).toContain(`${id} (blocked)`);
    expect(paired(id)?.choice).toBe("blocked");
    expect(given.changes).toEqual([]);
  });

  it("does not invent a clear, and does not wipe a choice, when the vendor clears a mixed mapping", async () => {
    mapFields(plain);
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    harness.server.edit(row.id, { status: "blocked" });
    expect(await quiet(given)).toBe(0);
    expect(paired(row.id)?.choice).toBe("blocked");

    given.entries = [entry(undefined, "One")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("blocked");
    expect(paired(row.id)?.choice).toBe("blocked");
    expect(
      Object.values(harness.problems()).some((message) =>
        message.includes("holds no word in its group"),
      ),
    ).toBe(true);
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
  });

  it("raises nothing for an entry that never had a status, on a type whose words differ", async () => {
    mapFields(plain);
    const given = held(collapseOwn, [entry(undefined, "One")]);
    for (let run = 0; run < 2; run++) {
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(harness.problems()).toEqual({});
    }
    given.entries = [entry("waiting", "One")];
    expect(await quiet(given)).toBe(0);
    given.entries = [entry(undefined, "One")];
    expect(await quiet(given)).toBe(0);
    expect(Object.keys(harness.problems())).toEqual(["mapping-status:entry:"]);
  });

  it("keeps an edit made after a refused return, and leaves the move pending when the destination cannot hold it", async () => {
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.byId(id).properties["status"]).toBe("in_progress");
    mapBack(2);
    harness.server.refuseNext("PATCH /items/" + id, 409, "version_conflict");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.rewritesDone).toEqual([1]);
    const beforeEdit = harness.server.requestsTo(
      "PATCH",
      `/items/${id}`,
    ).length;
    harness.server.edit(id, { status: "blocked" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    const after = harness.server.byId(id);
    expect(after.type).toBe(target);
    expect(after.properties["status"]).toBe("blocked");
    expect(harness.server.rewritesDone).not.toContain(2);
    expect(given.changes).toEqual([]);
    // Former-target reach keeps the row readable but hides its agreement.
    // The pending choice stays on the row until a mapping can hold it.
    expect(harness.problems()["rewrite:2"]).toContain(id);
    const written = harness.server
      .requestsTo("PATCH", `/items/${id}`)
      .slice(beforeEdit)
      .map(
        (request) => request.body as { properties?: Record<string, unknown> },
      );
    expect(written.some((body) => body.properties?.["status"] === "open")).toBe(
      false,
    );
    expect(
      written.some((body) => body.properties?.["status"] === "waiting"),
    ).toBe(false);
  });

  it("replays the live exact word, and drops status when the field is only observed", async () => {
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.journaled = true;
    use(identityOwn, identityTarget);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { status: "doing" });
    given.entries = [];
    given.pushFail = { id, error: new Error("lost the answer") };
    expect(await quiet(given)).toBe(1);
    harness.server.edit(id, { status: "done" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("done");

    harness.server.edit(id, { status: "doing" });
    given.pushFail = { id, error: new Error("lost the answer") };
    expect(await quiet(given)).toBe(1);
    given.policy = () => ({ fields: { status: "observe" } });
    harness.server.edit(id, { status: "open" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes[0]?.changed.has("status")).toBe(false);
    expect(given.changes[0]?.item.properties["status"]).toBeUndefined();
  });

  it.each([
    { answer: "no answer", error: new Error("lost the answer"), code: 1 },
    {
      answer: "a refusal to take it yet",
      error: new Unreachable("rate limited", {
        requestNotApplied: true,
        retryAt: "2026-09-25T00:00:00.000Z",
      }),
      code: 0,
    },
  ])(
    "replays a remake that got $answer with the word it was sent with, and drops it when status is only observed",
    async ({ error, code }) => {
      use(identityOwn, identityTarget);
      mapFields(plain);
      const given = held(identityOwn, [entry("open")]);
      given.journaled = true;
      given.steps = true;
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      harness.server.trash(id);
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      harness.server.restore(id);
      given.entries = [];
      given.gone = new Map([[id, "v1-again"]]);
      given.remakeFail = { id, error };
      expect(await quiet(given)).toBe(code);
      expect(given.remakes?.at(-1)?.change.changed.has("status")).toBe(true);
      expect(given.remakes?.at(-1)?.change.statusAsAgreed).toBe(true);
      harness.server.edit(id, { status: "done" });
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(given.remakes?.at(-1)?.change.item.properties["status"]).toBe(
        "open",
      );
      expect(given.remakes?.at(-1)?.change.changed.has("status")).toBe(true);
      expect(given.remakes?.at(-1)?.change.statusAsAgreed).toBe(true);
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(sent(given)).toEqual([["status"]]);
      expect(given.changes[0]?.item.properties["status"]).toBe("done");

      harness.server.trash(id);
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      harness.server.restore(id);
      given.gone = new Map([[id, "v1-once-more"]]);
      given.remakeFail = { id, error };
      expect(await quiet(given)).toBe(code);
      given.policy = () => ({ fields: { status: "observe" } });
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(given.remakes?.at(-1)?.change.changed.has("status")).toBe(false);
      expect(
        given.remakes?.at(-1)?.change.item.properties["status"],
      ).toBeUndefined();
    },
  );

  it("does not send a word when removing an override only changes the projection", async () => {
    const own = statusType("test.entry", "Entry", [
      ["open", "not_started"],
      ["doing", "in_progress"],
    ]);
    const there = statusType(
      target,
      "Task",
      [
        ["doing", "in_progress"],
        ["open", "not_started"],
      ],
      {},
      false,
    );
    use(own, there);
    mapFields(plain, { overrides: { open: "doing" } });
    const given = held(own, [entry("open")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["status"]).toBe("doing");
    expect(paired(row.id)?.vendor).toBe("open");
    mapFields(plain);
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(paired(row.id)?.choice).toBeUndefined();
  });

  it("does not agree an unsent exact edit when a forward rewrite runs first", async () => {
    use(identityOwn, identityTarget);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { status: "doing" });
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1]);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it("restores a renamed vendor word when its display word is not on the own type", async () => {
    const there = statusType(
      target,
      "Task",
      [
        ["backlog", "not_started"],
        ["in_progress", "in_progress"],
        ["done", "completed"],
      ],
      {},
      false,
    );
    use(identityOwn, there);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const id = harness.server.row("a:1").id;
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    mapFields(plain, { overrides: { open: "backlog" } });
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).type).toBe(target);
    expect(harness.server.byId(id).properties["status"]).toBe("in_progress");
    given.entries = [entry("open")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("backlog");
    expect(paired(id)?.vendor).toBe("open");
    expect(paired(id)?.row).toBe("backlog");
    given.entries = [];
    mapBack(2);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1, 2]);
    expect(harness.server.byId(id).type).toBe(linkedType.id);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(paired(id)?.vendor).toBe("open");
    expect(paired(id)?.choice).toBeUndefined();
    expect(sent(given)).toEqual([]);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(paired(id)?.vendor).toBe("open");
    expect(sent(given)).toEqual([]);
  });

  it("does not write an undeclared vendor word when a hidden agreement returns", async () => {
    const there = statusType(
      target,
      "Task",
      [
        ["backlog", "not_started"],
        ["in_progress", "in_progress"],
        ["done", "completed"],
      ],
      {},
      false,
    );
    use(identityOwn, there);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain, { overrides: { open: "backlog" } });
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    given.entries = [entry("open")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("backlog");
    given.entries = [entry("nope", "Renamed")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("backlog");
    expect(harness.server.byId(id).properties["title"]).toBe("Renamed");
    expect(paired(id)?.vendor).toBe("nope");
    given.entries = [];
    mapBack(2);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1, 2]);
    expect(harness.server.byId(id).type).toBe(linkedType.id);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(harness.server.byId(id).properties["title"]).toBe("Renamed");
    expect(harness.problems()).not.toHaveProperty("rewrite:2:older");
    expect(sent(given)).toEqual([]);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(sent(given)).toEqual([]);
    given.entries = [entry("nope", "Renamed again")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["title"]).toBe("Renamed again");
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(sent(given)).toEqual([]);
    expect(harness.problems()).not.toHaveProperty("rewrite:2:older");
    expect(
      Object.values(harness.problems()).some((message) =>
        message.includes("does not declare it"),
      ),
    ).toBe(true);
  });

  it("restores the recorded vendor word, not an older sibling, when a rewrite returns", async () => {
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("in_progress");
    given.entries = [entry("doing")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(paired(id)?.vendor).toBe("doing");
    expect(harness.server.byId(id).properties["status"]).toBe("in_progress");
    given.entries = [];
    mapBack(2);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1, 2]);
    expect(harness.server.byId(id).type).toBe(linkedType.id);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
  });

  it("keeps a local exact word on hold, and an older vendor word does not replace a newer edit", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    harness.server.insert("a:1", { ...base, status: "doing" }, target, "test");
    const given = held(identityOwn, [entry("open")]);
    given.policy = () => ({ firstAgreement: "hold" });
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(given.changes).toEqual([]);

    delete given.policy;
    given.entries = [];
    harness.server.edit(harness.server.row("a:1").id, { status: "open" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    const id = harness.server.row("a:1").id;
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(sent(given)).toEqual([["status"]]);
    harness.server.edit(id, { status: "doing" });
    given.entries = [
      { ...entry("open"), changed_at: "2000-01-01T00:00:00.000Z" },
    ];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it("keeps a populated one-way word when the first vendor word is not a different one", async () => {
    use(identityOwn, mixedTarget);
    mapFields(plain);
    const inserted = harness.server.insert(
      "a:1",
      { ...base, status: "later" },
      target,
      "test",
    );
    const given = held(identityOwn, [entry("done")]);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(inserted.id).properties["status"]).toBe("later");
    expect(given.changes).toEqual([]);
    given.entries = [entry("open")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(inserted.id).properties["status"]).toBe("open");
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
  });

  it("keeps a local clear against an unchanged word, and an unchanged empty entry does not erase a local word", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    const cleared = { ...harness.server.byId(id).properties };
    Reflect.deleteProperty(cleared, "status");
    harness.server.rewrite("a:1", cleared);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties).not.toHaveProperty("status");
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBeUndefined();

    const empty = held(identityOwn, [
      {
        source_id: "a:2",
        properties: {
          title: "Two",
          note: "second",
          link: "https://vendor.test/2",
          vendor_id: "v2",
        },
      },
    ]);
    expect(await harness.twoWay(empty), harness.lines.join("\n")).toBe(0);
    const second = harness.server.row("a:2").id;
    harness.server.edit(second, { status: "doing" });
    expect(await quiet(empty), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(second).properties["status"]).toBe("doing");
    expect(sent(empty)).toEqual([["status"]]);
    expect(empty.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it("writes an answer's status into the row and the stash, and a partial answer changes neither", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { title: "Renamed" });
    given.entries = [];
    given.answer = () => ({
      source_id: "a:1",
      properties: { ...base, title: "Renamed", status: "doing" },
    });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    harness.server.edit(id, { note: "second" });
    given.answer = () => ({
      source_id: "a:1",
      properties: { ...base, title: "Renamed", note: "second" },
    });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");

    const partial = held(identityOwn, [
      {
        source_id: "a:2",
        properties: {
          ...base,
          title: "Other",
          status: "open",
          vendor_id: "v2",
          link: "https://vendor.test/2",
        },
      },
    ]);
    expect(await harness.twoWay(partial)).toBe(0);
    const other = harness.server.row("a:2").id;
    expect(other).not.toBe(id);
    harness.server.edit(other, { title: "Other, renamed" });
    partial.entries = [];
    partial.answer = () => ({
      source_id: "a:2",
      properties: { title: "Other, renamed" },
    });
    expect(await quiet(partial), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(other).properties["status"]).toBe("open");
  });

  it("puts a read-only status back into both the visible field and the stash", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.readOnly = ["status"];
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { status: "doing", [statusLiteralKey]: "doing" });
    given.entries = [];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes).toEqual([]);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
  });

  it("records the status the vendor answered, and an unknown word does not erase a choice", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { status: "doing" });
    given.entries = [];
    given.answer = () => ({
      source_id: "a:1",
      properties: { ...base, status: "doing" },
    });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(paired(id)?.vendor).toBe("doing");
    given.answer = undefined;
    given.entries = [entry("open")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
    expect(paired(id)?.vendor).toBe("open");
    expect(given.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );

    use(collapseOwn, collapseTarget);
    mapFields(plain);
    const mixed = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(mixed)).toBe(0);
    const row = harness.server.row("a:1").id;
    harness.server.edit(row, { status: "blocked" });
    expect(await quiet(mixed)).toBe(0);
    expect(paired(row)?.choice).toBe("blocked");
    mixed.entries = [entry("nope", "Still")];
    expect(await quiet(mixed), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(row).properties["status"]).toBe("blocked");
    expect(paired(row)?.choice).toBe("blocked");
    mixed.entries = [entry("doing", "Still")];
    expect(await quiet(mixed), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(row).properties["status"]).toBe("in_progress");
    expect(paired(row)?.choice).toBeUndefined();
    expect(mixed.changes.every((change) => !change.changed.has("status"))).toBe(
      true,
    );
  });

  it("lands a saved vendor word under the mapping at retry time, and keeps a clear", () => {
    const ownStatus: StatusField = {
      field: "status",
      words: words([
        ["open", "not_started"],
        ["doing", "in_progress"],
        ["done", "completed"],
      ]),
    };
    const there: StatusField = {
      field: "status",
      words: words([
        ["doing", "in_progress"],
        ["done", "completed"],
        ["open", "not_started"],
      ]),
    };
    const mapped = (overrides: Record<string, string>): FieldMap =>
      new FieldMap({
        label: "entry",
        own: "test.entry",
        target,
        kindFields,
        fields: { status: { from: "status" }, title: { from: "title" } },
        overrides,
        ownStatus,
        targetStatus: there,
        heldLink: "vendor_id",
      });
    const first = mapped({ open: "doing" }).entry({
      source_id: "a:1",
      properties: { title: "One", status: "open" },
    }).entry;
    expect(first.properties[statusVendorKey]).toBe("open");
    expect(first.properties[statusLiteralKey]).toBe("doing");
    const saved = keptEntry(first);
    expect(saved.properties[statusVendorKey]).toBe("open");
    const again = mapped({ open: "done" }).entry(saved).entry;
    expect(again.properties[statusLiteralKey]).toBe("done");
    expect(again.properties[statusVendorKey]).toBe("open");
    const cleared = keptEntry({
      source_id: "a:1",
      properties: { title: "One", [statusVendorKey]: null },
    });
    expect(cleared.properties[statusVendorKey]).toBeNull();
    expect(Object.hasOwn(cleared.properties, statusVendorKey)).toBe(true);
  });

  it("sends an exact word a collision elsewhere does not disqualify", async () => {
    use(identityOwn, mixedTarget);
    mapFields(plain);
    const made = harness.server.insert(
      undefined,
      { title: "One", note: "first", status: "doing" },
      "test.entry",
      "person",
    );
    const given = held(identityOwn, []);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    expect(given.changes.some((change) => change.changed.has("status"))).toBe(
      true,
    );
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
    expect(harness.server.byId(made.id).properties["status"]).toBe("doing");
  });

  it("keeps an exact edit on the kind's own type when the vendor word is unchanged", async () => {
    use(identityOwn, mixedTarget);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    expect(harness.server.byId(id).type).toBe(linkedType.id);
    mapFields(plain);
    harness.server.edit(id, { status: "doing" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).type).toBe(linkedType.id);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it("clears a choice withdrawn back to the agreed word, so the return is not left pending", async () => {
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("in_progress");
    harness.server.edit(id, { status: "blocked" });
    expect(await quiet(given)).toBe(0);
    expect(paired(id)?.choice).toBe("blocked");
    harness.server.edit(id, { status: "in_progress" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(paired(id)?.choice).toBeUndefined();
    expect(given.changes).toEqual([]);
    given.entries = [];
    mapBack(2);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.rewritesDone).toEqual([1, 2]);
    expect(harness.server.byId(id).type).toBe(linkedType.id);
    expect(harness.problems()["rewrite:2"]).toBeUndefined();
  });
});

describe("a status set again", () => {
  const start = async (word: string, there = identityTarget) => {
    use(identityOwn, there);
    mapFields(plain);
    const given = held(identityOwn, [entry(word)]);
    expect(await harness.twoWay(given)).toBe(0);
    given.entries = [];
    return { given, id: harness.server.row("a:1").id };
  };

  it.each(["refused", "unreachable", "declined", "left"])(
    "is sent after the first try was %s and undone",
    async (how) => {
      const { given, id } = await start("open");
      harness.server.edit(id, { status: "doing" });
      if (how === "refused") given.refused = new Map([[id, "not now"]]);
      else if (how === "unreachable") given.unreachable = new Set([id]);
      else {
        given.declined = new Set([id]);
        given.leave = how === "left";
      }
      await quiet(given);
      expect(sent(given)).toEqual([["status"]]);
      given.refused = given.unreachable = given.declined = undefined;
      if (how !== "declined") harness.server.edit(id, { status: "open" });
      expect(harness.server.byId(id).properties["status"]).toBe("open");
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(sent(given)).toEqual([]);

      harness.server.edit(id, { status: "doing" });
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(sent(given)).toEqual([["status"]]);
    },
  );

  it("is sent after a refused try gave way to a word the vendor lacks", async () => {
    const { given, id } = await start("done", mixedTarget);
    harness.server.edit(id, { status: "open" });
    given.refused = new Map([[id, "not now"]]);
    await quiet(given);
    given.refused = undefined;
    harness.server.edit(id, { status: "later" });
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([]);

    harness.server.edit(id, { status: "open" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
  });
});

describe("the vendor's word after a send it answered with nothing", () => {
  const listed = [
    ["open", "not_started"],
    ["done", "completed"],
    ["dropped", "canceled"],
  ] as const;
  const own = statusType("test.entry", "Entry", listed);
  const readsBack: Partial<Vendor> = { readBack: { dropped: "done" } };
  const isFiner: Partial<Vendor> = {
    finer: (row, read) =>
      row["status"] === "dropped" && read["status"] === "done"
        ? ["status"]
        : [],
  };
  const sentAs = async (word: string, options: Partial<Vendor> = {}) => {
    use(
      own,
      statusType(
        target,
        "Task",
        [...listed, ["soon", "not_started"]],
        {},
        false,
      ),
    );
    mapFields(plain);
    const given = { ...held(own, [entry("open")]), ...options };
    expect(await harness.twoWay(given)).toBe(0);
    given.entries = [];
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { status: word });
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    return { given, id };
  };

  it("is the word sent, so its change back lands", async () => {
    const { given, id } = await sentAs("done");
    given.entries = [entry("open")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([]);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
  });

  it.each([
    ["as it was sent", "done", {}],
    ["as `readBack` names", "dropped", readsBack],
    ["as `finer` names", "dropped", isFiner],
  ])(
    "is no change when read back %s, so an edit made since stays",
    async (_how, word, options) => {
      const { given, id } = await sentAs(word, options);
      harness.server.edit(id, { status: "soon" });
      given.entries = [entry("done")];
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("soon");
    },
  );

  it("replaces an edit that lost to it", async () => {
    const { given, id } = await sentAs("dropped", isFiner);
    harness.server.edit(id, { status: "done" });
    given.entries = [
      { ...entry("open"), changed_at: "2099-01-01T00:00:00.000Z" },
    ];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.lastRun().summary).toMatch(/conflicts 1/);
    expect(sent(given)).toEqual([]);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
  });

  it("is the word a remake sent", async () => {
    const { given, id } = await sentAs("dropped", readsBack);
    harness.server.trash(id);
    expect(await quiet(given)).toBe(0);
    harness.server.restore(id);
    harness.server.edit(id, { status: "open" });
    given.gone = new Map([[id, "v1-again"]]);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(given.remakes?.at(-1)?.change.changed.has("status")).toBe(true);
    const read = entry("done");
    given.entries = [
      { ...read, properties: { ...read.properties, vendor_id: "v1-again" } },
    ];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
  });
});

describe("status observations across writes and mapping changes", () => {
  it("an owner withdrawing status during replay journal persistence prevents the stale send", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    given.journaled = true;
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { status: "doing" });
    given.entries = [];
    given.pushFail = { id, error: new Error("lost") };
    expect(await quiet(given)).toBe(1);
    harness.server.edit(id, { status: "done" });
    let intervened = false;
    harness.server.beforeAnswer = (req) => {
      if (
        !intervened &&
        req.method === "PUT" &&
        req.path.endsWith("/state") &&
        JSON.stringify(req.body).includes('"status":"done"')
      ) {
        intervened = true;
        harness.server.edit(id, { status: "open" });
      }
    };
    expect(await quiet(given)).toBe(0);
    expect(intervened).toBe(true);
    expect(
      given.changes
        .filter((c) => c.changed.has("status"))
        .map((c) => c.item.properties["status"]),
    ).not.toContain("done");
  });
  it.each(["default", "mapped"])(
    "keeps an undeclared title-answer status out of the %s row",
    async (mapping) => {
      use(identityOwn, identityTarget);
      if (mapping === "mapped") mapFields(plain);
      const given = held(identityOwn, [entry("open")]);
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      harness.server.edit(id, { title: "Renamed" });
      given.entries = [];
      given.answer = () => entry("bogus", "Renamed");
      expect(await quiet(given)).toBe(0);
      expect(
        harness.server
          .requestsTo("PATCH", "/items/" + id)
          .map(
            (r) =>
              (r.body as { properties?: Record<string, unknown> }).properties?.[
                "status"
              ],
          ),
      ).not.toContain("bogus");
    },
  );
  it("restore on the default map never offers an observed status", async () => {
    use(identityOwn, identityTarget);
    const given = held(identityOwn, [entry("done")]);
    given.policy = () => ({ fields: { status: "observe" } });
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    given.entries = [];
    harness.server.trash(id);
    expect(await quiet(given)).toBe(0);
    harness.server.restore(id);
    given.gone = new Map([[id, "again"]]);
    expect(await quiet(given)).toBe(0);
    expect(given.remakes?.at(-1)?.change.changed.has("status")).toBe(false);
  });
  it("returning from a collapse restores the latest vendor word when the old version was the canonical reading", async () => {
    use(collapseOwn, collapseTarget);
    const given = held(collapseOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    given.entries = [entry("waiting")];
    expect(await quiet(given)).toBe(0);
    expect(paired(id)?.vendor).toBe("waiting");
    given.entries = [];
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("waiting");
  });
  it.each(["default", "mapped"])(
    "records a title answer's status so the old word can return on the %s row",
    async (mapping) => {
      use(identityOwn, identityTarget);
      if (mapping === "mapped") mapFields(plain);
      const given = held(identityOwn, [entry("open")]);
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      harness.server.edit(id, { title: "Renamed" });
      given.entries = [];
      given.answer = () => entry("done", "Renamed");
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("done");
      given.answer = undefined;
      given.entries = [entry("open", "Renamed")];
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("open");
    },
  );
  it("an inbound retry can land a vendor word the original target lacked", () => {
    const mapped = (completed: boolean) =>
      new FieldMap({
        label: "entry",
        own: "test.entry",
        target,
        kindFields,
        fields: plain,
        overrides: {},
        ownStatus: { field: "status", words: words([["done", "completed"]]) },
        targetStatus: {
          field: "status",
          words: words(
            completed ? [["done", "completed"]] : [["open", "not_started"]],
          ),
        },
        heldLink: undefined,
      });
    const saved = keptEntry(mapped(false).entry(entry("done")).entry);
    expect(mapped(true).entry(saved).entry.properties["status"]).toBe("done");
  });
  it("the owner's edit to a differently named source status survives return", async () => {
    const there = structuredClone(collapseTarget);
    const status = there.fields["status"];
    if (status === undefined) throw new Error("fixture lacks status");
    there.fields["stage"] = status;
    delete there.fields["status"];
    use(collapseOwn, there);
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields({
      title: { from: "title" },
      note: { from: "note" },
      stage: { from: "status" },
    });
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["stage"]).toBe("in_progress");
    harness.server.edit(id, { stage: "blocked" });
    given.entries = [];
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect([
      harness.server.byId(id).type,
      harness.server.byId(id).properties["stage"],
    ]).toEqual([target, "blocked"]);
  });
  it("first agreement with default policy adopts an exact vendor word", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const id = harness.server.insert(
      "a:1",
      { ...base, status: "doing" },
      target,
      "test",
    ).id;
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
  });
  it("first hold preserves a populated exact status against a vendor clear", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const id = harness.server.insert(
      "a:1",
      { ...base, status: "doing" },
      target,
      "test",
    ).id;
    const given = held(identityOwn, [entry(undefined)]);
    given.policy = () => ({ firstAgreement: "hold" });
    expect(await harness.twoWay(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
  });
  it("forward rewrite holds an intervening own-type choice the destination lacks", async () => {
    use(collapseOwn, collapseTarget);
    const given = held(collapseOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    harness.server.edit(id, { status: "done" });
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    given.entries = [];
    expect(await quiet(given)).toBe(0);
    expect([
      harness.server.byId(id).type,
      harness.server.byId(id).properties["status"],
      harness.server.rewritesDone,
    ]).toEqual([collapseOwn.id, "done", []]);
  });
  it("a status clear the person makes just before an identity rewrite remains to send", async () => {
    use(identityOwn, identityTarget);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    const cleared = { ...harness.server.byId(id).properties };
    delete cleared["status"];
    harness.server.rewrite("a:1", cleared);
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    given.entries = [];
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
  });
  it("a confirmed outbound clear is the last vendor observation", async () => {
    use(identityOwn, identityTarget);
    mapFields(plain);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    const cleared = { ...harness.server.byId(id).properties };
    delete cleared["status"];
    harness.server.rewrite("a:1", cleared);
    given.entries = [];
    given.answer = () => ({
      source_id: "a:1",
      properties: { ...base, status: null },
    });
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    given.entries = [entry("open")];
    given.answer = undefined;
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("open");
  });
});

function keepOnlyMarks(
  row: ReturnType<typeof harness.server.row>,
  vendorStatus?: string,
): void {
  const record = harness.agreement(row.id);
  if (record === undefined) throw new Error("expected an existing agreement");
  Reflect.deleteProperty(record, "paired");
  if (vendorStatus !== undefined) {
    record["vendor"] = {
      ...(record["vendor"] as Record<string, string>),
      status: mark(vendorStatus),
    };
  }
  harness.server.agreements.set(row.id, {
    waiting: false,
    updated_at: row.updated_at,
    record,
  });
}

describe("rewrites of agreements that hold only marks", () => {
  it.each(["done", null])(
    "carries the owner's mapped edit to %s once when moving back",
    async (status) => {
      use(identityOwn, identityTarget);
      const given = held(identityOwn, [entry("open")]);
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      given.entries = [];
      mapFields(plain);
      rewrite(1, 1, "2026-11-22T00:00:00.000Z");
      expect(await quiet(given)).toBe(0);
      const row = harness.server.byId(id);
      keepOnlyMarks(row);
      if (status === null) {
        const properties = { ...row.properties };
        delete properties["status"];
        harness.server.rewrite("a:1", properties);
      } else harness.server.edit(id, { status });
      mapBack(2);
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe(
        status ?? undefined,
      );
      expect(sent(given)).toEqual([["status"]]);
      expect(given.changes[0]?.item.properties["status"]).toBe(
        status ?? undefined,
      );
      expect(await quiet(given)).toBe(0);
      expect(sent(given)).toEqual([]);
    },
  );

  it.each(["open", "done"])(
    "recognises an edit from its local mark when the vendor mark is %s",
    async (vendorStatus) => {
      use(identityOwn, mixedTarget);
      const given = held(identityOwn, [entry("doing")]);
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      given.entries = [];
      mapFields(plain);
      rewrite(1, 1, "2026-11-22T00:00:00.000Z");
      expect(await quiet(given)).toBe(0);
      keepOnlyMarks(harness.server.byId(id), vendorStatus);
      harness.server.edit(id, { status: "open" });
      mapBack(2);
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("open");
      expect(sent(given)).toEqual([["status"]]);
      expect(await quiet(given)).toBe(0);
      expect(sent(given)).toEqual([]);
    },
  );

  it("carries an own-type clear across an exact rewrite once", async () => {
    use(identityOwn, identityTarget);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    keepOnlyMarks(row);
    const cleared = { ...row.properties };
    delete cleared["status"];
    harness.server.rewrite("a:1", cleared);
    given.entries = [];
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).properties["status"]).toBeUndefined();
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBeUndefined();
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).properties["status"]).toBeUndefined();
    expect(sent(given)).toEqual([]);
  });

  it("keeps a settled exact row word when the two older marks differ", async () => {
    use(identityOwn, mixedTarget);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    given.entries = [];
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    keepOnlyMarks(harness.server.byId(id), "open");
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("doing");
    expect(paired(id)?.vendor).toBe("open");
    expect(sent(given)).toEqual([]);
  });

  it("carries a proven clear when the new vocabulary no longer names the previous word", async () => {
    use(identityOwn, identityTarget);
    const given = held(identityOwn, [entry("open")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    keepOnlyMarks(row);
    const cleared = { ...row.properties };
    delete cleared["status"];
    harness.server.rewrite("a:1", cleared);
    const own = statusType(identityOwn.id, "Entry", [["done", "completed"]]);
    use(own, statusType(target, "Task", [["done", "completed"]], {}, false));
    given.kindType = own;
    given.entries = [];
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).properties["status"]).toBeUndefined();
    expect(paired(row.id)?.vendor).toBeUndefined();
    expect(sent(given)).toEqual([["status"]]);
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([]);
  });

  it("restores the original own-type word after a silent round trip through a collapsed target", async () => {
    use(collapseOwn, collapseTarget);
    const given = held(collapseOwn, [entry("waiting")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    keepOnlyMarks(row);
    given.entries = [];
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).properties["status"]).toBe(
      "in_progress",
    );
    expect(sent(given)).toEqual([]);
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).properties["status"]).toBe("waiting");
    expect(sent(given)).toEqual([]);
  });

  it("keeps the last own-row value pending a vendor observation when a projected mark is ambiguous", async () => {
    use(collapseOwn, collapseTarget);
    const given = held(collapseOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    mapFields(plain);
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    given.entries = [entry("waiting")];
    expect(await quiet(given)).toBe(0);
    keepOnlyMarks(harness.server.byId(row.id));
    given.entries = [];
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).type).toBe(collapseOwn.id);
    expect(harness.server.byId(row.id).properties["status"]).toBe("doing");
    expect(paired(row.id)?.vendor).toBeUndefined();
    expect(harness.problems()["rewrite:2:older"]).toContain("status");
    expect(sent(given)).toEqual([]);
    given.entries = [entry("waiting")];
    expect(await quiet(given)).toBe(0);
    given.entries = [];
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(row.id).properties["status"]).toBe("waiting");
    expect(sent(given)).toEqual([]);
  });
});

describe("a source status mapped only to text", () => {
  const textOnly = {
    state: { from: "status" },
    title: { from: "title" },
    note: { from: "note" },
  };

  it("sends a word of the kind's written there, and no other text", async () => {
    use(identityOwn, namedTarget);
    mapFields(textOnly);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const row = harness.server.row("a:1");
    expect(row.properties["state"]).toBe("doing");
    harness.server.edit(row.id, { state: "done" });
    given.entries = [];
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("done");
    harness.server.edit(row.id, { state: "ask Sam", note: "changed" });
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([["note"]]);
    expect(given.changes[0]?.item.properties["note"]).toBe("changed");
    expect(given.changes[0]?.item.properties["status"]).toBeUndefined();
    expect(harness.server.byId(row.id).properties["state"]).toBe("ask Sam");
  });

  it.each(["implicit", "explicit"])(
    "sends one from a text field of the same name under an %s mapping",
    async (mode) => {
      const there = {
        ...namedTarget,
        fields: { ...namedTarget.fields, status: { type: "string" as const } },
      };
      use(identityOwn, there);
      mapFields(plain);
      if (mode === "implicit")
        Reflect.deleteProperty(
          harness.server.mapping.kinds["entry"] ?? {},
          "fields",
        );
      const given = held(identityOwn, [entry("open")]);
      expect(await harness.twoWay(given)).toBe(0);
      const row = harness.server.row("a:1");
      expect(row.properties["status"]).toBe("open");
      harness.server.edit(row.id, { status: "done", note: "other edit" });
      given.entries = [];
      expect(await quiet(given)).toBe(0);
      expect(sent(given)).toEqual([["note", "status"]]);
      expect(given.changes[0]?.item.properties["status"]).toBe("done");
    },
  );

  it("carries one written there just before the kind returns to its own type", async () => {
    use(identityOwn, namedTarget);
    const given = held(identityOwn, [entry("doing")]);
    expect(await harness.twoWay(given)).toBe(0);
    const id = harness.server.row("a:1").id;
    mapFields(textOnly);
    given.entries = [];
    rewrite(1, 1, "2026-11-22T00:00:00.000Z");
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["state"]).toBe("doing");
    harness.server.edit(id, { state: "done", note: "keep me" });
    mapBack(2);
    expect(await quiet(given)).toBe(0);
    expect(harness.server.byId(id).properties["status"]).toBe("done");
    expect(sent(given)).toEqual([["note", "status"]]);
    expect(await quiet(given)).toBe(0);
    expect(sent(given)).toEqual([]);
  });

  it("uses the declared source field on first pull and carries an ordinary field named status", async () => {
    const own = {
      ...identityOwn,
      fields: {
        ...identityOwn.fields,
        phase: {
          type: "status" as const,
          status_values: [
            ...words([
              ["open", "not_started"],
              ["done", "completed"],
            ]),
          ],
        },
        status: { type: "string" as const },
      },
    };
    const there = {
      ...namedTarget,
      fields: { ...namedTarget.fields, status: { type: "string" as const } },
    };
    use(own, there);
    mapFields({
      ...textOnly,
      state: { from: "phase" },
      status: { from: "status" },
    });
    const row = harness.server.insert(
      "a:1",
      { ...base, state: "done", status: "owner's text" },
      target,
      "test",
    );
    const given = held(own, [
      {
        source_id: "a:1",
        properties: { ...base, phase: "open", status: "vendor text" },
      },
    ]);
    given.kindFields = [...kindFields, "phase"];
    given.policy = () => ({ firstAgreement: "preserve" });
    expect(await harness.twoWay(given)).toBe(0);
    expect(sent(given)).toEqual([["status", "phase"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("owner's text");
    expect(given.changes[0]?.item.properties["phase"]).toBe("done");
    expect(harness.server.byId(row.id).properties["state"]).toBe("done");
  });

  it.each(["update", "remake"])(
    "settles the status of a journalled %s whose field the mapping has moved",
    async (operation) => {
      use(identityOwn, namedTarget);
      mapFields({ ...textOnly, status: { from: "status" } });
      const given = held(identityOwn, [entry("open")]);
      given.journaled = true;
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      given.entries = [];
      if (operation === "remake") {
        harness.server.trash(id);
        expect(await quiet(given)).toBe(0);
        harness.server.restore(id);
        given.gone = new Map([[id, "v1-again"]]);
        given.remakeFail = { id, error: new Error("lost answer") };
      } else {
        given.pushFail = { id, error: new Error("lost answer") };
      }
      harness.server.edit(id, { status: "done", note: "changed" });
      expect(await quiet(given)).toBe(1);
      mapFields(textOnly, { version: 2 });
      expect(await quiet(given)).toBe(0);
      const change =
        operation === "remake"
          ? given.remakes?.at(-1)?.change
          : given.changes[0];
      expect(change?.item.properties["status"]).toBe(
        operation === "remake" ? "done" : "open",
      );
      expect(change?.item.properties["note"]).toBe("changed");
      const link = operation === "remake" ? "v1-again" : "v1";
      given.entries = [
        {
          source_id: "a:1",
          properties: {
            ...base,
            note: "changed",
            status: "done",
            vendor_id: link,
          },
        },
      ];
      for (let run = 0; run < 2; run += 1) {
        expect(await quiet(given)).toBe(0);
        expect(sent(given)).toEqual([]);
        expect(harness.server.byId(id).properties["state"]).toBe("done");
        expect(harness.problems()).toEqual({});
      }
    },
  );
});

describe("the cost of an exact status", () => {
  it("does not walk the vocabulary for a title-only edit", () => {
    const listed: StatusField["words"][number][] = [];
    for (let index = 0; index < 100; index += 1) {
      listed.push({
        value: `word-${String(index)}`,
        group:
          index < 40 ? "not_started" : index < 80 ? "in_progress" : "completed",
      });
    }
    listed.push({ value: "constructor", group: "completed" });
    let reads = 0;
    const counted = new Proxy(listed, {
      get(words, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
        return Reflect.get(words, key, receiver) as unknown;
      },
    });
    const map = new FieldMap({
      label: "entry",
      own: "test.entry",
      target,
      kindFields,
      fields: { status: { from: "status" }, title: { from: "title" } },
      overrides: {},
      ownStatus: { field: "status", words: counted },
      targetStatus: { field: "status", words: counted },
      heldLink: undefined,
    });
    const agreement = {
      vendor: { title: mark("One") },
      marfa: { title: mark("Two") },
      state: "active" as const,
    };
    expect(map.exactLiteral("word-0")).toBe(true);
    expect(map.exactLiteral("constructor")).toBe(true);
    const initialReads = reads;
    expect(initialReads).toBeGreaterThan(0);
    expect(initialReads).toBeLessThanOrEqual(2 * listed.length);
    for (let index = 0; index < 50; index += 1) {
      const narrowed = narrowStatus({
        map,
        properties: { title: "Renamed", status: "word-0" },
        agreement,
        changed: ["title"],
        editedAt: "2026-11-22T00:00:00.000Z",
        carriable: () => true,
      });
      expect(narrowed.changed).toEqual(["title"]);
    }
    expect(reads).toBe(initialReads);
  });
});

describe.each(["paired", "marks only"])(
  "returning a row with %s",
  (agreement) => {
    async function mapped(
      own: TypeDefinition,
      there: TypeDefinition,
      status?: string,
    ) {
      use(own, there);
      const given = held(own, [entry(status)]);
      expect(await harness.twoWay(given)).toBe(0);
      const id = harness.server.row("a:1").id;
      given.entries = [];
      mapFields(plain);
      rewrite(1, 1, "2026-11-22T00:00:00.000Z");
      expect(await quiet(given)).toBe(0);
      const row = harness.server.byId(id);
      if (agreement === "marks only") keepOnlyMarks(row);
      return { given, id };
    }

    it("sends an exact edit made from an empty mapped status once", async () => {
      const { given, id } = await mapped(identityOwn, identityTarget);
      expect(harness.server.byId(id).properties["status"]).toBeUndefined();
      harness.server.edit(id, { status: "done" });
      mapBack(2);
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("done");
      expect(sent(given)).toEqual([["status"]]);
      expect(given.changes[0]?.item.properties["status"]).toBe("done");
      expect(await quiet(given)).toBe(0);
      expect(sent(given)).toEqual([]);
    });

    it("holds a return that cannot represent the owner's new status group", async () => {
      const { given, id } = await mapped(collapseOwn, collapseTarget, "open");
      expect(harness.server.byId(id).properties["status"]).toBe("not_started");
      harness.server.edit(id, { status: "canceled" });
      mapBack(2);
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("canceled");
      expect(harness.server.byId(id).type).toBe(collapseTarget.id);
      expect(sent(given)).toEqual([]);
      expect(harness.server.rewritesDone).not.toContain(2);
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("canceled");
      expect(sent(given)).toEqual([]);
    });

    it("finds the empty mapped status after more than one page of item history", async () => {
      const { given, id } = await mapped(identityOwn, identityTarget);
      for (let version = 0; version < 201; version++)
        harness.server.edit(id, { title: String(version) });
      harness.server.edit(id, { title: base.title });
      if (agreement === "marks only") keepOnlyMarks(harness.server.byId(id));
      harness.server.edit(id, { status: "done" });
      mapBack(2);
      expect(await quiet(given)).toBe(0);
      expect(harness.server.byId(id).properties["status"]).toBe("done");
      expect(sent(given)).toEqual([["status"]]);
    });

    it.each([
      {
        mapping: "identity",
        initial: undefined,
        edit: undefined,
        expected: undefined,
        held: false,
        writes: 0,
      },
      {
        mapping: "identity",
        initial: "done",
        edit: undefined,
        expected: "done",
        held: false,
        writes: 0,
      },
      {
        mapping: "identity",
        initial: "doing",
        edit: "done",
        expected: "done",
        held: false,
        writes: 1,
      },
      {
        mapping: "identity",
        initial: "done",
        edit: null,
        expected: undefined,
        held: false,
        writes: 1,
      },
      {
        mapping: "collapse",
        initial: "waiting",
        edit: undefined,
        expected: "waiting",
        held: false,
        writes: 0,
      },
      {
        mapping: "collapse",
        initial: "open",
        edit: "backlog",
        expected: "backlog",
        held: true,
        writes: 0,
      },
      {
        mapping: "collapse",
        initial: "open",
        edit: null,
        expected: "open",
        held: false,
        writes: 0,
      },
    ])(
      "returns a $mapping mapping from $initial after edit $edit",
      async (one) => {
        const own = one.mapping === "identity" ? identityOwn : collapseOwn;
        const there =
          one.mapping === "identity" ? identityTarget : collapseTarget;
        const { given, id } = await mapped(own, there, one.initial);
        if (one.edit === null) {
          const properties = { ...harness.server.byId(id).properties };
          delete properties["status"];
          harness.server.rewrite("a:1", properties);
        } else if (one.edit !== undefined)
          harness.server.edit(id, { status: one.edit });
        mapBack(2);
        expect(await quiet(given)).toBe(0);
        const row = harness.server.byId(id);
        expect(row.type).toBe(one.held ? there.id : own.id);
        expect(row.properties["status"]).toBe(one.expected);
        expect(sent(given)).toEqual(one.writes ? [["status"]] : []);
        expect(await quiet(given)).toBe(0);
        expect(sent(given)).toEqual([]);
      },
    );
  },
);

it("does not infer a vendor clear or an edit from missing status marks alone", async () => {
  use(identityOwn, identityTarget);
  const given = held(identityOwn, [entry("done")]);
  expect(await harness.twoWay(given)).toBe(0);
  const id = harness.server.row("a:1").id;
  given.entries = [];
  mapFields(plain);
  rewrite(1, 1, "2026-11-22T00:00:00.000Z");
  expect(await quiet(given)).toBe(0);
  keepOnlyMarks(harness.server.byId(id));
  const agreement = harness.server.agreements.get(id);
  if (!agreement) throw new Error("expected a row agreement");
  for (const side of ["marfa", "vendor"])
    delete (agreement.record[side] as Record<string, string>)["status"];
  mapBack(2);
  expect(await quiet(given)).toBe(0);
  expect(harness.server.byId(id).properties["status"]).toBe("done");
  expect(paired(id)?.vendor).toBeUndefined();
  expect(sent(given)).toEqual([]);
});

describe("a finer status", () => {
  const finer = (
    row: Readonly<Record<string, unknown>>,
    one: Readonly<Record<string, unknown>>,
  ): string[] =>
    row["status"] === "doing" && one["status"] === "open" ? ["status"] : [];

  beforeEach(() => {
    use(identityOwn, identityTarget);
  });

  async function clearedWith(
    given: Vendor,
    fields: Record<string, FieldSource> = plain,
  ): Promise<string> {
    mapFields(fields);
    expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
    const { id } = harness.server.row("a:1");
    harness.server.edit(id, { status: "doing" });
    harness.server.states.clear();
    harness.server.agreements.clear();
    return id;
  }

  it("is replaced by the vendor's word where the kind names none", async () => {
    const given = held(identityOwn, [entry("open")]);
    await clearedWith(given);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("open");
  });

  it("stays through a mapping onto another type, and the next read writes nothing", async () => {
    const given = { ...held(identityOwn, [entry("open")]), finer };
    const id = await clearedWith(given);
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(given.changes).toEqual([]);
    expect(paired(id)).toMatchObject({
      vendor: "open",
      row: "doing",
      base: "doing",
    });
    expect(paired(id)?.choice).toBeUndefined();

    const patches = (): number =>
      harness.server.requestsTo("PATCH", `/items/${id}`).length;
    const before = patches();
    expect(await quiet(given)).toBe(0);
    expect(await quiet(given)).toBe(0);
    expect(patches()).toBe(before);
    expect(given.changes).toEqual([]);
  });

  it("gives way to a real change at the vendor, and sends an edit made in Marfa", async () => {
    const given = { ...held(identityOwn, [entry("open")]), finer };
    const id = await clearedWith(given);
    expect(await quiet(given)).toBe(0);

    given.entries = [entry("done")];
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("done");
    expect(given.changes).toEqual([]);

    given.entries = [entry("open")];
    expect(await quiet(given)).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("open");

    harness.server.edit(id, { status: "doing" });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(sent(given)).toEqual([["status"]]);
    expect(given.changes[0]?.item.properties["status"]).toBe("doing");
  });

  it.each([
    ["the vendor's", 60_000, "doing", []],
    ["Marfa's", -60_000, "done", [["status"]]],
  ])(
    "leaves a conflict over the word to the later change, here %s",
    async (_later, offset, word, carried) => {
      const given = { ...held(identityOwn, [entry("open")]), finer };
      const id = await clearedWith(given);
      expect(await quiet(given)).toBe(0);
      harness.server.edit(id, { status: "done" });
      const edited = harness.server.row("a:1").updated_at;
      given.entries = [
        {
          ...entry("doing"),
          changed_at: new Date(Date.parse(edited) + offset).toISOString(),
        },
      ];
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(harness.server.row("a:1").properties["status"]).toBe(word);
      expect(sent(given)).toEqual(carried);
    },
  );

  it.each([
    ["the vendor's", "2099-01-01T00:00:00.000Z", "open", []],
    ["Marfa's", "2000-01-01T00:00:00.000Z", "doing", [["status"]]],
  ])(
    "leaves a conflict over a covered word to the later change, here %s",
    async (_later, changedAt, word, carried) => {
      const given = { ...held(identityOwn, [entry("done")]), finer };
      mapFields(plain);
      expect(await harness.twoWay(given), harness.lines.join("\n")).toBe(0);
      harness.server.edit(harness.server.row("a:1").id, { status: "doing" });
      given.entries = [{ ...entry("open"), changed_at: changedAt }];
      expect(await quiet(given), harness.lines.join("\n")).toBe(0);
      expect(harness.server.row("a:1").properties["status"]).toBe(word);
      expect(sent(given)).toEqual(carried);
      expect(harness.lastRun().summary).toMatch(/conflicts 1/);
    },
  );

  it("takes a reopening where the vendor's agreed word was not the row's", async () => {
    const given = { ...held(identityOwn, [entry("open")]), finer };
    const id = await clearedWith(given);
    expect(await quiet(given)).toBe(0);
    const record = harness.agreement(id) as {
      vendor: Record<string, string>;
      paired: PairedStatus;
    };
    record.vendor["status"] = mark("done");
    record.paired.vendor = "done";
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("open");
    expect(sent(given)).toEqual([]);
  });

  it("ignores a field the mapping drops, and fails the run for a name the kind lacks", async () => {
    const given = {
      ...held(identityOwn, [entry("open")]),
      finer: (
        row: Readonly<Record<string, unknown>>,
        one: Readonly<Record<string, unknown>>,
      ) => [...finer(row, one), "note"],
    };
    await clearedWith(given, {
      title: { from: "title" },
      status: { from: "status" },
    });
    expect(await quiet(given), harness.lines.join("\n")).toBe(0);
    expect(harness.server.row("a:1").properties["status"]).toBe("doing");

    given.finer = () => ["state"];
    expect(await quiet(given)).toBe(1);
    expect(harness.lastRun().error).toContain("undeclared finer field state");
  });
});
