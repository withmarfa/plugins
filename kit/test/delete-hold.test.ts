import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type SettingsDeclaration,
} from "../src/define.js";
import {
  confirmationOf,
  confirmSetting,
  Holds,
  overHold,
  type Deleting,
  type KeptHolds,
} from "../src/holds.js";
import { start } from "./installed.js";
import { Harness, linkedType } from "./harness.js";

describe("confirmationOf", () => {
  it("is the same for the same batch in any order", () => {
    expect(confirmationOf(3, ["a:1", "b:1", "c:1"], undefined)).toBe(
      confirmationOf(3, ["c:1", "a:1", "b:1"], undefined),
    );
  });

  it("differs for other members, another count or another spent value", () => {
    const value = confirmationOf(3, ["a:1", "b:1", "c:1"], undefined);
    expect(value).toMatch(/^3:[0-9a-f]{12}$/);
    expect(confirmationOf(3, ["a:1", "b:1", "d:1"], undefined)).not.toBe(value);
    expect(confirmationOf(3, ["a:1", "b:1", "c:2"], undefined)).not.toBe(value);
    expect(confirmationOf(3, ["a:1", "b:1", "c:1"], value)).not.toBe(value);
  });

  it("names the setting after the connector", () => {
    expect(confirmSetting("google-calendar", "deletes")).toBe(
      "google_calendar_confirm_deletes",
    );
  });

  it.each([
    [20, 20, false],
    [21, 21, true],
    [25, 100, false],
    [26, 100, true],
    [21, 40, true],
    [30, 200, false],
    [100, 10_000, false],
    [101, 10_000, true],
    [101, 100_000, true],
  ])("holds %i of %i: %s", (count, size, holds) => {
    expect(overHold(count, size)).toBe(holds);
  });
});

describe("a released batch", () => {
  const setting = "test_confirm_deletes";
  // One run's preflight: what it keeps, or the value the hold asks for.
  const preflight = (
    deletes: readonly Deleting[],
    stored: KeptHolds,
    given?: string,
  ): KeptHolds | string => {
    const holds = new Holds({
      connector: "test",
      vendor: "Test Vendor",
      settings: [{ name: setting, label: "Confirm deletes", kind: "text" }],
      env: { [setting]: given },
      archiving: new Map(),
      stored,
      info: () => undefined,
      condition: () => undefined,
    });
    try {
      holds.holdDeletes({
        vendor: "Test Vendor",
        things: "bookmarks",
        from: [{ where: "in the library", size: 60, deletes }],
      });
    } catch (error) {
      return /=(\S+) for/.exec((error as Error).message)?.[1] ?? "";
    }
    holds.preflighted();
    return holds.kept();
  };
  const bookmarks = (count: number) =>
    Array.from({ length: count }, (_, at) => `bookmark:${String(at)}`);
  const folder = (takes: readonly string[]): Deleting => ({
    id: "folder:1",
    takes,
  });
  const release = (batch: readonly Deleting[]): KeptHolds => {
    const value = preflight(batch, {});
    if (typeof value !== "string") throw new Error("nothing was held");
    const kept = preflight(batch, {}, value);
    if (typeof kept === "string") throw new Error("the value released nothing");
    return kept;
  };

  it("covers a delete whose cascade has shrunk, and not one whose cascade has grown", () => {
    const released = release([folder(bookmarks(40))]);
    expect(preflight([folder(bookmarks(30))], released)).toBeTypeOf("object");
    expect(preflight([folder(bookmarks(41))], released)).toMatch(/^42:/);
  });

  it("covers no purge of what was confirmed as a trash", () => {
    const of = (trashed: boolean): Deleting[] =>
      bookmarks(30).map((id) => ({ id, trashed }));
    const released = release(of(true));
    expect(preflight(of(true), released)).toBeTypeOf("object");
    expect(preflight(of(false), released)).toMatch(/^30:/);
  });

  it("is over for each delete once a run no longer names it", () => {
    const batch = bookmarks(60).map((id) => ({ id }));
    const released = release(batch);
    const rest = preflight(batch.slice(30), released) as KeptHolds;
    expect(preflight(batch.slice(30), rest)).toBeTypeOf("object");
    expect(preflight(batch, rest)).toMatch(/^30:/);
    expect(preflight([], rest)).not.toHaveProperty("releasedDeletes");
  });
});

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const confirm = "test_confirm_deletes";
const settings = [
  { name: confirm, label: "Confirm deletes", kind: "text" },
] as const satisfies SettingsDeclaration;

