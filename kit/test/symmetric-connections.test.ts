import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, ConnectionDefinition, Entry } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import { Harness, noteType, testType, vendor, type Vendor } from "./harness.js";
import type { Row } from "./scripted-server.js";

const related: ConnectionDefinition = {
  id: "test.related",
  cardinality: "many-to-many",
  from_type_constraints: [testType.id],
  to_type_constraints: [testType.id],
};

let harness: Harness;
let held: Vendor;
// The pairs that the service holds, each once, in the order of their links.
let pairs: Set<string>;
let items: string[];
let failing: "unsent" | "unanswered" | undefined;
let refusing: boolean;

const pairOf = (one: string, other: string) => [one, other].sort().join(" ");
const linkOf = ({ properties }: Pick<Row, "properties">): string =>
  String(properties["vendor_id"]);
const row = (id: string): Row => {
  const found = harness.server.rows.find((one) => linkOf(one) === id);
  if (found === undefined) throw new Error(`no row ${id}`);
  return found;
};
const entry = (id: string): Entry => ({
  source_id: id,
  properties: { title: id, vendor_id: id },
  connections: {
    [related.id]: items
      .filter((other) => pairs.has(pairOf(id, other)))
      .map((other) => ({ type: testType.id, id: other })),
  },
});

function take({ item, connections }: Change): Entry | undefined {
  if (refusing) return entry(linkOf(item));
  const how = failing;
  failing = undefined;
  if (how === "unsent") throw new Unreachable("not sent");
  const { added = [], removed = [] } = connections?.[related.id] ?? {};
  for (const other of added) pairs.add(pairOf(linkOf(item), linkOf(other)));
  for (const other of removed)
    pairs.delete(pairOf(linkOf(item), linkOf(other)));
  if (how === "unanswered") throw new Unreachable("no answer");
  return undefined;
}

beforeEach(async () => {
  harness = await Harness.create();
  harness.server.grants = {
    type_permissions: { [testType.id]: "write" },
    edge_permissions: { [related.id]: "write" },
  };
  pairs = new Set();
  items = ["a", "b", "c"];
  failing = undefined;
  refusing = false;
  held = vendor();
  held.connections = [related];
  held.symmetric = [related.id];
  held.answer = take;
  held.twoWayRead = (context) => context.upsert(testType.id, items.map(entry));
});
afterEach(() => harness.close());

const draw = (from: string, to: string) =>
  harness.server.drawEdge(row(from).id, row(to).id, related.id, {});
const erase = (): void => {
  for (const { id } of [...harness.server.edges]) harness.server.removeEdge(id);
};
const shown = (): string[] =>
  harness.server.edges.map((edge) =>
    [edge.from_id, edge.to_id]
      .map((id) => linkOf(harness.server.byId(id)))
      .join(" "),
  );

async function run(): Promise<number> {
  held.changes = [];
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.length;
}
async function settled(): Promise<void> {
  await run();
  const drawn = harness.server.edges.map(({ id }) => id);
  expect(await run()).toBe(0);
  expect(harness.server.edges.map(({ id }) => id)).toEqual(drawn);
}
const both = (drawn: string[], service: string[]): void => {
  expect(shown()).toEqual(drawn);
  expect([...pairs]).toEqual(service);
};

it("draws one for the two that the service names, from the first by link", async () => {
  pairs.add("a b").add("b c");
  await run();
  both(["a b", "b c"], ["a b", "b c"]);
  pairs.delete("a b");
  await settled();
  both(["b c"], ["b c"]);
});

it("draws one between items that are both new, and between a new one and an old one", async () => {
  items = ["b"];
  await run();
  items = ["a", "b", "c"];
  pairs.add("a b").add("a c");
  await settled();
  expect(shown().sort()).toEqual(["a b", "a c"]);
});

