import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  type ConnectionDefinition,
  type Entry,
} from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";
import { start } from "./installed.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write" },
    edge_permissions: { "parent-of": "write" },
  };
});
afterEach(() => harness.close());

// The harness's own vendor draws no connection.
function plain(entries: Entry[]): Vendor {
  harness.server.grants = {
    type_permissions: { [linkedType.id]: "write" },
  };
  return vendor(entries);
}

const childOf: ConnectionDefinition = {
  id: "child-of",
  cardinality: "many-to-one",
  cascade_on_delete: "cascade",
  from_type_constraints: [linkedType.id],
  to_type_constraints: [linkedType.id],
};

interface Page {
  title: string;
  under?: string;
  changed_at?: string;
}

type Fault = "lost" | "killed" | "refused" | "declined" | "limited" | "down";

// A vendor whose connector keeps nothing before a delete. It deletes for good,
// unless it `bins`: `remake` then takes the page out of its bin and answers false.
function fixture(names: Record<string, Page>, delta = false, bins = false) {
  const held = new Map(Object.entries(names));
  const bin = new Map<string, Page>();
  const seen = new Set<string>();
  const sent: string[] = [];
  const use: {
    fault?: Fault | undefined;
    refuses?: string;
    declines?: string;
    unread?: boolean;
  } = {};
  const entry = (id: string, { title, under, changed_at }: Page): Entry => ({
    source_id: id,
    ...(changed_at !== undefined && { changed_at }),
    properties: { title, vendor_id: id },
    connections: {
      [childOf.id]:
        under === undefined ? [] : [{ type: linkedType.id, id: under }],
    },
  });
  const ask = (what: string): void => {
    sent.push(what);
    if (what === use.refuses) throw new Refused("not allowed");
  };
  const send = (what: string, land: () => void): void => {
    const { fault } = use;
    use.fault = undefined;
    ask(what);
    if (fault === "refused") throw new Refused("not allowed");
    if (fault === "declined") throw new Declined("not Marfa's to delete");
    if (fault === "down") throw new Unreachable("the vendor is down");
    if (fault === "limited")
      throw new Unreachable("limited", {
        requestNotApplied: true,
        retryAt: harness.clock.now().toISOString(),
      });
    land();
    if (fault === "killed")
      harness.server.beforeAnswer = ({ method, path }) => {
        // A hold not let go keeps the next run from starting.
        if (!path.endsWith("/hold"))
          harness.server.refuseWhere(
            `${method} ${path}`,
            () => true,
            503,
            "unavailable",
          );
      };
    if (fault === "lost") throw new Unreachable("the answer was lost");
  };
  const connector = defineConnector({
    name: "test",
    source: "test",
    connections: [childOf],
    types: [{ type: linkedType, fields: ["title", "vendor_id"] }],
    async run(context) {
      if (use.unread === true) {
        context.unread(linkedType.id);
        return;
      }
      const given = [...held].filter(
        ([id, page]) => !delta || !seen.has(JSON.stringify([id, page])),
      );
      for (const one of given) seen.add(JSON.stringify(one));
      await context.upsert(
        linkedType.id,
        given.map(([id, page]) => entry(id, page)),
      );
      const { rows } = await context.held(linkedType.id);
      await context.archive(
        linkedType.id,
        rows
          .map(({ properties }) => String(properties["vendor_id"]))
          .filter((id) => !held.has(id)),
      );
    },
    onChange({ kind, item, changed }) {
      const id = String(item.properties["vendor_id"]);
      const page = held.get(id);
      if (kind === "trashed") {
        send(`trash ${id}`, () => {
          for (const [one, gone] of [...held])
            if (one === id || gone.under === id) {
              held.delete(one);
              if (bins) bin.set(one, gone);
            }
        });
        return Promise.resolve(undefined);
      }
      if (page === undefined) throw new Refused(`${id} is gone`);
      send(`${kind} ${id}`, () => {
        if (changed.has("title")) page.title = String(item.properties["title"]);
      });
      return Promise.resolve(entry(id, page));
    },
    async remake({ item, connections }, context) {
      const id = String(item.properties["vendor_id"]);
      if (use.declines === `remake ${id}`) throw new Declined("not Marfa's");
      if (held.has(id)) return false;
      const binned = bin.get(id);
      if (binned !== undefined) {
        send(`take out ${id}`, () => held.set(id, binned));
        return false;
      }
      const under =
        connections?.[childOf.id]?.added[0]?.properties["vendor_id"];
      ask(`remake ${id}`);
      held.set(`${id}+`, {
        title: String(item.properties["title"]),
        ...(typeof under === "string" && { under }),
      });
      await context.setLink(item, `${id}+`, "id");
      return true;
    },
  });
  return {
    held,
    use,
    sent: () => sent.splice(0),
    once: async () => {
      const code = await start(connector, harness.runtime(["--once"], {}));
      if (harness.server.beforeAnswer === undefined)
        expect(code, harness.lines.join("\n")).toBe(0);
      harness.server.beforeAnswer = undefined;
      harness.server.stopRefusing();
      harness.server.advance(60_000);
      harness.clock.advance(60_000);
    },
  };
}

