import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry } from "../src/define.js";
import { Refused, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  noteType,
  vendor,
  type Vendor,
} from "./harness.js";
import type { Row } from "./scripted-server.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const entry = (id: string, more: Partial<Entry> = {}): Entry => ({
  source_id: id,
  properties: { title: `Thing ${id}`, vendor_id: `v-${id}` },
  tags: ["a", "b"],
  favorite: false,
  ...more,
});

// Two things the vendor holds, each answered as it stands once it takes a
// change, so a tag it was sent is one it then holds.
function things(): Vendor {
  const held = vendor([entry("one"), entry("two")]);
  held.tagKind = { tags: true, favorite: true };
  held.vendorIdFor = (change) =>
    change.kind === "created" ? `made-${change.item.id}` : undefined;
  return held;
}

const id = (name: string): string => harness.server.row(name).id;
const tags = (name: string): string[] =>
  [...(harness.server.tags.get(id(name)) ?? [])].sort();

// What each change asks of the vendor.
const asked = (changes: readonly Change[]): string[] =>
  changes.map((change) =>
    [
      change.kind,
      ...[...change.changed].sort(),
      ...(change.tags?.added ?? []).map((tag) => `+${tag}`),
      ...(change.tags?.removed ?? []).map((tag) => `-${tag}`),
      ...(change.favorite === undefined
        ? []
        : [`favorite:${String(change.favorite)}`]),
    ].join(" "),
  );

const handMade = (title: string): Row =>
  harness.server.insert(undefined, { title }, linkedType.id, "person");

// How a kind not carried until now comes to be.
const begins: [string, (held: Vendor) => void, (held: Vendor) => void][] = [
  [
    "a setting turns sending on",
    (held) => (held.carries = [noteType.id]),
    (held) => (held.carries = undefined),
  ],
  [
    "a new version carries it",
    () => undefined,
    (held) => (held.carriesFrom = "second"),
  ],
];

// What a person does to a row, and what it asks of the vendor when the kind
// is carried.
const deeds: [string, (name: string) => void, string[]][] = [
  [
    "a field edit",
    (name) => harness.server.edit(id(name), { title: "Mine" }),
    ["updated title"],
  ],
  [
    "an added tag",
    (name) => {
      harness.server.setTags(id(name), ["a", "b", "mine"]);
    },
    ["updated +mine"],
  ],
  [
    "a removed tag",
    (name) => {
      harness.server.setTags(id(name), ["a"]);
    },
    ["updated -b"],
  ],
  [
    "a favorite",
    (name) => {
      harness.server.setTags(id(name), ["a", "b", "favorite"]);
    },
    ["updated favorite:true"],
  ],
  [
    "an archive",
    (name) => harness.server.transition(id(name), "archived"),
    ["archived"],
  ],
  ["a trash", (name) => harness.server.trash(id(name)), ["trashed"]],
  [
    "a trash of an edited and retagged row",
    (name) => {
      harness.server.edit(id(name), { title: "Mine" });
      harness.server.setTags(id(name), ["a", "mine"]);
      harness.server.trash(id(name));
    },
    ["trashed"],
  ],
  [
    "a purge",
    (name) => {
      harness.server.trash(id(name));
      harness.server.purge(name);
    },
    ["purged"],
  ],
];

const shown = (name: string) => {
  const row = harness.server.rows.find((one) => one.source_id === name);
  return (
    row && {
      title: row.properties["title"],
      state: row.state,
      tags: tags(name),
    }
  );
};

