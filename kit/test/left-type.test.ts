import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Harness,
  linkedType,
  testType,
  vendor,
  type Vendor,
} from "./harness.js";
import { Unreachable } from "../src/rows.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set("test.other", { ...linkedType, id: "test.other" });
});
afterEach(async () => {
  await harness.close();
});

const one = {
  source_id: "a:1",
  properties: { title: "One", vendor_id: "v1" },
};
const two = {
  source_id: "a:2",
  properties: { title: "Two", vendor_id: "v2" },
};

const theirs = () =>
  harness.server.insert(undefined, { title: "Theirs" }, testType.id, "person")
    .id;

function creating(): Vendor {
  return { ...vendor([one]), vendorIdFor: ({ item }) => `made-${item.id}` };
}

it.each([
  ["changed type", () => undefined],
  [
    "changed type and was purged",
    (id: string) => {
      harness.server.purgeById(id);
    },
  ],
])("lets a new item go that %s before the run", async (_, then) => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const cursor = harness.kept()["cursor"];
  const id = theirs();
  harness.server.retype(id, "test.other");
  then(id);
  held.entries = [one, two];

  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  expect(harness.server.row("a:2").state).toBe("active");
  expect(held.changes).toEqual([]);
  expect(harness.agreement(id)).toBeUndefined();
  expect(harness.kept()["cursor"]).not.toBe(cursor);
});

it("offers it as new once it is back on the type", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  harness.server.retype(id, "test.other");
  expect(await harness.twoWay(held)).toBe(0);

  harness.server.retype(id, testType.id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(held.changes.map(({ kind, item }) => [kind, item.id])).toEqual([
    ["created", id],
  ]);
});

it("takes in what the vendor changed of an item agreed before, while a create with no answer holds back new ones", async () => {
  const held = { ...creating(), journaled: true };
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  held.unreachable = new Set([id]);
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.retype(id, "test.other");
  for (const title of ["Two", "Three"]) {
    held.entries = [{ ...one, properties: { ...one.properties, title } }, two];
    expect(await harness.twoWay(held)).toBe(0);
    expect(Object.keys(harness.problems())).toEqual([`outbound-pending:${id}`]);
    expect(harness.server.row("a:1").properties["title"]).toBe(title);
  }
  expect(harness.server.rows).toHaveLength(2);
});

it.each([true, false])(
  "keeps saying that a create got no answer where its item has left the type, journaled %s",
  async (journaled) => {
    const held = { ...creating(), journaled };
    expect(await harness.twoWay(held)).toBe(0);
    const id = theirs();
    held.unreachable = new Set([id]);
    expect(await harness.twoWay(held)).toBe(0);
    held.unreachable = undefined;
    harness.server.retype(id, "test.other");

    for (let run = 0; run < 2; run += 1) {
      expect(await harness.twoWay(held)).toBe(0);
      expect(Object.keys(harness.problems())).toEqual([
        `${journaled ? "outbound-pending" : "unanswered-create"}:${id}`,
      ]);
    }
    expect(held.changes).toHaveLength(1);

    harness.server.retype(id, testType.id);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.byId(id).properties["vendor_id"]).toBe(`made-${id}`);
    expect(harness.problems()).toEqual({});
  },
);

it("says that an item with an unanswered edit has left the type where a person moved it", async () => {
  const held = { ...creating(), journaled: true };
  expect(await harness.twoWay(held)).toBe(0);
  const { id } = harness.server.edit(harness.server.row("a:1").id, {
    title: "Mine",
  });
  held.unreachable = new Set([id]);
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.retype(id, "test.other");
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()[`outbound-pending:${id}`]).toContain(
    "is gone from Marfa or has left the connector's types",
  );
});

it("says nothing more of an unanswered create once its item is purged", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  held.unreachable = new Set([id]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()).not.toEqual({});
  harness.server.purgeById(id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()).toEqual({});
});

describe("a create whose run was killed before the answer, put in the bin before the next", () => {
  let id: string;
  let held: Vendor;
  const named = (): string[] => Object.keys(harness.problems());
  // Leaves the instance as it was at that moment of the run, as a killed one does.
  const killed = async (): Promise<void> => {
    const { states, agreements } = harness.server;
    let kept:
      { states: typeof states; agreements: typeof agreements } | undefined;
    // Asked once the change is journaled.
    held.vendorIdFor = () => {
      kept ??= structuredClone({ states, agreements });
      return undefined;
    };
    await harness.twoWay(held);
    held.vendorIdFor = undefined;
    if (kept === undefined) throw new Error("nothing was sent");
    states.clear();
    for (const [key, value] of kept.states) states.set(key, value);
    agreements.clear();
    for (const [key, value] of kept.agreements) agreements.set(key, value);
  };
  const goes = {
    trash: () => {
      harness.server.trash(id);
    },
    purge: () => {
      harness.server.trash(id);
      harness.server.purgeById(id);
    },
  };

  beforeEach(async () => {
    held = { ...vendor([one]), journaled: true };
    expect(await harness.twoWay(held)).toBe(0);
    id = theirs();
    await killed();
    expect(harness.kept()["outbound"]).toHaveLength(1);
    expect(harness.kept()["unanswered"]).toEqual({
      sent: { [id]: expect.any(String) as string },
    });
  });

  it.each(["trash", "purge"] as const)(
    "is named no more once the connector has settled its %s",
    async (way) => {
      goes[way]();
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes.at(-1)).toMatchObject({
        kind: { trash: "trashed", purge: "purged" }[way],
        attempted: expect.any(String) as string,
      });
      for (let run = 0; run < 2; run += 1) {
        expect(named()).toEqual([]);
        expect(harness.kept()).not.toHaveProperty("unanswered");
        expect(await harness.twoWay(held)).toBe(0);
      }
    },
  );

  it.each(["trash", "purge"] as const)(
    "is named no more where the run that settled its %s was killed too",
    async (way) => {
      goes[way]();
      await killed();
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(named()).toEqual([]);
      expect(harness.kept()).not.toHaveProperty("unanswered");
    },
  );

  it.each(["trash", "purge"] as const)(
    "is named while the connector can't tell what to do with its %s",
    async (way) => {
      goes[way]();
      held.unreachable = new Set([id]);
      for (let run = 0; run < 3; run += 1) {
        expect(await harness.twoWay(held)).toBe(0);
        expect(named().join()).toContain(id);
      }
      held.unreachable = undefined;
      expect(await harness.twoWay(held)).toBe(0);
      expect(named()).toEqual([]);
    },
  );
});