const one = { a: { title: "One" } };
const nested = {
  a: { title: "One" },
  b: { title: "Two", under: "a" },
};

describe("a trash that got no answer", () => {
  it.each([
    ["lost", false],
    ["killed", false],
    ["killed", true],
  ] as const)(
    "leaves its row to be made again once it's restored: %s (changed at the vendor just before: %s)",
    async (fault, changed) => {
      const f = fixture(one);
      await f.once();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      if (changed) f.held.set("a", { title: "Theirs" });
      f.use.fault = fault;
      await f.once();
      expect([...f.held]).toEqual([]);
      harness.server.restore(id);
      await f.once();
      await f.once();
      expect(harness.server.byId(id).state).toBe("active");
      const title = changed ? "Theirs" : "One";
      expect([...f.held]).toEqual([["a+", { title }]]);
      expect(harness.server.byId(id).properties["title"]).toBe(title);
    },
  );
});

it.each([
  ["", false],
  [", though it left them unread", true],
])(
  "saves what a run is about to delete in one request%s",
  async (_, unread) => {
    const names = ["a", "b", "c"];
    const f = fixture(
      Object.fromEntries(names.map((id) => [id, { title: id }])),
    );
    await f.once();
    f.use.unread = unread;
    for (const id of names) harness.server.trash(harness.server.row(id).id);
    const doubted: number[] = [];
    harness.server.beforeAnswer = ({ path, body }) => {
      if (!path.endsWith("/agreements")) return;
      const { set = [] } = (body ?? {}) as {
        set?: { record: { doubted?: true } }[];
      };
      doubted.push(set.filter(({ record }) => record.doubted).length);
    };
    await f.once();
    expect(f.sent()).toEqual(["trash a", "trash b", "trash c"]);
    expect(doubted.filter((count) => count > 0)).toEqual([3]);
  },
);

it.each([
  [true, "open"],
  [false, "closed"],
])(
  "the first status that the vendor gives after a trash that got no answer waits for the restore only where a trash closes: %s",
  async (revive, handed) => {
    const entry = (status: string): Entry => ({
      source_id: "a",
      properties: { title: "One", vendor_id: "a", status },
    });
    const held = plain([entry("open")]);
    Object.assign(held, {
      revive,
      kindFields: [...testFields, "status"],
      kindType: {
        ...linkedType,
        fields: {
          ...linkedType.fields,
          status: {
            type: "status",
            status_values: [
              { value: "open", group: "not_started" },
              { value: "closed", group: "completed" },
            ],
          },
        },
      },
      answer: ({ kind, item }: Vendor["changes"][number]) => {
        if (kind !== "trashed") return entry(String(item.properties["status"]));
        held.entries = [entry("closed")];
        throw new Unreachable("the answer was lost");
      },
    } satisfies Partial<Vendor>);
    await harness.twoWay(held);
    const { id } = harness.server.row("a");
    harness.server.trash(id);
    await harness.twoWay(held);
    harness.server.restore(id);
    held.changes.length = 0;
    await harness.twoWay(held);
    expect(
      held.changes.map(({ kind, item }) => [kind, item.properties["status"]]),
    ).toEqual([["restored", handed]]);
    expect(harness.server.byId(id).properties["status"]).toBe(handed);
  },
);

