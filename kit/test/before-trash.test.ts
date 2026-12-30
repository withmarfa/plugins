import { afterEach, beforeEach, expect, it } from "vitest";
import {
  defineConnector,
  type Change,
  type ConnectionDefinition,
  type JsonValue,
  type OutboundJournal,
  type SettingsDeclaration,
  type WatchContext,
} from "../src/define.js";
import { Declined, Unreachable } from "../src/rows.js";
import { Harness, linkedType } from "./harness.js";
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

const childOf: ConnectionDefinition = {
  id: "child-of",
  cardinality: "many-to-one",
  cascade_on_delete: "cascade",
  from_type_constraints: [linkedType.id],
  to_type_constraints: [linkedType.id],
};

interface Quote {
  title: string;
  color: string;
  under?: string;
}

const colorOf = (value: JsonValue | undefined): string =>
  (value as { color: string } | undefined)?.color ?? "default";

// A vendor that deletes for good, and gives each quote a color no row holds.
function fixture(quotes: Record<string, Quote>) {
  const held = new Map(Object.entries(quotes));
  const changes: Change[] = [];
  const fault: {
    sent?: "before" | "after";
    linked?: string;
    onSend?: (
      context: Pick<WatchContext<SettingsDeclaration>, "keepBeforeTrash">,
    ) => Promise<void>;
    down?: boolean;
    journals?: boolean;
    carriesFrom?: string;
  } = {};
  const lose = (at: "before" | "after") => {
    if (fault.sent !== at) return;
    delete fault.sent;
    throw new Unreachable("the answer was lost");
  };
  const journaled = async (
    change: Change,
    outbound: OutboundJournal,
    send: () => void | Promise<void>,
  ): Promise<void> => {
    const { id } = change.item;
    const intent =
      fault.journals === true
        ? (outbound.get(id) ??
          (await outbound.save(change, { request: null, baseline: null })))
        : undefined;
    if (fault.down === true) throw new Unreachable("the vendor is down");
    await send();
    if (intent !== undefined) await outbound.acknowledge(id, intent.token);
  };
  const linkOf = ({ item }: Pick<Change, "item">) =>
    String(item.properties["vendor_id"]);
  const connector = () =>
    defineConnector({
      name: "test",
      source: "test",
      connections: [childOf],
      types: [
        {
          type: linkedType,
          fields: ["title", "vendor_id"],
          ...(fault.carriesFrom !== undefined && {
            carriesFrom: fault.carriesFrom,
          }),
        },
      ],
      async run(context) {
        await context.upsert(
          linkedType.id,
          [...held].map(([id, { title, under }]) => ({
            source_id: id,
            properties: { title, vendor_id: id },
            connections: {
              [childOf.id]:
                under === undefined ? [] : [{ type: linkedType.id, id: under }],
            },
          })),
        );
      },
      async onChange(change, context) {
        changes.push(change);
        const link = linkOf(change);
        const quote = held.get(link);
        if (change.kind !== "trashed") {
          await fault.onSend?.(context);
          if (quote !== undefined)
            quote.title = String(change.item.properties["title"]);
          return undefined;
        }
        if (quote === undefined) {
          await journaled(change, context.outbound, () => undefined);
          return undefined;
        }
        const under = [...held].filter(([, one]) => one.under === link);
        const { items } = await context.inspect(linkedType.id, {
          links: under.map(([id]) => id),
        });
        for (const [item, { color }] of [
          [change.item, quote] as const,
          ...items.flatMap((item) => {
            const one = held.get(linkOf({ item }));
            return one === undefined ? [] : [[item, one] as const];
          }),
        ])
          if (!(await context.keepBeforeTrash(item, { color })))
            throw new Declined("its color would be lost");
        await journaled(change, context.outbound, () => {
          lose("before");
          held.delete(link);
          for (const [id] of under) held.delete(id);
          lose("after");
        });
        return undefined;
      },
      async remake(change, context) {
        changes.push(change);
        const link = linkOf(change);
        if (held.has(link)) return false;
        await journaled(change, context.outbound, async () => {
          const id = `${link}+`;
          held.set(id, {
            title: String(change.item.properties["title"]),
            color: colorOf(change.beforeTrash),
          });
          await context.setLink(change.item, id, "id");
          if (fault.linked === link) {
            delete fault.linked;
            throw new Unreachable("the answer was lost");
          }
        });
        return true;
      },
    });
  return {
    held,
    fault,
    changes: () => changes.splice(0),
    once: async () => {
      const code = await start(connector(), harness.runtime(["--once"], {}));
      expect(code, harness.lines.join("\n")).toBe(0);
    },
  };
}