// A vendor of `size` entries in one folder, where deleting an entry also
// deletes the children its `note` counts.
function fixture(
  options: {
    size?: number;
    declared?: boolean;
    operation?: (change: Change) => string;
  } = {},
) {
  let size = options.size ?? 40;
  let reads = 0;
  const deleted: string[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: options.declared === false ? [] : settings,
    types: [{ type: linkedType, fields: ["title", "note", "vendor_id"] }],
    async run(context) {
      reads += 1;
      if (reads > 1) return;
      await context.upsert(
        linkedType.id,
        Array.from({ length: size }, (_, at) => {
          const name = `e${String(at)}`;
          return {
            source_id: name,
            properties: { title: name, vendor_id: name },
          };
        }),
      );
    },
    preflight(inventory, context) {
      const changes: Change[] = [...inventory.trashes, ...inventory.purges];
      context.holdDeletes({
        vendor: "Test Vendor",
        things: "entries",
        from: [
          {
            where: "in Inbox",
            size,
            deletes: changes.map((change) => ({
              id: change.item.source_id ?? change.item.id,
              count: 1 + Number(change.item.properties["note"] ?? 0),
              trashed: change.kind === "trashed",
              ...(options.operation !== undefined && {
                operation: options.operation(change),
              }),
            })),
          },
        ],
      });
      return Promise.resolve();
    },
    onChange(change) {
      if (change.kind === "trashed" || change.kind === "purged")
        deleted.push(change.item.source_id ?? change.item.id);
      return Promise.resolve(undefined);
    },
  });
  return {
    deleted,
    reads: () => reads,
    size: (next: number) => {
      size = next;
    },
    once: (values: Record<string, unknown> = { [confirm]: undefined }) =>
      start(connector, harness.runtime(["--once"], values)),
  };
}

const trash = (from: number, to: number): void => {
  for (let at = from; at < to; at += 1)
    harness.server.trash(harness.server.row(`e${String(at)}`).id);
};
const held = (): string | undefined => harness.problems()["deletes-held"];
const value = (): string => {
  const match = /test_confirm_deletes=(\S+) for one run/.exec(held() ?? "");
  if (match?.[1] === undefined)
    throw new Error(`no value in ${String(held())}`);
  return match[1];
};

it("holds a batch its cascades make large, sends nothing and reads nothing, then sends it once confirmed", async () => {
  const f = fixture({ size: 100 });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  // Three entries, each taking ten children with it: 33 of 100.
  for (const name of ["e0", "e1", "e2"]) {
    const row = harness.server.row(name);
    row.properties["note"] = "10";
    harness.server.trash(row.id);
  }
  const reads = f.reads();
  expect(await f.once()).toBe(1);
  expect(f.deleted).toEqual([]);
  expect(f.reads()).toBe(reads);
  expect(held()).toContain(
    "would delete 33 of the 100 entries in Inbox in Test Vendor",
  );
  expect(held()).toContain("restore the trashed rows in Marfa");
  expect(held()).toContain("test_confirm_deletes=33:");
  const first = value();
  expect(await f.once()).toBe(1);
  expect(value()).toBe(first);
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(f.deleted.sort()).toEqual(["e0", "e1", "e2"]);
  expect(held()).toBeUndefined();
  expect(harness.kept()["confirmed"]).toEqual({ deletes: first });
});

it("holds more than 100 deletes of a very large whole, and no more than 100", async () => {
  const f = fixture({ size: 210 });
  expect(await f.once()).toBe(0);
  f.size(10_000);
  trash(0, 100);
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.deleted).toHaveLength(100);
  expect(held()).toBeUndefined();
  trash(100, 201);
  expect(await f.once()).toBe(1);
  expect(f.deleted).toHaveLength(100);
  expect(held()).toContain(
    "would delete 101 of the 10000 entries in Inbox in Test Vendor",
  );
  expect(held()).toContain("or more than 100 entries");
  const first = value();
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(f.deleted).toHaveLength(201);
});

it("lets a value left after its batch release no later batch", async () => {
  const f = fixture({ size: 100 });
  expect(await f.once()).toBe(0);
  trash(0, 30);
  expect(await f.once()).toBe(1);
  const first = value();
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.deleted).toHaveLength(30);
  f.size(70);
  trash(30, 60);
  expect(await f.once({ [confirm]: first })).toBe(1);
  expect(f.deleted).toHaveLength(30);
  expect(held()).toContain(
    `test_confirm_deletes is ${first}, which was set for an earlier batch`,
  );
});

it("holds again a batch that grew after its value was given", async () => {
  const f = fixture({ size: 100 });
  expect(await f.once()).toBe(0);
  trash(0, 30);
  expect(await f.once()).toBe(1);
  const first = value();
  trash(30, 31);
  expect(await f.once({ [confirm]: first })).toBe(1);
  expect(f.deleted).toEqual([]);
  expect(held()).toContain("31 of the 100 entries");
  expect(held()).toContain("which names another batch");
});

