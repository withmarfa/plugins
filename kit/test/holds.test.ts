import { describe, expect, it } from "vitest";
import {
  Holds,
  type DeleteBatch,
  type KeptHolds,
  type Settling,
} from "../src/holds.js";
import type { SettingsDeclaration } from "../src/define.js";

const settings = [
  { name: "test_confirm_deletes", label: "Confirm deletes", kind: "text" },
  { name: "test_confirm_archives", label: "Confirm archives", kind: "text" },
] as const satisfies SettingsDeclaration;

function holds(
  env: Record<string, unknown> = {},
  stored: KeptHolds = {},
): { holds: Holds; conditions: Map<string, string> } {
  const conditions = new Map<string, string>();
  return {
    conditions,
    holds: new Holds({
      connector: "test",
      vendor: "Test Vendor",
      settings,
      env,
      archiving: new Map([
        ["t", "Entry"],
        ["u", "Note"],
      ]),
      stored,
      info: () => undefined,
      condition: (key, message) => conditions.set(key, message),
      conditionCap: 500,
    }),
  };
}

// As long as a UUID, as most vendors' ids are.
const key = (at: number): string =>
  `00000000-0000-4000-8000-${String(at).padStart(12, "0")}`;
const keys = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, at) => key(from + at));

function marfa(active: Iterable<string>, total?: number) {
  const rows = new Set(active);
  const written: string[] = [];
  const purged: string[] = [];
  const saves: KeptHolds[] = [];
  let holder: Holds | undefined;
  const settling: Settling = {
    whole: true,
    active: (_type, most) => {
      const listed = [...rows].slice(0, most);
      return Promise.resolve({
        keys: new Set(listed),
        total: total ?? listed.length,
        complete: most === undefined || listed.length < most,
      });
    },
    save: () => {
      if (holder !== undefined) saves.push(holder.kept());
      return Promise.resolve();
    },
    write: (_type, named) => {
      for (const one of named) {
        written.push(one);
        rows.delete(one);
      }
      return Promise.resolve();
    },
    purge: (_type, named) => {
      purged.push(...named);
      return Promise.resolve();
    },
  };
  return {
    rows,
    written,
    purged,
    saves,
    settling,
    watch: (next: Holds) => {
      holder = next;
    },
  };
}

const valueIn = (message: string | undefined, what: string): string => {
  const match = new RegExp(`test_confirm_${what}=(\\S+) for one run`).exec(
    message ?? "",
  );
  if (match?.[1] === undefined)
    throw new Error(`no value in ${String(message)}`);
  return match[1];
};

describe("an archive confirmation", () => {
  it("writes only the keys it was counted from, not one that became active since", async () => {
    // 22 archives, of which 21 name active rows of 40: held.
    const first = holds();
    first.holds.gather("t", keys(0, 22));
    const before = marfa(keys(0, 21), 40);
    await first.holds.settle(before.settling);
    expect(before.written).toEqual([]);
    const value = valueIn(first.conditions.get("archives-held"), "archives");
    expect(value).toMatch(/^21:/);
    // Confirmed: the 22nd row becomes active once counted, before writing.
    const next = holds({ test_confirm_archives: value });
    next.holds.gather("t", keys(0, 22));
    const after = marfa(keys(0, 21), 40);
    const settling: Settling = {
      ...after.settling,
      active: async (type) => {
        const found = await after.settling.active(type);
        after.rows.add(key(21));
        return found;
      },
    };
    await next.holds.settle(settling);
    expect(next.conditions.get("archives-held")).toBeUndefined();
    expect(after.written.sort()).toEqual(keys(0, 21));
  });
});

