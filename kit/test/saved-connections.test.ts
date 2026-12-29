import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agreement } from "../src/agreement.js";
import type {
  Change,
  ConnectionDefinition,
  Entry,
  Item,
  Target,
} from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import { Harness, noteType, testType, vendor, type Vendor } from "./harness.js";
import type { Request, Row } from "./scripted-server.js";

const between = (
  id: string,
  cardinality: ConnectionDefinition["cardinality"],
): ConnectionDefinition => ({
  id,
  cardinality,
  from_type_constraints: [testType.id],
  to_type_constraints: [testType.id],
});
const inList = between("test.in-list", "many-to-one");
const blocks = between("test.blocks", "many-to-many");
const holds = between("test.holds", "one-to-many");
const pairs = between("test.pairs", "one-to-one");
const inCollection = between("in-collection", "many-to-many");
// A type that people draw between the same items themselves.
const attachedTo: ConnectionDefinition = {
  ...between("attached-to", "many-to-many"),
  cascade_on_delete: "with-hosts",
};
const childOf: ConnectionDefinition = {
  ...between("child-of", "many-to-one"),
  cascade_on_delete: "cascade",
};

type Named = Record<string, readonly (string | [string, number])[]>;
type Failing = "unsent" | "unanswered" | Error;

const agreements = "POST /connectors/connector-1/agreements";
const saves = ({ method, path }: Request): boolean =>
  `${method} ${path}` === agreements;
const draws = ({ method, path }: Request): boolean =>
  path.startsWith("/edges") && method !== "GET";
// From the request after one for which `on` answers.
const after = (on: (request: Request) => boolean, times = 1) => {
  let seen = 0;
  return (request: Request): boolean => {
    const past = seen >= times;
    if (on(request)) seen += 1;
    return past;
  };
};
const savesMarks = (request: Request): boolean =>
  saves(request) && JSON.stringify(request.body).includes('"writing"');

let harness: Harness;
let held: Vendor;
// What the service holds of each item's connections.
let service: Map<string, Record<string, Map<string, number | undefined>>>;
let failing: Failing | undefined;
// Hands over only what changed since the last run that ended well.
let changed: Set<string> | undefined;

async function begin(): Promise<void> {
  harness = await Harness.create();
  service = new Map();
  failing = undefined;
  changed = undefined;
  const all = [inList, blocks, holds, pairs, inCollection, attachedTo];
  harness.server.grants = {
    type_permissions: { [testType.id]: "write" },
    edge_permissions: Object.fromEntries(
      [...all.map(({ id }) => id), "parent-of"].map((id) => [id, "write"]),
    ),
  };
  // The test's type holds no container role, which the instance's own
  // constraint asks of the target.
  const served = harness.server.edgeTypes.get("in-collection");
  if (served !== undefined) served["to_type_constraints"] = ["*"];
  held = vendor();
  held.connections = [...all, childOf];
  held.answer = take;
  held.twoWayRead = reads;
}
beforeEach(begin);
afterEach(() => harness.close());

const reads: NonNullable<Vendor["twoWayRead"]> = (context) =>
  context.upsert(
    testType.id,
    [...service.keys()]
      .filter((id) => changed === undefined || changed.has(id))
      .map(entry),
  );

function entry(id: string): Entry {
  return {
    source_id: id,
    properties: { title: id, vendor_id: id },
    connections: Object.fromEntries(
      Object.entries(service.get(id) ?? {}).map(([type, targets]) => [
        type,
        [...targets].map(([target, position]): Target => ({
          type: testType.id,
          id: target,
          ...(position !== undefined && { position }),
        })),
      ]),
    ),
  };
}

function put(id: string, named: Named = {}): void {
  service.set(id, {
    ...service.get(id),
    ...Object.fromEntries(
      Object.entries(named).map(([type, targets]) => [
        type,
        new Map(
          targets.map((one) =>
            typeof one === "string" ? [one, undefined] : one,
          ),
        ),
      ]),
    ),
  });
  changed?.add(id);
}

const linkOf = ({ properties }: Pick<Row, "properties">): string =>
  String(properties["vendor_id"] ?? properties["title"]);

function take(change: Change): Entry | undefined {
  const { failing: how } = { failing };
  failing = undefined;
  if (how === "unsent") throw new Unreachable("not sent");
  if (how instanceof Error) throw how;
  const id = linkOf(change.item);
  if (change.kind === "trashed" || change.kind === "purged") service.delete(id);
  else {
    const held = service.get(id) ?? {};
    service.set(id, held);
    for (const [type, { added, removed, moved }] of Object.entries(
      change.connections ?? {},
    )) {
      const one = [inList.id, pairs.id, childOf.id].includes(type);
      const targets = (held[type] ??= new Map());
      for (const row of removed) targets.delete(linkOf(row));
      if (one && added.length > 0) targets.clear();
      for (const row of added)
        targets.set(linkOf(row), row.position ?? undefined);
      for (const { item, position } of moved)
        targets.set(linkOf(item), position ?? undefined);
    }
  }
  changed?.add(id);
  if (how === "unanswered") throw new Unreachable("no answer");
  return undefined;
}

const row = (id: string): Row => {
  const found = harness.server.rows.find((one) => linkOf(one) === id);
  if (found === undefined) throw new Error(`no row ${id}`);
  return found;
};
const targetsOf = (id: string, type: string): string[] =>
  harness.server
    .targetsOf(row(id).id, type)
    .map((target) => linkOf(harness.server.byId(target)))
    .sort();
const edgeOf = (id: string, type: string, target?: string) => {
  const edge = harness.server.edges.find(
    (one) =>
      one.from_id === row(id).id &&
      one.edge_type === type &&
      (target === undefined || one.to_id === row(target).id),
  );
  if (edge === undefined) throw new Error(`no ${type} from ${id}`);
  return edge;
};
const atService = (id: string, type: string): string[] =>
  [...(service.get(id)?.[type]?.keys() ?? [])].sort();
const agreement = (id: string) =>
  harness.agreement(row(id).id) as Agreement | undefined;

// As a person draws, removes or moves one in Marfa.
const draw = (id: string, type: string, target: string, position?: number) =>
  harness.server.drawEdge(
    row(id).id,
    row(target).id,
    type,
    position === undefined ? {} : { position },
  );
const erase = (id: string, type: string, target?: string) => {
  harness.server.removeEdge(edgeOf(id, type, target).id);
};
const move = (id: string, type: string, target: string) =>
  harness.server.updateEdge(edgeOf(id, type).id, { to_id: row(target).id });

function sent(): unknown[] {
  return held.changes.map(({ kind, item, connections }) => ({
    [kind === "updated" ? linkOf(item) : `${kind} ${linkOf(item)}`]:
      Object.fromEntries(
        Object.entries(connections ?? {}).map(
          ([type, { added, removed, moved }]) => [
            type,
            [
              ...added.map((row) => `+${linkOf(row)}`),
              ...removed.map((row) => `-${linkOf(row)}`),
              ...moved.map(
                ({ item, position }) => `${linkOf(item)}@${String(position)}`,
              ),
            ],
          ],
        ),
      ),
  }));
}

async function run(): Promise<unknown[]> {
  held.changes = [];
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  changed?.clear();
  return sent();
}

// Every item and what it is connected to, agreed by both sides.
async function agreed(named: Record<string, Named>): Promise<void> {
  for (const [id, of] of Object.entries(named)) put(id, of);
  await run();
  expect(await run()).toEqual([]);
}

const conditions = () =>
  Object.keys(harness.problems()).filter((key) => key.startsWith("connection"));

const cutOff = async (from: (request: Request) => boolean): Promise<void> => {
  held.changes = [];
  expect(await harness.cutOff(held, from)).not.toBe(0);
};