describe.each(begins)("when %s", (_how, before, begin) => {
  it.each(deeds)(
    "sends nothing of %s made before, and sends one made after",
    async (_name, act, sent) => {
      const held = things();
      before(held);
      expect(await harness.twoWay(held)).toBe(0);
      act("one");
      const left = shown("one");

      begin(held);
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(asked(held.changes)).toEqual([]);
      expect(shown("one")).toEqual(left);

      act("two");
      expect(await harness.twoWay(held)).toBe(0);
      expect(asked(held.changes)).toEqual(sent);
    },
  );

  it("sends no restore made before, and sends one made after", async () => {
    const held = things();
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id("one"));
    harness.server.trash(id("two"));
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual(["trashed", "trashed"]);
    held.changes = [];
    before(held);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.restore(id("one"));

    begin(held);
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual([]);
    expect(harness.server.row("one").state).toBe("active");

    harness.server.restore(id("two"));
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual(["restored"]);
  });

  it("sends no trash made before of a row a feed window had taken", async () => {
    const held = things();
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id("one"), null);
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.agreement(id("one"))).toMatchObject({ stateBy: "cascade" });
    before(held);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.restore(id("one"));
    harness.server.trash(id("one"));

    begin(held);
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual([]);
    expect(harness.server.row("one").state).toBe("trashed");

    held.entries = [entry("two")];
    harness.server.purge("one");
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual([]);
  });

  it("never sends the purge of a row trashed before", async () => {
    const held = things();
    before(held);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id("one"));
    begin(held);
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [entry("two")];
    harness.server.purge("one");
    harness.server.trash(id("two"));
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.purge("two");
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual(["trashed", "purged"]);
  });

  it("leaves a row in the bin before there, though the vendor changes it and the kind revives a delivered trash", async () => {
    const held = things();
    held.revive = "delivered";
    held.answer = ({ kind }) => (kind === "trashed" ? entry("two") : undefined);
    before(held);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id("one"));
    begin(held);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.trash(id("two"));
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = ["one", "two"].map((name) =>
      entry(name, {
        properties: { title: "Changed", vendor_id: `v-${name}` },
        changed_at: "2026-10-02T00:00:00.000Z",
      }),
    );
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.server.row("one").state).toBe("trashed");
    expect(harness.server.row("two").state).toBe("active");
  });

  it("creates a row made by hand before only once it changes, and one made after at once", async () => {
    const held = things();
    before(held);
    expect(await harness.twoWay(held)).toBe(0);
    const edited = handMade("Edited later");
    const tagged = handMade("Tagged later");
    const binned = handMade("Binned later");
    handMade("Left alone");

    begin(held);
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual([]);

    harness.server.edit(edited.id, { note: "now" });
    harness.server.setTags(tagged.id, ["mine"]);
    harness.server.trash(binned.id);
    const after = handMade("Made later");
    expect(await harness.twoWay(held)).toBe(0);
    expect(
      held.changes.map((change) => [change.kind, change.item.id]).sort(),
    ).toEqual(
      [edited.id, tagged.id, after.id].map((made) => ["created", made]).sort(),
    );
  });
});

const listing = (request: { path: string; query: URLSearchParams }): boolean =>
  request.path === "/items" && request.query.get("state") === "any";

it("sends an edit made between the read of the rows and the read of the log", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Before" });
  harness.server.setTags(id("two"), ["a"]);

  held.carries = undefined;
  let edits = 0;
  harness.server.afterRead = (request) => {
    if (!listing(request) || edits > 0) return;
    edits += 1;
    harness.server.edit(id("one"), { note: "During" });
    harness.server.setTags(id("two"), ["a", "during"]);
  };
  expect(await harness.twoWay(held)).toBe(0);
  expect(edits).toBe(1);
  expect(asked(held.changes).sort()).toEqual([
    "updated +during",
    "updated note",
  ]);
  expect(harness.server.row("one").properties["title"]).toBe("Before");
});

it("settles again after a run stopped with some rows settled", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Mine" });
  harness.server.trash(id("two"));

  held.carries = undefined;
  const settled = (): boolean =>
    harness.agreement(id("two"))?.["state"] === "trashed";
  harness.server.refuseWhere(
    "PUT /connectors/connector-1/state",
    settled,
    503,
    "unavailable",
  );
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(settled()).toBe(true);
  harness.server.stopRefusing();
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual([]);

  harness.server.edit(id("one"), { note: "After" });
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["updated note"]);
});