describe("a delete confirmation", () => {
  const batch = (
    second: DeleteBatch["from"][number]["deletes"],
    first = Array.from({ length: 30 }, (_, at) => ({ id: `a${String(at)}` })),
  ): DeleteBatch => ({
    vendor: "Test Vendor",
    things: "entries",
    from: [
      { where: "in Inbox", size: 100, deletes: first },
      { where: "in Later", size: 100, deletes: second },
    ],
  });
  const valueOf = (given: DeleteBatch): string => {
    const { holds: one, conditions } = holds();
    expect(() => {
      one.holdDeletes(given);
    }).toThrow();
    return valueIn(conditions.get("deletes-held"), "deletes");
  };
  const passes = (given: DeleteBatch, value: string): boolean => {
    const { holds: one } = holds({ test_confirm_deletes: value });
    try {
      one.holdDeletes(given);
      return true;
    } catch {
      return false;
    }
  };

  it("names the deletes of a container under the threshold too", () => {
    const value = valueOf(batch([{ id: "b0" }]));
    expect(passes(batch([{ id: "b0" }]), value)).toBe(true);
    expect(passes(batch([{ id: "b1" }, { id: "b2" }]), value)).toBe(false);
    expect(passes(batch([{ id: "b1" }]), value)).toBe(false);
  });

  it("names what each cascade takes, by its ids or a digest of them", () => {
    const cascade = (takes: readonly string[] | string) =>
      batch(
        [],
        Array.from({ length: 30 }, (_, at) => ({
          id: `a${String(at)}`,
          ...(at === 0 && { count: 2, takes }),
        })),
      );
    const value = valueOf(cascade(["child-1"]));
    expect(passes(cascade(["child-1"]), value)).toBe(true);
    expect(passes(cascade(["child-2"]), value)).toBe(false);
    const digest = valueOf(cascade("digest-1"));
    expect(passes(cascade("digest-1"), digest)).toBe(true);
    expect(passes(cascade("digest-2"), digest)).toBe(false);
  });

  it("names whether a trash sends each delete and the vendor's operation", () => {
    const named = (
      extra: Partial<DeleteBatch["from"][number]["deletes"][number]>[],
    ) => batch(extra.map((one) => ({ id: "b0", ...one })));
    const value = valueOf(named([{ trashed: true, operation: "trash" }]));
    expect(passes(named([{ trashed: true, operation: "trash" }]), value)).toBe(
      true,
    );
    expect(passes(named([{ operation: "trash" }]), value)).toBe(false);
    expect(passes(named([{ trashed: true, operation: "purge" }]), value)).toBe(
      false,
    );
    expect(passes(named([{ trashed: true }]), value)).toBe(false);
    // One id named twice goes by both operations.
    const both = valueOf(
      named([{ operation: "trash" }, { operation: "purge" }]),
    );
    expect(passes(named([{ operation: "purge" }]), both)).toBe(false);
    expect(
      passes(named([{ operation: "purge" }, { operation: "trash" }]), both),
    ).toBe(true);
  });

  it("counts a cascade's ids where no count is given", () => {
    const { holds: one, conditions } = holds();
    expect(() => {
      one.holdDeletes({
        vendor: "Test Vendor",
        things: "entries",
        from: [
          {
            where: "in Inbox",
            size: 100,
            deletes: [{ id: "folder", takes: keys(0, 29) }],
          },
        ],
      });
    }).toThrow();
    expect(conditions.get("deletes-held")).toContain("30 of the 100 entries");
  });

  it("refuses a cascade named by a digest with no count", () => {
    const { holds: one, conditions } = holds();
    const deletes = (count?: number) => [
      {
        id: "collection",
        takes: "digest-of-5000",
        ...(count !== undefined && { count }),
      },
    ];
    const batchOf = (count?: number): DeleteBatch => ({
      vendor: "Test Vendor",
      things: "bookmarks",
      from: [{ where: "in the library", size: 6000, deletes: deletes(count) }],
    });
    expect(() => {
      one.holdDeletes(batchOf());
    }).toThrow(
      "holdDeletes needs a count for collection, whose takes is a digest",
    );
    expect(conditions.get("deletes-held")).toBeUndefined();
    // With its count, the cascade is held.
    expect(() => {
      one.holdDeletes(batchOf(5001));
    }).toThrow("Set test_confirm_deletes=");
    expect(conditions.get("deletes-held")).toContain(
      "5001 of the 6000 bookmarks in the library",
    );
  });

  it("puts the value first, so a cut at 500 characters keeps it", () => {
    const { holds: one, conditions } = holds();
    expect(() => {
      one.holdDeletes({
        vendor: "Test Vendor",
        things: "entries",
        from: Array.from({ length: 10 }, (_, container) => ({
          where: `in the calendar named Container number ${String(container)}`,
          size: 100,
          deletes: Array.from({ length: 30 }, (_, at) => ({
            id: `c${String(container)}-${String(at)}`,
          })),
        })),
      });
    }).toThrow();
    const message = conditions.get("deletes-held") ?? "";
    expect(message.length).toBeGreaterThan(500);
    expect(valueIn(message.slice(0, 500), "deletes")).toMatch(/^300:/);
  });
});