describe("a restore that got no answer", () => {
  it.each(["lost", "killed", "down"] as const)(
    "leaves its row to be deleted once it's in the bin again: %s",
    async (fault) => {
      const f = fixture(one);
      await f.once();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      await f.once();
      harness.server.restore(id);
      f.held.set("a", { title: "One" });
      f.use.fault = fault;
      await f.once();
      harness.server.trash(id);
      await f.once();
      expect([...f.held]).toEqual([]);
    },
  );

  it.each([
    ["lost", ["take out a", "trash a"]],
    ["killed", ["take out a", "trash a"]],
    ["down", ["take out a", "trash a"]],
    ["refused", ["take out a"]],
    ["limited", ["take out a"]],
  ] as const)(
    "leaves its row to be deleted where `remake` took it out of the vendor's bin: %s",
    async (fault, sent) => {
      const f = fixture(one, false, true);
      await f.once();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      await f.once();
      harness.server.restore(id);
      f.sent();
      f.use.fault = fault;
      await f.once();
      harness.server.trash(id);
      await f.once();
      expect(f.sent()).toEqual(sent);
      expect([...f.held]).toEqual([]);
    },
  );

  it("leaves its row to be deleted where `remake` landed and `onChange` was refused", async () => {
    const f = fixture(one, false, true);
    await f.once();
    const { id } = harness.server.row("a");
    harness.server.trash(id);
    await f.once();
    harness.server.restore(id);
    f.use.refuses = "restored a";
    await f.once();
    harness.server.trash(id);
    await f.once();
    expect([...f.held]).toEqual([]);
  });
});

it("an archive that got no answer and was undone asks for nothing out of the vendor's bin", async () => {
  const f = fixture(one);
  await f.once();
  const { id } = harness.server.row("a");
  harness.server.transition(id, "archived");
  f.use.fault = "lost";
  await f.once();
  harness.server.transition(id, "active");
  await f.once();
  expect(f.sent()).toEqual(["archived a"]);
});

describe("the vendor's change to a row whose trash it didn't take", () => {
  it.each(["refused", "declined", "limited", "down"] as const)(
    "comes with the restore: %s",
    async (fault) => {
      const f = fixture(one, true);
      await f.once();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      f.held.set("a", { title: "Theirs" });
      f.use.fault = fault;
      await f.once();
      harness.server.restore(id);
      await f.once();
      await f.once();
      expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
      expect([...f.held]).toEqual([["a", { title: "Theirs" }]]);
    },
  );

  it("comes with the restore where it's only to a connection", async () => {
    const f = fixture({ ...nested, c: { title: "Three" } }, true);
    await f.once();
    const { id } = harness.server.row("b");
    harness.server.trash(id);
    f.held.set("b", {
      title: "Two",
      under: "c",
      changed_at: "2027-01-01T00:00:00.000Z",
    });
    f.use.fault = "refused";
    await f.once();
    harness.server.restore(id);
    await f.once();
    expect(
      harness.server.edges
        .filter(({ to_id }) => to_id === id)
        .map(({ from_id }) => from_id),
    ).toEqual([harness.server.row("c").id]);
  });

  it.each([
    ["refused", "active"],
    [undefined, "trashed"],
  ] as const)(
    "is noted once at most: a trash that was %s",
    async (fault, state) => {
      const f = fixture(one);
      await f.once();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      f.use.fault = fault;
      await f.once();
      f.held.set("a", { title: "Theirs" });
      await f.once();
      expect(harness.agreement(id)).toMatchObject({ state });
      const isNoted = harness.agreement(id)?.["doubted"] === true;
      expect(isNoted).toBe(state === "active");
      const before = harness.server.requests.length;
      await f.once();
      expect(
        harness.server.requests
          .slice(before)
          .filter(
            ({ method, path }) =>
              method !== "GET" && path.endsWith("/agreements"),
          ),
      ).toEqual([]);
    },
  );

  it("leaves nothing waiting for a kind that isn't carried back", async () => {
    const entry = { source_id: "a", properties: { title: "One" } };
    const held = plain([entry]);
    expect(await harness.once(held)).toBe(0);
    const { id } = harness.server.row("a");
    harness.server.trash(id);
    held.entries = [{ ...entry, properties: { title: "Theirs" } }];
    await harness.once(held);
    expect(harness.agreement(id)).not.toHaveProperty("waiting");
  });

  it("comes with the restore where the row went to the bin after the run read the log", async () => {
    const f = fixture(one, true);
    await f.once();
    const { id } = harness.server.row("a");
    f.held.set("a", { title: "Theirs" });
    harness.server.beforeAnswer = ({ path }) => {
      if (path !== "/items/lookup") return;
      harness.server.beforeAnswer = undefined;
      harness.server.trash(id);
    };
    await f.once();
    expect(f.sent()).toEqual([]);
    harness.server.restore(id);
    await f.once();
    expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
  });

  it.each(["refused", "limited"] as const)(
    "is the only reason to send a restore of a trash that was %s",
    async (fault) => {
      const f = fixture(one);
      await f.once();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      f.use.fault = fault;
      await f.once();
      harness.server.restore(id);
      await f.once();
      expect(f.sent()).toEqual(["trash a"]);
    },
  );
});

