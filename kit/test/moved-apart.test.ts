import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, ConnectionDefinition, Entry } from "../src/define.js";
import { Declined, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  noteType,
  vendor,
  type Vendor,
} from "./harness.js";

const inList = "test.in-list";
const lists = ["A", "B", "C", "D"] as const;
type List = (typeof lists)[number];

let harness: Harness;
let held: Vendor;
// Where the service has the item, and when it last changed there.
let place: string | undefined;
let changedAt: string | undefined;
// The service gives a change no answer, by whether it takes it.
let failing: "taken" | "not taken" | undefined;
// The service has every item somewhere.
let keeps: boolean;
// What the service no longer has.
let gone: readonly string[];
// What the service calls the item.
let link: string;

const { id: type } = linkedType;
const row = (id: string) => harness.server.row(id);
const shown = (): string[] =>
  harness.server
    .targetsOf(row("item").id, inList)
    .map((id) => harness.server.byId(id).source_id ?? id);
const said = (key: string): string | undefined =>
  harness.problems()[`${key}:${row("item").id}`];
const soon = (): string => {
  harness.server.advance(60_000);
  return new Date(harness.server.time).toISOString();
};

function here(to: List | undefined): void {
  const { server } = harness;
  soon();
  for (const edge of server.edges.filter(
    ({ from_id: from }) => from === row("item").id,
  ))
    server.removeEdge(edge.id);
  if (to !== undefined) server.drawEdge(row("item").id, row(to).id, inList);
}

function there(to: string | undefined, isTimed = true): void {
  place = to;
  changedAt = isTimed ? soon() : undefined;
}

function turn(kind: string, to: Record<string, unknown>): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds[kind] = to;
  harness.server.saveMapping();
}

const plain = (id: string): Entry => ({
  source_id: id,
  properties: { title: id, vendor_id: id },
});
const item = (): Entry => ({
  source_id: "item",
  properties: { title: "item", vendor_id: link },
  connections: {
    [inList]: place === undefined ? [] : [{ type: noteType.id, id: place }],
  },
  ...(changedAt !== undefined && { changed_at: changedAt }),
});

function take({ item: { id }, connections }: Change): Entry | undefined {
  if (id !== row("item").id) return undefined;
  const { added = [], removed = [] } = connections?.[inList] ?? {};
  const [to] = added;
  if (failing !== "not taken" && added.length + removed.length > 0) {
    if (to !== undefined || !keeps)
      place = to && String(to.properties["vendor_id"]);
    changedAt = soon();
  }
  if (failing !== undefined) throw new Unreachable("no answer");
  return item();
}

const run = async (): Promise<Change[]> => {
  held.changes = [];
  held.entries = [item(), plain("beside")];
  held.notes = lists.filter((id) => !gone.includes(id)).map(plain);
  soon();
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes;
};

// Both sides hold the item there, and no later run sends anything.
const settlesOn = async (list: string | undefined): Promise<void> => {
  for (let runs = 0; runs < 2; runs += 1) {
    expect(await run()).toEqual([]);
    expect([place, shown()]).toEqual([list, list === undefined ? [] : [list]]);
  }
};

beforeEach(() => {
  [place, changedAt, failing, keeps, gone, link] = [
    "A",
    undefined,
    undefined,
    false,
    [],
    "item",
  ];
});
afterEach(async () => {
  await harness.close();
});