describe("what a hold keeps", () => {
  const hashesIn = (kept: KeptHolds): number =>
    [
      ...Object.values(kept.gathered ?? {}),
      ...Object.values(kept.releasing?.hashes ?? {}),
    ].reduce((sum, one) => sum + Buffer.from(one, "base64").length / 8, 0);

  it("keeps a held batch of 14,000 as hashes, which release it on a run that hears nothing of them", async () => {
    const first = holds();
    first.holds.gather("t", keys(0, 14_000));
    const before = marfa(keys(0, 20_000));
    await first.holds.settle(before.settling);
    expect(before.written).toEqual([]);
    const kept = first.holds.kept();
    const held = JSON.stringify(kept);
    expect(held).not.toContain(key(0));
    expect(hashesIn(kept)).toBe(14_000);
    expect(Buffer.byteLength(held)).toBeLessThan(200 * 1024);
    const message = first.conditions.get("archives-held");
    const value = valueIn(message?.slice(0, 500), "archives");
    expect(value).toMatch(/^14000:/);

    // A run that gathers nothing offers the same value again.
    const again = holds({}, kept);
    await again.holds.settle(marfa(keys(0, 20_000)).settling);
    expect(valueIn(again.conditions.get("archives-held"), "archives")).toBe(
      value,
    );

    // Confirmed on a run that gathers nothing: the batch being written is
    // kept first, and small, and nothing is kept once it is written.
    const next = holds({ test_confirm_archives: value }, kept);
    const after = marfa(keys(0, 20_000));
    after.watch(next.holds);
    await next.holds.settle(after.settling);
    expect(next.conditions.get("archives-held")).toBeUndefined();
    expect(after.written.sort()).toEqual(keys(0, 14_000));
    const releasing = after.saves.find((one) => one.releasing !== undefined);
    expect(releasing).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(releasing))).toBeLessThan(
      200 * 1024,
    );
    expect(next.holds.kept()).toEqual({ confirmed: { archives: value } });
  });

  it("keeps at most 16,000 keys of a larger held batch, those the value names", async () => {
    const first = holds();
    first.holds.gather("t", keys(0, 20_000));
    await first.holds.settle(marfa(keys(0, 60_000)).settling);
    const message = first.conditions.get("archives-held");
    expect(message).toContain("the first 16000 of them");
    const value = valueIn(message, "archives");
    const kept = first.holds.kept();
    expect(hashesIn(kept)).toBe(16_000);
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThan(200 * 1024);

    const next = holds({ test_confirm_archives: value }, kept);
    const after = marfa(keys(0, 60_000));
    await next.holds.settle(after.settling);
    expect(after.written.sort()).toEqual(keys(0, 16_000));
  });

  it("asks again for the last few of a batch released in parts", async () => {
    const all = marfa(keys(0, 60_000));
    const first = holds();
    first.holds.gather("t", keys(0, 16_005));
    await first.holds.settle(all.settling);
    const value = valueIn(first.conditions.get("archives-held"), "archives");
    const next = holds({ test_confirm_archives: value }, first.holds.kept());
    next.holds.gather("t", keys(0, 16_005));
    await next.holds.settle(all.settling);
    expect(all.written).toHaveLength(16_000);
    const last = holds({}, next.holds.kept());
    await last.holds.settle(all.settling);
    expect(all.written).toHaveLength(16_000);
    expect(valueIn(last.conditions.get("archives-held"), "archives")).toMatch(
      /^5:/,
    );
  });

  it("keeps at most 16,000 keys of a released batch and those gathered together", () => {
    // A batch released and not finished, of a kind that is off this run.
    const stored: KeptHolds = {
      releasing: {
        hashes: (() => {
          const one = holds();
          one.holds.gather("t", keys(0, 10_000));
          return one.holds.kept().gathered ?? {};
        })(),
      },
    };
    const run = holds({}, stored);
    run.holds.gather("t", keys(10_000, 20_000));
    const kept = run.holds.kept();
    expect(hashesIn(kept)).toBe(16_000);
    expect(Object.values(kept.releasing?.hashes ?? {})).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThan(200 * 1024);
  });

  it("keeps the keys a run gathered before it stopped, and archives them on the next", async () => {
    const first = holds();
    first.holds.gather("t", keys(0, 3));
    const kept = first.holds.kept();
    expect(JSON.stringify(kept)).not.toContain(key(0));
    const next = holds({}, kept);
    const rows = marfa(keys(0, 40));
    await next.holds.settle(rows.settling);
    expect(rows.written.sort()).toEqual(keys(0, 3));
    expect(next.holds.kept()).toEqual({});
  });

  it("keeps what is left of a released batch while its kind is off and another kind archives", async () => {
    const { gathered } = (() => {
      const { holds: one } = holds();
      one.gather("t", keys(0, 3));
      return one.kept();
    })();
    const { holds: run } = holds({}, { releasing: { hashes: gathered ?? {} } });
    run.gather("u", [key(40)]);
    const rows = marfa(keys(40, 80));
    const settling: Settling = {
      ...rows.settling,
      active: (type, most) =>
        type === "t"
          ? Promise.resolve(undefined)
          : rows.settling.active(type, most),
    };
    await run.finish(settling);
    await run.settle(settling);
    expect(rows.written).toEqual([key(40)]);
    expect(run.kept()).toEqual({ releasing: { hashes: gathered } });
  });

  it("asks for one value for every kind held, on a scheduled run only", async () => {
    const first = holds();
    first.holds.gather("t", keys(0, 30));
    const rows = marfa(keys(0, 40));
    await first.holds.settle(rows.settling);
    const between = holds({}, first.holds.kept());
    between.holds.gather("u", keys(0, 30));
    await between.holds.settle({ ...rows.settling, whole: false });
    expect(between.conditions.size).toBe(0);
    const next = holds({}, between.holds.kept());
    await next.holds.settle(rows.settling);
    const value = valueIn(next.conditions.get("archives-held"), "archives");
    expect(value).toMatch(/^60:/);
    expect(rows.written).toEqual([]);
  });

  it("drops a kept key once the vendor sends its row again", async () => {
    const first = holds();
    first.holds.gather("t", keys(0, 3));
    const next = holds({}, first.holds.kept());
    next.holds.sent("t", [key(1)]);
    const rows = marfa(keys(0, 40));
    await next.holds.settle(rows.settling);
    expect(rows.written.sort()).toEqual([key(0), key(2)]);
  });
});