describe.each([
  ["a", "b"],
  ["b", "a"],
])("drawn from %s to %s", (from, to) => {
  beforeEach(async () => {
    await run();
    draw(from, to);
  });

  it("stays as it was drawn", async () => {
    expect(await run()).toBe(1);
    await settled();
    both([`${from} ${to}`], ["a b"]);
  });

  it("is removed before a run read it", async () => {
    await run();
    erase();
    await settled();
    both([], []);
  });

  it("is removed after a change that got no answer", async () => {
    failing = "unanswered";
    await run();
    both([`${from} ${to}`], ["a b"]);
    erase();
    await settled();
    both([], []);
  });

  it.each([
    ["alone", false],
    ["beside a change of the other item", true],
  ])(
    "stays as it was drawn where the service refuses its removal, %s",
    async (_, beside) => {
      await run();
      await run();
      erase();
      if (beside) harness.server.edit(row(to).id, { note: "changed" });
      refusing = true;
      expect(await run()).toBe(beside ? 2 : 1);
      both([`${from} ${to}`], ["a b"]);
      refusing = false;
      await settled();
      both([`${from} ${to}`], ["a b"]);
    },
  );

  it("stays apart where it was removed while the kind was off", async () => {
    await run();
    await run();
    const turn = async (enabled: boolean): Promise<void> => {
      const { mapping } = harness.server;
      mapping.version += 1;
      mapping.kinds["entry"] = { enabled, target_type: testType.id };
      harness.server.saveMapping();
      expect(await run()).toBe(0);
    };
    await turn(false);
    erase();
    await turn(true);
    await settled();
    both([], ["a b"]);
  });

  it("is removed at the service", async () => {
    await run();
    await run();
    pairs.clear();
    await settled();
    both([], []);
  });

  it.each(["unsent", "unanswered"] as const)(
    "is drawn from the other end instead, after one that is %s",
    async (how) => {
      failing = how;
      await run();
      erase();
      draw(to, from);
      await settled();
      both([`${to} ${from}`], ["a b"]);
    },
  );

  it.each([undefined, "unsent", "unanswered"] as const)(
    "is drawn from the other end instead, after a removal that is %s",
    async (how) => {
      await run();
      erase();
      if (how !== undefined) {
        failing = how;
        await run();
      }
      draw(to, from);
      await settled();
      both([`${to} ${from}`], ["a b"]);
    },
  );

  it.each([
    ["before a run", false],
    ["once it was sent", true],
  ])(
    "shows once where it's drawn from the other end too, %s",
    async (_, sent) => {
      if (sent) await run();
      harness.server.advance(1000);
      draw(to, from);
      await settled();
      both([`${from} ${to}`], ["a b"]);
      erase();
      await settled();
      both([], []);
    },
  );

  it("is sent once where a run ended before the service answered", async () => {
    held.changes = [];
    await harness.cutOff(held, () => pairs.size > 0);
    expect([...pairs]).toEqual(["a b"]);
    erase();
    await settled();
    both([], []);
  });
});

it.each<[string, Partial<Vendor>]>([
  ["isn't declared", { symmetric: ["test.other"] }],
  [
    "holds one for an item",
    { connections: [{ ...related, cardinality: "many-to-one" }] },
  ],
  [
    "runs from another type too",
    {
      notes: [],
      connections: [
        { ...related, from_type_constraints: [testType.id, noteType.id] },
      ],
    },
  ],
])("refuses a type that %s", async (_, change) => {
  Object.assign(held, change);
  if (held.notes !== undefined)
    harness.server.grants = {
      ...harness.server.grants,
      type_permissions: { [testType.id]: "write", [noteType.id]: "write" },
    };
  await expect(harness.twoWay(held)).rejects.toThrow(
    `the connector names ${held.symmetric?.[0] ?? ""} as symmetric`,
  );
});

it("moves to the end that it is drawn from again while the log lost the connector's place, also where people draw the type too", async () => {
  const references = { ...related, id: "references" };
  harness.server.grants = {
    type_permissions: { [testType.id]: "write" },
    edge_permissions: { [references.id]: "write" },
  };
  held.connections = [references];
  held.symmetric = [references.id];
  const named = [["a", "b"]];
  held.twoWayRead = (context) =>
    context.upsert(
      testType.id,
      items.map((id) => ({
        source_id: id,
        properties: { title: id, vendor_id: id },
        connections: {
          [references.id]: named
            .filter((pair) => pair.includes(id))
            .map((pair) => ({
              type: testType.id,
              id: pair.find((one) => one !== id) ?? "",
            })),
        },
      })),
    );
  await run();
  expect(await run()).toBe(0);
  expect(shown()).toEqual(["a b"]);
  erase();
  harness.server.drawEdge(row("b").id, row("a").id, references.id, {});
  harness.server.tooOld = true;
  expect(await run()).toBe(0);
  expect(shown()).toEqual(["b a"]);
});
