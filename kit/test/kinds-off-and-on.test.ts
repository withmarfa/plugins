import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDefinition, Entry } from "../src/define.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  noteType,
  vendor,
  type Vendor,
} from "./harness.js";

const other = "my.note";
let harness: Harness;
let held: Vendor;
beforeEach(async () => {
  harness = await Harness.create();
  const { server } = harness;
  server.types.set(linkedType.id, { ...linkedType });
  server.types.set(noteType.id, { ...noteType });
  server.installType({
    id: other,
    fields: { title: { type: "string" }, note: { type: "string" } },
  });
  server.grants.type_permissions = {
    [linkedType.id]: "write",
    [noteType.id]: "write",
  };
  held = vendor([entry("one"), entry("two")]);
  held.notes = [entry("note")];
});
afterEach(() => harness.close());

const entry = (id: string, title = `Thing ${id}`): Entry => ({
  source_id: id,
  properties: { title, vendor_id: `v-${id}` },
});

const id = (name: string): string => harness.server.row(name).id;

function map(kind: "entry" | "note", to: Record<string, unknown>): void {
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds[kind] = { ...to };
  harness.server.saveMapping();
}

function rewrite(kind: "entry" | "note", target_type: string): void {
  map(kind, { enabled: true, target_type });
  const { mapping } = harness.server;
  mapping.rewrites = [
    {
      number: mapping.version,
      version: mapping.version,
      kinds: [kind],
      requested_at: "2026-09-25T09:00:00.000Z",
    },
  ];
}

async function run(): Promise<string[]> {
  held.changes.length = 0;
  expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  return held.changes.map(
    ({ kind, item, changed }) =>
      `${[kind, ...changed].join(" ")} of ${String(item.properties["vendor_id"])}`,
  );
}

function purge(name: string): void {
  harness.server.trash(id(name));
  harness.server.purge(name);
}

