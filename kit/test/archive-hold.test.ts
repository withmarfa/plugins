import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  defineConnector,
  type RunContext,
  type SettingsDeclaration,
} from "../src/define.js";
import { archivesOverHold } from "../src/holds.js";
import { ConfigurationError, checkDefinition } from "../src/environment.js";
import { start } from "./installed.js";
import { Harness, linkedType, noteType, testType } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const confirm = "test_confirm_archives";
const settings = [
  { name: confirm, label: "Confirm archives", kind: "text" },
] as const satisfies SettingsDeclaration;

type Context = RunContext<typeof settings>;

const names = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, at) => `e${String(from + at)}`);

// A vendor holding entries of a kind that holds its archives, and of one that
// does not, which names `gone` as deleted on each run.
function fixture(
  options: {
    hold?: boolean;
    linked?: boolean;
    name?: string;
    archived?: (properties: Readonly<Record<string, unknown>>) => boolean;
  } = {},
) {
  const kind = options.linked === true ? linkedType : testType;
  const entry = (name: string) => ({
    source_id: name,
    properties: { title: name, vendor_id: name },
  });
  let read = async (context: Context): Promise<void> => {
    await context.upsert(kind.id, held.map(entry));
    await context.archive(kind.id, gone);
  };
  let held: string[] = [];
  let gone: string[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        type: kind,
        ...(options.name !== undefined && { name: options.name }),
        fields: ["title", "vendor_id"],
        ...(options.hold !== false && { holdArchives: true }),
        ...(options.archived !== undefined && { archived: options.archived }),
      },
    ],
    run: (context) => read(context),
  });
  const once = (values: Record<string, unknown> = { [confirm]: undefined }) =>
    start(connector, harness.runtime(["--once"], values));
  const state = (name: string) => {
    const row = harness.server.rows.find(
      (one) => one.type === kind.id && one.source_id === name,
    );
    return row?.state;
  };
  return {
    kind,
    once,
    state,
    active: (list: readonly string[]) =>
      list.filter((name) => state(name) === "active").length,
    vendor: (next: { held?: string[]; gone?: string[] }) => {
      held = next.held ?? [];
      gone = next.gone ?? [];
    },
    reads: (next: (context: Context) => Promise<void>) => {
      read = next;
    },
    entry,
  };
}

const held = (): string | undefined => harness.problems()["archives-held"];
const value = (): string => {
  const match = /test_confirm_archives=(\S+) for one run/.exec(held() ?? "");
  if (match?.[1] === undefined)
    throw new Error(`no value in ${String(held())}`);
  return match[1];
};

it("archives at once for a kind that does not hold its archives", async () => {
  const f = fixture({ hold: false });
  f.vendor({ held: names(0, 40) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 40))).toBe(10);
  expect(held()).toBeUndefined();
  expect(harness.kept()["releasing"]).toBeUndefined();
});

it.each([false, true])(
  "holds 30 of 40 archives, writes the rest of the run, then archives them once confirmed (linked %s)",
  async (linked) => {
    const f = fixture({ linked });
    f.vendor({ held: names(0, 40) });
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    f.vendor({ held: [...names(30, 40), "e40"], gone: names(0, 30) });
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(f.active(names(0, 30))).toBe(30);
    expect(f.state("e40")).toBe("active");
    // The rest of the run is written.
    expect(held()).toContain("30 of the 41 active Entry rows");
    expect(held()).toContain("test_confirm_archives=30:");
    // Held again while the vendor keeps saying so, with the same value.
    const first = value();
    expect(await f.once()).toBe(0);
    expect(value()).toBe(first);
    expect(f.active(names(0, 30))).toBe(30);
    expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(
      0,
    );
    expect(f.active(names(0, 30))).toBe(0);
    expect(held()).toBeUndefined();
    expect(harness.kept()["releasing"]).toBeUndefined();
    expect(harness.kept()["confirmed"]).toEqual({ archives: first });
  },
);

it("lets a setting left after its batch release no later batch", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 80) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 80), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.active(names(0, 30))).toBe(0);
  // The vendor reports the same names again and 22 more: the old value
  // stays set.
  f.vendor({ held: names(52, 80), gone: names(0, 52) });
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.active(names(30, 52))).toBe(22);
  expect(held()).toContain("22 of the 50 active Entry rows");
  expect(held()).toContain(
    `test_confirm_archives is ${first}, which was set for an earlier batch`,
  );
  expect(value()).not.toBe(first);
});