describe("after a run that stopped as it wrote the service's connections", () => {
  beforeEach(async () => {
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["x"] },
      one: {},
      two: {},
      three: {},
      x: {},
      y: {},
      z: {},
    });
    changed = new Set();
    put("a", { [inList.id]: ["two"], [blocks.id]: ["y"] });
  });

  // Two are removed, one to a request, and two drawn in one.
  describe.each([
    ["before it wrote any", after(savesMarks)],
    ["once it removed one", after(draws)],
    ["once it removed both", after(draws, 2)],
    ["once it wrote all", after(draws, 3)],
  ])("%s", (_, from) => {
    beforeEach(() => cutOff(from));

    it("sends nothing, and holds what the service does", async () => {
      expect(await run()).toEqual([]);
      expect(targetsOf("a", inList.id)).toEqual(["two"]);
      expect(targetsOf("a", blocks.id)).toEqual(["y"]);
      expect(await run()).toEqual([]);
      expect(conditions()).toEqual([]);
      expect(agreement("a")?.edges).toBeUndefined();
    });

    it("sends another that a person drew since", async () => {
      draw("a", blocks.id, "z");
      await run();
      await run();
      expect(atService("a", blocks.id)).toEqual(["y", "z"]);
      expect(targetsOf("a", blocks.id)).toEqual(["y", "z"]);
      expect(atService("a", inList.id)).toEqual(["two"]);
    });

    it("leaves it to what the item holds where the log no longer reaches back", async () => {
      harness.server.tooOld = true;
      expect(await run()).toEqual([]);
      expect(targetsOf("a", inList.id)).toEqual(["two"]);
      expect(targetsOf("a", blocks.id)).toEqual(["y"]);
    });
  });

  it("before it wrote any leaves what a person draws once the service went back on it", async () => {
    await cutOff(after(savesMarks));
    put("a", { [inList.id]: ["one"], [blocks.id]: ["x"] });
    changed?.clear();
    expect(await run()).toEqual([]);
    expect(agreement("a")?.edges).toBeUndefined();
    draw("a", blocks.id, "y");
    expect(await run()).toEqual([{ a: { [blocks.id]: ["+y"] } }]);
    expect(targetsOf("a", blocks.id)).toEqual(["x", "y"]);
  });

  it("before it wrote any takes none that a person drew and removed before for its own", async () => {
    draw("a", blocks.id, "y");
    erase("a", blocks.id, "y");
    await cutOff(after(savesMarks));
    expect(await run()).toEqual([]);
    expect(targetsOf("a", blocks.id)).toEqual(["y"]);
  });

  it("writes none of an item that was purged as it saved", async () => {
    put("b", { [blocks.id]: ["x"] });
    await run();
    put("a", { [inList.id]: ["three"] });
    put("b", { [blocks.id]: ["y"] });
    const { id } = row("a");
    harness.server.beforeAnswer = (request) => {
      if (!savesMarks(request)) return;
      harness.server.beforeAnswer = undefined;
      harness.server.trash(id);
      harness.server.purgeById(id);
    };
    const before = harness.server.requests.length;
    await run();
    expect(targetsOf("b", blocks.id)).toEqual(["y"]);
    expect(
      JSON.stringify(harness.server.requests.slice(before).filter(draws)),
    ).not.toContain(id);
  });

  describe("once it wrote all", () => {
    beforeEach(() => cutOff(after(draws, 3)));

    it("sends what a person changed of them since", async () => {
      move("a", inList.id, "three");
      erase("a", blocks.id, "y");
      draw("a", blocks.id, "x");
      expect(await run()).toEqual([
        { a: { [inList.id]: ["+three", "-two"], [blocks.id]: ["+x", "-y"] } },
      ]);
      expect(targetsOf("a", inList.id)).toEqual(["three"]);
      expect(targetsOf("a", blocks.id)).toEqual(["x"]);
      expect(await run()).toEqual([]);
    });

    it("sends one that a person undid", async () => {
      move("a", inList.id, "one");
      expect(await run()).toEqual([{ a: { [inList.id]: ["+one", "-two"] } }]);
      expect(atService("a", inList.id)).toEqual(["one"]);
      expect(targetsOf("a", inList.id)).toEqual(["one"]);
      expect(await run()).toEqual([]);
    });

    it("takes the service's next change", async () => {
      put("a", { [inList.id]: ["three"], [blocks.id]: ["y", "z"] });
      expect(await run()).toEqual([]);
      expect(targetsOf("a", inList.id)).toEqual(["three"]);
      expect(targetsOf("a", blocks.id)).toEqual(["y", "z"]);
    });
  });
});

describe("a change of connections that the service took without an answer", () => {
  beforeEach(async () => {
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["x", "y"] },
      one: {},
      two: {},
      three: {},
      x: {},
      y: {},
      z: {},
    });
    move("a", inList.id, "two");
    erase("a", blocks.id, "y");
    draw("a", blocks.id, "z");
    failing = "unanswered";
    expect(await run()).toEqual([
      { a: { [inList.id]: ["+two", "-one"], [blocks.id]: ["+z", "-y"] } },
    ]);
    expect(atService("a", blocks.id)).toEqual(["x", "z"]);
  });

  const inBoth = (list: string[], blocked: string[]) => {
    expect(atService("a", inList.id)).toEqual(list);
    expect(targetsOf("a", inList.id)).toEqual(list);
    expect(atService("a", blocks.id)).toEqual(blocked);
    expect(targetsOf("a", blocks.id)).toEqual(blocked);
    expect(agreement("a")?.edges).toBeUndefined();
    expect(agreement("a")?.waiting).toBeUndefined();
  };

  it("isn't sent again where the person left it", async () => {
    expect(await run()).toEqual([]);
    inBoth(["two"], ["x", "z"]);
    expect(await run()).toEqual([]);
  });

  it("is sent back where the person undid it", async () => {
    move("a", inList.id, "one");
    erase("a", blocks.id, "z");
    draw("a", blocks.id, "y");
    expect(await run()).toEqual([
      { a: { [inList.id]: ["+one", "-two"], [blocks.id]: ["+y", "-z"] } },
    ]);
    inBoth(["one"], ["x", "y"]);
    expect(await run()).toEqual([]);
  });

  it("goes on to another where the person moved it again", async () => {
    move("a", inList.id, "three");
    erase("a", blocks.id, "x");
    expect(await run()).toEqual([
      { a: { [inList.id]: ["+three", "-two"], [blocks.id]: ["-x"] } },
    ]);
    inBoth(["three"], ["z"]);
    expect(await run()).toEqual([]);
  });

  it("gives way to the service's own change since", async () => {
    put("a", { [inList.id]: ["three"], [blocks.id]: ["x", "z", "one"] });
    move("a", inList.id, "one");
    erase("a", blocks.id, "z");
    expect(await run()).toEqual([{ a: { [blocks.id]: ["-z"] } }]);
    inBoth(["three"], ["one", "x"]);
    expect(await run()).toEqual([]);
  });

  it("stands while a run can't show it, and is settled by the first that can", async () => {
    move("a", inList.id, "one");
    held.twoWayRead = (context) => {
      context.unread(testType.id, ["a"]);
      return Promise.resolve();
    };
    expect(await run()).toEqual([]);
    held.twoWayRead = (context) => {
      context.stillThere(testType.id, ["a"]);
      return Promise.resolve();
    };
    expect(await run()).toEqual([{ a: { [blocks.id]: ["+z", "-y"] } }]);
    held.twoWayRead = reads;
    expect(await run()).toEqual([{ a: { [inList.id]: ["+one", "-two"] } }]);
    inBoth(["one"], ["x", "z"]);
  });

  it("stands for a type that the entry leaves out", async () => {
    move("a", inList.id, "one");
    held.twoWayRead = async (context) => {
      const { connections, ...rest } = entry("a");
      expect(connections).toBeDefined();
      await context.upsert(testType.id, [rest]);
    };
    await run();
    held.twoWayRead = reads;
    expect(await run()).toEqual([{ a: { [inList.id]: ["+one", "-two"] } }]);
    inBoth(["one"], ["x", "z"]);
  });

  it("gives way where the service took the item out, though the person undid the move", async () => {
    move("a", inList.id, "one");
    put("a", { [inList.id]: [] });
    await run();
    await run();
    inBoth([], ["x", "z"]);
  });

  it("is let go where a run that reads everything says nothing of the item", async () => {
    move("a", inList.id, "one");
    changed = new Set();
    put("a", { [inList.id]: ["one"], [blocks.id]: ["x", "y"] });
    changed.clear();
    expect(await run()).toEqual([{ a: { [blocks.id]: ["+z", "-y"] } }]);
    expect(agreement("a")?.edges).toBeUndefined();
    put("a", { [inList.id]: ["two"] });
    expect(await run()).toEqual([]);
    inBoth(["two"], ["x", "z"]);
  });

  it.each(["trashed", "purged"])(
    "is sent back though the list it was moved to is %s since",
    async (how) => {
      move("a", inList.id, "one");
      harness.server.trash(row("two").id);
      if (how === "purged") harness.server.purgeById(row("two").id);
      expect(await run()).toEqual([
        {
          a: {
            [inList.id]: how === "purged" ? ["+one"] : ["+one", "-two"],
          },
        },
        { [`${how} two`]: {} },
      ]);
      expect(atService("a", inList.id)).toEqual(["one"]);
      expect(targetsOf("a", inList.id)).toEqual(["one"]);
    },
  );

  it("is sent back once the item is out of the bin", async () => {
    move("a", inList.id, "one");
    held.answer = (change) =>
      change.kind === "trashed" ? undefined : take(change);
    harness.server.trash(row("a").id);
    expect(await run()).toEqual([{ "trashed a": {} }]);
    harness.server.restore(row("a").id);
    expect(await run()).toEqual([
      { "restored a": { [inList.id]: ["+one", "-two"] } },
    ]);
    inBoth(["one"], ["x", "z"]);
  });

  it("is sent back though the log no longer reaches back", async () => {
    move("a", inList.id, "one");
    erase("a", blocks.id, "z");
    harness.server.tooOld = true;
    expect(await run()).toEqual([
      { a: { [inList.id]: ["+one", "-two"], [blocks.id]: ["-z"] } },
    ]);
    inBoth(["one"], ["x"]);
  });

  it("goes once the connector has no such connection", async () => {
    held.connections = [inList];
    harness.server.grants.edge_permissions = { [inList.id]: "write" };
    delete service.get("a")?.[blocks.id];
    move("a", inList.id, "one");
    expect(await run()).toEqual([{ a: { [inList.id]: ["+one", "-two"] } }]);
    expect(agreement("a")?.edges).toBeUndefined();
  });

  it("is sent back out of the bin where a read showed the item in it", async () => {
    move("a", inList.id, "one");
    held.answer = (change) =>
      change.kind === "trashed" ? undefined : take(change);
    harness.server.trash(row("a").id);
    changed = new Set(["a"]);
    await run();
    harness.server.restore(row("a").id);
    expect(await run()).toEqual([
      { "restored a": { [inList.id]: ["+one", "-two"] } },
    ]);
    inBoth(["one"], ["x", "z"]);
  });

  it("leaves nothing once the item is purged", async () => {
    move("a", inList.id, "one");
    const { id } = row("a");
    harness.server.trash(id);
    harness.server.purgeById(id);
    expect(await run()).toEqual([{ "purged a": {} }]);
    expect(harness.agreement(id)).toBeUndefined();
    expect(await run()).toEqual([]);
  });
});