it("spends a value its batch never used, so the same rows trashed again are held again", async () => {
  const f = fixture({ size: 100 });
  expect(await f.once()).toBe(0);
  trash(0, 30);
  expect(await f.once()).toBe(1);
  const first = value();
  for (let at = 0; at < 30; at += 1)
    harness.server.restore(harness.server.row(`e${String(at)}`).id);
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(harness.kept()["confirmed"]).toEqual({ deletes: first });
  trash(0, 30);
  expect(await f.once({ [confirm]: first })).toBe(1);
  expect(f.deleted).toEqual([]);
  expect(value()).not.toBe(first);
  expect(held()).toContain(
    `test_confirm_deletes is ${first}, which was set for an earlier batch`,
  );
});

it("releases the batch a value was set for in the run that holds it, and spends that value", async () => {
  const f = fixture({ size: 100 });
  expect(await f.once()).toBe(0);
  trash(0, 30);
  expect(await f.once()).toBe(1);
  const first = value();
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(f.deleted).toHaveLength(30);
  expect(harness.kept()["confirmed"]).toEqual({ deletes: first });
  f.size(70);
  trash(30, 60);
  expect(await f.once({ [confirm]: first })).toBe(1);
  const second = value();
  expect(await f.once({ [confirm]: second }), harness.lines.join("\n")).toBe(0);
  expect(f.deleted).toHaveLength(60);
  expect(harness.kept()["confirmed"]).toEqual({ deletes: second });
});

it("lets a value for a batch of trashes release no purge of the same rows", async () => {
  const f = fixture({ size: 21 });
  expect(await f.once()).toBe(0);
  trash(0, 21);
  expect(await f.once()).toBe(1);
  const trashes = value();
  for (let at = 0; at < 21; at += 1) harness.server.purge(`e${String(at)}`);
  expect(await f.once({ [confirm]: trashes })).toBe(1);
  expect(f.deleted).toEqual([]);
  expect(held()).toContain("which names another batch");
  const purges = value();
  expect(purges).not.toBe(trashes);
  expect(await f.once({ [confirm]: purges }), harness.lines.join("\n")).toBe(0);
  expect(f.deleted).toHaveLength(21);
});

it("lets a value for one operation release no other the connector names", async () => {
  let operation = "trash";
  const f = fixture({ size: 21, operation: () => operation });
  expect(await f.once()).toBe(0);
  for (let at = 0; at < 21; at += 1) harness.server.purge(`e${String(at)}`);
  expect(await f.once()).toBe(1);
  expect(held()).toContain("21 by trash");
  const asTrash = value();
  operation = "purge";
  expect(await f.once({ [confirm]: asTrash })).toBe(1);
  expect(f.deleted).toEqual([]);
  expect(held()).toContain("21 by purge");
  const asPurge = value();
  expect(asPurge).not.toBe(asTrash);
  expect(await f.once({ [confirm]: asPurge })).toBe(0);
  expect(f.deleted).toHaveLength(21);
});

it.each([
  { size: 20, trashed: 20, holds: false },
  { size: 21, trashed: 21, holds: true },
  { size: 100, trashed: 25, holds: false },
  { size: 100, trashed: 26, holds: true },
])(
  "of $size entries, holds $trashed deleted at once: $holds",
  async ({ size, trashed, holds }) => {
    const f = fixture({ size });
    expect(await f.once()).toBe(0);
    trash(0, trashed);
    expect(await f.once()).toBe(holds ? 1 : 0);
    expect(f.deleted).toHaveLength(holds ? 0 : trashed);
    expect(held() !== undefined).toBe(holds);
  },
);

it("refuses a connector that does not declare its setting", async () => {
  const f = fixture({ size: 40, declared: false });
  expect(await f.once({})).toBe(1);
  expect(f.reads()).toBe(0);
  expect(harness.lines.join("\n")).toContain(
    "holdDeletes needs the setting test_confirm_deletes, which it does not declare",
  );
  expect(f.deleted).toEqual([]);
});

it("hands preflight and onChange the same context, which a connector keys by", async () => {
  const seen = new WeakSet<object>();
  const sent: boolean[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [{ type: linkedType, fields: ["title", "note", "vendor_id"] }],
    async run(context) {
      await context.upsert(linkedType.id, [
        { source_id: "e0", properties: { title: "e0", vendor_id: "e0" } },
      ]);
    },
    preflight(_inventory, context) {
      seen.add(context);
      return Promise.resolve();
    },
    onChange(change, context) {
      if (change.kind === "trashed") sent.push(seen.has(context));
      return Promise.resolve(undefined);
    },
  });
  const once = () =>
    start(connector, harness.runtime(["--once"], { [confirm]: undefined }));
  expect(await once()).toBe(0);
  harness.server.trash(harness.server.row("e0").id);
  expect(await once(), harness.lines.join("\n")).toBe(0);
  expect(sent).toEqual([true]);
});
