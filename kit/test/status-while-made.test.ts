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
const typed = (id: string, states = words): TypeDefinition => {
  const type: TypeDefinition = {
    ...linkedType,
    id,
    fields: {
      ...linkedType.fields,
      progress: { type: "string" },
      status: {
        type: "status",
        status_values: [
          ...states,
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
  // One clock, so what is later at the service is later in Marfa too.
  harness.clock.now = () => new Date(harness.server.time);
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
  drop(id: string): void;
  seen(id: string): Entry | undefined;
  // What it gives an item that is made without them.
  starts: Readonly<Record<string, string>>;
  // How far its clock runs ahead of Marfa's, in milliseconds.
  ahead: number;
  isTimed: boolean;
  // Takes from a create only what it names as changed.
  isStrict: boolean;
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
    ...(held.isTimed && { changed_at: changed.get(id) }),
  });
  const put = (id: string, properties: Record<string, unknown>): void => {
    things.set(id, properties);
    harness.server.advance(1000);
    changed.set(id, new Date(harness.server.time + held.ahead).toISOString());
  };
  const held: Service = {
    ...vendor(),
    things,
    put,
    drop: (id) => {
      things.delete(id);
    },
    seen: (id) => (things.has(id) ? entryOf(id) : undefined),
    starts: { status: "open" },
    ahead: 0,
    isTimed: true,
    isStrict: false,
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
          ...held.starts,
          ...Object.fromEntries(
            ["title", "note", "status"].flatMap((name) => {
              const value = change.item.properties[name];
              return value == null ||
                (held.isStrict && !change.changed.has(name))
                ? []
                : [[name, value]];
            }),
          ),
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
    harness.server.advance(60_000);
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

it.each(
  (["own", "mapped"] as const).flatMap((place) => [
    { place, status: "open", said: [] },
    { place, status: "done", said: ["conflict-doubted"] },
  ]),
)(
  "names a doubt on a status only where the two differ, with $status set as the create loses its answer, $place",
  async ({ place, status, said }) => {
    // The service starts an item at a word outside `not_started`, as GitHub does a pull request.
    const begun: typeof words = words.map(({ value, group }) => ({
      value,
      group: value === "open" ? "in_progress" : group,
    }));
    harness.server.types.set(own, typed(own, begun));
    harness.server.types.set(target, typed(target, begun));
    carry(place);
    const held = service(false, true);
    held.kindType = typed(own, begun);
    await runs(held);
    const id = person(place);
    held.loses = "after";
    held.duringChange = ({ kind }) => {
      if (kind === "created") set(place, id, status);
    };
    await runs(held);
    held.duringChange = undefined;
    const raised = new Set<string>();
    for (let run = 0; run < 3; run += 1) {
      await runs(held);
      for (const key of Object.keys(harness.problems())) raised.add(key);
    }
    expect([...raised]).toEqual(said.map((key) => `${key}:${id}`));
    expect(both(held, place, id)).toEqual([status, status]);
  },
);

describe.each(ways)(
  "an item that a trash deletes for good before a read, $place, answers $answers, journaled $journaled, first $first",
  ({ place, answers, journaled, first }) => {
    let held: Service;
    let id: string;
    beforeEach(async () => {
      carry(place);
      held = service(answers, journaled);
      held.starts = { status: "open", note: "Started" };
      held.gone = new Map();
      const { answer } = held;
      const linkOf = ({ item }: Change) => `made-${item.id}`;
      // As it reads the item before it deletes it.
      held.last = (change) => held.seen(linkOf(change));
      held.answer = (change) => {
        if (change.kind !== "trashed") return answer?.(change);
        held.drop(linkOf(change));
        held.gone?.set(change.item.id, linkOf(change));
        return undefined;
      };
      held.remaking = ({ item }) => {
        held.put(`made-${item.id}`, {
          ...held.starts,
          ...Object.fromEntries(
            ["title", "note", "status"].flatMap((name) => {
              const value = item.properties[name];
              return value == null ? [] : [[name, value]];
            }),
          ),
        });
      };
      await runs(held);
      id = person(place, first);
    });

    // The mapping leaves the note out.
    const isWhole = place === "own";
    const edits = (): void => {
      harness.server.advance(1000);
      harness.server.edit(id, {
        [field(place)]: "done",
        ...(isWhole && { note: "Mine" }),
      });
    };
    const unread = async (): Promise<void> => {
      const { twoWayRead } = held;
      held.twoWayRead = () => Promise.resolve();
      await runs(held);
      held.duringChange = undefined;
      if (twoWayRead) held.twoWayRead = twoWayRead;
    };
    const binned = async (): Promise<void> => {
      harness.server.advance(1000);
      harness.server.trash(id);
      await runs(held, 2);
      expect(held.things.size).toBe(0);
    };
    const restored = async (
      status: string,
      note: string,
      said: string[] = [],
    ): Promise<void> => {
      harness.server.advance(1000);
      harness.server.restore(id);
      await runs(held);
      expect(Object.keys(harness.problems())).toEqual(said);
      await runs(held);
      expect(harness.problems()).toEqual({});
      expect(both(held, place, id)).toEqual([status, status]);
      if (isWhole) {
        expect(held.things.get(`made-${id}`)?.["note"]).toBe(note);
        expect(harness.server.byId(id).properties["note"]).toBe(note);
      }
      const sent = held.changes.length;
      await runs(held);
      expect(held.changes).toHaveLength(sent);
    };

    it.each(["before", "after", undefined] as const)(
      "is made again with what a person set as it was made (lost %s)",
      async (loses) => {
        held.loses = loses;
        held.duringChange = ({ kind }) => {
          if (kind === "created") edits();
        };
        await unread();
        await binned();
        const isDoubtful = isWhole && loses === "after";
        await restored(
          "done",
          "Mine",
          isDoubtful ? [`conflict-doubted:${id}`] : [],
        );
      },
    );

    if (isWhole)
      it("says that the service's may be a change in the next run, where the one that settles it stops", async () => {
        held.loses = "after";
        held.duringChange = ({ kind }) => {
          if (kind === "created") edits();
        };
        await unread();
        await binned();
        harness.server.advance(1000);
        harness.server.restore(id);
        let isSettled = false;
        const code = await harness.cutOff(held, ({ body }) => {
          const isNext = isSettled;
          isSettled ||= JSON.stringify(body ?? {}).includes('"doubted"');
          return isNext;
        });
        expect([isSettled, code]).toEqual([true, 1]);
        await runs(held);
        expect(harness.problems()).toHaveProperty(`conflict-doubted:${id}`);
        await runs(held);
        expect(held.things.get(`made-${id}`)?.["note"]).toBe("Mine");
        expect(harness.server.byId(id).properties["note"]).toBe("Mine");
      });

    it("is made again with the status set after a run was killed as it made it", async () => {
      expect(await harness.cutOff(held, () => held.things.size > 0)).not.toBe(
        0,
      );
      held.ahead = 60_000;
      held.put(`made-${id}`, held.things.get(`made-${id}`) ?? {});
      set(place, id, "done");
      await binned();
      await restored("done", "Started");
    });

    it.each(["before", "after", undefined] as const)(
      "is made again with what a person set in the bin (lost %s)",
      async (loses) => {
        held.loses = loses;
        await unread();
        await binned();
        edits();
        // The service's note may be a change from before the create gave up.
        const isDoubtful = isWhole && loses === "after";
        await restored(
          "done",
          "Mine",
          isDoubtful ? [`conflict-kept:${id}`] : [],
        );
      },
    );

    it("is made again with what the service set last", async () => {
      await unread();
      held.put(`made-${id}`, { title: "One", status: "done", note: "Theirs" });
      await binned();
      await restored("done", "Theirs");
    });

    it("is made again as the service started it where nobody set it", async () => {
      await unread();
      await binned();
      await restored("open", "Started");
    });

    it.each([10_000, 40_000])(
      "is made again with what the service set %d ms after it made it, for a create that gave up after 30 s",
      async (after) => {
        const { vendorIdFor } = held;
        const theirs = (): void => {
          held.put(`made-${id}`, {
            ...held.things.get(`made-${id}`),
            note: "Theirs",
          });
        };
        held.loses = "after";
        held.vendorIdFor = (change) => {
          try {
            return vendorIdFor?.(change);
          } catch (error) {
            harness.server.advance(10_000);
            if (after < 30_000) theirs();
            harness.server.advance(20_000);
            throw error;
          }
        };
        await unread();
        held.vendorIdFor = vendorIdFor;
        if (after > 30_000) {
          harness.server.advance(10_000);
          theirs();
        }
        await binned();
        await restored("open", "Theirs");
      },
    );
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

  it.each(
    ["is under way", "has no answer"].flatMap((when) =>
      [true, false].map((answers) => ({ when, answers })),
    ),
  )(
    "stays cleared where a person clears it while the create $when (answers $answers)",
    async ({ when, answers }) => {
      carry("mapped");
      const held = service(answers, true);
      await runs(held);
      const id = person("mapped", "later");
      const clear = (): void => {
        harness.server.advance(1000);
        harness.server.edit(id, { status: null });
      };
      if (when === "is under way")
        held.duringChange = ({ kind }: Change) => {
          if (kind === "created") clear();
        };
      else {
        held.loses = "after";
        await runs(held);
        clear();
      }
      for (let run = 0; run < 3; run += 1) {
        await runs(held);
        // The mapping has no way to clear the service's.
        expect(Object.keys(harness.problems())).toEqual([
          "mapping-status-back:entry",
        ]);
        expect(both(held, "mapped", id)).toEqual(["done", undefined]);
      }
    },
  );

  it("stays cleared where the item is on the kind's own type, which its mapping has left since", async () => {
    const held = service(true, true);
    held.isTimed = false;
    held.direction = "both";
    harness.server.mapping.version = 1;
    harness.server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: own,
      owner_items: true,
    };
    await runs(held);
    const id = person("own", "doing");
    const type = typed(target);
    Object.assign(type.fields["status"] ?? {}, {
      status_values: [
        { value: "open", group: "not_started" },
        { value: "going", group: "in_progress" },
        { value: "done", group: "completed" },
      ],
    });
    harness.server.types.set(target, type);
    carry("mapped");
    harness.server.mapping.version = 2;
    harness.server.saveMapping();
    held.loses = "after";
    await runs(held);
    harness.server.advance(1000);
    harness.server.edit(id, { status: null });
    for (let run = 0; run < 3; run += 1) {
      await runs(held);
      expect(both(held, "own", id)).toEqual(["doing", undefined]);
      expect(Object.keys(harness.problems())).toEqual([
        "mapping-status-back:entry",
      ]);
    }
  });

  it.each([true, false])(
    "stays where the service starts the item at another, and gives way to a change there (answers %s)",
    async (answers) => {
      carry("mapped");
      const held = service(answers, true);
      held.isStrict = true;
      await runs(held);
      const id = person("mapped", "later");
      await runs(held, 2);
      expect(both(held, "mapped", id)).toEqual(["open", "later"]);
      expect(Object.keys(harness.problems())).toEqual([
        "mapping-status-back:entry",
      ]);
      held.put(`made-${id}`, { title: "One", status: "doing" });
      await runs(held, 2);
      expect(both(held, "mapped", id)).toEqual(["doing", "doing"]);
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
    // As a kit saves them that keeps each value with its mark, and one that doesn't.
    it.each(
      [true, false].flatMap((answers) =>
        [true, false].map((keepsValues) => ({ answers, keepsValues })),
      ),
    )(
      "is settled by what the service says it made (answers $answers, keeps values $keepsValues)",
      async ({ answers, keepsValues }) => {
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
          sent: {
            status: ["open", "done"].map((word) =>
              keepsValues ? [mark(word), word] : mark(word),
            ),
          },
        });
        await runs(held, 3);
        expect(both(held, place, id)).toEqual(["done", "done"]);
        expect(harness.problems()).toEqual({});
      },
    );
  },
);

// None of a status's words says that a new item starts there.
const plain: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    progress: { type: "string" },
    status: { type: "enum", enum_values: ["firm", "loose", "off"] },
  },
};
const unfilled = [
  { place: "own", name: "status", given: "firm", edit: "loose" },
  { place: "mapped", name: "status", given: "firm", edit: "loose" },
  { place: "text", name: "status", given: "firm", edit: "loose" },
  { place: "own", name: "note", given: "Added by the service", edit: "Mine" },
  {
    place: "mapped",
    name: "note",
    given: "Added by the service",
    edit: "Mine",
  },
] as const;

describe.each(
  unfilled.flatMap((one) =>
    [true, false].flatMap((answers) =>
      [true, false].map((journaled) => ({ ...one, answers, journaled })),
    ),
  ),
)(
  "a $name that the service fills in as it makes the item, $place, answers $answers, journaled $journaled",
  ({ place, name, given, edit, answers, journaled }) => {
    const shown = name === "status" ? field(place) : name;
    let held: Service;
    let id: string;
    const there = (): unknown => held.things.get(`made-${id}`)?.[name];
    const here = (): unknown => harness.server.byId(id).properties[shown];
    const edits = (value: string | null): void => {
      harness.server.advance(1000);
      harness.server.edit(id, { [shown]: value });
    };
    const agree = async (value: string, said: string[] = []): Promise<void> => {
      await runs(held);
      expect(Object.keys(harness.problems())).toEqual(said);
      await runs(held);
      expect(harness.problems()).toEqual({});
      expect([there(), here()]).toEqual([value, value]);
      const sent = held.changes.length;
      await runs(held);
      expect(held.changes).toHaveLength(sent);
    };

    beforeEach(async () => {
      harness.server.types.set(own, plain);
      const mapped = { ...plain, id: target };
      delete mapped.link_field;
      harness.server.types.set(target, mapped);
      carry(place);
      if (place === "mapped")
        Object.assign(harness.server.mapping.kinds["entry"]?.fields ?? {}, {
          note: { from: "note" },
        });
      held = service(answers, journaled);
      held.kindType = plain;
      held.starts = { [name]: given };
      // An answer needs no clock to say that the edit is the newer.
      held.ahead = answers ? 3_600_000 : 0;
      await runs(held);
      id = person(place);
    });

    // Reads nothing at the service in this run.
    const unread = async (): Promise<void> => {
      const { twoWayRead } = held;
      held.twoWayRead = () => Promise.resolve();
      await runs(held);
      held.duringChange = undefined;
      if (twoWayRead) held.twoWayRead = twoWayRead;
    };

    it("stands on both sides where nobody set it", async () => {
      await unread();
      expect(here()).toBe(answers ? given : undefined);
      await agree(given);
      expect(held.changes).toHaveLength(1);
    });

    it.each(["before", "after"] as const)(
      "gives way to an edit made after a create that was lost %s it",
      async (loses) => {
        held.loses = loses;
        await runs(held);
        edits(edit);
        // Made before the run that finds it, it may have been set there since.
        const isDoubtful = loses === "after" && journaled && !answers;
        await agree(edit, isDoubtful ? [`conflict-kept:${id}`] : []);
      },
    );

    it("gives way to an edit made while the create is under way", async () => {
      held.duringChange = (change: Change) => {
        if (change.kind === "created") edits(edit);
      };
      await agree(edit);
    });

    it("is replaced there by a later change, which wins over the edit and is said to", async () => {
      held.duringChange = (change: Change) => {
        if (change.kind === "created") edits(edit);
      };
      await unread();
      const changed = name === "status" ? "off" : "Set at the service";
      held.put(`made-${id}`, {
        ...held.things.get(`made-${id}`),
        [name]: changed,
      });
      await agree(changed, [`conflict-lost:${id}`]);
    });

    it("lands once an edit made over it is undone", async () => {
      held.duringChange = (change: Change) => {
        if (change.kind === "created") edits(edit);
      };
      await unread();
      edits(null);
      await agree(given);
    });
  },
);

describe.each(
  unfilled.flatMap((one) =>
    [true, false].map((answers) => ({ ...one, answers })),
  ),
)(
  "a $name that both sides set before a later try finds the item, $place, answers $answers",
  ({ place, name, given, edit, answers }) => {
    const shown = name === "status" ? field(place) : name;
    const theirs = name === "status" ? "off" : "Theirs";
    let held: Service;
    let id: string;
    const sets = {
      marfa: (): void => {
        harness.server.edit(id, { [shown]: edit });
      },
      service: (): void => {
        held.put(`made-${id}`, {
          ...held.things.get(`made-${id}`),
          [name]: theirs,
        });
      },
    };
    const agree = async (value: string, said: string): Promise<void> => {
      await runs(held);
      const first = harness.problems();
      await runs(held);
      expect(Object.keys({ ...first, ...harness.problems() })).toEqual([
        `${said}:${id}`,
      ]);
      await runs(held);
      expect(harness.problems()).toEqual({});
      expect([
        held.things.get(`made-${id}`)?.[name],
        harness.server.byId(id).properties[shown],
      ]).toEqual([value, value]);
    };

    beforeEach(async () => {
      harness.server.types.set(own, plain);
      const mapped = { ...plain, id: target };
      delete mapped.link_field;
      harness.server.types.set(target, mapped);
      carry(place);
      if (place === "mapped")
        Object.assign(harness.server.mapping.kinds["entry"]?.fields ?? {}, {
          note: { from: "note" },
        });
      held = service(answers, true);
      held.kindType = plain;
      held.starts = { [name]: given };
      await runs(held);
      id = person(place);
    });

    const lost = async (): Promise<void> => {
      held.loses = "after";
      await runs(held);
    };
    const edits = (...order: readonly (keyof typeof sets)[]): void => {
      for (const side of order) {
        harness.server.advance(3_600_000);
        sets[side]();
      }
    };

    it.each(["", ", for a state that names no try"])(
      "goes to the later of the two, and the run says so%s",
      async (state) => {
        for (const order of [
          ["service", "marfa"],
          ["marfa", "service"],
        ] as const) {
          await lost();
          edits(...order);
          const saved = harness.agreement(id);
          if (state !== "" && saved !== undefined)
            Reflect.deleteProperty(saved, "begun");
          if (order[1] === "marfa") await agree(edit, "conflict-kept");
          else await agree(theirs, "conflict-lost");
          id = person(place);
        }
      },
    );

    it.each([
      { when: "the first", tries: 0 },
      { when: "a second", tries: 1 },
    ])(
      "goes to the service where it was set in Marfa as $when try with no answer made the item, and the run says that it may have changed there",
      async ({ tries }) => {
        for (let left = tries; left > 0; left -= 1) {
          held.loses = "before";
          await runs(held);
        }
        held.duringChange = ({ kind }) => {
          if (kind === "created") sets.marfa();
        };
        await lost();
        held.duringChange = undefined;
        await agree(edit, "conflict-doubted");
      },
    );

    it("stays as set in Marfa where the service names no time, and the run says so", async () => {
      held.isTimed = false;
      await lost();
      edits("marfa", "service");
      await agree(edit, "conflict-kept");
    });

    it("is a conflict too where the service held the item before the create", async () => {
      const { twoWayRead } = held;
      held.twoWayRead = () => Promise.resolve();
      held.put(`made-${id}`, { title: "One", [name]: theirs });
      harness.server.advance(60_000);
      held.duringChange = ({ kind }) => {
        harness.server.advance(1000);
        if (kind === "created") sets.marfa();
      };
      await runs(held);
      held.duringChange = undefined;
      if (twoWayRead) held.twoWayRead = twoWayRead;
      await agree(edit, "conflict-kept");
    });
  },
);

describe.each(["mapped", "text"] as const)(
  "a status and a note set while the kind was off, on an item that no run has read, %s",
  (place) => {
    it.each([undefined, "open", "later"])(
      "stay in Marfa, and the run says that they weren't sent (first %s)",
      async (first) => {
        carry(place);
        const kind = harness.server.mapping.kinds["entry"];
        if (kind === undefined) throw new Error("not mapped");
        Object.assign(kind.fields ?? {}, { note: { from: "note" } });
        const held = service(false, true);
        held.starts = { status: "open", note: "Started" };
        await runs(held);
        const id = person(place, first);
        const { twoWayRead } = held;
        held.twoWayRead = () => Promise.resolve();
        await runs(held);
        if (twoWayRead) held.twoWayRead = twoWayRead;
        const turn = async (enabled: boolean): Promise<void> => {
          kind.enabled = enabled;
          harness.server.mapping.version += 1;
          harness.server.saveMapping();
          await runs(held);
        };
        await turn(false);
        harness.server.advance(1000);
        harness.server.edit(id, { [field(place)]: "done", note: "Mine" });
        await turn(true);
        for (let run = 0; run < 2; run += 1) {
          const said = Object.keys(harness.problems());
          expect(said).toContain(`edit-left:${id}`);
          expect(said.filter((key) => key.startsWith("conflict"))).toEqual([]);
          expect(harness.server.byId(id).properties).toMatchObject({
            [field(place)]: "done",
            note: "Mine",
          });
          await runs(held);
        }
        expect(held.changes).toHaveLength(1);
      },
    );
  },
);

describe.each(
  (["before", "after"] as const).flatMap((loses) =>
    [true, false].map((answers) => ({ loses, answers })),
  ),
)(
  "a create lost $loses the service made the item, whose fields the owner then maps elsewhere (answers $answers)",
  ({ loses, answers }) => {
    const values = { note: "Long text", status: "done", tags: ["home"] };
    let held: Service;
    let id: string;
    let tags: string[];
    const map = (
      note: string,
      status: string,
      labels: string,
    ): Promise<void> => {
      const { mapping } = harness.server;
      mapping.kinds["entry"] = {
        enabled: true,
        target_type: target,
        owner_items: true,
        fields: {
          title: { from: "title" },
          [note]: { from: "note" },
          [status]: { from: "status" },
        },
        tags: { field: labels },
      };
      mapping.version += 1;
      harness.server.saveMapping();
      return runs(held);
    };
    const row = () => harness.server.byId(id).properties;

    beforeEach(async () => {
      const type = harness.server.types.get(target);
      const strings = { type: "array", items: { type: "string" } };
      harness.server.types.set(target, {
        ...type,
        id: target,
        fields: {
          ...(type?.["fields"] as object),
          summary: { type: "string" },
          labels: strings,
          topics: strings,
        },
      });
      held = service(answers, true);
      held.tagKind = { tags: true };
      tags = [];
      const { answer } = held;
      const { twoWayRead } = held;
      held.answer = (change) => {
        const { added = [], removed = [] } = change.tags ?? {};
        tags = [
          ...new Set([
            ...tags.filter((tag) => !removed.includes(tag)),
            ...added,
          ]),
        ];
        const entry = answer?.(change);
        return entry && { ...entry, tags };
      };
      held.twoWayRead = async (context) => {
        await twoWayRead?.({
          ...context,
          upsert: (type, entries) =>
            context.upsert(
              type,
              [...entries].map((entry) => ({ ...entry, tags })),
            ),
        });
      };
      await map("note", "progress", "labels");
      ({ id } = harness.server.insert(
        undefined,
        {
          title: "One",
          note: values.note,
          progress: values.status,
          labels: values.tags,
        },
        target,
        "person",
      ));
      held.loses = loses;
      await runs(held);
    });

    const settles = async (): Promise<void> => {
      await runs(held, 2);
      expect({ ...held.things.get(`made-${id}`), tags }).toEqual({
        title: "One",
        ...values,
      });
      const sent = held.changes.length;
      await runs(held);
      expect(held.changes).toHaveLength(sent);
      expect(held.changes.filter(({ kind }) => kind === "updated")).toEqual([]);
      expect(harness.problems()).toEqual({});
    };

    it("keeps each at the service, and fills its new place", async () => {
      await map("summary", "status", "topics");
      await settles();
      expect(row()).toMatchObject({
        note: values.note,
        summary: values.note,
        progress: values.status,
        status: values.status,
        labels: values.tags,
        topics: values.tags,
      });
    });

    it("keeps each where the owner maps them back", async () => {
      held.loses = loses;
      await map("summary", "status", "topics");
      // What the create holds isn't said to stay in Marfa.
      expect(Object.keys(harness.problems())).toEqual([`unreachable:${id}`]);
      await map("note", "progress", "labels");
      await settles();
      expect(row()).toMatchObject({
        note: values.note,
        progress: values.status,
        labels: values.tags,
      });
    });

    it("says of none that it wasn't sent where the service changed it since", async () => {
      if (loses === "before") {
        held.loses = "after";
        await runs(held);
      }
      held.put(`made-${id}`, {
        ...held.things.get(`made-${id}`),
        note: "Theirs",
      });
      await map("summary", "status", "topics");
      for (let run = 0; run < 2; run += 1) {
        await runs(held);
        expect(harness.problems()).toEqual({});
      }
      expect(held.things.get(`made-${id}`)).toMatchObject({
        title: "One",
        note: "Theirs",
      });
      expect(row()).toMatchObject({ note: values.note, summary: "Theirs" });
    });

    it("says that an edit of the old place isn't sent", async () => {
      harness.server.advance(1000);
      harness.server.edit(id, { note: "Newer text" });
      await map("summary", "status", "topics");
      const said = JSON.stringify(harness.problems());
      expect(said).toContain(`note on ${id}`);
      await runs(held, 2);
      expect(held.things.get(`made-${id}`)?.["note"]).toBe(values.note);
      expect(row()).toMatchObject({ note: "Newer text", summary: values.note });
    });
  },
);