describe("a held batch of purges, which no state keeps", () => {
  const settled = async (
    named: readonly string[],
    stored: KeptHolds,
    { whole = true, value = "" } = {},
  ) => {
    const run = holds({ test_confirm_archives: value }, stored);
    const rows = marfa(keys(0, 40));
    run.holds.purge("t", named);
    await run.holds.settle({ ...rows.settling, whole });
    return {
      purged: rows.purged,
      kept: run.holds.kept(),
      held: run.conditions.get("archives-held"),
    };
  };

  it("stays held as it shrinks, over a run that reads only part, until its value is given", async () => {
    const first = await settled(keys(0, 30), {});
    expect(first.purged).toEqual([]);
    const value = valueIn(first.held, "archives");
    const part = await settled([], first.kept, { whole: false, value });
    expect(part.held).toBeUndefined();
    const shrunk = await settled(keys(0, 5), part.kept);
    expect(shrunk.purged).toEqual([]);
    expect(shrunk.held).toContain(
      "5 of the 40 active Entry rows gone or withdrawn, which is what is left of a batch held earlier",
    );
    const released = await settled(keys(0, 30), part.kept, { value });
    expect(released.purged).toHaveLength(30);
    expect(released.kept.confirmed).toEqual({ archives: value });
    expect(released.kept.unconfirmed).toBeUndefined();
  });

  it("goes on over the runs after its value, as many as each purges, and holds what the vendor withdraws since", async () => {
    const rows = marfa(keys(0, 3_000));
    let stored: KeptHolds = {};
    const run = async (named: readonly string[], value = "", whole = true) => {
      const one = holds({ test_confirm_archives: value }, stored);
      one.holds.purge("t", named);
      rows.purged.length = 0;
      await one.holds.settle({ ...rows.settling, whole });
      const purged = rows.purged
        .filter((row) => rows.rows.has(row))
        .slice(0, 1_000);
      for (const row of purged) rows.rows.delete(row);
      stored = JSON.parse(JSON.stringify(one.holds.kept())) as KeptHolds;
      return { purged, held: one.conditions.get("archives-held") };
    };
    const batch = keys(0, 2_500);
    const value = valueIn((await run(batch)).held, "archives");
    expect(value).toMatch(/^2500:/);
    expect((await run(batch, value)).purged).toEqual(keys(0, 1_000));
    await run([], "", false);
    // The vendor gives 200 of the rest back, and withdraws 300 others.
    const now = [...keys(1_000, 2_300), ...keys(2_500, 2_800)];
    const second = await run(now);
    expect(second.purged).toEqual(keys(1_000, 2_000));
    expect(second.held).toContain("300 of the 2000 active Entry rows");
    const third = await run([...now, ...keys(2_300, 2_500)]);
    expect(third.purged).toEqual(keys(2_000, 2_300));
    expect(third.held).toContain("500 of the 1000 active Entry rows");
  });

  it("ends once a run that reads everything names none", async () => {
    const first = await settled(keys(0, 30), {});
    const none = await settled([], first.kept);
    expect(none.kept).toEqual({});
    expect((await settled(keys(0, 5), none.kept)).purged).toHaveLength(5);
  });
});

it("names fewer blocked rows before it cuts what a confirmed delete says", () => {
  const ask = (env: Record<string, string>) => {
    const made = holds(env);
    made.holds.confirmDeletes(
      {
        vendor: "A vendor with a rather long name",
        deletes: [
          { item: "a", what: `the list "${"Long ".repeat(40)}"` },
          { item: "b", what: "the list B" },
        ].map((one) => ({ ...one, id: one.item, takes: [], type: "t" })),
      },
      () => null,
    );
    made.holds.deletesWait(() => true, {
      why: "The vendor has not taken it.",
      blocked: keys(0, 6),
      unread: ["vendor.task-list"],
    });
    return made.conditions.get("deletes-waiting") ?? "";
  };
  const value = /=(\S+) /.exec(ask({}))?.[1] ?? "";
  const said = ask({ test_confirm_deletes: value });
  expect(said).toMatch(
    /^test_confirm_deletes=2:\S+ confirms deleting the list /,
  );
  expect(said.length).toBeLessThanOrEqual(500);
  expect(said).toContain("To keep one, restore it in Marfa.");
  expect(said).toContain("nothing of vendor.task-list is read");
  expect(said).toMatch(/have not reached the vendor\.$/);
});