const row = (id: string) => harness.server.row(id);
const kept = (id: string) => harness.agreement(row(id).id)?.["beforeTrash"];

async function seeded(
  quotes: Record<string, Quote> = { a: { title: "One", color: "red" } },
) {
  const f = fixture(quotes);
  await f.once();
  return f;
}

it("gives a restore what the vendor held, and drops it once the restore is answered", async () => {
  const f = await seeded();
  harness.server.trash(row("a").id);
  await f.once();
  expect([...f.held]).toEqual([]);
  expect(kept("a")).toEqual({ color: "red" });

  harness.server.restore(row("a").id);
  await f.once();
  expect([...f.held]).toEqual([["a+", { title: "One", color: "red" }]]);
  expect(kept("a")).toBeUndefined();
});

it.each([
  ["", false],
  [", from the outbound journal", true],
])(
  "keeps it through a trash whose answer was lost, for the trash sent again%s and the restore",
  async (_, journals) => {
    const f = await seeded();
    f.fault.journals = journals;
    harness.server.trash(row("a").id);
    f.fault.sent = "after";
    await f.once();
    expect([...f.held]).toEqual([]);
    f.changes();
    await f.once();
    expect(f.changes().map((one) => [one.kind, one.beforeTrash])).toEqual([
      ["trashed", { color: "red" }],
    ]);

    harness.server.restore(row("a").id);
    await f.once();
    expect(f.held.get("a+")?.color).toBe("red");
  },
);

it.each([
  ["after", "a+"],
  ["before", "a"],
] as const)(
  "offers a row restored before its unanswered trash is sent again, the answer lost %s the delete",
  async (sent, id) => {
    const f = await seeded();
    harness.server.trash(row("a").id);
    f.fault.sent = sent;
    await f.once();
    harness.server.restore(row("a").id);
    await f.once();
    expect([...f.held]).toEqual([[id, { title: "One", color: "red" }]]);
    expect(kept("a")).toBeUndefined();
    f.changes();
    await f.once();
    expect(f.changes()).toEqual([]);
  },
);

it("gives nothing for a row trashed before anything was kept", async () => {
  const f = await seeded();
  harness.server.trash(row("a").id);
  await f.once();
  const agreement = harness.agreement(row("a").id);
  Reflect.deleteProperty(agreement ?? {}, "beforeTrash");
  expect(kept("a")).toBeUndefined();

  harness.server.restore(row("a").id);
  f.changes();
  await f.once();
  expect(f.changes()[0]).not.toHaveProperty("beforeTrash");
  expect(f.held.get("a+")?.color).toBe("default");
});

it("keeps the first value where the row is restored and trashed again between runs, and a new one after a restore was carried", async () => {
  const f = await seeded();
  harness.server.trash(row("a").id);
  await f.once();
  harness.server.restore(row("a").id);
  harness.server.trash(row("a").id);
  await f.once();
  expect(kept("a")).toEqual({ color: "red" });
  harness.server.restore(row("a").id);
  await f.once();

  const again = f.held.get("a+");
  if (again !== undefined) again.color = "blue";
  harness.server.trash(row("a").id);
  await f.once();
  expect(kept("a")).toEqual({ color: "blue" });
});

it("hands an edit made in the bin beside it", async () => {
  const f = await seeded();
  harness.server.trash(row("a").id);
  await f.once();
  harness.server.edit(row("a").id, { title: "Mine" });
  await f.once();
  harness.server.restore(row("a").id);
  f.changes();
  await f.once();
  const [offered] = f.changes();
  expect(offered?.beforeTrash).toEqual({ color: "red" });
  expect(f.held.get("a+")).toEqual({ title: "Mine", color: "red" });
});

it("keeps one for each row a trash takes with it", async () => {
  const f = await seeded({
    a: { title: "One", color: "red" },
    b: { title: "Two", color: "blue", under: "a" },
  });
  harness.server.trash(row("a").id);
  await f.once();
  expect([...f.held]).toEqual([]);
  expect(kept("b")).toEqual({ color: "blue" });

  harness.server.restore(row("a").id);
  await f.once();
  expect([...f.held.values()].map(({ color }) => color)).toEqual([
    "red",
    "blue",
  ]);
  expect(kept("b")).toBeUndefined();
});