it("says so of a create whose connection dropped after the send", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  held.pushFail = { id, error: new TypeError("fetch failed") };
  expect(await harness.twoWay(held)).toBe(1);
  harness.server.retype(id, "test.other");
  expect(await harness.twoWay(held)).toBe(0);
  expect(Object.keys(harness.problems())).toContain(`unanswered-create:${id}`);
});

it("keeps that a create was sent before it goes out, for a process killed in it", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  let kept: unknown;
  held.duringChange = () => {
    kept = structuredClone(harness.kept()["unanswered"]);
  };
  expect(await harness.twoWay(held)).toBe(0);
  expect(kept).toEqual({ sent: { [id]: expect.any(String) as string } });
  expect(harness.kept()).not.toHaveProperty("unanswered");
});

it.each([false, true])(
  "says nothing of a create that the vendor refused or was never sent, journaled %s",
  async (journaled) => {
    const held = { ...creating(), journaled };
    expect(await harness.twoWay(held)).toBe(0);
    const [refused, unsent] = [theirs(), theirs()];
    held.refused = new Map([[refused, "no"]]);
    held.pushFail = {
      id: unsent,
      error: new Unreachable("busy", {
        retryAt: "2026-09-25T09:00:00.000Z",
        requestNotApplied: true,
      }),
    };
    await harness.twoWay(held);
    for (const id of [refused, unsent]) harness.server.retype(id, "test.other");
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.problems()).toEqual({});
  },
);

it("sends a journaled create that never reached the vendor once its item is back", async () => {
  const held = { ...creating(), journaled: true };
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  held.pushFail = {
    id,
    error: new Unreachable("busy", {
      retryAt: "2026-09-25T09:00:00.000Z",
      requestNotApplied: true,
    }),
  };
  await harness.twoWay(held);
  harness.server.retype(id, "test.other");
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()).toEqual({});
  expect(harness.kept()).not.toHaveProperty("outbound");

  harness.server.retype(id, testType.id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.server.byId(id).properties["vendor_id"]).toBe(`made-${id}`);
});

it("counts the unanswered creates past a few, and names as many as it has room to keep", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const ids = Array.from({ length: 503 }, theirs);
  held.unreachable = new Set(ids);
  expect(await harness.twoWay(held)).toBe(0);
  for (const id of ids) harness.server.retype(id, "test.other");
  for (let run = 0; run < 2; run += 1) {
    expect(await harness.twoWay(held)).toBe(0);
    expect(Object.keys(harness.problems())).toEqual(["unanswered-creates"]);
    const said = harness.problems()["unanswered-creates"];
    expect(said).toContain("whether it made 500 items, such as");
    expect(said).toContain("and at most 3 that the state had no room to name");
  }

  held.unreachable = undefined;
  for (const id of ids) harness.server.retype(id, testType.id);
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()).toEqual({});
  expect(harness.kept()).not.toHaveProperty("unanswered");
});

it("stops saying it 30 days on for an item that was purged out of the key's sight", async () => {
  const held = creating();
  expect(await harness.twoWay(held)).toBe(0);
  const id = theirs();
  held.unreachable = new Set([id]);
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.retype(id, "test.other");
  harness.server.purgeById(id);
  const day = 24 * 3_600_000;
  for (const [days, said] of [
    [29, 1],
    [1, 0],
  ] as const) {
    harness.clock.advance(days * day);
    expect(await harness.twoWay(held)).toBe(0);
    expect(Object.keys(harness.problems())).toHaveLength(said);
  }
});

it("goes on past an item whose agreement Marfa skips, and names it", async () => {
  const held = vendor([one]);
  held.read = async (context) => {
    await context.upsert(testType.id, held.entries);
    harness.server.retype(harness.server.row("a:1").id, "test.other");
  };
  expect(await harness.once(held), harness.lines.join("\n")).toBe(0);
  const { id } = harness.server.row("a:1");
  expect(harness.problems()[`agreement-skipped:${id}`]).toContain(
    "marfa plugins mapping rewrite test",
  );
});