it("lets a value set for a batch that returned before any run used it confirm nothing later", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();
  // The vendor sends the rows again before the first run with the value.
  f.vendor({ held: names(0, 40) });
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(held()).toBeUndefined();
  // Weeks later the same rows go again, with the value still set.
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.active(names(0, 30))).toBe(30);
  expect(held()).toContain("30 of the 40 active Entry rows");
  expect(held()).toContain(
    `test_confirm_archives is ${first}, which was set for an earlier batch`,
  );
  expect(value()).not.toBe(first);
});

it("holds the same members again once released and returned", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();
  expect(await f.once({ [confirm]: first })).toBe(0);
  // The owner restores them, and the vendor still reports them gone.
  for (const name of names(0, 30))
    harness.server.transition(harness.server.row(name).id, "active");
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.active(names(0, 30))).toBe(30);
  expect(value()).not.toBe(first);
});

it("refuses a value that names another batch", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once({ [confirm]: "30:000000000000" })).toBe(0);
  expect(f.active(names(0, 30))).toBe(30);
  expect(held()).toContain(
    "test_confirm_archives is 30:000000000000, which names another batch",
  );
});

it("holds again a batch that grew after its value was given", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();
  f.vendor({ held: names(31, 40), gone: names(0, 31) });
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.active(names(0, 31))).toBe(31);
  expect(held()).toContain("31 of the 40 active Entry rows");
  expect(value()).not.toBe(first);
});

it.each([
  { size: 20, gone: 19, holds: false },
  { size: 21, gone: 20, holds: false },
  { size: 100, gone: 25, holds: false },
  { size: 100, gone: 26, holds: true },
  { size: 100, gone: 30, holds: true },
  { size: 6, gone: 5, holds: false },
  { size: 6, gone: 6, holds: true },
  { size: 1, gone: 1, holds: true },
  { size: 20, gone: 20, holds: true },
  { size: 21, gone: 21, holds: true },
])(
  "of $size rows, holds $gone gone at once: $holds",
  async ({ size, gone, holds }) => {
    const f = fixture();
    f.vendor({ held: names(0, size) });
    expect(await f.once()).toBe(0);
    f.vendor({ held: names(gone, size), gone: names(0, gone) });
    expect(await f.once()).toBe(0);
    expect(f.active(names(0, gone))).toBe(holds ? gone : 0);
    expect(held() !== undefined).toBe(holds);
  },
);

it.each([
  [0, 0, false],
  [0, 6, false],
  [5, 6, false],
  [6, 6, true],
  [20, 20, true],
  [26, 100, true],
  [25, 100, false],
  [21, 40, true],
  [30, 200, false],
  [100, 10_000, false],
  [101, 10_000, true],
  [40, 40, true],
])("holds %i archives of %i active rows: %s", (count, size, holds) => {
  expect(archivesOverHold(count, size)).toBe(holds);
});

it("never holds a kind with no active rows", async () => {
  const f = fixture();
  expect(await f.once()).toBe(0);
  f.vendor({ gone: names(0, 6) });
  expect(await f.once()).toBe(0);
  expect(held()).toBeUndefined();
  expect(harness.kept()["gathered"]).toBeUndefined();
});

it("holds more than 100 archives of a large kind whatever their share, and none fewer", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 2000) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  f.vendor({ held: names(100, 2000), gone: names(0, 100) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(held()).toBeUndefined();
  expect(f.active(names(0, 100))).toBe(0);
  f.vendor({ held: names(101, 2000), gone: names(100, 201) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(held()).toContain("101 of the 1900 active Entry rows");
  expect(f.active(names(100, 201))).toBe(101);
});

it("holds a small kind that would lose every row, then archives it once confirmed", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 6) });
  expect(await f.once()).toBe(0);
  f.vendor({ gone: names(0, 6) });
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 6))).toBe(6);
  expect(held()).toContain("6 of the 6 active Entry rows");
  expect(held()).toContain("test_confirm_archives=6:");
  const first = value();
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 6))).toBe(0);
  expect(held()).toBeUndefined();
  expect(harness.kept()["confirmed"]).toEqual({ archives: first });
});

it.each([true, false])(
  "archives confirmed deletes at once, whatever their number (holds %s)",
  async (hold) => {
    const f = fixture({ hold });
    f.vendor({ held: names(0, 40) });
    expect(await f.once()).toBe(0);
    let during = -1;
    f.reads(async (context) => {
      await context.archive(testType.id, names(0, 40), { confirmed: true });
      during = f.active(names(0, 40));
    });
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(during).toBe(0);
    expect(held()).toBeUndefined();
    expect(harness.kept()["confirmed"]).toBeUndefined();
  },
);