describe.each([true, false])(
  "a move with no answer between homes of a type that allows several, taken: %s",
  (taken) => {
    const home = (to: string): void => {
      erase("a", inCollection.id);
      draw("a", inCollection.id, to);
    };
    beforeEach(async () => {
      await agreed({
        a: { [inCollection.id]: ["one"] },
        one: {},
        two: {},
        three: {},
        four: {},
      });
      // The service holds an item in one place.
      held.answer = (change) => {
        const { added = [] } = change.connections?.[inCollection.id] ?? {};
        if (added.length > 0 && failing !== "unsent")
          put("a", { [inCollection.id]: [] });
        take(change);
        return entry("a");
      };
      home("two");
      failing = taken ? "unanswered" : "unsent";
      await run();
    });
    const settles = async (to: string): Promise<void> => {
      await run();
      await run();
      expect(atService("a", inCollection.id)).toEqual([to]);
      expect(targetsOf("a", inCollection.id)).toEqual([to]);
      expect(agreement("a")?.edges).toBeUndefined();
      expect(await run()).toEqual([]);
    };

    it("gives way to the service's own move where the person undid it", async () => {
      home("one");
      put("a", { [inCollection.id]: ["three"] });
      expect(await run()).toEqual([]);
      await settles("three");
    });

    it("gives way to the service's own move to one that Marfa doesn't hold yet", async () => {
      home("one");
      put("a", { [inCollection.id]: ["later"] });
      expect(await run()).toEqual([]);
      put("later");
      await settles("later");
    });

    it("goes back where the person undid it", async () => {
      home("one");
      await settles("one");
    });

    it("goes on to where the person moved it since, past the service's own move", async () => {
      home("four");
      put("a", { [inCollection.id]: ["three"] });
      await settles("four");
    });
  },
);

describe("a change of connections that the service didn't take", () => {
  beforeEach(async () => {
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["x"] },
      one: {},
      two: {},
      x: {},
      y: {},
    });
    move("a", inList.id, "two");
    draw("a", blocks.id, "y");
  });

  it.each<[string, Failing, boolean]>([
    ["sent before a timeout", "unsent", true],
    ["refused", new Refused("not allowed"), false],
    [
      "limited",
      new Unreachable("limited", {
        requestNotApplied: true,
        retryAt: "2026-09-25T09:00:01.000Z",
      }),
      false,
    ],
  ])(
    "is no change of the person's once undone, where it was %s",
    async (_, how, marked) => {
      failing = how;
      await run();
      expect(agreement("a")?.edges !== undefined).toBe(marked);
      move("a", inList.id, "one");
      erase("a", blocks.id, "y");
      harness.clock.advance(60_000);
      // The service's own, to what the change was to make of it.
      if (!marked) put("a", { [inList.id]: ["two"], [blocks.id]: ["x", "y"] });
      expect(await run()).toEqual([]);
      expect(targetsOf("a", inList.id)).toEqual([marked ? "one" : "two"]);
      expect(targetsOf("a", blocks.id)).toEqual(marked ? ["x"] : ["x", "y"]);
      expect(agreement("a")?.edges).toBeUndefined();
    },
  );

  it("is put back where it was declined, and is no answer that was lost", async () => {
    failing = new Declined("not the service's");
    await run();
    expect(targetsOf("a", inList.id)).toEqual(["one"]);
    expect(agreement("a")?.edges).toBeUndefined();
    put("a", { [inList.id]: ["two"] });
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
  });

  it("is sent again where it still stands", async () => {
    failing = "unsent";
    const [change] = await run();
    expect(await run()).toEqual([change]);
    expect(atService("a", inList.id)).toEqual(["two"]);
    expect(atService("a", blocks.id)).toEqual(["x", "y"]);
  });

  it("stays where the service took the item out of its one list, and the person put it back", async () => {
    await run();
    erase("a", inList.id);
    failing = "unanswered";
    await run();
    draw("a", inList.id, "two");
    await run();
    await run();
    expect(atService("a", inList.id)).toEqual(["two"]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
  });

  it("is agreed as far as the service says that it took it", async () => {
    held.answer = (change) => {
      held.answer = take;
      take(change);
      put("a", { [blocks.id]: ["x"] });
      throw new Unreachable("no answer to the rest", {
        connections: { [inList.id]: [{ type: testType.id, id: "two" }] },
      });
    };
    await run();
    move("a", inList.id, "one");
    changed = new Set();
    expect(await run()).toEqual([
      { a: { [inList.id]: ["+one", "-two"], [blocks.id]: ["+y"] } },
    ]);
  });
});

describe("two changes of a connection in a row that got no answer", () => {
  // Sent by a run that no read shows it in.
  const sends = async (change: () => void, how?: Failing): Promise<void> => {
    held.twoWayRead = (context) => {
      context.stillThere(testType.id, [...service.keys()]);
      return Promise.resolve();
    };
    change();
    failing = how;
    expect(await run()).toHaveLength(1);
    held.twoWayRead = reads;
  };
  const settles = async (type: string, targets: string[]): Promise<void> => {
    await run();
    await run();
    expect(atService("a", type)).toEqual(targets);
    expect(targetsOf("a", type)).toEqual(targets);
    expect(agreement("a")?.edges).toBeUndefined();
    expect(await run()).toEqual([]);
  };

  it.each<[string, Failing]>([
    ["neither", "unsent"],
    ["the second", "unanswered"],
  ])(
    "are sent back where the person undid both, and the service took the first and %s",
    async (_, how) => {
      await agreed({ album: {}, a: { [inCollection.id]: [["album", 1]] } });
      const place = (position: number) => () =>
        harness.server.updateEdge(edgeOf("a", inCollection.id).id, {
          properties: { position },
        });
      await sends(place(3), "unanswered");
      await sends(place(7), how);
      place(1)();
      await settles(inCollection.id, ["album"]);
      expect(service.get("a")?.[inCollection.id]?.get("album")).toBe(1);
      expect(edgeOf("a", inCollection.id).properties["position"]).toBe(1);
    },
  );

  describe("of an item that holds one", () => {
    const out = () => {
      erase("a", inList.id);
    };
    beforeEach(() =>
      agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {}, three: {} }),
    );

    it("are sent back where a move was taken, and then the item was taken out", async () => {
      await sends(() => move("a", inList.id, "two"), "unanswered");
      held.answer = () => {
        held.answer = take;
        put("a", { [inList.id]: [] });
        throw new Unreachable("no answer");
      };
      await sends(out);
      draw("a", inList.id, "one");
      await settles(inList.id, ["one"]);
    });

    it("are sent back where the item was taken out, and a move after it was not taken", async () => {
      await sends(out, "unanswered");
      await sends(() => draw("a", inList.id, "two"), "unsent");
      move("a", inList.id, "one");
      await settles(inList.id, ["one"]);
    });

    it("give way to the service's own move", async () => {
      await sends(out, "unanswered");
      await sends(() => draw("a", inList.id, "two"), "unsent");
      move("a", inList.id, "one");
      put("a", { [inList.id]: ["three"] });
      await settles(inList.id, ["three"]);
    });
  });
});

describe("a run that stopped once the service took a change of connections", () => {
  it("leaves the next to agree on it, and to send what the person changed since", async () => {
    await agreed({
      a: { [inList.id]: ["one"] },
      one: {},
      two: {},
    });
    move("a", inList.id, "two");
    let taken = false;
    held.answer = (change) => {
      take(change);
      taken = true;
      return undefined;
    };
    await cutOff(() => taken);
    expect(atService("a", inList.id)).toEqual(["two"]);
    held.answer = take;
    move("a", inList.id, "one");
    expect(await run()).toEqual([{ a: { [inList.id]: ["+one", "-two"] } }]);
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["one"]);
  });
});

