import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { mark } from "../src/agreement.js";
import type { StatusField } from "../src/mapping.js";
import { outboundToken, type OutboundRecord } from "../src/outbound.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

const own = linkedType.id;
const target = "my.thing";
const words: StatusField["words"] = [
  { value: "open", group: "not_started" },
  { value: "doing", group: "in_progress" },
  { value: "done", group: "completed" },
];
const typed = (id: string): TypeDefinition => {
  const type: TypeDefinition = {
    ...linkedType,
    id,
    fields: {
      ...linkedType.fields,
      progress: { type: "string" },
      status: {
        type: "status",
        status_values: [
          ...words,
          ...(id === own
            ? []
            : [{ value: "later", group: "completed" } as const]),
        ],
      },
    },
  };
  if (id !== own) delete type.link_field;
  return type;
};

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.server.types.set(own, typed(own));
  harness.server.types.set(target, typed(target));
});
afterEach(async () => {
  await harness.close();
});

const places = ["own", "mapped", "text"] as const;
type Place = (typeof places)[number];

interface Service extends Vendor {
  readonly things: ReadonlyMap<string, Record<string, unknown>>;
  put(id: string, properties: Record<string, unknown>): void;
  // Fails the next change before the service takes it, or after.
  loses: "before" | "after" | undefined;
}

// A service that starts an item with no status as `open`, as most do.
function service(answers: boolean, journaled: boolean): Service {
  const things = new Map<string, Record<string, unknown>>();
  // Made for a create that got no answer, so no read hands them over.
  const unsure = new Set<string>();
  const changed = new Map<string, string>();
  const entryOf = (id: string): Entry => ({
    source_id: `a:${id}`,
    properties: { ...things.get(id), vendor_id: id },
    changed_at: changed.get(id) ?? "2026-09-25T00:00:00.000Z",
  });
  const put = (id: string, properties: Record<string, unknown>): void => {
    things.set(id, properties);
    harness.server.advance(1000);
    changed.set(id, new Date(harness.server.time).toISOString());
  };
  const held: Service = {
    ...vendor(),
    things,
    put,
    loses: undefined,
    journaled,
    direction: "both",
    kindType: typed(own),
    kindFields: [...testFields, "status"],
    vendorIdFor: (change) => {
      if (change.kind !== "created") return undefined;
      const id = `made-${change.item.id}`;
      const lost = held.loses;
      held.loses = undefined;
      // With no journal, one that it finds is brought up to date.
      if (lost !== "before" && !(journaled && things.has(id)))
        put(id, {
          title: change.item.properties["title"],
          status: change.item.properties["status"] ?? "open",
        });
      if (lost !== undefined) {
        unsure.add(id);
        throw new Unreachable("no answer");
      }
      unsure.delete(id);
      return id;
    },
    answer: (change) => {
      const id =
        change.kind === "created"
          ? `made-${change.item.id}`
          : String(change.item.properties["vendor_id"]);
      if (change.kind === "updated")
        put(id, {
          ...things.get(id),
          ...Object.fromEntries(
            [...change.changed].map((field) => [
              field,
              change.item.properties[field],
            ]),
          ),
        });
      return answers ? entryOf(id) : undefined;
    },
  };
  held.twoWayRead = async (context) => {
    await context.upsert(
      own,
      [...things.keys()].filter((id) => !unsure.has(id)).map(entryOf),
    );
  };
  return held;
}

function carry(place: Place): void {
  if (place === "own") return;
  harness.server.mapping.version = 1;
  harness.server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    owner_items: true,
    fields: {
      title: { from: "title" },
      [place === "text" ? "progress" : "status"]: { from: "status" },
    },
  };
}

const field = (place: Place): string =>
  place === "text" ? "progress" : "status";

function person(place: Place, status?: string): string {
  return harness.server.insert(
    undefined,
    { title: "One", ...(status !== undefined && { [field(place)]: status }) },
    place === "own" ? own : target,
    "person",
  ).id;
}

const set = (place: Place, id: string, status: string): void => {
  harness.server.advance(1000);
  harness.server.edit(id, { [field(place)]: status });
};

async function runs(held: Vendor, count = 1): Promise<void> {
  for (let run = 0; run < count; run += 1) {
    harness.clock.advance(60_000);
    expect(await harness.twoWay(held), harness.lines.join("\n")).toBe(0);
  }
}

function both(held: Service, place: Place, id: string): unknown[] {
  return [
    held.things.get(`made-${id}`)?.["status"],
    harness.server.byId(id).properties[field(place)],
  ];
}

const ways = places.flatMap((place) =>
  [true, false].flatMap((answers) =>
    [true, false].flatMap((journaled) =>
      [undefined, "open"].map((first) => ({
        place,
        answers,
        journaled,
        first,
      })),
    ),
  ),
);