describe.each(["many-to-one", "many-to-many"] as const)(
  "an item that both sides moved, by a %s type",
  (cardinality) => {
    beforeEach(async () => {
      harness = await Harness.create();
      // One clock, as the kit notes when a send got no answer.
      harness.clock.now = () => new Date(harness.server.time);
      for (const one of [linkedType, noteType])
        harness.server.types.set(one.id, { ...one });
      harness.server.grants = {
        type_permissions: { [type]: "write", [noteType.id]: "write" },
        edge_permissions: { [inList]: "write" },
      };
      held = vendor();
      const connection: ConnectionDefinition = {
        id: inList,
        cardinality,
        from_type_constraints: [type],
        to_type_constraints: [noteType.id, type],
      };
      held.connections = [connection];
      if (cardinality === "many-to-many") held.onePlace = [inList];
      held.timedMoves = [inList];
      held.answer = take;
      await run();
      expect(shown()).toEqual(["A"]);
    });

    it("stands where the service moved it later, and the move in Marfa is named", async () => {
      here("B");
      there("C");
      expect(await run()).toEqual([]);
      expect(said("move-lost")).toContain(row("B").id);
      expect(said("move-kept")).toBeUndefined();
      await settlesOn("C");
    });

    it.each([
      [
        "earlier",
        () => {
          there("C");
          here("B");
        },
      ],
      [
        "at a time it doesn't say",
        () => {
          here("B");
          there("C", false);
        },
      ],
      [
        "later by a type whose moves it may not time",
        () => {
          held.timedMoves = [];
          here("B");
          there("C");
        },
      ],
    ])(
      "stands where Marfa moved it, as the service moved it %s, and the service's is named",
      async (_, move) => {
        move();
        const changes = await run();
        expect(
          changes.map(({ connections }) => connections?.[inList]),
        ).toMatchObject([
          { added: [{ id: row("B").id }], removed: [{ id: row("C").id }] },
        ]);
        expect(said("move-kept")).toContain(row("C").id);
        expect(said("move-kept")).toContain("connect it there in Marfa");
        expect(said("move-lost")).toBeUndefined();
        await settlesOn("B");
      },
    );

    it("is named in no condition where both moved it to one place, or one took it out", async () => {
      here("B");
      there("B");
      await run();
      await settlesOn("B");
      here(undefined);
      there("C");
      await run();
      await settlesOn("C");
      there(undefined);
      here("A");
      await run();
      await settlesOn("A");
      expect([said("move-kept"), said("move-lost")]).toEqual([
        undefined,
        undefined,
      ]);
    });

    it("stands in the service's where Marfa moved it back to where it was", async () => {
      here("B");
      there("C");
      here("A");
      expect(await run()).toEqual([]);
      await settlesOn("C");
    });

    it.each(["taken", "not taken"] as const)(
      "goes by the later move after one that was %s without an answer",
      async (answer) => {
        here("B");
        failing = answer;
        await run();
        failing = undefined;
        there("C");
        expect(await run()).toEqual([]);
        expect(said("move-lost")).toContain(row("B").id);
        await settlesOn("C");
      },
    );

    it.each(["trash", "purgeById"] as const)(
      "stands where Marfa moved it, as Marfa can't show the service's place after a %s",
      async (way) => {
        there("C");
        here("B");
        there("C");
        const { id } = row("C");
        harness.server[way](id);
        gone = ["C"];
        await run();
        expect(place).toBe("B");
        expect(shown()).toEqual(["B"]);
        expect(said("move-kept")).toBeDefined();
        await settlesOn("B");
      },
    );

    it.each(["elsewhere", "C"])(
      "is named without advice to connect it to %s, which Marfa doesn't hold",
      async (to) => {
        harness.server.purgeById(row("C").id);
        gone = ["C"];
        there(to);
        here("B");
        await run();
        expect(said("move-kept")).toContain("an item that Marfa doesn't hold");
        expect(said("move-kept")).not.toContain("connect it there");
        await settlesOn("B");
      },
    );

    it("stands where the service moved it to what Marfa doesn't hold, unless a person moved it since", async () => {
      here("B");
      there("elsewhere");
      expect(await run()).toEqual([]);
      expect(shown()).toEqual([]);
      expect(said("move-lost")).toContain(row("B").id);
      here("B");
      // The service changes something else of it.
      there("elsewhere");
      expect(await run()).toHaveLength(1);
      expect(Object.keys(harness.problems())).toEqual([]);
      await settlesOn("B");
    });

    it("goes by the later move where the item was in the bin meanwhile", async () => {
      here("B");
      const { id } = row("item");
      harness.server.trash(id);
      there("C");
      await run();
      harness.server.restore(id);
      await run();
      expect(said("move-lost")).toContain(row("B").id);
      await settlesOn("C");
    });

    it("is where Marfa has it after the service made the item again elsewhere", async () => {
      here("B");
      await run();
      const { id } = row("item");
      harness.server.trash(id);
      await run();
      harness.server.restore(id);
      held.gone = new Map([[id, "again"]]);
      held.remaking = () => {
        link = "again";
        there("D");
      };
      await run();
      expect(place).toBe("D");
      expect(await run()).toHaveLength(1);
      expect(said("move-lost")).toBeUndefined();
      await settlesOn("B");
    });

    it("isn't judged where the key can't read the place that the service names", async () => {
      const { server } = harness;
      server.drawEdge(row("item").id, row("beside").id, inList);
      turn("note", { enabled: false });
      server.grants.type_permissions = { [type]: "write" };
      await run();
      expect(said("move-kept")).toBeUndefined();
    });

    it("goes by the later move after one made while its kind was off", async () => {
      turn("entry", { enabled: false });
      here("B");
      await run();
      turn("entry", { enabled: true });
      expect(await run()).toEqual([]);
      expect([place, shown()]).toEqual(["A", ["B"]]);
      here("D");
      there("C");
      expect(await run()).toEqual([]);
      expect(said("move-lost")).toContain(row("D").id);
      await settlesOn("C");
    });

    it("stays where a person took it out, and is named, where the service has every item somewhere", async () => {
      keeps = true;
      here(undefined);
      expect(await run()).toHaveLength(1);
      const key = `one-place:${row("item").id}:${inList}`;
      expect(harness.problems()).toEqual(
        cardinality === "many-to-one"
          ? {}
          : { [key]: expect.stringContaining(row("A").id) as string },
      );
      await settlesOn("A");
      expect(harness.problems()).toEqual({});
    });

    it("isn't moved by a person who puts it where the service has no place", async () => {
      keeps = true;
      const { server } = harness;
      const { id: own } = server.insert(
        undefined,
        { title: "Own" },
        noteType.id,
      );
      held.vendorIdFor = ({ kind, item: { id } }) => {
        if (kind === "created" && id === own) throw new Declined("no lists");
        return undefined;
      };
      here(undefined);
      server.drawEdge(row("item").id, own, inList);
      await run();
      const settles = async (at: List): Promise<void> => {
        for (let runs = 0; runs < 2; runs += 1) {
          expect(await run()).toEqual([]);
          expect(place).toBe(at);
          expect(server.targetsOf(row("item").id, inList).toSorted()).toEqual(
            cardinality === "many-to-one"
              ? [own]
              : [own, row(at).id].toSorted(),
          );
        }
      };
      const names = () =>
        Object.keys(harness.problems()).map((key) => key.split(":")[0]);
      const waits = cardinality === "many-to-one" ? ["connection-refused"] : [];
      expect(names().toSorted()).toEqual([...waits, "declined"]);
      await settles("A");
      there("C");
      await settles("C");
      expect(names().toSorted()).toEqual([...waits, "declined"]);
    });

    it("goes the same way after a run that stops at any request, and is named", async () => {
      const unsaid: number[] = [];
      for (let stop = 0; stop < 40; stop += 1) {
        here("B");
        there("C");
        held.entries = [item(), plain("beside")];
        held.changes = [];
        let left = stop;
        const code = await harness.cutOff(held, () => (left -= 1) < 0);
        const isSaid = said("move-lost") !== undefined;
        const changes = [...held.changes];
        await run();
        expect([changes, held.changes, place, shown()]).toEqual([
          [],
          [],
          "C",
          ["C"],
        ]);
        if (!isSaid && said("move-lost") === undefined) unsaid.push(stop);
        here("A");
        await run();
        await settlesOn("A");
        if (code !== 0) continue;
        // Between a run's last save of what was agreed and that of its state.
        expect(unsaid).toEqual([stop - 1]);
        return;
      }
      expect.fail("no run ended well");
    });
  },
);

it.each(["onePlace", "timedMoves"] as const)(
  "a connector that names a type it doesn't declare in %s is refused at start",
  async (list) => {
    harness = await Harness.create();
    held = vendor();
    held[list] = ["test.other"];
    await expect(harness.twoWay(held)).rejects.toThrow(
      `names test.other in ${list}, which it does not declare`,
    );
  },
);