describe("a journaled change of a connection", () => {
  beforeEach(async () => {
    held.journaled = true;
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: [] },
      one: {},
      two: {},
      three: {},
    });
    move("a", inList.id, "two");
  });

  it("is sent back where the person undid it, and a retry of it landed after a read that did not show it", async () => {
    draw("a", blocks.id, "three");
    failing = "unsent";
    await run();
    erase("a", blocks.id, "three");
    failing = "unsent";
    await run();
    failing = "unanswered";
    await run();
    expect(atService("a", blocks.id)).toEqual(["three"]);
    await run();
    await run();
    expect(atService("a", blocks.id)).toEqual([]);
    expect(targetsOf("a", blocks.id)).toEqual([]);
    expect(await run()).toEqual([]);
  });

  describe.each<Failing>(["unsent", "unanswered"])(
    "that was %s, and then answered",
    (how) => {
      beforeEach(async () => {
        failing = how;
        await run();
        // The service's own change of another type, which this run reads.
        put("a", { [blocks.id]: ["one"] });
        failing = how;
        await run();
        expect(targetsOf("a", blocks.id)).toEqual(["one"]);
      });

      it("leaves another type as it was agreed since", async () => {
        await run();
        expect(await run()).toEqual([]);
        expect(targetsOf("a", inList.id)).toEqual(["two"]);
        expect(targetsOf("a", blocks.id)).toEqual(["one"]);
        put("a", { [blocks.id]: [] });
        expect(await run()).toEqual([]);
        expect(targetsOf("a", blocks.id)).toEqual([]);
      });

      it("sends what a person changed of another type since", async () => {
        erase("a", blocks.id, "one");
        await run();
        await run();
        expect(atService("a", blocks.id)).toEqual([]);
        expect(targetsOf("a", blocks.id)).toEqual([]);
        expect(await run()).toEqual([]);
      });
    },
  );

  describe("that the service limited", () => {
    const limited = () =>
      new Unreachable("limited", {
        requestNotApplied: true,
        retryAt: "2026-09-25T09:00:01.000Z",
      });
    const landed = async (list: string[], blocked: string[]) => {
      harness.clock.advance(60_000);
      const first = await run();
      await run();
      expect(await run()).toEqual([]);
      expect(atService("a", inList.id)).toEqual(list);
      expect(targetsOf("a", inList.id)).toEqual(list);
      expect(atService("a", blocks.id)).toEqual(blocked);
      expect(targetsOf("a", blocks.id)).toEqual(blocked);
      return first;
    };

    it("isn't sent once the person undid it", async () => {
      draw("a", blocks.id, "three");
      failing = limited();
      await run();
      move("a", inList.id, "one");
      erase("a", blocks.id, "three");
      expect(await landed(["one"], [])).toEqual([]);
    });

    it.each([true, false])(
      "is sent as it was where what it did of another type still stands, drawn: %s",
      async (drawn) => {
        if (drawn) draw("a", blocks.id, "three");
        else {
          put("a", { [inList.id]: ["one"], [blocks.id]: ["three"] });
          move("a", inList.id, "one");
          await run();
          await run();
          move("a", inList.id, "two");
          erase("a", blocks.id, "three");
        }
        failing = limited();
        const change = await run();
        expect(change).toHaveLength(1);
        move("a", inList.id, "one");
        expect(await landed(["one"], drawn ? ["three"] : [])).toEqual(change);
      },
    );

    it.each([
      [1, []],
      [7, [{ a: { [inCollection.id]: ["two@3"] } }]],
    ])(
      "is sent for a position only where the person has set another since, now %i",
      async (position, first) => {
        put("a", { [inCollection.id]: [["two", 1]] });
        await run();
        await run();
        await run();
        const place = (to: number): void => {
          harness.server.updateEdge(edgeOf("a", inCollection.id).id, {
            properties: { position: to },
          });
        };
        place(3);
        failing = limited();
        expect(await run()).toHaveLength(1);
        place(position);
        expect(await landed(["two"], [])).toEqual(first);
        expect(service.get("a")?.[inCollection.id]?.get("two")).toBe(position);
      },
    );

    it("is sent where an edit beside it still stands", async () => {
      harness.server.edit(row("a").id, { note: "on" });
      failing = limited();
      await run();
      move("a", inList.id, "one");
      expect(await landed(["one"], [])).not.toEqual([]);
    });
  });

  it("isn't sent once nothing of it is left, as the service moved the item on since", async () => {
    put("a", { [inCollection.id]: ["one"] });
    failing = "unsent";
    await run();
    await run();
    erase("a", inCollection.id);
    draw("a", inCollection.id, "two");
    failing = "unsent";
    await run();
    put("a", { [inCollection.id]: ["three"] });
    failing = "unsent";
    await run();
    expect(targetsOf("a", inCollection.id)).toEqual(["three", "two"]);
    erase("a", inCollection.id, "two");
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    expect(atService("a", inCollection.id)).toEqual(["three"]);
    expect(targetsOf("a", inCollection.id)).toEqual(["three"]);
  });

  it("is told from the service's own where a run stopped once it was limited", async () => {
    const { id } = row("a");
    harness.server.edit(id, { note: "on" });
    failing = new Unreachable("limited", {
      requestNotApplied: true,
      retryAt: "2026-09-25T09:00:01.000Z",
    });
    await cutOff(
      after(({ body }) => JSON.stringify(body ?? "").includes("NotApplied")),
    );
    move("a", inList.id, "one");
    harness.server.edit(id, { note: null });
    put("a", { [inList.id]: ["two"] });
    harness.clock.advance(60_000);
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
  });
});

describe("connections of an item made at the service whose create then failed", () => {
  // Made in Marfa in one list, and blocked by two.
  beforeEach(async () => {
    await agreed({ one: {}, two: {}, x: {}, y: {}, z: {} });
    changed = new Set();
    harness.server.insert(undefined, { title: "a" }, testType.id, "person");
    draw("a", inList.id, "one");
    draw("a", blocks.id, "x");
    draw("a", blocks.id, "y");
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "a" : undefined);
  });
  // The service took the list and the first of the two.
  const fails = (
    error: Error,
    done: (change: Change) => void = () => undefined,
    blocked = ["x"],
  ) => {
    held.answer = (change) => {
      held.answer = take;
      put("a", { [inList.id]: ["one"], [blocks.id]: blocked });
      done(change);
      throw error;
    };
  };
  const unread: typeof reads = (context) => {
    context.unread(testType.id);
    return Promise.resolve();
  };
  const both = (list: string[], blocked: string[]) => {
    expect(atService("a", inList.id)).toEqual(list);
    expect(targetsOf("a", inList.id)).toEqual(list);
    expect(atService("a", blocks.id)).toEqual(blocked);
    expect(targetsOf("a", blocks.id)).toEqual(blocked);
  };

  describe.each([
    ["told of nothing", undefined],
    [
      "told what it holds",
      {
        [inList.id]: [{ type: testType.id, id: "one" }],
        [blocks.id]: [{ type: testType.id, id: "x" }],
      },
    ],
  ])("the kit %s", (_, connections) => {
    beforeEach(() => {
      fails(new Unreachable("no answer", connections && { connections }));
    });

    it("stay in Marfa, and the rest is sent by the next run", async () => {
      expect(await run()).toHaveLength(1);
      expect(targetsOf("a", blocks.id)).toEqual(["x", "y"]);
      expect(await run()).toEqual([{ a: { [blocks.id]: ["+y"] } }]);
      both(["one"], ["x", "y"]);
      expect(await run()).toEqual([]);
    });

    it("are sent as the person has changed them since", async () => {
      await run();
      erase("a", blocks.id, "x");
      draw("a", blocks.id, "z");
      move("a", inList.id, "two");
      await run();
      await run();
      both(["two"], ["y", "z"]);
      expect(await run()).toEqual([]);
    });

    it("are sent as changed before a read that showed the item", async () => {
      held.twoWayRead = unread;
      await run();
      erase("a", blocks.id, "x");
      await run();
      held.twoWayRead = reads;
      changed = undefined;
      await run();
      await run();
      both(["one"], ["y"]);
    });
  });

  it("stay where the service took none of a type", async () => {
    fails(new Unreachable("no answer"), undefined, []);
    await run();
    expect(await run()).toEqual([{ a: { [blocks.id]: ["+x", "+y"] } }]);
    both(["one"], ["x", "y"]);
    expect(conditions()).toEqual([]);
  });

  it("stay where a run that stopped there had the service take none of a type", async () => {
    let made = false;
    fails(new Unreachable("no answer"), () => (made = true), []);
    await cutOff(() => made);
    held.vendorIdFor = undefined;
    await run();
    both(["one"], ["x", "y"]);
    expect(conditions()).toEqual([]);
  });

  it("are gone where the service removed one that it told of", async () => {
    fails(
      new Unreachable("no answer", {
        connections: { [blocks.id]: [{ type: testType.id, id: "x" }] },
      }),
    );
    held.twoWayRead = unread;
    await run();
    held.twoWayRead = reads;
    put("a", { [blocks.id]: [] });
    await run();
    both(["one"], ["y"]);
  });

  it("are sent as changed since the service refused the rest", async () => {
    fails(new Refused("not allowed"));
    held.twoWayRead = unread;
    await run();
    held.twoWayRead = reads;
    changed?.add("a");
    erase("a", blocks.id, "x");
    await run();
    await run();
    both(["one"], ["y"]);
  });

  it("are sent as changed after a run that stopped there", async () => {
    let made = false;
    fails(new Unreachable("no answer"), () => (made = true));
    await cutOff(() => made);
    held.vendorIdFor = undefined;
    expect(atService("a", blocks.id)).toEqual(["x"]);
    erase("a", blocks.id, "x");
    await run();
    await run();
    both(["one"], ["y"]);
    expect(await run()).toEqual([]);
  });

  it("are sent as changed since a create that got no answer, once it is found", async () => {
    held.vendorIdFor = undefined;
    // A connector hands over no item that a create may have made.
    fails(new Unreachable("no answer"), () => changed?.clear());
    await run();
    failing = "unsent";
    await run();
    erase("a", blocks.id, "x");
    held.vendorIdFor = ({ kind }) => (kind === "created" ? "a" : undefined);
    // It finds what the first try made, and adds what is missing.
    await run();
    await run();
    both(["one"], ["y"]);
    expect(await run()).toEqual([]);
  });

  it("stay as the person has them where the create is journaled", async () => {
    held.journaled = true;
    fails(new Unreachable("no answer"));
    await run();
    expect(targetsOf("a", blocks.id)).toEqual(["x", "y"]);
    erase("a", blocks.id, "x");
    await run();
    await run();
    both(["one"], ["y"]);
    expect(await run()).toEqual([]);
  });
});