it("sends a change made after a first run that failed, or was cut off, once the rows had settled", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Before" });

  held.carries = undefined;
  let kept: unknown;
  held.preflight = () => {
    kept = harness.kept()["carried"];
    throw new Error("the vendor is down");
  };
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(kept).toMatchObject({ [linkedType.id]: { on: true } });
  harness.server.edit(id("one"), { note: "After" });
  held.preflight = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["updated note"]);
});

it("settles nothing for a kind with no key and no record of being carried", async () => {
  const held = things();
  expect(await harness.twoWay(held)).toBe(0);
  expect(Reflect.deleteProperty(harness.kept(), "carried")).toBe(true);
  harness.server.edit(id("one"), { title: "Mine" });
  harness.server.trash(id("two"));
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes).sort()).toEqual(["trashed", "updated title"]);
});

it("leaves another kind's waiting changes alone while one kind settles", async () => {
  const held = things();
  harness.server.types.set(noteType.id, { ...noteType });
  harness.server.grants.type_permissions = {
    [linkedType.id]: "write",
    [noteType.id]: "write",
  };
  held.notes = [entry("note", { tags: undefined, favorite: undefined })];
  expect(await harness.twoWay(held)).toBe(0);
  held.unreachable = new Set([id("note")]);
  harness.server.edit(id("note"), { title: "Waiting" });
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["updated title"]);
  held.changes = [];
  held.unreachable = undefined;
  harness.server.edit(id("note"), { note: "New" });
  harness.server.edit(id("one"), { title: "Before" });
  held.carriesFrom = "second";
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["updated note title"]);
});

it("reads the rows of a kind once as it begins, and never again", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  const reads = (): number => harness.server.requests.filter(listing).length;
  const before = reads();
  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(reads() - before).toBe(1);
  expect(await harness.twoWay(held)).toBe(0);
  expect(reads() - before).toBe(1);
});

it("says how many rows hold a change that stays in Marfa, in one condition", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Mine" });
  harness.server.trash(id("two"));
  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  const said = harness.lines.filter((line) =>
    line.includes("from before its changes were sent"),
  );
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("2 rows");
});

it("takes the vendor's later change to what a person changed before", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Mine" });
  harness.server.setTags(id("one"), ["a"]);
  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(shown("one")).toMatchObject({ title: "Mine", tags: ["a"] });

  held.entries = [
    entry("one", {
      properties: { title: "Vendor's", vendor_id: "v-one" },
      tags: ["a", "b", "c"],
    }),
    entry("two"),
  ];
  expect(await harness.twoWay(held)).toBe(0);
  expect(shown("one")).toMatchObject({ title: "Vendor's", tags: ["a", "c"] });
  expect(asked(held.changes)).toEqual([]);
});

it("recovers by itself, with a preflight, when the log no longer holds the cursor", async () => {
  const held = things();
  const inventories: string[][] = [];
  held.preflight = ({ purges }) => {
    inventories.push(purges.map((change) => change.item.id));
  };
  expect(await harness.twoWay(held)).toBe(0);
  const [one, two] = [id("one"), id("two")];
  harness.server.edit(one, { title: "Mine" });
  harness.server.trash(two);
  harness.server.purgeById(two);
  harness.server.tooOld = true;
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.tooOld = false;
  expect(asked(held.changes)).toEqual(["updated title"]);
  expect(inventories).toEqual([[], []]);
  expect(harness.problems()["resync"] ?? "").toContain("purged");
});

it("sends nothing from before when a later run reads every row again", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Mine" });
  harness.server.setTags(id("one"), ["a"]);
  harness.server.trash(id("two"));
  handMade("By hand");
  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);

  harness.server.edit(id("one"), { note: "After" });
  harness.server.tooOld = true;
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.tooOld = false;
  expect(asked(held.changes)).toEqual(["updated note"]);
});