it("still holds and counts the archives beside confirmed ones", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 60) });
  expect(await f.once()).toBe(0);
  f.reads(async (context) => {
    await context.archive(testType.id, names(0, 30));
    await context.forScope("A").archive(testType.id, names(25, 40), {
      confirmed: true,
    });
  });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(25, 40))).toBe(0);
  expect(f.active(names(0, 25))).toBe(25);
  expect(held()).toContain("25 of the 45 active Entry rows");
});

it("takes a confirmed archive out of what an earlier run gathered", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.reads((context) => context.archive(testType.id, names(0, 30)));
  expect(await f.once()).toBe(0);
  expect(held()).toContain("30 of the 40 active Entry rows");
  const first = value();

  f.reads((context) =>
    context.archive(testType.id, names(0, 5), { confirmed: true }),
  );
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 40))).toBe(35);
  expect(held()).toContain("25 of the 35 active Entry rows");
  expect(value()).not.toBe(first);

  // Restored, one that was confirmed is not archived with those still held.
  harness.server.transition(harness.server.row("e0").id, "active");
  f.reads(() => Promise.resolve());
  expect(await f.once({ [confirm]: value() })).toBe(0);
  expect(f.state("e0")).toBe("active");
  expect(f.active(names(5, 30))).toBe(0);
});

it("archives some of a small kind at once, and holds the last of it", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 6) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: ["e5"], gone: names(0, 5) });
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 6))).toBe(1);
  expect(held()).toBeUndefined();
  f.vendor({ gone: ["e5"] });
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 6))).toBe(1);
  expect(held()).toContain("1 of the 1 active Entry rows");
});

it("counts only active rows the archives name", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 100) });
  expect(await f.once()).toBe(0);
  for (const name of names(0, 10))
    harness.server.transition(harness.server.row(name).id, "archived");
  // 10 already archived, 20 Marfa never held, 22 active: under the hold.
  f.vendor({
    held: names(32, 100),
    gone: [...names(0, 32), ...names(200, 220)],
  });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(held()).toBeUndefined();
  expect(f.active(names(0, 32))).toBe(0);
});

it("counts archives from two scopes together, and keeps their hashes over a failure", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  let fail = true;
  f.reads(async (context) => {
    const a = context.forScope("A");
    await a.archive(testType.id, names(0, 15));
    await a.state.checkpoint("A", { cursor: 1 });
    const b = context.forScope("B");
    await b.archive(testType.id, names(15, 30));
    await b.state.checkpoint("B", { cursor: 1 });
    if (fail) throw new Error("vendor went away");
  });
  // A stop writes none of them and keeps their keys only as hashes.
  expect(await f.once()).toBe(1);
  expect(f.active(names(0, 30))).toBe(30);
  expect(harness.kept()["releasing"]).toBeUndefined();
  expect(harness.kept()["gathered"]).toBeDefined();
  expect(JSON.stringify(harness.kept())).not.toContain('"e0"');
  // A run that reports them again counts both scopes' together.
  fail = false;
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 30))).toBe(30);
  expect(held()).toContain("30 of the 40 active Entry rows");
  expect(await f.once({ [confirm]: value() })).toBe(0);
  expect(f.active(names(0, 30))).toBe(0);
});

it.each([true, false])(
  "archives a deletion reported once before a checkpoint, though a later page failed (holds %s)",
  async (hold) => {
    const f = fixture({ hold });
    f.vendor({ held: names(0, 40) });
    expect(await f.once()).toBe(0);
    let fail = true;
    f.reads(async (context) => {
      const scope = context.forScope("A");
      if (scope.state.get("page") === undefined) {
        await scope.archive(testType.id, ["e0"]);
        await scope.state.checkpoint("page", 1);
      }
      if (fail) throw new Error("vendor went away");
    });
    expect(await f.once()).toBe(1);
    expect(JSON.stringify(harness.kept())).not.toContain('"e0"');
    // The resumed run reads from the checkpoint, past the deletion.
    fail = false;
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    expect(f.state("e0")).toBe("archived");
    expect(harness.kept()["gathered"]).toBeUndefined();
  },
);

it("releases a held batch by its value on a later run that does not report it", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  // A cursor reader reports the deletions once.
  let gone = names(0, 30);
  f.reads(async (context) => {
    await context.archive(testType.id, gone);
    gone = [];
  });
  expect(await f.once()).toBe(0);
  const first = value();
  expect(f.active(names(0, 30))).toBe(30);
  expect(JSON.stringify(harness.kept())).not.toContain('"e0"');
  // Held again, with the same value, on a run that reports nothing.
  expect(await f.once()).toBe(0);
  expect(value()).toBe(first);
  expect(f.active(names(0, 30))).toBe(30);
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 30))).toBe(0);
  expect(held()).toBeUndefined();
  expect(harness.kept()["gathered"]).toBeUndefined();
});