it("leaves what is agreed of an item that a create links beside its own", async () => {
  await agreed({ b: { [blocks.id]: ["x", "y"] }, x: {}, y: {} });
  harness.server.insert(undefined, { title: "a" }, testType.id, "person");
  held.vendorIdFor = ({ kind }) => (kind === "created" ? "a" : undefined);
  held.linksBeside = ({ kind }) =>
    kind === "created" ? [row("b") as Row & Item, "b"] : undefined;
  put("b", { [blocks.id]: ["y"] });
  expect(await run()).toEqual([{ "created a": {} }]);
  expect(targetsOf("b", blocks.id)).toEqual(["y"]);
  expect(await run()).toEqual([]);
});

describe("a delete of what a change with no answer takes an item out of", () => {
  const trash = (id: string) => harness.server.trash(row(id).id);
  // As a person empties the bin.
  const empty = () => {
    for (const { id, state } of [...harness.server.rows])
      if (state === "trashed") harness.server.purgeById(id);
  };
  const purge = (id: string) => {
    trash(id);
    empty();
  };

  it("waits for the change once what waited in the bin is purged with what it held", async () => {
    await agreed({
      a: { [inList.id]: ["one"] },
      one: { [childOf.id]: ["above"] },
      two: {},
      above: {},
    });
    move("a", inList.id, "two");
    trash("above");
    failing = "unsent";
    await run();
    empty();
    failing = "unsent";
    expect(await run()).toHaveLength(1);
    expect(service.has("above")).toBe(true);
    await run();
    expect(service.has("above")).toBe(false);
    expect(atService("a", inList.id)).toEqual(["two"]);
  });

  it("waits for a change that no run has sent, as none read the item", async () => {
    await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {} });
    move("a", inList.id, "two");
    trash("one");
    held.twoWayRead = (context) => {
      context.unread(testType.id, ["a"]);
      return Promise.resolve();
    };
    expect(await run()).toEqual([]);
    expect(service.has("one")).toBe(true);
    held.twoWayRead = reads;
    expect(await run()).toHaveLength(2);
    expect(service.has("one")).toBe(false);
    expect(atService("a", inList.id)).toEqual(["two"]);
  });

  it("keeps where the log holds what was purged with an item only until the item's delete lands", async () => {
    await agreed({ a: { [childOf.id]: ["above"] }, above: {} });
    trash("above");
    empty();
    failing = "unsent";
    await run();
    expect(harness.kept()["purgedWith"]).toBeDefined();
    expect(await run()).toHaveLength(1);
    expect(harness.kept()["purgedWith"]).toBeUndefined();
  });

  describe.each([
    ["trash", trash, "trashed"],
    ["purge", purge, "purged"],
  ])("a %s", (_, deletes, kind) => {
    it.each([false, true])(
      "waits for a change that is journaled: %s",
      async (journaled) => {
        held.journaled = journaled;
        await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {} });
        move("a", inList.id, "two");
        failing = "unsent";
        await run();
        deletes("one");
        failing = "unsent";
        expect(await run()).toHaveLength(1);
        expect(service.has("one")).toBe(true);
        await run();
        expect(service.has("one")).toBe(false);
      },
    );

    it("waits for the change, run after run", async () => {
      await agreed({
        a: { [inList.id]: ["one"] },
        one: {},
        two: {},
      });
      const { id } = row("one");
      move("a", inList.id, "two");
      deletes("one");
      for (let runs = 0; runs < 2; runs += 1) {
        failing = "unsent";
        expect(await run()).toHaveLength(1);
        expect(service.has("one")).toBe(true);
        expect(harness.problems()[`unreachable:${id}`]).toContain("not sent");
      }
      expect(await run()).toEqual([
        {
          a: {
            [inList.id]: kind === "purged" ? ["+two"] : ["+two", "-one"],
          },
        },
        { [`${kind} one`]: {} },
      ]);
      expect(harness.problems()).not.toHaveProperty(`unreachable:${id}`);
      expect(await run()).toEqual([]);
    });

    it("waits though what the item left went with it", async () => {
      await agreed({
        a: { [inList.id]: ["one"] },
        one: { [childOf.id]: ["above"] },
        two: {},
        above: {},
      });
      move("a", inList.id, "two");
      deletes("above");
      for (let runs = 0; runs < 2; runs += 1) {
        failing = "unsent";
        expect(await run()).toHaveLength(1);
      }
      expect(service.has("above")).toBe(true);
      expect(await run()).toHaveLength(2);
      expect(service.has("above")).toBe(false);
    });

    it.each([false, true])(
      "waits for an item made again elsewhere with no answer, journaled: %s",
      async (journaled) => {
        held.journaled = journaled;
        await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {} });
        const { id } = row("a");
        harness.server.trash(id);
        await run();
        harness.server.restore(id);
        move("a", inList.id, "two");
        deletes("one");
        held.gone = new Map([[id, "again"]]);
        for (let runs = 0; runs < 2; runs += 1) {
          held.remaking = () => {
            throw new Unreachable("no answer");
          };
          expect(await run()).toEqual([]);
          expect(service.has("one")).toBe(true);
        }
        held.remaking = () => {
          put("again", { [inList.id]: ["two"] });
        };
        await run();
        expect(service.has("one")).toBe(false);
        expect(targetsOf("again", inList.id)).toEqual(["two"]);
      },
    );

    it("doesn't wait for a change that the service refused", async () => {
      await agreed({
        a: { [inList.id]: ["one"] },
        one: {},
        two: {},
      });
      move("a", inList.id, "two");
      deletes("one");
      failing = new Refused("not allowed");
      expect(await run()).toHaveLength(2);
      expect(service.has("one")).toBe(false);
    });

    it("waits while no run reads an item that may be where a change put it", async () => {
      await agreed({
        a: { [inList.id]: ["one"] },
        one: {},
        two: {},
      });
      move("a", inList.id, "two");
      failing = "unanswered";
      await run();
      move("a", inList.id, "one");
      deletes("two");
      held.twoWayRead = (context) => {
        context.unread(testType.id);
        return Promise.resolve();
      };
      expect(await run()).toEqual([]);
      expect(await run()).toEqual([]);
      held.twoWayRead = reads;
      expect(await run()).toHaveLength(2);
      expect(atService("a", inList.id)).toEqual(["one"]);
      expect(service.has("two")).toBe(false);
    });
  });
});

describe("the position of a connection", () => {
  const placeOf = (id: string) =>
    edgeOf(id, inCollection.id).properties["position"];
  const placeAtService = (id: string) =>
    service.get(id)?.[inCollection.id]?.get("album");
  const place = (id: string, position: number) =>
    harness.server.updateEdge(edgeOf(id, inCollection.id).id, {
      properties: { position },
    });
  beforeEach(() =>
    agreed({
      album: {},
      a: { [inCollection.id]: [["album", 1]] },
      b: { [inCollection.id]: [["album", 2]] },
      c: { [inCollection.id]: [] },
    }),
  );

  it("written by a run that then stopped is no move of the person's", async () => {
    changed = new Set();
    put("a", { [inCollection.id]: [["album", 5]] });
    put("c", { [inCollection.id]: [["album", 6]] });
    await cutOff(after(draws, 2));
    expect([placeOf("a"), placeOf("c")]).toEqual([5, 6]);
    changed.delete("a");
    changed.delete("c");
    expect(await run()).toEqual([]);
    place("a", 7);
    place("c", 8);
    expect(await run()).toEqual([
      { a: { [inCollection.id]: ["album@7"] } },
      { c: { [inCollection.id]: ["album@8"] } },
    ]);
    expect(await run()).toEqual([]);
  });

  it("is sent again where the service didn't take it", async () => {
    place("a", 3);
    failing = "unsent";
    const [change] = await run();
    expect(change).toEqual({ a: { [inCollection.id]: ["album@3"] } });
    expect(await run()).toEqual([change]);
    expect([placeOf("a"), placeAtService("a")]).toEqual([3, 3]);
  });

  it("goes back at the service where a move got no answer and the person undid it", async () => {
    place("a", 3);
    draw("c", inCollection.id, "album", 4);
    failing = "unanswered";
    await run();
    place("a", 1);
    place("c", 9);
    await run();
    await run();
    expect([placeAtService("a"), placeAtService("c")]).toEqual([1, 9]);
    expect([placeOf("a"), placeOf("c")]).toEqual([1, 9]);
    expect(await run()).toEqual([]);
  });

  it("is the service's where its user changed it after the last of three moves with no answer", async () => {
    held.twoWayRead = (context) => {
      context.stillThere(testType.id, [...service.keys()]);
      return Promise.resolve();
    };
    draw("c", inCollection.id, "album");
    for (const position of [3, 7, 3]) {
      place("c", position);
      failing = "unsent";
      await run();
    }
    held.twoWayRead = reads;
    put("c", { [inCollection.id]: [["album", 5]] });
    await run();
    await run();
    expect([placeOf("c"), placeAtService("c")]).toEqual([5, 5]);
  });
});