describe("connections", () => {
  const blocks = "test.blocks";
  const blocking = (name: string, ...others: string[]): Entry => ({
    ...entry(name),
    connections: {
      [blocks]: others.map((other) => ({
        type: linkedType.id,
        id: `v-${other}`,
      })),
    },
  });
  const rest = ["two", "three", "four", "five"].map((name) => blocking(name));
  const blocked = (): string[] =>
    harness.server
      .targetsOf(id("one"), blocks)
      .map((target) => harness.server.byId(target).source_id ?? target)
      .sort();

  async function connected(entries: Entry[]): Promise<Vendor> {
    harness.server.grants = {
      type_permissions: { [linkedType.id]: "write" },
      edge_permissions: { [blocks]: "write" },
    };
    const held = vendor(entries);
    held.connections = [
      {
        id: blocks,
        cardinality: "many-to-many",
        from_type_constraints: [linkedType.id],
        to_type_constraints: [linkedType.id],
      },
    ];
    expect(await harness.twoWay(held)).toBe(0);
    return held;
  }

  // The vendor holds "two"; the person took it away and drew "three" before.
  async function begun(): Promise<Vendor> {
    const held = await connected([blocking("one", "two"), ...rest]);
    harness.server.removeEdge(harness.server.edges[0]?.id ?? "");
    harness.server.drawEdge(id("one"), id("three"), blocks);
    held.carriesFrom = "second";
    expect(await harness.twoWay(held)).toBe(0);
    expect(held.changes).toEqual([]);
    expect(blocked()).toEqual(["three"]);
    return held;
  }

  it("sends none changed before, and one changed after", async () => {
    const held = await begun();
    harness.server.tooOld = true;
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.tooOld = false;
    expect(held.changes).toEqual([]);
    expect(blocked()).toEqual(["three"]);

    harness.server.drawEdge(id("one"), id("four"), blocks);
    expect(await harness.twoWay(held)).toBe(0);
    const [change] = held.changes;
    expect(held.changes).toHaveLength(1);
    expect(change?.connections?.[blocks]).toMatchObject({
      added: [{ id: id("four") }],
      removed: [],
    });
    expect(blocked()).toEqual(["four", "three"]);

    held.entries = [blocking("one"), ...rest];
    expect(await harness.twoWay(held)).toBe(0);
    expect(blocked()).toEqual(["three"]);
    expect(held.changes).toHaveLength(1);
  });

  it("keeps the person's own through each change the vendor makes", async () => {
    const held = await begun();
    for (const [vendors, left] of [
      [
        ["two", "four"],
        ["four", "three"],
      ],
      [
        ["four", "five"],
        ["five", "four", "three"],
      ],
      [["five"], ["five", "three"]],
    ] as const) {
      held.entries = [blocking("one", ...vendors), ...rest];
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(blocked()).toEqual(left);
    }
    expect(held.changes).toEqual([]);
  });

  it.each([
    ["the vendor names", (names: string[]) => names],
    ["a person drew", () => []],
  ] as const)(
    "has room for the many connections %s",
    async (_whose, vendors) => {
      const names = Array.from(
        { length: 300 },
        (_, at) => `n${String(at).padStart(3, "0")}`,
      );
      const many = names.map((name) => blocking(name));
      const held = await connected([
        blocking("one", ...vendors(names)),
        ...many,
      ]);
      const drawn = new Set(blocked());
      for (const name of names)
        if (!drawn.has(name))
          harness.server.drawEdge(id("one"), id(name), blocks);
      const undraw = (name: string): void => {
        const edge = harness.server.edges.find((one) => one.to_id === id(name));
        harness.server.removeEdge(edge?.id ?? "");
      };
      undraw("n000");
      held.carriesFrom = "second";
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes).toEqual([]);
      expect(blocked()).toEqual(names.slice(1));

      undraw("n001");
      expect(await harness.twoWay(held)).toBe(0);
      expect(held.changes.map((change) => change.connections)).toMatchObject([
        { [blocks]: { added: [], removed: [{ id: id("n001") }] } },
      ]);
      expect(blocked()).toEqual(names.slice(2));
    },
  );

  it("takes a change the vendor says once while one in Marfa waits", async () => {
    const held = await begun();
    held.unreachable = new Set([id("one")]);
    harness.server.drawEdge(id("one"), id("four"), blocks);
    held.entries = [blocking("one", "two", "five"), ...rest];
    expect(await harness.twoWay(held)).toBe(0);
    held.entries = [];
    expect(await harness.twoWay(held)).toBe(0);
    held.unreachable = undefined;
    held.changes = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(blocked()).toEqual(["five", "four", "three"]);
    expect(held.changes.map((change) => change.connections)).toMatchObject([
      { [blocks]: { added: [{ id: id("four") }], removed: [] } },
    ]);
  });
});