it("ends a held batch on a later run once the vendor sends its rows again", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.reads(async (context) => {
    await context.archive(testType.id, names(0, 30));
  });
  expect(await f.once()).toBe(0);
  expect(held()).toBeDefined();
  f.reads(async (context) => {
    await context.upsert(testType.id, names(0, 30).map(f.entry));
  });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(held()).toBeUndefined();
  expect(harness.kept()["gathered"]).toBeUndefined();
  f.reads(() => Promise.resolve());
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 40))).toBe(40);
  expect(held()).toBeUndefined();
});

it("keeps the last of a held batch until a value names it, however few are left", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();

  // A read that takes several runs finds the rest a page at a time.
  f.vendor({ held: names(0, 20) });
  expect(await f.once({ [confirm]: first })).toBe(0);
  expect(f.active(names(0, 40))).toBe(40);
  expect(value()).toMatch(/^10:/);
  expect(held()).toContain(`is ${first}, which names another batch`);

  f.vendor({ held: names(20, 28) });
  expect(await f.once()).toBe(0);
  expect(held()).toMatch(
    /^Set test_confirm_archives=2:\S+ for one run to archive them\. The next scheduled run uses it, and `marfa plugins run test` starts one at once\. test reports 2 of the 40 active Entry rows gone, which is what is left of a batch held earlier, so none is archived and the rest of the run is written\. If they are not gone, the hold ends once test sends them again\.$/,
  );

  f.vendor({ held: ["e28"] });
  expect(await f.once()).toBe(0);
  expect(held()).toMatch(
    /^Set test_confirm_archives=1:\S+ for one run to archive it\. The next scheduled run uses it, and `marfa plugins run test` starts one at once\. test reports 1 of the 40 active Entry rows gone, which is what is left of a batch held earlier, so it is not archived and the rest of the run is written\. If it is not gone, the hold ends once test sends it again\.$/,
  );
  const last = value();
  f.vendor({});
  expect(await f.once()).toBe(0);
  expect(value()).toBe(last);
  expect(f.active(names(0, 40))).toBe(40);

  expect(await f.once({ [confirm]: last }), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 40))).toBe(39);
  expect(f.state("e29")).toBe("archived");
  expect(held()).toBeUndefined();
  expect(harness.kept()["unconfirmed"]).toBeUndefined();
});

it("archives a small batch at once again in the run that finds the vendor has all of a held one", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(0, 37), gone: names(37, 40) });
  expect(await f.once()).toBe(0);
  expect(held()).toBeUndefined();
  expect(f.active(names(0, 37))).toBe(37);
  expect(f.active(names(37, 40))).toBe(0);
});

it("keeps the last of a held batch over a run that fails, and while its kind is off", async () => {
  const f = fixture({ linked: true, name: "entry" });
  const map = (enabled: boolean) => {
    harness.server.mapping.kinds["entry"] = {
      enabled,
      target_type: f.kind.id,
    };
  };
  map(true);
  f.vendor({ held: names(0, 40) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  f.reads(async (context) => {
    const scope = context.forScope("A");
    await scope.upsert(f.kind.id, names(0, 28).map(f.entry));
    await scope.state.checkpoint("page", 1);
    throw new Error("vendor went away");
  });
  expect(await f.once()).toBe(1);
  f.reads(() => Promise.resolve());
  map(false);
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  map(true);
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 40))).toBe(40);
  expect(value()).toMatch(/^2:/);
});

it("says which kinds are over the limit and which hold the last of an earlier batch", async () => {
  harness.server.grants = {
    type_permissions: { [testType.id]: "write", [noteType.id]: "write" },
  };
  const entries = (from: number, to: number) =>
    names(from, to).map((name) => ({
      source_id: name,
      properties: { title: name, vendor_id: name },
    }));
  let read = async (context: Context): Promise<void> => {
    await context.upsert(testType.id, entries(0, 40));
    await context.upsert(noteType.id, entries(40, 80));
  };
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [testType, noteType].map((type) => ({
      type,
      fields: ["title", "vendor_id"],
      holdArchives: true,
    })),
    run: (context) => read(context),
  });
  const once = () =>
    start(connector, harness.runtime(["--once"], { [confirm]: undefined }));
  expect(await once(), harness.lines.join("\n")).toBe(0);
  read = (context) => context.archive(testType.id, names(0, 30));
  expect(await once()).toBe(0);
  read = async (context) => {
    await context.upsert(testType.id, entries(0, 29));
    await context.archive(noteType.id, names(40, 65));
  };
  expect(await once()).toBe(0);
  expect(held()).toContain(
    "test reports 1 of the 40 active Entry rows and 25 of the 40 active Note rows gone, which is every active row of a kind, more than 20 rows and a quarter of one, more than 100 rows, or what is left of a batch held earlier, so none is archived",
  );
  expect(value()).toMatch(/^26:/);
});