describe("a connection that the other end can hold only one of", () => {
  const childrenAt = () =>
    ["one", "two"].map((id) => [
      atService(id, holds.id),
      targetsOf(id, holds.id),
    ]);
  const reparent = (from: string, to: string) =>
    harness.server.updateEdge(edgeOf(from, holds.id, "a").id, {
      from_id: row(to).id,
    });
  beforeEach(() =>
    agreed({
      a: {},
      one: { [holds.id]: ["a"] },
      two: { [holds.id]: [] },
    }),
  );

  it.each([1, 2, 3])(
    "is no change of the person's after a run that stopped at its write %i",
    async (times) => {
      changed = new Set();
      put("one", { [holds.id]: [] });
      put("two", { [holds.id]: ["a"] });
      await (times === 3
        ? cutOff(after(draws, 2))
        : cutOff(after(times === 1 ? savesMarks : draws)));
      expect(await run()).toEqual([]);
      expect(childrenAt()).toEqual([
        [[], []],
        [["a"], ["a"]],
      ]);
      reparent("two", "one");
      expect(await run()).toHaveLength(2);
      expect(childrenAt()).toEqual([
        [["a"], ["a"]],
        [[], []],
      ]);
      expect(await run()).toEqual([]);
    },
  );

  it.each(["one", "two"])(
    "is moved back at both where the change of %s got no answer",
    async (unanswered) => {
      reparent("one", "two");
      held.answer = (change) => {
        if (linkOf(change.item) === unanswered) failing = "unanswered";
        return take(change);
      };
      expect(await run()).toHaveLength(2);
      held.answer = take;
      reparent("two", "one");
      await run();
      expect(childrenAt()).toEqual([
        [["a"], ["a"]],
        [[], []],
      ]);
      expect(await run()).toEqual([]);
    },
  );
});

describe("a connection of which both ends hold one", () => {
  const both = (id: string, targets: string[]) => {
    expect(atService(id, pairs.id)).toEqual(targets);
    expect(targetsOf(id, pairs.id)).toEqual(targets);
  };
  beforeEach(() =>
    agreed({
      a: { [pairs.id]: ["one"] },
      b: { [pairs.id]: [] },
      one: {},
      two: {},
    }),
  );

  it.each([1, 2])(
    "is sent as the person changed it after a run that stopped past its write %i",
    async (times) => {
      changed = new Set();
      put("a", { [pairs.id]: ["two"] });
      put("b", { [pairs.id]: ["one"] });
      await cutOff(after(draws, times));
      await run();
      both("a", ["two"]);
      both("b", ["one"]);
      erase("a", pairs.id);
      erase("b", pairs.id);
      draw("a", pairs.id, "one");
      expect(await run()).toHaveLength(2);
      both("a", ["one"]);
      both("b", []);
      expect(await run()).toEqual([]);
    },
  );

  it("is sent back where a change of it got no answer", async () => {
    move("a", pairs.id, "two");
    failing = "unanswered";
    await run();
    move("a", pairs.id, "one");
    expect(await run()).toEqual([{ a: { [pairs.id]: ["+one", "-two"] } }]);
    both("a", ["one"]);
    expect(await run()).toEqual([]);
  });
});

describe("a connection of a type that people draw themselves", () => {
  beforeEach(() =>
    agreed({ a: { [attachedTo.id]: ["one"] }, one: {}, two: {}, three: {} }),
  );

  it("is no change of the person's after a run that stopped, and one of theirs stays", async () => {
    draw("a", attachedTo.id, "three");
    changed = new Set();
    put("a", { [attachedTo.id]: ["two"] });
    await cutOff(after(draws, 2));
    expect(targetsOf("a", attachedTo.id)).toEqual(["three", "two"]);
    await run();
    erase("a", attachedTo.id, "two");
    await run();
    expect(targetsOf("a", attachedTo.id)).toEqual(["three"]);
    expect(atService("a", attachedTo.id)).not.toContain("two");
    expect(await run()).toEqual([]);
  });

  it("stays as the person's own where they draw it again after a change with no answer", async () => {
    erase("a", attachedTo.id, "one");
    failing = "unanswered";
    await run();
    expect(atService("a", attachedTo.id)).toEqual([]);
    draw("a", attachedTo.id, "one");
    expect(await run()).toEqual([]);
    expect(targetsOf("a", attachedTo.id)).toEqual(["one"]);
    expect(await run()).toEqual([]);
  });
});

describe("a connection read from its other end", () => {
  const parentOf = () =>
    harness.server.edges
      .filter(({ to_id: to }) => to === row("a").id)
      .map(({ from_id: from }) => linkOf(harness.server.byId(from)));
  const reparent = (to: string) => {
    const edge = harness.server.edges.find(
      ({ to_id: child }) => child === row("a").id,
    );
    harness.server.updateEdge(edge?.id ?? "", { from_id: row(to).id });
  };
  beforeEach(() =>
    agreed({ a: { [childOf.id]: ["one"] }, one: {}, two: {}, three: {} }),
  );

  it("is sent as the person changed it after a run that stopped", async () => {
    changed = new Set();
    put("a", { [childOf.id]: ["two"] });
    await cutOff(after(draws, 2));
    expect(parentOf()).toEqual(["two"]);
    reparent("one");
    expect(await run()).toEqual([{ a: { [childOf.id]: ["+one", "-two"] } }]);
    expect(await run()).toEqual([]);
    expect(parentOf()).toEqual(["one"]);
  });

  it("is sent back where a change of it got no answer", async () => {
    reparent("two");
    failing = "unanswered";
    await run();
    reparent("one");
    expect(await run()).toEqual([{ a: { [childOf.id]: ["+one", "-two"] } }]);
    expect(await run()).toEqual([]);
    expect(parentOf()).toEqual(["one"]);
  });
});

describe("the marks of connections about to be written or sent", () => {
  const many = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, at) => `m${String(from + at)}`);

  it("hold several hundred of an item", async () => {
    const all = many(0, 340);
    await agreed({
      ...Object.fromEntries(all.map((id) => [id, {}])),
      a: { [blocks.id]: all.slice(0, 300) },
    });
    changed = new Set();
    put("a", { [blocks.id]: all.slice(20, 340) });
    await cutOff(after(draws, 21));
    erase("a", blocks.id, "m339");
    draw("a", blocks.id, "m0");
    expect(await run()).toEqual([{ a: { [blocks.id]: ["+m0", "-m339"] } }]);
    expect(await run()).toEqual([]);
    expect(targetsOf("a", blocks.id)).toHaveLength(320);
    expect(atService("a", blocks.id)).toEqual(targetsOf("a", blocks.id));
  });

  it("go where an agreement has no room for them, and the write lands all the same", async () => {
    const all = many(0, 420);
    await agreed({
      ...Object.fromEntries(all.map((id) => [id, {}])),
      a: { [blocks.id]: all.slice(0, 390) },
    });
    changed = new Set();
    put("a", { [blocks.id]: all.slice(30) });
    const before = harness.server.requests.length;
    expect(await run()).toEqual([]);
    const asked = harness.server.requests.slice(before);
    expect(asked.filter(savesMarks)).toEqual([]);
    expect(asked.filter(saves)).toHaveLength(1);
    expect(targetsOf("a", blocks.id)).toHaveLength(390);
    for (const id of all.slice(0, 30)) draw("a", blocks.id, id);
    for (const id of all.slice(30, 60)) erase("a", blocks.id, id);
    failing = "unsent";
    expect(await run()).toHaveLength(1);
    expect(agreement("a")?.edges).toBeUndefined();
    expect(await run()).toHaveLength(1);
    expect(atService("a", blocks.id)).toEqual(targetsOf("a", blocks.id));
    expect(await run()).toEqual([]);
  });

  it("cost one request for all that a run writes, and none where it writes nothing", async () => {
    const all = many(0, 12);
    await agreed({
      one: {},
      two: {},
      ...Object.fromEntries(all.map((id) => [id, { [inList.id]: ["one"] }])),
    });
    for (const id of all) put(id, { [inList.id]: ["two"] });
    const before = harness.server.requests.length;
    await run();
    expect(
      harness.server.requests.slice(before).filter(savesMarks),
    ).toHaveLength(1);
    const quiet = harness.server.requests.length;
    await run();
    expect(harness.server.requests.slice(quiet).filter(savesMarks)).toEqual([]);
  });
});

describe("a connection type first named for an item that a run stopped in", () => {
  it("takes the service's, says so, and sends what a person drew since", async () => {
    await agreed({ a: {}, one: {}, w: {}, x: {}, y: {}, z: {} });
    draw("a", blocks.id, "w");
    draw("a", blocks.id, "x");
    put("a", { [blocks.id]: ["w", "y"] });
    await cutOff(after(draws));
    expect(targetsOf("a", blocks.id)).toEqual(["w"]);
    draw("a", blocks.id, "z");
    erase("a", blocks.id, "w");
    await run();
    expect(conditions()).toEqual([
      `connections-seeded:${row("a").id}:${blocks.id}`,
    ]);
    expect(targetsOf("a", blocks.id)).toEqual(["y", "z"]);
    expect(atService("a", blocks.id)).toEqual(["y", "z"]);
    expect(await run()).toEqual([]);
  });
});