it.each([false, true])(
  "a refused trash is sent again once its row was restored and trashed again (a run between: %s)",
  async (between) => {
    const f = fixture(one);
    await f.once();
    const { id } = harness.server.row("a");
    harness.server.trash(id);
    f.use.fault = "refused";
    await f.once();
    await f.once();
    expect(f.sent()).toEqual(["trash a"]);
    harness.server.restore(id);
    if (between) await f.once();
    harness.server.trash(id);
    await f.once();
    expect(f.sent().at(-1)).toBe("trash a");
    expect([...f.held]).toEqual([]);
  },
);

it.each([false, true])(
  "an edit made just before a trash waits for the restore, which settles it with the vendor's later change (journaled: %s)",
  async (journaled) => {
    const given = (title: string, at: string) => ({
      source_id: "a",
      properties: { title, vendor_id: "v1" },
      changed_at: at,
    });
    const held = plain([given("One", "2026-01-01T00:00:00.000Z")]);
    held.journaled = journaled;
    await harness.twoWay(held);
    const { id } = harness.server.row("a");
    harness.server.edit(id, { title: "Mine" });
    harness.server.trash(id);
    held.entries = [given("Theirs", "2027-01-01T00:00:00.000Z")];
    held.answer = () => held.entries[0];
    await harness.twoWay(held);
    await harness.twoWay(held);
    expect(held.changes.map(({ kind }) => kind)).toEqual(["trashed"]);
    harness.server.restore(id);
    await harness.twoWay(held);
    expect(held.changes.map(({ kind }) => kind)).toEqual([
      "trashed",
      "restored",
    ]);
    expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
    expect(Object.keys(harness.problems())).toEqual([`conflict-lost:${id}`]);
  },
);

it("an edit made in the bin gives way to the vendor's later change, though a run came between", async () => {
  const given = (title: string, at: string) => ({
    source_id: "a",
    properties: { title, vendor_id: "v1" },
    changed_at: at,
  });
  const held = plain([given("One", "2026-01-01T00:00:00.000Z")]);
  const run = () => harness.twoWay(held);
  await run();
  const { id } = harness.server.row("a");
  harness.server.trash(id);
  await run();
  harness.server.edit(id, { title: "Mine" });
  await run();
  harness.server.advance(60_000);
  held.entries = [given("Theirs", new Date(harness.server.time).toISOString())];
  await run();
  harness.server.advance(60_000);
  harness.server.restore(id);
  await run();
  expect(harness.server.byId(id).properties["title"]).toBe("Theirs");
  expect(held.changes.flatMap(({ changed }) => [...changed])).toEqual([]);
  expect(Object.keys(harness.problems())).toEqual([`conflict-lost:${id}`]);
});

describe.each([false, true])(
  "an edit of a row that the vendor has in its bin (journaled: %s)",
  (journaled) => {
    it.each<[string, (id: string, run: () => Promise<number>) => unknown]>([
      ["made in the bin", (id) => harness.server.edit(id, { title: "Mine" })],
      [
        "made between a restore and another trash that no run saw apart",
        (id) => {
          harness.server.restore(id);
          harness.server.edit(id, { title: "Mine" });
          harness.server.trash(id);
        },
      ],
      [
        "made in the bin that the log no longer names",
        (id) => {
          harness.server.edit(id, { title: "Mine" });
          harness.server.tooOld = true;
        },
      ],
      [
        "that its trash overtook, with another made in the bin",
        async (id, run) => {
          harness.server.restore(id);
          await run();
          harness.server.edit(id, { title: "Mine" });
          harness.server.trash(id);
          await run();
          harness.server.edit(id, { note: "More" });
        },
      ],
    ])("goes with the restore: one %s", async (_, edit) => {
      const held = plain([
        { source_id: "a", properties: { title: "One", vendor_id: "v1" } },
      ]);
      held.journaled = journaled;
      const run = () => harness.twoWay(held);
      await run();
      const { id } = harness.server.row("a");
      harness.server.trash(id);
      await run();
      await edit(id, run);
      held.changes = [];
      await run();
      await run();
      expect(held.changes.filter(({ kind }) => kind !== "trashed")).toEqual([]);
      harness.server.tooOld = false;
      harness.server.restore(id);
      await run();
      const last = held.changes.at(-1);
      expect(last?.kind).toBe("restored");
      expect([...(last?.changed ?? [])]).toContain("title");
      expect(harness.server.byId(id).properties["title"]).toBe("Mine");
      expect(harness.problems()).toEqual({});
    });
  },
);