it.each([true, false])(
  "takes out of a held batch what the vendor still has, with no upsert (scoped %s)",
  async (scoped) => {
    const f = fixture();
    f.vendor({ held: names(0, 40) });
    expect(await f.once()).toBe(0);
    f.vendor({ held: names(30, 40), gone: names(0, 30) });
    expect(await f.once(), harness.lines.join("\n")).toBe(0);
    const first = value();

    const known: string[][] = [];
    f.reads((context) => {
      const run = scoped ? context.forScope("all") : context;
      known.push([...run.archivesHeld(testType.id, names(0, 40))]);
      run.stillThere(testType.id, ["e0"]);
      return Promise.resolve();
    });
    expect(await f.once({ [confirm]: first })).toBe(0);
    const second = value();
    expect(second).toMatch(/^29:/);
    expect(f.active(names(0, 30))).toBe(30);
    expect(await f.once({ [confirm]: second })).toBe(0);
    expect(f.state("e0")).toBe("active");
    expect(f.active(names(1, 30))).toBe(0);
    expect(known).toEqual([names(0, 30), names(1, 30)]);
  },
);

it("holds an archive named after the vendor was said to have it, and keeps a purge named before", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.reads(async (context) => {
    await context.purge(testType.id, ["e0"]);
    context.stillThere(testType.id, names(0, 2));
    await context.archive(testType.id, ["e1"]);
  });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.state("e0")).toBeUndefined();
  expect(f.state("e1")).toBe("archived");
});

it("drops a held archive the vendor sends again", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.reads(async (context) => {
    await context.archive(testType.id, names(0, 30));
    await context.upsert(testType.id, names(0, 10).map(f.entry));
  });
  // 20 still held, under the limit, are archived; the 10 sent stay.
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 10))).toBe(10);
  expect(f.active(names(10, 30))).toBe(0);
  expect(held()).toBeUndefined();
});

it("finishes a confirmed batch a stop cut short, without asking again", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();
  let transitions = 0;
  const transition = harness.server.transition.bind(harness.server);
  harness.server.transition = (...args) => {
    transitions += 1;
    if (transitions === 10) harness.stop();
    return transition(...args);
  };
  await f.once({ [confirm]: first });
  harness.server.transition = transition;
  const left = f.active(names(0, 30));
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThan(30);
  expect(harness.kept()["confirmed"]).toEqual({ archives: first });
  // The setting is still there, and spent; the rest is written uncounted,
  // before the run writes anything else or reads the vendor.
  let atRead = -1;
  f.reads(() => {
    atRead = f.active(names(0, 30));
    return Promise.resolve();
  });
  expect(await f.once({ [confirm]: first }), harness.lines.join("\n")).toBe(0);
  expect(atRead).toBe(0);
  expect(f.active(names(0, 30))).toBe(0);
  expect(held()).toBeUndefined();
  expect(harness.kept()["releasing"]).toBeUndefined();
});

it("finishes a confirmed batch a stop cut short before the next run's first write", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  f.vendor({ held: names(30, 40), gone: names(0, 30) });
  expect(await f.once()).toBe(0);
  const first = value();
  let transitions = 0;
  const transition = harness.server.transition.bind(harness.server);
  harness.server.transition = (...args) => {
    transitions += 1;
    if (transitions === 10) harness.stop();
    return transition(...args);
  };
  await f.once({ [confirm]: first });
  harness.server.transition = transition;
  // The owner clears the setting, and the vendor's next read fails.
  f.reads(() => Promise.reject(new Error("vendor went away")));
  expect(await f.once()).toBe(1);
  expect(f.active(names(0, 30))).toBe(0);
  expect(harness.kept()["releasing"]).toBeUndefined();
});

it("gathers a run's archives in work that grows with their number, not its square", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 40) });
  expect(await f.once()).toBe(0);
  const scanned = async (count: number): Promise<number> => {
    f.reads(async (context) => {
      await context.archive(testType.id, names(1000, 1000 + count));
    });
    // Elements every linear search looks through while the run goes.
    let elements = 0;
    const original = Array.prototype.includes;
    const includes = vi
      .spyOn(Array.prototype, "includes")
      .mockImplementation(function (
        this: unknown[],
        ...args: Parameters<typeof original>
      ) {
        elements += this.length;
        return original.apply(this, args);
      });
    try {
      expect(await f.once()).toBe(0);
    } finally {
      includes.mockRestore();
    }
    return elements;
  };
  const small = await scanned(500);
  const large = await scanned(5000);
  expect(large).toBeLessThan(small * 20);
});