describe("a purge made just before another kind", () => {
  it("that isn't carried back was turned on is sent", async () => {
    held.carries = [linkedType.id];
    await run();
    map("note", { enabled: false });
    await run();
    held.notes = [entry("note", "Later")];
    held.entries = [];
    purge("one");
    map("note", { enabled: true });
    expect(await run()).toEqual(["purged of v-one"]);
    expect(harness.server.row("note").properties["title"]).toBe("Later");
    expect(harness.problems()).toEqual({});
  });

  it("was mapped onto another type is sent, and so is one of that kind", async () => {
    await run();
    purge("one");
    purge("note");
    held.entries = held.notes = [];
    map("note", { enabled: true, target_type: other });
    expect(await run()).toEqual(["purged of v-one", "purged of v-note"]);
  });

  it("was mapped back onto a type it left is said not to be sent, where only the log shows its link", async () => {
    map("note", { enabled: true, target_type: other });
    await run();
    map("note", { enabled: true, target_type: noteType.id });
    held.notes = [];
    await run();
    await run();
    const note = id("note");
    purge("note");
    map("note", { enabled: true, target_type: other });
    expect(await run()).toEqual([]);
    expect(harness.problems()[`purge-unvouched:${note}`]).toContain(
      "delete it there",
    );
    expect(await run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  });

  it("was mapped back onto a type it left is sent, with an edit made there meanwhile", async () => {
    map("note", { enabled: true, target_type: other });
    await run();
    map("note", { enabled: true, target_type: noteType.id });
    held.notes = [];
    await run();
    await run();
    harness.server.edit(id("note"), { title: "Mine" });
    purge("one");
    held.entries = [];
    await run();
    purge("two");
    map("note", { enabled: true, target_type: other });
    expect(await run()).toEqual(["purged of v-two", "updated title of v-note"]);
  });
});

it("takes no value that a run stopped after writing for the vendor's change, where a rewrite moved the item since", async () => {
  await run();
  held.notes = [entry("note", "Theirs")];
  harness.server.refuseWhere(
    "POST /connectors/connector-1/agreements",
    () => harness.server.row("note").properties["title"] === "Theirs",
    503,
    "unavailable",
  );
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
  harness.server.edit(id("note"), { title: "Mine" });
  rewrite("note", other);
  expect(await run()).toEqual(["updated title of v-note"]);
  expect(harness.problems()).toEqual({});
});

describe("the connections to the rows of a kind mapped elsewhere and turned off", () => {
  const naming = (...notes: string[]): Entry[] => [
    {
      ...entry("one"),
      connections: {
        "test.about": notes.map((name) => ({
          type: name === "two" ? linkedType.id : noteType.id,
          id: `v-${name}`,
        })),
      },
    },
    entry("two"),
  ];
  const drawn = (): string[] =>
    harness.server.edges.map(({ to_id }) =>
      String(harness.server.byId(to_id).source_id),
    );
  const start = async (
    cardinality: ConnectionDefinition["cardinality"],
    ...notes: string[]
  ): Promise<void> => {
    const about: ConnectionDefinition = {
      id: "test.about",
      cardinality,
      from_type_constraints: [linkedType.id],
      to_type_constraints: [noteType.id, linkedType.id],
    };
    harness.server.installConnection({ ...about, to_type_constraints: [] });
    harness.server.grants.edge_permissions = { [about.id]: "write" };
    held.connections = [about];
    held.entries = naming(...notes);
    held.notes = [entry("a"), entry("b"), entry("c")];
    map("note", { enabled: true, target_type: other });
    await run();
    expect(drawn()).toEqual(notes);
    map("note", { enabled: false, target_type: other });
  };

  it("move to what the vendor last named, where an item holds one", async () => {
    await start("many-to-one", "a");
    held.entries = naming("b");
    await run();
    expect(drawn()).toEqual(["a"]);
    held.entries = [];
    map("note", { enabled: true, target_type: other });
    await run();
    expect(drawn()).toEqual(["b"]);
    expect(harness.problems()).toEqual({});
  });

  it.each([
    [
      "the kind is off",
      (off: boolean) => {
        map("note", { enabled: !off, target_type: other });
      },
    ],
    [
      "their item is in the bin",
      (off: boolean) => {
        harness.server[off ? "trash" : "restore"](id("one"));
      },
    ],
  ])(
    "still wait for a target that isn't there yet while %s",
    async (_, turn) => {
      await start("many-to-many", "a");
      map("note", { enabled: true, target_type: other });
      held.entries = naming("a", "d");
      held.notes = [];
      await run();
      held.entries = [];
      for (const off of [true, false]) {
        turn(off);
        await run();
        expect(drawn()).toEqual(["a"]);
      }
      held.notes = [entry("d")];
      await run();
      expect(drawn()).toEqual(["a", "d"]);
    },
  );

  it.each(["removed", "drew"])(
    "take nothing from one that a person %s to a row of a kind that is on, once it was sent",
    async (what) => {
      const removes = what === "removed";
      await start("many-to-many", "a", ...(removes ? ["two"] : []));
      held.entries = naming("b", ...(removes ? ["two"] : []));
      await run();
      held.entries = [];
      const { server } = harness;
      if (removes)
        server.removeEdge(
          server.edges.find(({ to_id }) => to_id === id("two"))?.id ?? "",
        );
      else server.drawEdge(id("one"), id("two"), "test.about");
      expect(await run()).toEqual(["updated of v-one"]);
      expect(await run()).toEqual([]);
      expect(drawn()).toEqual(removes ? ["a"] : ["a", "two"]);
      map("note", { enabled: true, target_type: other });
      expect(await run()).toEqual([]);
      expect(drawn().sort()).toEqual(removes ? ["b"] : ["b", "two"]);
      expect(harness.problems()).toEqual({});
    },
  );

  it.each([true, false])(
    "are told once it is on again from a change with no answer, taken: %s",
    async (taken) => {
      await start("many-to-many", "a", "b");
      map("note", { enabled: true, target_type: other });
      await run();
      const { server } = harness;
      const remove = (name: string): void => {
        const edge = server.edges.find(({ to_id }) => to_id === id(name));
        server.removeEdge(edge?.id ?? "");
      };
      remove("a");
      server.drawEdge(id("one"), id("c"), "test.about");
      held.answer = () => {
        held.answer = undefined;
        throw new Unreachable("no answer");
      };
      await run();
      held.entries = taken ? naming("b", "c") : naming("a", "b");
      map("note", { enabled: false, target_type: other });
      if (taken) remove("c");
      await run();
      map("note", { enabled: true, target_type: other });
      await run();
      expect(
        held.changes.map(({ connections }) =>
          (["added", "removed"] as const).map((how) =>
            connections?.["test.about"]?.[how].map((row) => row.source_id),
          ),
        ),
      ).toEqual([taken ? [[], ["c"]] : [["c"], ["a"]]]);
      expect(drawn()).toEqual(taken ? ["b"] : ["b", "c"]);
    },
  );

  describe("after a change with no answer to some of them", () => {
    const mapNotes = (enabled: boolean): void => {
      map("note", { enabled, target_type: other });
    };
    const lost = async (change: () => void): Promise<void> => {
      change();
      held.answer = () => {
        throw new Unreachable("no answer");
      };
      expect(await run()).toEqual(["updated of v-one"]);
      held.answer = undefined;
    };
    const remove = (name: string): void => {
      const { edges } = harness.server;
      harness.server.removeEdge(
        edges.find(({ to_id }) => to_id === id(name))?.id ?? "",
      );
    };

    it("still send the removal of one, though the vendor took that of another", async () => {
      await start("many-to-many", "a", "two");
      mapNotes(true);
      await run();
      await lost(() => {
        remove("a");
        remove("two");
      });
      held.entries = naming("a");
      mapNotes(false);
      expect(await run()).toEqual([]);
      mapNotes(true);
      await run();
      expect(
        held.changes.map(({ connections }) =>
          connections?.["test.about"]?.removed.map((row) => row.source_id),
        ),
      ).toEqual([["a"]]);
      expect(drawn()).toEqual([]);
    });

    it("send back a move to one, of an item that holds one, that the person undid", async () => {
      await start("many-to-one", "two");
      mapNotes(true);
      await run();
      const to = (name: string): void => {
        const [edge] = harness.server.edges;
        harness.server.updateEdge(edge?.id ?? "", { to_id: id(name) });
      };
      await lost(() => {
        to("a");
      });
      to("two");
      held.entries = naming("a");
      mapNotes(false);
      expect(await run()).toEqual([]);
      mapNotes(true);
      await run();
      expect(
        held.changes.map(({ connections }) =>
          (["added", "removed"] as const).map((how) =>
            connections?.["test.about"]?.[how].map((row) => row.source_id),
          ),
        ),
      ).toEqual([[["two"], ["a"]]]);
      expect(drawn()).toEqual(["two"]);
    });

    it("ask nothing for each item in a quiet run while none can tell", async () => {
      await start("many-to-many", "a");
      const names = Array.from({ length: 12 }, (_, at) => `i${String(at)}`);
      const all = (...notes: string[]): Entry[] =>
        names.map((name) => ({
          ...entry(name),
          connections: {
            "test.about": notes.map((note) => ({
              type: noteType.id,
              id: `v-${note}`,
            })),
          },
        }));
      const quiet = async (): Promise<number> => {
        await run();
        await run();
        const before = harness.server.requests.length;
        expect(await run()).toEqual([]);
        return harness.server.requests.length - before;
      };
      held.entries = all("a");
      mapNotes(true);
      await run();
      mapNotes(false);
      held.entries = all("a", "b");
      const unmarked = await quiet();
      mapNotes(true);
      await run();
      for (const name of names)
        harness.server.drawEdge(id(name), id("c"), "test.about");
      held.answer = () => {
        throw new Unreachable("no answer");
      };
      expect(await run()).toHaveLength(names.length);
      held.answer = undefined;
      for (const name of names) {
        const edge = harness.server.edges.find(
          ({ from_id, to_id }) => from_id === id(name) && to_id === id("c"),
        );
        harness.server.removeEdge(edge?.id ?? "");
      }
      mapNotes(false);
      const marked = await quiet();
      expect(harness.agreement(id("i0"))?.["edges"]).toBeDefined();
      expect(marked - unmarked).toBeLessThan(5);
    });
  });

  describe("of which an item can hold many", () => {
    beforeEach(() => start("many-to-many", "a", "b"));

    it("stay as they are, and follow the vendor once it is on again", async () => {
      for (const notes of [["a", "b"], ["b"], ["b", "c"]]) {
        held.entries = naming(...notes);
        expect(await run()).toEqual([]);
        expect(drawn()).toEqual(["a", "b"]);
      }
      map("note", { enabled: true, target_type: other });
      expect(await run()).toEqual([]);
      expect(drawn()).toEqual(["b", "c"]);
      expect(harness.problems()).toEqual({});
    });

    it.each([[["b", "c"]], [["c"]], [["c", "two"]]])(
      "follow the last the vendor said meanwhile, naming %j, though it says nothing more of the item",
      async (notes) => {
        for (const names of [["a"], notes]) {
          held.entries = naming(...names);
          await run();
        }
        held.entries = [];
        for (const enabled of [false, true]) {
          map("note", { enabled, target_type: other });
          expect(await run()).toEqual([]);
          if (enabled) expect(drawn().sort()).toEqual(notes);
          else expect(drawn()).toEqual(expect.arrayContaining(["a", "b"]));
        }
        expect(await run()).toEqual([]);
        expect(drawn().sort()).toEqual(notes);
        expect(harness.problems()).toEqual({});
      },
    );

    it("go where the vendor names none", async () => {
      held.entries = naming();
      expect(await run()).toEqual([]);
      expect(drawn()).toEqual([]);
    });

    it("are sent as removed once it is on again, where a person removed one", async () => {
      const { edges } = harness.server;
      harness.server.removeEdge(
        edges.find((edge) => edge.to_id === id("a"))?.id ?? "",
      );
      await run();
      expect(drawn()).toEqual(["b"]);
      map("note", { enabled: true, target_type: other });
      held.entries = [];
      await run();
      expect(
        held.changes.map(({ connections }) =>
          connections?.["test.about"]?.removed.map((row) => row.source_id),
        ),
      ).toEqual([["a"]]);
      expect(drawn()).toEqual(["b"]);
    });
  });
});

describe("an edit made before a trash that the vendor took", () => {
  beforeEach(async () => {
    held.answer = () => undefined;
    await run();
    harness.server.edit(id("note"), { title: "Mine" });
    harness.server.trash(id("note"));
    expect(await run()).toEqual(["trashed of v-note"]);
    held.notes = [
      { ...entry("note", "Theirs"), changed_at: "2027-01-01T00:00:00.000Z" },
    ];
    expect(await run()).toEqual([]);
  });

  const stays = async (): Promise<void> => {
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await run()).toEqual([]);
      expect(harness.server.row("note")).toMatchObject({
        state: "trashed",
        properties: { title: "Mine" },
      });
    }
    harness.server.restore(id("note"));
    expect(await run()).toEqual([]);
    expect(harness.server.row("note").properties["title"]).toBe("Theirs");
  };

  it("isn't sent with nothing else changed", async () => {
    await stays();
  });

  it("isn't sent once the log no longer reaches back", async () => {
    harness.server.tooOld = true;
    await stays();
  });

  it("isn't sent once a rewrite moved its kind", async () => {
    rewrite("note", other);
    await stays();
  });
});

it.each([
  [other, linkedType.id],
  [linkedType.id, other],
])(
  "sends a tag and a favorite changed just before a rewrite from %s to %s",
  async (from, to) => {
    held.tagKind = { tags: true, favorite: true };
    held.entries = [{ ...entry("one"), tags: ["a"], favorite: false }];
    map("entry", { enabled: true, target_type: from });
    await run();
    harness.server.setTags(id("one"), ["mine", "favorite"]);
    rewrite("entry", to);
    held.entries = [];
    await run();
    expect(harness.server.row("one").type).toBe(to);
    expect(
      held.changes.map(({ tags, favorite }) => ({ tags, favorite })),
    ).toEqual([{ tags: { added: ["mine"], removed: ["a"] }, favorite: true }]);
    expect(await run()).toEqual([]);
    expect(harness.problems()).toEqual({});
  },
);