const kept = (): Record<string, unknown> =>
  harness.kept()["carried"] as Record<string, unknown>;

it("leaves a kind as it was through a run its type cannot be read", async () => {
  harness.server.types.set(linkedType.id, { ...linkedType });
  harness.server.installType({
    id: "common.ticket",
    label: "Ticket",
    fields: { title: { type: "string" }, note: { type: "string" } },
  });
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: "common.ticket",
    tier: "feed",
  };
  const held = things();
  held.tagKind = {};
  expect(await harness.twoWay(held)).toBe(0);
  const [one, two] = [id("one"), id("two")];
  held.unreachable = new Set([one, two]);
  harness.server.purge("one");
  held.entries = [entry("two")];
  harness.server.edit(two, { title: "Mine" });
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes).sort()).toEqual(["purged", "updated title"]);
  held.changes = [];
  held.unreachable = undefined;

  const was = structuredClone(kept());
  const type = harness.server.types.get("common.ticket") ?? {};
  harness.server.types.delete("common.ticket");
  expect(await harness.twoWay(held)).toBe(0);
  expect(kept()).toEqual(was);
  expect(harness.kept()["purges"]).toHaveLength(1);
  harness.server.types.set("common.ticket", type);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes).sort()).toEqual(["purged", "updated title"]);
});

it("still sends a purge the last version queued once a new one begins a kind", async () => {
  const held = things();
  expect(await harness.twoWay(held)).toBe(0);
  held.unreachable = new Set([id("one")]);
  harness.server.trash(id("one"));
  harness.server.purge("one");
  held.entries = [entry("two")];
  expect(await harness.twoWay(held)).toBe(0);
  held.changes = [];
  held.unreachable = undefined;
  held.carriesFrom = "second";
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["purged"]);
});