it("refuses a kind that holds its archives without its setting", () => {
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings: [],
    types: [
      { type: testType, fields: ["title", "vendor_id"], holdArchives: true },
    ],
    run: () => Promise.resolve(),
  });
  expect(() => {
    checkDefinition(connector);
  }).toThrow(ConfigurationError);
  expect(() => {
    checkDefinition(connector);
  }).toThrow(
    "the setting test_confirm_archives, which it does not declare, since a kind holds its archives",
  );
});

// The run's reads of a kind's active rows, by the rows each page asked for.
function listed(): number[] {
  return harness.server
    .requestsTo("GET", "/items")
    .filter(
      (request) =>
        request.query.get("type") === testType.id &&
        request.query.get("state") === "active",
    )
    .map((request) => Number(request.query.get("limit")));
}

it("lists at most two rows to archive one row of a large kind", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 300) });
  expect(await f.once()).toBe(0);
  harness.server.requests = [];
  f.vendor({ held: names(1, 300), gone: ["e0"] });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.state("e0")).toBe("archived");
  expect(held()).toBeUndefined();
  // One read of the kind, asked for two rows: the one archived and one more.
  expect(listed()).toEqual([2]);
});

it("lists the whole kind when the quarter rule needs the total", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 300) });
  expect(await f.once()).toBe(0);
  harness.server.requests = [];
  f.vendor({ held: names(21, 300), gone: names(0, 21) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.active(names(0, 21))).toBe(0);
  expect(held()).toBeUndefined();
  expect(listed().at(-1)).toBe(500);
});

it("holds the last rows of a kind though more than a batch were listed first", async () => {
  const f = fixture();
  f.vendor({ held: names(0, 3) });
  expect(await f.once()).toBe(0);
  f.vendor({ gone: names(0, 3) });
  expect(await f.once()).toBe(0);
  expect(f.active(names(0, 3))).toBe(3);
  expect(held()).toContain("3 of the 3 active Entry rows");
});

it("holds one connector emptying its kind when another maps onto the same linked type", async () => {
  const f = fixture({ linked: true, name: "entry" });
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: f.kind.id,
  };
  f.vendor({ held: names(0, 3) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  for (const name of names(100, 110)) {
    harness.server.insert(
      name,
      { title: name, vendor_id: name },
      f.kind.id,
      "other",
    );
  }
  harness.server.connectorSources.add("other");
  let listed = 0;
  f.reads(async (context) => {
    listed = (await context.held(f.kind.id)).rows.length;
    await context.archive(f.kind.id, names(0, 3));
  });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(listed).toBe(13);
  expect(f.active(names(0, 3))).toBe(3);
  expect(held()).toContain("3 of the 3 active Entry rows");
});

it("holds one connector emptying a two-way kind another connector also maps onto", async () => {
  const target = "common.task";
  harness.server.installType({
    id: target,
    label: "Task",
    link_field: "vendor_id",
    fields: {
      title: { type: "string", required: true },
      vendor_id: { type: "string" },
    },
  });
  // The key may read the shared type, so the listing includes the other
  // connector's rows. The key's type map stays the kind's own type.
  harness.server.listReadableSources = true;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    owner_items: true,
  };
  const entry = (name: string) => ({
    source_id: name,
    properties: { title: name, vendor_id: name },
  });
  let gone: string[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        name: "entry",
        type: linkedType,
        direction: "both",
        fields: ["title", "vendor_id"],
        holdArchives: true,
      },
    ],
    run: async (context) => {
      if (gone.length === 0)
        await context.upsert(linkedType.id, names(0, 3).map(entry));
      else await context.archive(linkedType.id, gone);
    },
    onChange: () => Promise.resolve(undefined),
  });
  const once = () => start(connector, harness.runtime(["--once"]));
  expect(await once(), harness.lines.join("\n")).toBe(0);
  for (const name of names(100, 110)) {
    harness.server.insert(
      name,
      { title: name, vendor_id: name },
      target,
      "other",
    );
  }
  harness.server.connectorSources.add("other");
  const row = (name: string) =>
    harness.server.rows.find((one) => one.source_id === name);
  expect(row("e0")?.type).toBe(target);
  gone = names(0, 3);
  expect(await once(), harness.lines.join("\n")).toBe(0);
  expect(names(0, 3).every((name) => row(name)?.state === "active")).toBe(true);
  expect(held()).toContain("3 of the 3 active Entry rows");
});