it.each(["a", "b"])(
  "hands it to the replay of %s's restore after a read of the row",
  async (id) => {
    const f = await seeded({
      a: { title: "One", color: "red" },
      b: { title: "Two", color: "blue", under: "a" },
    });
    f.fault.journals = true;
    harness.server.trash(row("a").id);
    await f.once();
    harness.server.restore(row("a").id);
    f.fault.linked = id;
    await f.once();
    f.changes();
    await f.once();
    expect(
      f
        .changes()
        .filter(({ item }) => item.id === row(id).id)
        .map(({ beforeTrash }) => beforeTrash),
    ).toEqual([{ color: id === "a" ? "red" : "blue" }]);
    expect(kept("a")).toBeUndefined();
    expect(kept("b")).toBeUndefined();
  },
);

it("sends an edit of a row that another's trash took once it is restored", async () => {
  const f = await seeded({
    a: { title: "One", color: "red" },
    b: { title: "Two", color: "blue", under: "a" },
  });
  harness.server.edit(row("b").id, { title: "Mine" });
  harness.server.trash(row("a").id);
  f.changes();
  await f.once();
  await f.once();
  expect(f.changes().map(({ kind }) => kind)).toEqual(["trashed"]);
  harness.server.restore(row("a").id);
  await f.once();
  expect([...f.held.values()].map(({ title }) => title)).toEqual([
    "One",
    "Mine",
  ]);
});

it("gives a function what the row has kept, and lets it change or leave it", async () => {
  const f = await seeded({
    a: { title: "One", color: "red" },
    b: { title: "Two", color: "blue" },
    c: { title: "Three", color: "green" },
  });
  harness.server.trash(row("a").id);
  await f.once();
  const given: (JsonValue | undefined)[] = [];
  f.fault.onSend = async ({ keepBeforeTrash }) => {
    for (const id of ["a", "b", "c"])
      await keepBeforeTrash(row(id), (kept) => {
        given.push(kept);
        return kept === undefined ? undefined : { color: "violet" };
      });
    await keepBeforeTrash(row("c"), { color: "never" });
  };
  harness.server.edit(row("b").id, { title: "Mine" });
  await f.once();
  expect(given).toEqual([{ color: "red" }, undefined, undefined]);
  expect(["a", "b", "c"].map(kept)).toEqual([
    { color: "violet" },
    undefined,
    undefined,
  ]);
});

it("keeps it while its kind is settled anew with the row in the bin", async () => {
  const f = await seeded();
  harness.server.trash(row("a").id);
  await f.once();
  f.fault.carriesFrom = "2";
  await f.once();
  expect(kept("a")).toEqual({ color: "red" });
  harness.server.restore(row("a").id);
  await f.once();
  expect(f.held.get("a+")?.color).toBe("red");
});

it("says before the delete that a value over the limit is not kept", async () => {
  const f = await seeded({ a: { title: "One", color: "r".repeat(8 * 1024) } });
  harness.server.trash(row("a").id);
  await f.once();
  expect([...f.held.keys()]).toEqual(["a"]);
  expect(kept("a")).toBeUndefined();
  expect(harness.problems()[`declined:${row("a").id}`]).toContain(
    "its color would be lost",
  );
});

it.each([
  ["declines a trash with no room left for the edit and restore of", 8000, "a"],
  ["keeps what fits beside the edit and restore of", 2000, "a+"],
] as const)("%s a row whose agreement is half full", async (_, size, left) => {
  const color = "r".repeat(size);
  const f = await seeded({ a: { title: "One", color } });
  const { id } = row("a");
  Object.assign(harness.agreement(id) ?? {}, {
    tags: { marfa: ["t".repeat(8050)] },
  });
  harness.server.trash(id);
  await f.once();
  harness.server.edit(id, { title: "Mine" });
  await f.once();
  harness.server.restore(id);
  await f.once();
  expect([...f.held.keys()]).toEqual([left]);
  expect(f.held.get(left)?.title).toBe("Mine");
  expect(f.held.get(left)?.color === color).toBe(true);
});

it("carries many journaled restores after a run that finds the vendor down", async () => {
  const color = "r".repeat(3000);
  const ids = Array.from({ length: 100 }, (_, at) => `q${String(at)}`);
  const f = await seeded(
    Object.fromEntries(ids.map((id) => [id, { title: id, color }])),
  );
  for (const id of ids) harness.server.trash(row(id).id);
  await f.once();
  expect(f.held.size).toBe(0);
  for (const id of ids) harness.server.restore(row(id).id);
  Object.assign(f.fault, { journals: true, down: true });
  await f.once();
  expect(harness.kept()["outbound"]).toHaveLength(100);
  f.fault.down = false;
  await f.once();
  expect([...f.held.keys()]).toEqual(ids.map((id) => `${id}+`));
  expect([...f.held.values()].every((one) => one.color === color)).toBe(true);
});