describe("a row with a write under way", () => {
  // The vendor was asked for `first` and did not answer; then the kind was
  // read only while the person did `act`.
  async function underWay(
    first: (name: string) => void,
    act: (name: string) => void,
  ): Promise<Vendor> {
    const held = things();
    held.journaled = true;
    expect(await harness.twoWay(held)).toBe(0);
    held.unreachable = new Set([id("one")]);
    first("one");
    expect(await harness.twoWay(held)).toBe(0);
    expect(harness.kept()["outbound"]).toHaveLength(1);
    held.changes = [];
    held.unreachable = undefined;
    held.carries = [];
    expect(await harness.twoWay(held)).toBe(0);
    act("one");
    expect(await harness.twoWay(held)).toBe(0);
    held.carries = undefined;
    return held;
  }
  const sent = (name: string) =>
    harness.server.edit(id(name), { title: "Sent" });

  it.each(deeds.filter(([name]) => name !== "a purge"))(
    "finishes it, and sends nothing of %s made before",
    async (_name, act) => {
      const held = await underWay(sent, act);
      expect(await harness.twoWay(held)).toBe(0);
      expect(await harness.twoWay(held)).toBe(0);
      expect(asked(held.changes)).toEqual(["updated title"]);
      expect(held.changes[0]?.item.properties["title"]).toBe("Sent");
      expect(harness.kept()["outbound"]).toBeUndefined();

      const row = harness.server.row("one");
      if (row.state === "trashed") return;
      harness.server.edit(row.id, { note: "After" });
      expect(await harness.twoWay(held)).toBe(0);
      expect(asked(held.changes)).toEqual(["updated title", "updated note"]);
    },
  );

  it("still sends what came after while it stays unanswered", async () => {
    const held = await underWay(sent, (name) =>
      harness.server.edit(id(name), { note: "Before" }),
    );
    held.unreachable = new Set([id("one")]);
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.setTags(id("one"), ["a", "b", "after"]);
    held.unreachable = undefined;
    held.changes = [];
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual(["updated title", "updated +after"]);
  });

  it("settles one the vendor refused", async () => {
    const held = things();
    held.journaled = true;
    expect(await harness.twoWay(held)).toBe(0);
    held.refused = new Map([[id("one"), "not today"]]);
    harness.server.edit(id("one"), { title: "Refused" });
    expect(await harness.twoWay(held)).toBe(0);
    held.changes = [];
    held.refused = undefined;
    held.carries = [];
    expect(await harness.twoWay(held)).toBe(0);
    harness.server.edit(id("one"), { note: "Before" });
    held.carries = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual([]);
    expect(harness.kept()["outbound"]).toBeUndefined();
  });

  const createUnderWay = async (act: (made: string) => void) => {
    const held = things();
    held.journaled = true;
    expect(await harness.twoWay(held)).toBe(0);
    const made = handMade("By hand").id;
    held.unreachable = new Set([made]);
    expect(await harness.twoWay(held)).toBe(0);
    expect(asked(held.changes)).toEqual(["created title favorite:false"]);
    held.changes = [];
    held.unreachable = undefined;
    held.carries = [];
    expect(await harness.twoWay(held)).toBe(0);
    act(made);
    held.carries = undefined;
    expect(await harness.twoWay(held)).toBe(0);
    expect(await harness.twoWay(held)).toBe(0);
    return { held, made };
  };

  it("finishes a create, and sends nothing of an edit before", async () => {
    const { held } = await createUnderWay((made) =>
      harness.server.edit(made, { note: "Before" }),
    );
    expect(held.changes.map((change) => change.kind)).toEqual(["created"]);
    expect(harness.kept()["outbound"]).toBeUndefined();
  });

  it("sends the trash in place of a create whose row went to the bin before", async () => {
    const { held, made } = await createUnderWay((id) =>
      harness.server.trash(id),
    );
    expect(held.changes).toHaveLength(1);
    expect(held.changes[0]).toMatchObject({
      kind: "trashed",
      item: { id: made },
      attempted: expect.any(String) as unknown,
    });
    expect(harness.kept()["outbound"]).toBeUndefined();

    held.entries.push(entry("three"));
    expect(await harness.twoWay(held)).toBe(0);
    expect(shown("three")).toBeDefined();
    expect(held.changes).toHaveLength(1);
  });

  describe("names every field of a row the vendor never took", () => {
    // Created by hand, tried once with the vendor's answer, then settled.
    async function tried(
      answer: (held: Vendor, made: string) => void,
      act: (made: string) => void = () => undefined,
    ): Promise<{ held: Vendor; made: string }> {
      const held = things();
      held.journaled = true;
      expect(await harness.twoWay(held)).toBe(0);
      const made = handMade("By hand").id;
      answer(held, made);
      expect(await harness.twoWay(held)).toBe(0);
      held.carries = [];
      expect(await harness.twoWay(held)).toBe(0);
      act(made);
      held.carries = undefined;
      held.changes = [];
      return { held, made };
    }
    const refusing = (held: Vendor, made: string): void => {
      held.refused = new Map([[made, "not today"]]);
    };
    const unanswering = (held: Vendor, made: string): void => {
      held.unreachable = new Set([made]);
    };

    it.each([
      ["refused", refusing],
      ["not answered", unanswering],
    ] as const)(
      "when its create was %s and its row comes back from the bin",
      async (_how, answer) => {
        const { held, made } = await tried(answer, (id) =>
          harness.server.trash(id),
        );
        held.refused = undefined;
        held.unreachable = undefined;
        expect(await harness.twoWay(held)).toBe(0);
        held.changes = [];
        harness.server.restore(made);
        expect(await harness.twoWay(held)).toBe(0);
        expect(asked(held.changes)).toEqual(["created title favorite:false"]);
      },
    );

    it.each([
      ["refused", refusing, "created note title favorite:false"],
      [
        "declined",
        (held: Vendor, made: string) => {
          held.declined = new Set([made]);
        },
        "created note title favorite:false",
      ],
      [
        "linked and then refused",
        (held: Vendor, made: string) => {
          held.failAfterLink = { id: made, error: new Refused("not today") };
        },
        "updated note title",
      ],
    ] as const)(
      "when its create is %s once its kind has begun",
      async (_how, answer, sent) => {
        const { held, made } = await tried(unanswering);
        expect(await harness.twoWay(held)).toBe(0);
        held.unreachable = undefined;
        answer(held, made);
        expect(await harness.twoWay(held)).toBe(0);
        held.refused = undefined;
        held.declined = undefined;
        held.changes = [];
        harness.server.edit(made, { note: "After" });
        expect(await harness.twoWay(held)).toBe(0);
        expect(asked(held.changes)).toEqual([sent]);
      },
    );
  });
});