it("holds emptying a two-way kind when the other source is not an installed plugin", async () => {
  const target = "common.task";
  harness.server.installType({
    id: target,
    label: "Task",
    link_field: "vendor_id",
    fields: {
      title: { type: "string", required: true },
      vendor_id: { type: "string" },
    },
  });
  harness.server.listReadableSources = true;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    owner_items: true,
  };
  const entry = (name: string) => ({
    source_id: name,
    properties: { title: name, vendor_id: name },
  });
  let gone: string[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        name: "entry",
        type: linkedType,
        direction: "both",
        fields: ["title", "vendor_id"],
        holdArchives: true,
      },
    ],
    run: async (context) => {
      if (gone.length === 0)
        await context.upsert(linkedType.id, names(0, 3).map(entry));
      else await context.archive(linkedType.id, gone);
    },
    onChange: () => Promise.resolve(undefined),
  });
  expect(await start(connector, harness.runtime(["--once"]))).toBe(0);
  const kept = [
    ["state", (source: string) => harness.server.states.set(source, {})],
    ["claim", (source: string) => harness.server.claimedSources.add(source)],
    [
      "registration",
      (source: string) => harness.server.registrationSources.add(source),
    ],
    ["endpoint", (source: string) => harness.server.inboundSources.add(source)],
  ] as const;
  kept.forEach(([, mark], index) => {
    const source = `kept${String(index)}`;
    mark(source);
    for (const name of names(100 + index * 10, 110 + index * 10)) {
      harness.server.insert(
        name,
        { title: name, vendor_id: name },
        target,
        source,
      );
    }
  });
  gone = names(0, 3);
  expect(
    await start(connector, harness.runtime(["--once"])),
    harness.lines.join("\n"),
  ).toBe(0);
  const row = (name: string) =>
    harness.server.rows.find((one) => one.source_id === name);
  expect(names(0, 3).every((name) => row(name)?.state === "active")).toBe(true);
  expect(held()).toContain("3 of the 3 active Entry rows");
});

it("holds emptying a two-way kind when the server does not list held sources", async () => {
  const target = "common.task";
  harness.server.installType({
    id: target,
    label: "Task",
    link_field: "vendor_id",
    fields: {
      title: { type: "string", required: true },
      vendor_id: { type: "string" },
    },
  });
  harness.server.listReadableSources = true;
  harness.server.omitHeldSources = true;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    owner_items: true,
  };
  const entry = (name: string) => ({
    source_id: name,
    properties: { title: name, vendor_id: name },
  });
  let gone: string[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        name: "entry",
        type: linkedType,
        direction: "both",
        fields: ["title", "vendor_id"],
        holdArchives: true,
      },
    ],
    run: async (context) => {
      if (gone.length === 0)
        await context.upsert(linkedType.id, names(0, 3).map(entry));
      else await context.archive(linkedType.id, gone);
    },
    onChange: () => Promise.resolve(undefined),
  });
  expect(await start(connector, harness.runtime(["--once"]))).toBe(0);
  harness.server.states.set("kept", {});
  for (const name of names(100, 110)) {
    harness.server.insert(
      name,
      { title: name, vendor_id: name },
      target,
      "kept",
    );
  }
  gone = names(0, 3);
  expect(
    await start(connector, harness.runtime(["--once"])),
    harness.lines.join("\n"),
  ).toBe(0);
  const row = (name: string) =>
    harness.server.rows.find((one) => one.source_id === name);
  expect(names(0, 3).every((name) => row(name)?.state === "active")).toBe(true);
  expect(held()).toContain("3 of the 3 active Entry rows");
});