describe("a connection that Marfa mirrors, written by a run that stopped", () => {
  it("is not said to be a person's change", async () => {
    held.carries = [];
    await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {} });
    put("a", { [inList.id]: ["two"] });
    await cutOff(after(draws, 2));
    const before = harness.server.requests.length;
    await run();
    expect(harness.server.requests.slice(before).filter(draws)).toEqual([]);
    expect(conditions()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
  });
});

const ownType = "my.entry";
type Mapped = Harness["server"]["mapping"]["kinds"][string];
function mapKind(to: Partial<Mapped>, rewrites = false): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: testType.id,
    ...to,
  };
  if (rewrites)
    mapping.rewrites = [
      {
        number: mapping.version,
        version: mapping.version,
        kinds: ["entry"],
        requested_at: harness.clock.now().toISOString(),
      },
    ];
  harness.server.saveMapping();
}
function mapOntoOwn(rewrites: boolean): void {
  harness.server.installType({
    id: ownType,
    fields: { title: { type: "string" }, link: { type: "url" } },
  });
  for (const { id } of [inList, blocks]) {
    const served = harness.server.edgeTypes.get(id);
    if (served !== undefined)
      Object.assign(served, {
        from_type_constraints: ["*"],
        to_type_constraints: ["*"],
      });
  }
  mapKind(
    {
      target_type: ownType,
      fields: { title: { from: "title" }, link: { from: "link" } },
    },
    rewrites,
  );
}

describe.each([
  ["with its items", true],
  ["for new items alone", false],
])("a kind mapped onto another type %s", (_, rewrites) => {
  beforeEach(() =>
    agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["x"] },
      one: {},
      two: {},
      x: {},
      y: {},
    }),
  );

  it("sends a connection that a person changed just before", async () => {
    changed = new Set();
    move("a", inList.id, "two");
    erase("a", blocks.id, "x");
    draw("a", blocks.id, "y");
    mapOntoOwn(rewrites);
    await run();
    await run();
    expect(atService("a", inList.id)).toEqual(["two"]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
    expect(atService("a", blocks.id)).toEqual(["y"]);
    expect(targetsOf("a", blocks.id)).toEqual(["y"]);
    expect(await run()).toEqual([]);
  });

  it("sends back one whose change got no answer, undone before", async () => {
    move("a", inList.id, "two");
    failing = "unanswered";
    await run();
    move("a", inList.id, "one");
    mapOntoOwn(rewrites);
    await run();
    await run();
    expect(atService("a", inList.id)).toEqual(["one"]);
    expect(targetsOf("a", inList.id)).toEqual(["one"]);
    expect(await run()).toEqual([]);
  });
});

it("asks no more of an item that people attached others to, as its kind is mapped anew", async () => {
  const asked: number[] = [];
  for (const attached of [false, true]) {
    await agreed({ a: { [attachedTo.id]: ["one"] }, one: {}, two: {} });
    if (attached) draw("a", attachedTo.id, "two");
    await run();
    mapOntoOwn(true);
    const before = harness.server.requests.length;
    await run();
    asked.push(harness.server.requests.length - before);
    await harness.close();
    await begin();
  }
  expect(asked[1]).toBe(asked[0]);
});

it("sends a connection that a person changed just before the owner mapped its kind back", async () => {
  await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {} });
  mapOntoOwn(true);
  await run();
  await run();
  changed = new Set();
  move("a", inList.id, "two");
  // The key no longer reads the type under which the log holds the change.
  mapKind({ target_type: testType.id }, true);
  await run();
  await run();
  expect(atService("a", inList.id)).toEqual(["two"]);
  expect(targetsOf("a", inList.id)).toEqual(["two"]);
  expect(await run()).toEqual([]);
});

it("moves an item whose agreement has no room to note its tags as due, as its kind is mapped anew", async () => {
  held.tagKind = { tags: true, favorite: true };
  const all = Array.from({ length: 414 }, (_, at) => `m${String(at)}`);
  await agreed({
    ...Object.fromEntries(all.map((id) => [id, {}])),
    a: { [blocks.id]: all },
  });
  const kept = Buffer.byteLength(JSON.stringify(agreement("a")));
  expect(16 * 1024 - kept).toBeLessThan(20);
  mapOntoOwn(true);
  expect(await run()).toEqual([]);
  expect(row("a").type).toBe(ownType);
  expect(await run()).toEqual([]);
  expect(targetsOf("a", blocks.id)).toHaveLength(all.length);
  harness.server.setTags(row("a").id, ["mine"]);
  expect(await run()).toEqual([]);
  expect(harness.problems()).toHaveProperty(`tags-unkept:${row("a").id}`);
});

describe("connections of an item made again at the service", () => {
  const remade = async (stops = false): Promise<void> => {
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["x", "y"] },
      one: {},
      two: {},
      x: {},
      y: {},
    });
    const { id } = row("a");
    harness.server.trash(id);
    await run();
    expect(service.has("a")).toBe(false);
    harness.server.restore(id);
    held.gone = new Map([[id, "again"]]);
    held.remaking = ({ connections = {}, placement = {} }) => {
      for (const [type, { added }] of Object.entries(connections))
        put("again", { [type]: added.map(linkOf) });
      for (const [type, rows] of Object.entries(placement))
        put("again", { [type]: rows.map(linkOf) });
    };
    held.twoWayRead = (context) => {
      context.unread(testType.id);
      return Promise.resolve();
    };
    if (stops) await cutOff(after(({ method }) => method === "PATCH"));
    await run();
    held.twoWayRead = reads;
    expect(atService("again", blocks.id)).toEqual(["x", "y"]);
  };

  it.each([false, true])(
    "are sent as the person has changed them since, after a run that stopped: %s",
    async (stops) => {
      await remade(stops);
      move("again", inList.id, "two");
      erase("again", blocks.id, "x");
      await run();
      expect(atService("again", inList.id)).toEqual(["two"]);
      expect(targetsOf("again", inList.id)).toEqual(["two"]);
      expect(atService("again", blocks.id)).toEqual(["y"]);
      expect(targetsOf("again", blocks.id)).toEqual(["y"]);
      expect(await run()).toEqual([]);
    },
  );

  it.each([false, true])(
    "aren't said to be put back where Marfa mirrors them, after a run that stopped: %s",
    async (stops) => {
      held.readOnly = [inList.id];
      await remade(stops);
      expect(await run()).toEqual([]);
      expect(atService("again", inList.id)).toEqual(["one"]);
      expect(targetsOf("again", inList.id)).toEqual(["one"]);
      expect(conditions()).toEqual([]);
    },
  );
});

it("sends an item back out of the bin with the connection a person put back since", async () => {
  await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {} });
  move("a", inList.id, "two");
  failing = "unanswered";
  await run();
  held.answer = (change) =>
    change.kind === "trashed" ? undefined : take(change);
  harness.server.trash(row("a").id);
  held.twoWayRead = (context) => {
    context.unread(testType.id);
    return Promise.resolve();
  };
  await run();
  harness.server.restore(row("a").id);
  move("a", inList.id, "one");
  await run();
  held.twoWayRead = reads;
  await run();
  await run();
  expect(atService("a", inList.id)).toEqual(["one"]);
  expect(targetsOf("a", inList.id)).toEqual(["one"]);
});

describe("marks that stand as the owner changes the kind", () => {
  beforeEach(async () => {
    await agreed({
      a: { [inList.id]: ["one"] },
      one: {},
      two: {},
    });
    move("a", inList.id, "two");
    failing = "unanswered";
    await run();
    expect(agreement("a")?.edges).toBeDefined();
  });
  it("go once the kind is turned off and on, and what stands in Marfa is agreed", async () => {
    mapKind({ enabled: false });
    await run();
    mapKind({ enabled: true });
    expect(await run()).toEqual([]);
    expect(agreement("a")?.edges).toBeUndefined();
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
    move("a", inList.id, "one");
    expect(await run()).toEqual([{ a: { [inList.id]: ["+one", "-two"] } }]);
  });

  it("make no change of what a person did while the kind was off", async () => {
    mapKind({ enabled: false });
    await run();
    move("a", inList.id, "one");
    mapKind({ enabled: true });
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
  });

  it("count nothing that a stopped run wrote as a change from before", async () => {
    await run();
    changed = new Set();
    put("a", { [inList.id]: ["one"] });
    await cutOff(after(draws, 2));
    mapKind({ enabled: false });
    await run();
    mapKind({ enabled: true });
    expect(await run()).toEqual([]);
    expect(harness.problems()).not.toHaveProperty(`from-before:${testType.id}`);
    expect(targetsOf("a", inList.id)).toEqual(["one"]);
  });
});