it("creates a hand-made row changed while the rows were being listed", async () => {
  const held = things();
  held.carries = [];
  const hand = handMade("By hand");
  held.entries = Array.from({ length: 510 }, (_, at) =>
    entry(`n${String(at)}`),
  );
  expect(await harness.twoWay(held)).toBe(0);
  held.carries = undefined;
  let pages = 0;
  harness.server.afterRead = (request) => {
    if (!listing(request)) return;
    pages += 1;
    if (pages > 1) return;
    harness.server.edit(hand.id, { title: "Finished by hand" });
    harness.server.edit(id("n509"), { note: "Later" });
  };
  expect(await harness.twoWay(held)).toBe(0);
  expect(pages).toBe(2);
  expect(
    held.changes
      .filter((change) => change.kind === "created")
      .map((change) => change.item.id),
  ).toEqual([hand.id]);
});

it("sends an edit, a purge and a new row made after a run stopped with its rows settled", async () => {
  const held = things();
  held.entries.push(entry("three"));
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("one"), { title: "Before" });
  harness.server.trash(id("three"));

  held.carries = undefined;
  harness.server.refuseWhere(
    "PUT /connectors/connector-1/state",
    () => harness.agreement(id("three"))?.["state"] === "trashed",
    503,
    "unavailable",
  );
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(harness.agreement(id("three"))?.["state"]).toBe("trashed");
  harness.server.stopRefusing();
  harness.server.edit(id("one"), { note: "After" });
  harness.server.trash(id("two"));
  harness.server.purge("two");
  harness.server.purge("three");
  handMade("After");
  held.entries = [entry("one")];
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes).sort()).toEqual([
    "created title favorite:false",
    "purged",
    "updated note",
  ]);
});