it("leaves another connector's row when a short listing would write the batch", async () => {
  const f = fixture({ linked: true });
  f.vendor({ held: names(0, 5) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  harness.server.connectorSources.add("other");
  harness.server.insert(
    "theirs",
    { title: "Theirs", vendor_id: "theirs" },
    f.kind.id,
    "other",
  );
  f.vendor({ held: names(0, 5), gone: ["theirs"] });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.state("theirs")).toBe("active");
  expect(f.active(names(0, 5))).toBe(5);
  expect(held()).toBeUndefined();
});

it("archives this connector's row and not another's when more of its own remain", async () => {
  const f = fixture({ linked: true });
  f.vendor({ held: names(0, 5) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  harness.server.connectorSources.add("other");
  harness.server.insert(
    "theirs",
    { title: "Theirs", vendor_id: "theirs" },
    f.kind.id,
    "other",
  );
  // e4 sorts after the short page, so the listing that stops early never sees it.
  f.vendor({ held: names(0, 4), gone: ["e4", "theirs"] });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.state("e4")).toBe("archived");
  expect(f.state("theirs")).toBe("active");
  expect(f.active(names(0, 4))).toBe(4);
  expect(held()).toBeUndefined();
});

it("archives a row the owner made on the kind's own type", async () => {
  const f = fixture({ linked: true });
  f.vendor({ held: names(0, 2) });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  harness.server.insert(
    "made",
    { title: "Made", vendor_id: "made" },
    f.kind.id,
    "person",
  );
  harness.server.connectorSources.add("other");
  for (const name of names(100, 110)) {
    harness.server.insert(
      name,
      { title: name, vendor_id: name },
      f.kind.id,
      "other",
    );
  }
  f.vendor({ held: names(0, 2), gone: ["made"] });
  expect(await f.once(), harness.lines.join("\n")).toBe(0);
  expect(f.state("made")).toBe("archived");
  expect(f.active(names(0, 2))).toBe(2);
  expect(f.active(names(100, 110))).toBe(10);
  expect(held()).toBeUndefined();
});

it("archives the connector's rows when the owner's linked rows are not a connector's source", async () => {
  const target = "common.task";
  harness.server.installType({
    id: target,
    label: "Task",
    link_field: "vendor_id",
    fields: {
      title: { type: "string", required: true },
      vendor_id: { type: "string" },
    },
  });
  harness.server.listReadableSources = true;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    owner_items: true,
  };
  const entry = (name: string) => ({
    source_id: name,
    properties: { title: name, vendor_id: name },
  });
  let gone: string[] = [];
  const connector = defineConnector({
    name: "test",
    source: "test",
    settings,
    types: [
      {
        name: "entry",
        type: linkedType,
        direction: "both",
        fields: ["title", "vendor_id"],
        holdArchives: true,
      },
    ],
    run: async (context) => {
      if (gone.length === 0)
        await context.upsert(linkedType.id, names(0, 3).map(entry));
      else await context.archive(linkedType.id, gone);
    },
    onChange: () => Promise.resolve(undefined),
  });
  expect(await start(connector, harness.runtime(["--once"]))).toBe(0);
  for (const name of names(100, 110)) {
    harness.server.insert(
      name,
      { title: name, vendor_id: name },
      target,
      "owner",
    );
  }
  gone = names(0, 3);
  expect(
    await start(connector, harness.runtime(["--once"])),
    harness.lines.join("\n"),
  ).toBe(0);
  const row = (name: string) =>
    harness.server.rows.find((one) => one.source_id === name);
  expect(names(0, 3).every((name) => row(name)?.state === "archived")).toBe(
    true,
  );
  expect(row("e100")?.state).toBe("active");
  expect(held()).toBeUndefined();
});

it.each([false, true])(
  "archives at once what the vendor sends as archived, and holds only what is gone, linked=%s",
  async (linked) => {
    const { kind, entry, reads, once, state, active, vendor } = fixture({
      linked,
      archived: ({ title }) => title === "put away",
    });
    const all = names(0, 500);
    vendor({ held: all });
    expect(await once()).toBe(0);

    const gone = names(0, 150);
    let away: string[] = [];
    reads(async (context) => {
      for (const name of away) {
        const { source_id, properties } = entry(name);
        await context.upsert(kind.id, [
          { source_id, properties: { ...properties, title: "put away" } },
        ]);
        await context.archive(kind.id, [name]);
      }
      await context.archive(kind.id, gone);
    });
    const values = new Set<string>();
    // As a listing that takes several runs puts more away in each.
    for (const to of [270, 300, 300]) {
      away = names(150, to);
      expect(await once()).toBe(0);
      expect(active(away)).toBe(0);
      expect(active(gone)).toBe(150);
      values.add(value());
    }
    expect(values.size).toBe(1);

    expect(await once({ [confirm]: [...values][0] })).toBe(0);
    expect(active(gone)).toBe(0);
    expect(held()).toBeUndefined();

    reads((context) => context.upsert(kind.id, [entry("e200")]));
    expect(await once()).toBe(0);
    expect(state("e200")).toBe("active");
    reads((context) => context.archive(kind.id, names(200, 201)));
    expect(await once()).toBe(0);
    expect(state("e200")).toBe("archived");
  },
);

it("counts an archive of a row the vendor sent as archived in an earlier run and then deleted", async () => {
  const { kind, reads, once, active, vendor, entry } = fixture({
    archived: ({ title }) => title === "put away",
  });
  const gone = names(0, 150);
  vendor({ held: names(0, 400) });
  expect(await once()).toBe(0);
  reads((context) =>
    context.upsert(
      kind.id,
      gone.map((name) => ({
        ...entry(name),
        properties: { title: "put away", vendor_id: name },
      })),
    ),
  );
  expect(await once()).toBe(0);
  reads((context) => context.archive(kind.id, gone));
  expect(await once()).toBe(0);
  expect(active(gone)).toBe(150);
  expect(held()).toContain("150 of the 400");
});