describe("a row that another row's trash took", () => {
  it.each([
    ["refused", false],
    ["limited", false],
    ["down", true],
  ] as const)(
    "has what the vendor changed of it meanwhile once it's back, where that trash was %s (edited in the bin: %s)",
    async (fault, edited) => {
      const f = fixture(nested, true);
      await f.once();
      const [a, b] = [harness.server.row("a").id, harness.server.row("b").id];
      harness.server.trash(a);
      f.held.set("b", { title: "Theirs", under: "a" });
      f.use.fault = fault;
      await f.once();
      if (edited) harness.server.edit(b, { note: "Not carried" });
      // Nothing of it is left for the connector to ask the vendor about.
      expect(harness.agreement(b)).not.toHaveProperty("waiting");
      f.use.fault = fault;
      await f.once();
      f.use.fault = undefined;
      harness.server.restore(a);
      f.sent();
      await f.once();
      expect(harness.server.byId(b)).toMatchObject({
        state: "active",
        properties: { title: "Theirs" },
      });
      expect(f.sent()).toContain("restored b");
      await f.once();
      expect(f.sent()).toEqual([]);
      expect(harness.problems()).toEqual({});
    },
  );

  it("isn't carried once its remake was declined, though the vendor changed it meanwhile", async () => {
    const f = fixture(nested, true);
    await f.once();
    const { id } = harness.server.row("a");
    harness.server.trash(id);
    f.held.set("b", { title: "Theirs", under: "a" });
    f.use.fault = "refused";
    await f.once();
    harness.server.restore(id);
    f.use.declines = "remake b";
    f.sent();
    await f.once();
    expect(f.sent()).toEqual([]);
    const b = harness.server.row("b");
    expect(b.state).toBe("active");
    expect(harness.agreement(b.id)).toMatchObject({ state: "active" });
  });

  it.each([
    ["its row changed", false],
    ["the log no longer reached back", true],
  ])(
    "whose remake was refused isn't offered again though %s, until a person moves it",
    async (_, lost) => {
      const f = fixture(nested);
      await f.once();
      const [a, b] = [harness.server.row("a").id, harness.server.row("b").id];
      harness.server.trash(a);
      await f.once();
      harness.server.restore(a);
      f.use.refuses = "remake b";
      await f.once();
      expect(f.sent()).toEqual(["trash a", "remake a", "remake b"]);
      if (lost) harness.server.tooOld = true;
      else harness.server.edit(b, { note: "Not carried" });
      await f.once();
      expect(f.sent()).toEqual([]);
      expect(Object.keys(harness.problems())).toContain(`change-refused:${b}`);
      harness.server.tooOld = false;
      harness.server.trash(b);
      harness.server.restore(b);
      await f.once();
      expect(f.sent()).toEqual(["remake b"]);
    },
  );

  it.each<[string, Fault | undefined, boolean]>([
    ["between two runs", undefined, false],
    ["with a run that didn't reach the vendor", "down", false],
    ["with a run whose trash of it the vendor refused", "refused", false],
    ["with a run that lost the log and was refused", "refused", true],
  ])(
    "is made again where it went to the bin itself and came back since, %s",
    async (_, fault, lost) => {
      const f = fixture(nested);
      await f.once();
      const [a, b] = [harness.server.row("a").id, harness.server.row("b").id];
      harness.server.trash(a);
      await f.once();
      expect([...f.held]).toEqual([]);
      harness.server.restore(a);
      harness.server.trash(b);
      harness.server.tooOld = lost;
      if (fault !== undefined) {
        f.use.fault = fault;
        await f.once();
      }
      harness.server.tooOld = false;
      harness.server.restore(b);
      await f.once();
      await f.once();
      expect([...f.held]).toEqual([
        ["a+", { title: "One" }],
        ["b+", { title: "Two", under: "a+" }],
      ]);
      expect(harness.server.byId(b).state).toBe("active");
      expect(harness.problems()).toEqual({});
    },
  );
});
