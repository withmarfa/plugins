import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Entry, RunContext, SettingsDeclaration } from "../src/define.js";
import {
  fitsJournal,
  readJournal,
  type WaitingRow,
} from "../src/inbound-retry.js";
import { Harness, linkedType, testType, vendor } from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

type Context = RunContext<SettingsDeclaration>;

const good: Entry = { source_id: "good", properties: { title: "Good" } };
const bad: Entry = { source_id: "bad", properties: { title: "Too long" } };

const waiting = (): WaitingRow[] | undefined =>
  harness.kept()["waitingRows"] as WaitingRow[] | undefined;
const state = () => harness.kept()["state"];
const titleOf = (id: string): unknown =>
  harness.server.rows.find((row) => row.source_id === id)?.properties["title"];

function refuse(id = "bad", code = "invalid_properties"): void {
  harness.server.entryRefusals.set(id, {
    status: 400,
    code,
    message: "title is too long",
  });
}

// Refuses every write that would give a row this title.
function refuseTitle(title: string): void {
  harness.server.beforeAnswer = ({ method, path, body }) => {
    const { properties } = (body ?? {}) as Partial<Entry>;
    if (method === "PATCH" && properties?.["title"] === title)
      harness.server.refuseNext(`PATCH ${path}`, 400, "invalid_properties");
  };
}

async function run(
  read: (context: Context) => Promise<void>,
  code = 0,
): Promise<void> {
  const held = vendor();
  held.read = read;
  expect(await harness.once(held), harness.lines.join("\n")).toBe(code);
}

const sends =
  (entries: readonly Entry[], page?: number) =>
  async (context: Context): Promise<void> => {
    await context.upsert(testType.id, entries);
    if (page !== undefined) context.state.set("page", page);
  };