it("sends what is done while the vendor has asked the connector to wait", async () => {
  const held = things();
  expect(await harness.twoWay(held)).toBe(0);
  const wait = 60 * 60 * 1000;
  held.pushFail = {
    id: id("two"),
    error: new Unreachable("busy", {
      retryAt: new Date(harness.clock.now().getTime() + wait).toISOString(),
    }),
  };
  harness.server.edit(id("two"), { title: "Asked for too soon" });
  await harness.twoWay(held);
  expect(harness.kept()["outboundRetryAt"]).toBeDefined();
  held.pushFail = undefined;
  held.changes = [];
  harness.server.setTags(id("two"), ["a"]);

  held.carriesFrom = "second";
  expect(await harness.twoWay(held)).not.toBe(0);
  expect(harness.problems()).toHaveProperty([`from-before:${linkedType.id}`]);
  harness.server.edit(id("one"), { title: "Mine" });
  harness.server.trash(id("two"));
  harness.clock.advance(wait + 1000);
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes).sort()).toEqual(["trashed", "updated title"]);
});

it("records that a kind is off though the run then fails", async () => {
  const held = things();
  expect(await harness.twoWay(held)).toBe(0);
  held.carries = [];
  harness.server.refuseWhere("GET /events", () => true, 503, "unavailable");
  expect(await harness.twoWay(held)).not.toBe(0);
  harness.server.stopRefusing();
  harness.server.edit(id("one"), { title: "While off" });
  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual([]);
});

it("sends no tag from before where the agreement has no room to say which", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  const many = Array.from({ length: 20 }, (_, at) => `mine-${String(at)}`);
  harness.server.setTags(id("one"), ["a", "b", ...many]);
  const agreement = harness.agreement(id("one")) ?? {};
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const full = {
    ...agreement,
    file: { key: "", ref: "r", mime: "text/plain" },
  };
  Reflect.deleteProperty(full, "tags");
  full.file.key = "k".repeat(16 * 1024 - 250 - bytes(full));
  harness.server.agreements.set(id("one"), {
    record: full,
    waiting: false,
    updated_at: "",
  });

  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(harness.problems()[`tags-unkept:${id("one")}`]).toContain("not sent");
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual([]);
  expect(tags("one")).toHaveLength(many.length + 2);
});

it("settles a row whose agreement has no room for when it was settled", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.setTags(id("one"), ["a", "b", "mine"]);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const full = {
    ...harness.agreement(id("one")),
    file: { key: "", ref: "r", mime: "text/plain" },
  };
  full.file.key = "k".repeat(16 * 1024 - 60 - bytes(full));
  harness.server.agreements.set(id("one"), {
    record: full,
    waiting: false,
    updated_at: "",
  });

  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual([]);
});

it("sends no tag or favorite from before of a row with nothing agreed", async () => {
  const held = things();
  held.carries = [];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.setTags(id("one"), ["a", "b", "mine", "favorite"]);
  harness.server.agreements.delete(id("one"));
  held.carries = undefined;
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual([]);
  expect(tags("one")).toEqual(["a", "b", "favorite", "mine"]);

  harness.server.setTags(id("one"), ["a", "b", "mine", "favorite", "after"]);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["updated +after"]);
});

it("sends another kind's purge made just before a kind was turned on", async () => {
  const held = things();
  harness.server.types.set(noteType.id, { ...noteType });
  harness.server.grants.type_permissions = {
    [linkedType.id]: "write",
    [noteType.id]: "write",
  };
  held.notes = [entry("note", { tags: undefined, favorite: undefined })];
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["note"] = { enabled: false };
  expect(await harness.twoWay(held)).toBe(0);
  harness.server.edit(id("note"), { title: "While off" });
  harness.server.trash(id("one"));
  harness.server.purge("one");
  held.entries = [entry("two")];
  harness.server.mapping.version += 1;
  harness.server.mapping.kinds["note"] = { enabled: true };
  expect(await harness.twoWay(held)).toBe(0);
  expect(await harness.twoWay(held)).toBe(0);
  expect(asked(held.changes)).toEqual(["purged"]);
  expect(harness.server.row("note").properties["title"]).toBe("While off");
});