describe("connections that the two sides were settled apart on", () => {
  it("keep one that a person goes back to as the service leaves it", async () => {
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["one"] },
      one: {},
      two: {},
      three: {},
    });
    mapKind({ enabled: false });
    await run();
    const to = (type: string, target: string): void => {
      erase("a", type);
      draw("a", type, target);
    };
    for (const { id } of [inList, blocks]) to(id, "two");
    mapKind({ enabled: true });
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["two"]);
    for (const { id } of [inList, blocks]) {
      to(id, "one");
      put("a", { [id]: ["three"] });
    }
    await run();
    await run();
    expect(targetsOf("a", inList.id)).toEqual(["one"]);
    expect(atService("a", inList.id)).toEqual(["one"]);
    expect(targetsOf("a", blocks.id)).toEqual(["one", "three"]);
    expect(atService("a", blocks.id)).toEqual(["one", "three"]);
    expect(await run()).toEqual([]);
  });
});

it("keeps a connection that a person draws while a stopped run's remake is finished, whenever they do", async () => {
  // Answers how many requests the run made that finished the remake.
  const drawnAt = async (at: number): Promise<number> => {
    await harness.close();
    await begin();
    held.journaled = true;
    await agreed({ a: { [blocks.id]: ["one"] }, one: {} });
    const [{ id }, { id: one }] = [row("a"), row("one")];
    harness.server.trash(id);
    await run();
    harness.server.restore(id);
    erase("a", blocks.id);
    held.gone = new Map([[id, "a"]]);
    held.remaking = () => {
      if (!service.has("a")) put("a");
    };
    await cutOff(() => service.has("a"));
    held.gone = new Map([[id, "a"]]);
    let asked = 0;
    harness.server.beforeAnswer = () => {
      asked += 1;
      if (asked === at) harness.server.drawEdge(id, one, blocks.id);
    };
    await run();
    harness.server.beforeAnswer = undefined;
    held.gone = new Map();
    await run();
    await run();
    return asked;
  };
  const requests = await drawnAt(0);
  expect(targetsOf("a", blocks.id)).toEqual([]);
  for (let at = 1; at <= requests; at += 1) {
    await drawnAt(at);
    expect([targetsOf("a", blocks.id), atService("a", blocks.id), at]).toEqual([
      ["one"],
      ["one"],
      at,
    ]);
  }
});

it.each([true, false])(
  "takes out a connection that a person removed before the trash, where the service brings it back with the item (journaled: %s)",
  async (journaled) => {
    held.journaled = journaled;
    await agreed({
      a: { [inList.id]: ["one"], [blocks.id]: ["one"] },
      one: {},
    });
    const { id } = row("a");
    erase("a", inList.id);
    erase("a", blocks.id);
    harness.server.trash(id);
    await run();
    harness.server.restore(id);
    held.gone = new Map([[id, "a"]]);
    held.remaking = () => {
      put("a", { [inList.id]: ["one"], [blocks.id]: ["one"] });
    };
    await run();
    await run();
    for (const { id: type } of [inList, blocks])
      expect([targetsOf("a", type), atService("a", type)]).toEqual([[], []]);
    expect(await run()).toEqual([]);
  },
);

it("keeps a connection that the person draws again beside one that Marfa refused before", async () => {
  await agreed({ a: { [blocks.id]: ["x"] }, x: {}, z: {}, w: {} });
  const served = harness.server.edgeTypes.get(blocks.id) ?? {};
  put("a", { [blocks.id]: ["x", "w"] });
  harness.server.beforeAnswer = (request) => {
    const isRefused =
      draws(request) &&
      JSON.stringify(request.body ?? "").includes(row("w").id);
    served["to_type_constraints"] = [isRefused ? "none" : testType.id];
  };
  await run();
  expect(targetsOf("a", blocks.id)).toEqual(["x"]);
  erase("a", blocks.id, "x");
  draw("a", blocks.id, "z");
  failing = "unanswered";
  await run();
  service.get("a")?.[blocks.id]?.delete("z");
  draw("a", blocks.id, "x");
  erase("a", blocks.id, "z");
  await run();
  await run();
  expect(targetsOf("a", blocks.id)).toEqual(["x"]);
  expect(atService("a", blocks.id)).toEqual(["w", "x"]);
});

describe("a target that isn't in Marfa while a mark stands", () => {
  beforeEach(async () => {
    await agreed({ a: { [inList.id]: ["one"] }, one: {}, two: {}, x: {} });
    move("a", inList.id, "two");
    failing = "unanswered";
    await run();
    move("a", inList.id, "one");
  });

  it("is connected once it comes, as the service's own change", async () => {
    put("a", { [inList.id]: ["later"] });
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual([]);
    put("later");
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["later"]);
    expect(await run()).toEqual([]);
  });

  it("is connected once Marfa no longer refuses it", async () => {
    put("a", { [inList.id]: ["x"] });
    const served = harness.server.edgeTypes.get(inList.id) ?? {};
    // Refused as it is drawn alone, since a start checks the type.
    harness.server.beforeAnswer = (request) => {
      served["to_type_constraints"] = [draws(request) ? "none" : testType.id];
    };
    expect(await run()).toEqual([]);
    expect(conditions()).toEqual([
      `connection-refused:${row("a").id}:${inList.id}:${testType.id} x`,
    ]);
    harness.server.beforeAnswer = undefined;
    served["to_type_constraints"] = [testType.id];
    expect(await run()).toEqual([]);
    expect(targetsOf("a", inList.id)).toEqual(["x"]);
    expect(atService("a", inList.id)).toEqual(["x"]);
    expect(conditions()).toEqual([]);
    expect(await run()).toEqual([]);
  });
});

describe("connections of a type that also reaches items of a kind that is off", () => {
  // The service names one of that kind beside the others.
  const naming =
    (off: string, leaves?: string): typeof reads =>
    (context) =>
      context.upsert(
        testType.id,
        [...service.keys()].map((id) => {
          const { connections = {}, ...rest } = entry(id);
          const named = [
            ...(connections[blocks.id] ?? []),
            { type: noteType.id, id: off },
          ];
          return {
            ...rest,
            connections:
              id === leaves ? {} : { ...connections, [blocks.id]: named },
          };
        }),
      );
  const mapNotes = (enabled: boolean): void => {
    const { mapping } = harness.server;
    mapping.version += 1;
    mapping.kinds["note"] = { enabled, target_type: noteType.id };
    harness.server.saveMapping();
  };
  const start = async (items: Record<string, Named>): Promise<void> => {
    held.connections = [
      { ...blocks, to_type_constraints: [testType.id, noteType.id] },
    ];
    held.notes = [];
    harness.server.grants = {
      type_permissions: { [testType.id]: "write", [noteType.id]: "write" },
      edge_permissions: { [blocks.id]: "write" },
    };
    mapNotes(false);
    held.twoWayRead = naming("off");
    await agreed(items);
  };
  const quiet = async (): Promise<number> => {
    const before = harness.server.requests.length;
    expect(await run()).toEqual([]);
    return harness.server.requests.length - before;
  };
  const without =
    (say: (context: Parameters<typeof reads>[0]) => void): typeof reads =>
    (context) => {
      say(context);
      return Promise.resolve();
    };
  const settled = async (): Promise<void> => {
    await run();
    await run();
    expect(atService("a", blocks.id)).toEqual(["x", "y"]);
    expect(targetsOf("a", blocks.id)).toEqual(["x", "y"]);
    expect(agreement("a")?.edges).toBeUndefined();
    expect(await run()).toEqual([]);
  };

  describe.each<[string, typeof reads | undefined]>([
    ["the next run", undefined],
    [
      "a run that couldn't read the item",
      without((context) => {
        context.unread(testType.id, ["a"]);
      }),
    ],
    [
      "a run that found it unchanged",
      without((context) => {
        context.stillThere(testType.id, [...service.keys()]);
      }),
    ],
    ["a run whose entry leaves the type out", naming("off", "a")],
  ])("after a change with no answer and %s", (_, between) => {
    beforeEach(async () => {
      await start({ a: { [blocks.id]: ["x", "y"] }, x: {}, y: {}, z: {} });
    });
    const read = async (): Promise<void> => {
      if (between === undefined) return;
      held.twoWayRead = between;
      await run();
      held.twoWayRead = naming("off");
    };

    it("keep one that the person draws again", async () => {
      erase("a", blocks.id, "x");
      failing = "unanswered";
      await run();
      await read();
      draw("a", blocks.id, "x");
      await settled();
    });

    it("lose one that the person drew and removed again", async () => {
      draw("a", blocks.id, "z");
      failing = "unanswered";
      await run();
      await read();
      erase("a", blocks.id, "z");
      await settled();
    });
  });

  it("keep one that the person draws again, though the service took back the other of the change", async () => {
    await start({ a: { [blocks.id]: ["x", "y"] }, x: {}, y: {}, z: {} });
    erase("a", blocks.id, "x");
    draw("a", blocks.id, "z");
    failing = "unanswered";
    await run();
    put("a", { [blocks.id]: ["y"] });
    erase("a", blocks.id, "z");
    draw("a", blocks.id, "x");
    await settled();
  });

  it("cost a quiet run nothing more once a change with no answer is settled", async () => {
    const all = Array.from({ length: 40 }, (_, at) => `m${String(at)}`);
    await start({
      ...Object.fromEntries(all.map((id) => [id, { [blocks.id]: ["x"] }])),
      x: {},
    });
    const before = await quiet();
    for (const id of all) erase(id, blocks.id, "x");
    held.answer = (change) => {
      take(change);
      throw new Unreachable("no answer");
    };
    await run();
    held.answer = take;
    await run();
    expect(await quiet()).toBe(before);
  });
});