describe("a row Marfa refuses for its values", () => {
  it("waits outside a scope while the progress moves, and lands once Marfa takes it", async () => {
    refuse();
    await run(sends([good, bad], 1));
    expect(state()).toEqual({ page: 1 });
    expect(titleOf("good")).toBe("Good");
    expect(harness.problems()).toEqual({
      "refused:bad": expect.stringContaining("title is too long") as string,
    });

    await run(sends([], 2));
    expect(state()).toEqual({ page: 2 });
    expect(waiting()).toHaveLength(1);
    expect(harness.problems()).toHaveProperty(["refused:bad"]);

    harness.server.entryRefusals.clear();
    await run(sends([], 3));
    expect(titleOf("bad")).toBe("Too long");
    expect(waiting()).toBeUndefined();
    expect(harness.problems()).toEqual({});
  });

  it("waits in a scope while its checkpoints commit", async () => {
    refuse();
    await run(async (context) => {
      const scope = context.forScope("A");
      await scope.upsert(testType.id, [good, bad]);
      expect(await scope.state.checkpoint("page", 1)).toEqual({
        committed: true,
      });
      expect(scope.waiting(testType.id).map(({ key }) => key)).toEqual(["bad"]);
      throw new Error("the vendor stopped");
    }, 1);
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toHaveLength(1);

    harness.server.entryRefusals.clear();
    await run(sends([]));
    expect(titleOf("bad")).toBe("Too long");
  });

  it("is kept as it was sent, whatever the connector does with its entry", async () => {
    refuse();
    const entry = { source_id: "bad", properties: { title: "Too long" } };
    harness.server.beforeAnswer = ({ path }) => {
      if (path === "/items/bulk") entry.properties.title = "Mutated";
    };
    await run(sends([entry]));
    expect(waiting()?.[0]?.entry?.properties).toEqual({ title: "Too long" });
  });

  it("is one of a page where all are refused, and the run goes on", async () => {
    refuse();
    refuse("other");
    await run(sends([bad, { ...good, source_id: "other" }], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toHaveLength(2);
  });

  it("does not stop the page it is on where Marfa refuses the page whole", async () => {
    harness.server.refuseNext(
      "POST /items/bulk",
      400,
      "invalid_properties",
      "a number is not exact",
      undefined,
      { index: 0 },
    );
    await run(sends([bad, good], 1));
    expect(state()).toEqual({ page: 1 });
    expect(titleOf("good")).toBe("Good");
    expect(waiting()).toHaveLength(1);
  });

  it("gives way to a later entry of its row, and not to an earlier one", async () => {
    refuse();
    const at = (day: number): string => `2026-09-0${String(day)}T00:00:00.000Z`;
    await run(sends([{ ...bad, changed_at: at(3) }]));
    harness.server.entryRefusals.clear();
    await run(
      sends([{ ...bad, properties: { title: "Earlier" }, changed_at: at(2) }]),
    );
    expect(waiting()).toHaveLength(1);
    await run(sends([]));
    expect(titleOf("bad")).toBe("Too long");

    refuseTitle("Too long again");
    await run(
      sends([
        { ...bad, properties: { title: "Too long again" }, changed_at: at(4) },
      ]),
    );
    expect(waiting()).toHaveLength(1);
    await run(
      sends([{ ...bad, properties: { title: "Later" }, changed_at: at(5) }]),
    );
    expect(waiting()).toBeUndefined();
    expect(titleOf("bad")).toBe("Later");
  });

  it("keeps waiting where its retry meets another refusal, which holds nothing", async () => {
    refuse();
    await run(sends([bad, { ...bad, source_id: "more" }]));
    refuse("bad", "unknown");
    await run(sends([], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()).toHaveLength(1);
  });

  it("is still there after a run that fails", async () => {
    refuse();
    await run(sends([bad]));
    harness.server.entryRefusals.clear();
    harness.server.refuseNext("POST /items/bulk", 503, "service_unavailable");
    await run(sends([]), 1);
    expect(waiting()).toHaveLength(1);
    await run(sends([]));
    expect(titleOf("bad")).toBe("Too long");
  });

  it("lands archived where the vendor holds it archived", async () => {
    const held = vendor();
    held.archivedWhen = ({ note }) => note === "archived";
    held.entries = [{ ...bad, properties: { title: "T", note: "archived" } }];
    held.archived = ["bad"];
    refuse();
    expect(await harness.once(held)).toBe(0);
    expect(waiting()).toHaveLength(1);
    held.entries = [];
    held.archived = [];
    harness.server.entryRefusals.clear();
    expect(await harness.once(held)).toBe(0);
    expect(harness.server.row("bad").state).toBe("archived");
  });
});

describe("a waiting row is let go", () => {
  it.each(["archive", "purge"] as const)(
    "by an %s of it, whether or not it reached Marfa",
    async (operation) => {
      refuse();
      await run(sends([bad]));
      await run((context) => context[operation](testType.id, ["bad"]));
      expect(waiting()).toBeUndefined();
      expect(harness.problems()).toEqual({});

      harness.server.entryRefusals.clear();
      await run(sends([{ ...bad, properties: { title: "First" } }]));
      refuseTitle("Too long");
      await run(sends([bad]));
      expect(waiting()).toHaveLength(1);
      await run((context) => context[operation](testType.id, ["bad"]));
      expect(waiting()).toBeUndefined();
      harness.server.beforeAnswer = undefined;
      await run(sends([]));
      expect(
        harness.server.rows.filter((row) => row.state === "active"),
      ).toEqual([]);
    },
  );

  it.each(["trashed", "purged"])("where it is %s in Marfa", async (how) => {
    await run(sends([{ ...bad, properties: { title: "First" } }]));
    refuseTitle("Too long");
    await run(sends([bad]));
    harness.server.beforeAnswer = undefined;
    harness.server.trash(harness.server.row("bad").id);
    if (how === "purged") harness.server.purge("bad");
    await run(sends([], 1));
    expect(waiting()).toBeUndefined();
    expect(state()).toEqual({ page: 1 });
    expect(harness.server.rows.every((row) => row.state !== "active")).toBe(
      true,
    );
  });

  it("where its kind is turned off, and stays out once it is on again", async () => {
    refuse();
    await run(sends([bad]));
    harness.server.entryRefusals.clear();
    const entry = (enabled: boolean): void => {
      harness.server.mapping.version += 1;
      harness.server.mapping.kinds["entry"] = {
        enabled,
        target_type: testType.id,
        tier: "feed",
      };
    };
    entry(false);
    await run(sends([]));
    expect(waiting()).toBeUndefined();
    entry(true);
    await run(sends([]));
    expect(harness.server.rows).toEqual([]);
  });
});

it("lands on the type its kind was mapped to while it waited, by the vendor's fields", async () => {
  refuse();
  await run(sends([{ ...bad, properties: { title: "T", note: "N" } }]));
  harness.server.entryRefusals.clear();
  harness.server.installType({
    id: "common.ticket",
    label: "Ticket",
    fields: { name: { type: "string" }, note: { type: "string" } },
  });
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: "common.ticket",
    tier: "feed",
    fields: { name: { from: "title" }, note: { from: "note" } },
  };
  await run(sends([]));
  expect(harness.server.row("bad")).toMatchObject({
    type: "common.ticket",
    properties: { name: "T", note: "N" },
  });
  expect(waiting()).toBeUndefined();
});

describe("the room for waiting rows", () => {
  const many = (count: number): Entry[] =>
    Array.from({ length: count }, (_, at) => ({
      source_id: `bad-${String(at)}`,
      properties: { title: "Too long" },
    }));

  it.each([false, true])(
    "holds the progress past 128 rows and says so, scoped=%s",
    async (scoped) => {
      const send =
        (entries: readonly Entry[], page: number) =>
        async (context: Context): Promise<void> => {
          if (!scoped) return sends(entries, page)(context);
          const scope = context.forScope("A");
          await scope.upsert(testType.id, entries);
          await scope.state.checkpoint("page", page);
        };
      const key = scoped ? "retry-journal-full:A" : "retry-journal-full";
      for (const { source_id: id } of many(129)) refuse(id);
      await run(send([...many(128), good], 1));
      expect(state()).toEqual({ page: 1 });
      expect(waiting()).toHaveLength(128);
      expect(harness.problems()).not.toHaveProperty([key]);

      await run(send([...many(129), good], 2));
      expect(state()).toEqual({ page: 1 });
      expect(waiting()).toHaveLength(128);
      expect(harness.problems()).toHaveProperty([key]);

      harness.server.entryRefusals.delete("bad-0");
      await run(send([...many(129), good], 3));
      expect(state()).toEqual({ page: 3 });
      expect(waiting()).toHaveLength(128);
      expect(harness.problems()).not.toHaveProperty([key]);
    },
  );

  it("lets the progress move past a row too large to keep, which lands once it is sent again", async () => {
    const large = { ...bad, properties: { title: "x".repeat(64 * 1024) } };
    refuse();
    await run(sends([large, good], 1));
    expect(state()).toEqual({ page: 1 });
    expect(waiting()?.[0]).not.toHaveProperty("entry");
    expect(harness.problems()["refused:bad"]).toContain(
      "lands only once the connector sends it again",
    );
    harness.server.entryRefusals.clear();
    await run(async (context) => {
      expect(context.waiting(testType.id)).toEqual([{ key: "bad" }]);
      await Promise.resolve();
    });
    expect(waiting()).toHaveLength(1);
    await run(sends([large]));
    expect(waiting()).toBeUndefined();
    expect(titleOf("bad")).toBe(large.properties.title);
  });

  it("is 128 rows and 64 KiB of UTF-8, and a state past it is not read", () => {
    const row: WaitingRow = {
      type: "test.entry",
      sourceId: "bad",
      code: "invalid_properties",
      reason: "",
    };
    const room = 64 * 1024 - Buffer.byteLength(JSON.stringify([row]));
    row.reason = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
    expect(fitsJournal([row])).toBe(true);
    expect(fitsJournal([{ ...row, reason: `${row.reason}x` }])).toBe(false);
    expect(() => readJournal([{ ...row, sourceId: "" }])).toThrow("read");
    expect(() => readJournal([row, row])).toThrow();
  });
});

describe("a refusal that is not of the values", () => {
  it.each(["unknown", "version_conflict", "link_taken"])(
    "holds the progress for %s",
    async (code) => {
      refuse("bad", code);
      await run(async (context) => {
        await sends([bad, good], 1)(context);
        const scope = context.forScope("A");
        await scope.upsert(testType.id, [bad]);
        expect(await scope.state.checkpoint("scoped", 1)).toEqual({
          committed: false,
          reason: "row-refused",
        });
      });
      expect(state()).toEqual({});
      expect(waiting()).toBeUndefined();
    },
  );

  it.each([
    [429, "rate_limited", 1],
    [503, "service_unavailable", 1],
    [401, "unauthorized", 3],
  ])("fails the run for a %i", async (status, code, exit) => {
    harness.server.refuseNext("POST /items/bulk", status, code);
    await run(sends([bad], 1), exit);
    expect(state()).not.toEqual({ page: 1 });
    expect(waiting()).toBeUndefined();
  });
});

describe("a waiting change to a row that syncs both ways", () => {
  const linked = (title: string, note?: string): Entry => ({
    source_id: "bad",
    properties: { title, vendor_id: "v1", ...(note !== undefined && { note }) },
  });

  it("gives way to the owner's edit of what the vendor changed", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    const held = vendor([linked("First")]);
    expect(await harness.twoWay(held)).toBe(0);
    refuseTitle("Too long");
    held.entries = [linked("Too long")];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    harness.server.edit(harness.server.row("bad").id, { title: "Mine" });
    harness.server.beforeAnswer = undefined;
    for (let at = 0; at < 2; at += 1)
      expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes.map(({ item }) => item.properties["title"])).toEqual([
      "Mine",
    ]);
    expect(titleOf("bad")).toBe("Mine");
    expect(waiting()).toBeUndefined();
  });

  it("sends the vendor the owner's edit alone, and gives way to it", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    const held = vendor([linked("First", "N")]);
    expect(await harness.twoWay(held)).toBe(0);
    refuseTitle("Too long");
    held.entries = [linked("Too long", "N")];
    expect(await harness.twoWay(held)).toBe(0);
    expect(waiting()).toHaveLength(1);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(harness.problems()).not.toHaveProperty("unagreed");

    harness.server.edit(harness.server.row("bad").id, { note: "Mine" });
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.changes.map(({ kind, changed }) => [kind, [...changed]]),
    ).toEqual([["updated", ["note"]]]);
    expect(waiting()).toBeUndefined();

    harness.server.beforeAnswer = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("bad").properties).toMatchObject({
      title: "First",
      note: "Mine",
    });
    expect(held.changes).toHaveLength(1);
  });

  it("never reads as the owner's delete where the row never reached Marfa", async () => {
    harness.server.types.set(linkedType.id, { ...linkedType });
    refuse();
    const held = vendor([linked("Too long")]);
    for (let at = 0; at < 3; at += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      held.entries = [];
    }
    expect(waiting()).toHaveLength(1);
    expect(held.changes).toEqual([]);
  });
});