describe.each(ways)(
  "a status set while its item is made, $place, answers $answers, journaled $journaled, first $first",
  ({ place, answers, journaled, first }) => {
    let held: Service;
    let id: string;
    const agree = async (status = "done"): Promise<void> => {
      for (let run = 0; run < 2; run += 1) {
        await runs(held);
        expect(harness.problems()).toEqual({});
      }
      expect(both(held, place, id)).toEqual([status, status]);
      const sent = held.changes.length;
      await runs(held);
      expect(held.changes).toHaveLength(sent);
    };
    const unread = async (): Promise<void> => {
      const { twoWayRead } = held;
      held.twoWayRead = () => Promise.resolve();
      await runs(held);
      if (twoWayRead) held.twoWayRead = twoWayRead;
    };
    beforeEach(async () => {
      carry(place);
      held = service(answers, journaled);
      await runs(held);
      id = person(place, first);
    });

    it.each(["before", "after"] as const)(
      "reaches the service where the create was lost %s it",
      async (loses) => {
        held.loses = loses;
        await runs(held);
        set(place, id, "done");
        await agree();
      },
    );

    it("reaches it while the create is under way", async () => {
      held.duringChange = (change: Change) => {
        if (change.kind === "created") set(place, id, "done");
      };
      await agree();
    });

    it("reaches it after the create and before a read", async () => {
      await unread();
      set(place, id, "done");
      await agree();
    });

    it("reaches it where the run was killed before it saved the create", async () => {
      expect(await harness.cutOff(held, () => held.things.size > 0)).not.toBe(
        0,
      );
      expect(held.things.size).toBe(1);
      set(place, id, "done");
      await agree();
    });

    it("reaches it as it was last set", async () => {
      held.loses = "after";
      await runs(held);
      set(place, id, "doing");
      held.duringChange = (change: Change) => {
        if (change.kind === "created") set(place, id, "done");
      };
      await agree();
    });

    it("reaches Marfa where the service set it before a read", async () => {
      await unread();
      held.put(`made-${id}`, { title: "One", status: "done" });
      await agree();
    });

    it("stays as the service has it where nobody set it", async () => {
      await agree("open");
      expect(held.changes).toHaveLength(1);
    });
  },
);

describe("a word of the item's own type, with no exact pair", () => {
  it.each([true, false])(
    "stays through the create, and the word set after it is sent (answers %s)",
    async (answers) => {
      carry("mapped");
      const held = service(answers, true);
      await runs(held);
      const [kept, moved] = [
        person("mapped", "later"),
        person("mapped", "later"),
      ];
      held.duringChange = ({ kind, item }: Change) => {
        if (kind === "created" && item.id === moved)
          set("mapped", moved, "doing");
      };
      for (let run = 0; run < 3; run += 1) {
        await runs(held);
        expect(harness.problems()).toEqual({});
      }
      expect(both(held, "mapped", kept)).toEqual(["done", "later"]);
      expect(both(held, "mapped", moved)).toEqual(["doing", "doing"]);
      expect(harness.problems()).toEqual({});
    },
  );
});

// As a kit that kept no pair saved it, or one that stopped after its create.
describe.each(["mapped", "text"] as const)(
  "an agreement with no pair of status words, %s",
  (place) => {
    let held: Service;
    let id: string;
    const unpaired = (
      change: (record: Record<string, unknown>) => void = () => undefined,
    ): void => {
      const saved = harness.server.agreements.get(id);
      if (saved === undefined) throw new Error("nothing agreed");
      Reflect.deleteProperty(saved.record, "paired");
      change(saved.record);
    };
    beforeEach(async () => {
      carry(place);
      held = service(true, true);
      await runs(held);
      id = person(place, "open");
      await runs(held, 2);
    });

    it("sends the first change made in Marfa", async () => {
      unpaired();
      set(place, id, "doing");
      await runs(held);
      expect(both(held, place, id)).toEqual(["doing", "doing"]);
      expect(harness.problems()).toEqual({});
    });

    it("takes the first change made at the service", async () => {
      unpaired();
      held.put(`made-${id}`, { title: "One", status: "doing" });
      await runs(held);
      expect(both(held, place, id)).toEqual(["doing", "doing"]);
      expect(harness.problems()).toEqual({});
    });

    it("sends a change to a word that waited to be sent", async () => {
      unpaired((record) => {
        for (const side of ["marfa", "vendor"])
          Reflect.deleteProperty(record[side] as object, "status");
        Object.assign(record, {
          waiting: { status: harness.server.byId(id).updated_at },
          edited: { status: mark("open") },
        });
      });
      set(place, id, "doing");
      await runs(held);
      expect(harness.problems()).toEqual({});
      await runs(held);
      expect(both(held, place, id)).toEqual(["doing", "doing"]);
    });

    it("leaves a word that neither side is known to have agreed", async () => {
      unpaired((record) => {
        for (const side of ["marfa", "vendor"])
          Object.assign(record[side] as object, { status: mark("closed") });
      });
      set(place, id, "doing");
      held.changes.length = 0;
      await runs(held, 2);
      expect(both(held, place, id)).toEqual(["open", "doing"]);
      expect(held.changes).toEqual([]);
    });
  },
);

describe.each(["own", "mapped", "text"] as const)(
  "a journaled create whose status a run changed after it was sent, %s",
  (place) => {
    it.each([true, false])(
      "is settled by what the service says it made (answers %s)",
      async (answers) => {
        carry(place);
        const held = service(answers, true);
        await runs(held);
        const id = person(place, "open");
        held.loses = "after";
        await runs(held);
        set(place, id, "done");
        const [kept] = harness.kept()["outbound"] as OutboundRecord[];
        if (kept === undefined) throw new Error("nothing journaled");
        const { properties } = kept.change.item;
        for (const key of ["status", "@status"])
          if (key in properties) properties[key] = "done";
        const content = { ...kept };
        for (const key of ["token", "acknowledged"] as const)
          Reflect.deleteProperty(content, key);
        kept.token = outboundToken(content);
        const saved = harness.agreement(id);
        Object.assign(saved ?? {}, {
          sent: { status: [mark("open"), mark("done")] },
        });
        await runs(held, 3);
        expect(both(held, place, id)).toEqual(["done", "done"]);
        expect(harness.problems()).toEqual({});
      },
    );
  },
);
