import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { Declined, Refused, Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  vendor,
  type Vendor,
} from "./harness.js";

const own = linkedType.id;
const target = "my.task";
const field = { type: "string" } as const;
const statuses = {
  type: "status" as const,
  status_values: [
    { value: "open", group: "not_started" },
    { value: "done", group: "completed" },
    { value: "dropped", group: "canceled" },
  ],
};
const typed = (id: string): TypeDefinition => {
  const type: TypeDefinition = {
    ...linkedType,
    id,
    fields: {
      ...linkedType.fields,
      due: field,
      summary: field,
      when: field,
      status: statuses as never,
    },
  };
  if (id !== own) delete type.link_field;
  return type;
};
const names = ["title", "note", "due", "status"] as const;
type Values = Partial<Record<string, string | null>>;

// Words that the service holds as others.
const coarser: Record<string, string> = { urgent: "high", dropped: "done" };
const inItsForm = (value: string | null | undefined): string | null =>
  value == null || value === ""
    ? null
    : /^\d{4}-.*T/.test(value)
      ? new Date(value).toISOString()
      : (coarser[value] ?? value);
const dayAfter = (day: string | null | undefined): string =>
  `day ${String(Number(day?.slice(4)) + 1)}`;

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
  harness.clock.now = () => new Date(harness.server.time);
  harness.server.types.set(own, typed(own));
  harness.server.types.set(target, typed(target));
});
afterEach(async () => {
  await harness.close();
});

type Loses = "declined" | "refused" | "before" | "after" | undefined;

// A service that fills in what an item is made without, takes some words for
// others, and moves an item that repeats on to its next date once it's completed.
class Service {
  item: Values | undefined;
  readonly starts: Values = {};
  repeats = false;
  // Hands what a create finds to `settleFound` where that is journaled too.
  settles = false;
  // Makes an item open, and takes its status by a second request.
  isApart = false;
  loses: Loses;
  readonly completed: string[] = [];
  readonly edits: Values[] = [];
  readonly held: Vendor;
  private at = 0;
  private asked: Values | undefined;
  private isGone = false;
  // The last create found what an earlier try made, or the last change moved the
  // item on. A connector answers neither with the item as it is by then.
  private isFound = false;
  // The next create is made, gets no answer, and is found in the same try.
  finds: (() => void) | undefined;

  constructor(
    private readonly answers: boolean,
    private readonly journaled: boolean,
  ) {
    this.held = {
      ...vendor(),
      journaled,
      direction: "both",
      kindType: typed(own),
      kindFields: [...testFields, "due", "status"],
      finer: (row, entry) =>
        names.filter(
          (name) =>
            row[name] !== entry[name] &&
            coarser[String(row[name])] === entry[name],
        ),
      occurrences: {
        of: ({ due }) =>
          this.repeats && typeof due === "string" ? due : undefined,
        isShown: (row, entry) => row["due"] === entry["due"],
        dates: ["due"],
        completedBy: ({ status }) => (status === "done" ? ["status"] : []),
      },
      // Right before a write, so it says whether the item moved on.
      now: ({ kind }) => (kind === "created" ? undefined : this.entry()),
      vendorIdFor: (change) => this.make(change),
      found: ({ kind }) => {
        const now = this.entry();
        return kind === "created" &&
          (this.settles || !this.journaled) &&
          this.isFound &&
          now !== undefined
          ? { now, ...(this.isApart && { starts: { status: "open" } }) }
          : undefined;
      },
      answer: (change) => this.take(change),
      gone: new Map(),
      last: () => this.entry(),
      remaking: ({ item: { properties } }) => {
        this.isGone = false;
        this.hold({ ...this.starts, ...this.valuesOf(properties) });
      },
      twoWayRead: (context) => context.upsert(own, this.shown()),
    };
  }

  isRead = true;
  private shown(): Entry[] {
    const entry = this.isRead && !this.isGone ? this.entry() : undefined;
    const isKnown = harness.server.rows.some(
      ({ properties }) => properties["vendor_id"] === "v1",
    );
    return entry === undefined || !isKnown ? [] : [entry];
  }

  private entry(): Entry | undefined {
    return (
      this.item && {
        source_id: "a:1",
        properties: { ...this.item, vendor_id: "v1" },
        changed_at: new Date(this.at).toISOString(),
      }
    );
  }

  private valuesOf(properties: Readonly<Record<string, unknown>>): Values {
    return Object.fromEntries(
      names.flatMap((name) => {
        const value = properties[name];
        return typeof value === "string" && value !== "" ? [[name, value]] : [];
      }),
    );
  }

  private hold(values: Values): void {
    const held: Values = { ...this.item };
    for (const [name, value] of Object.entries(values))
      held[name] = inItsForm(value);
    if (held["status"] === "done" && this.repeats) {
      this.completed.push(String(held["due"]));
      Object.assign(held, { status: "open", due: dayAfter(held["due"]) });
      this.isFound = true;
    }
    this.set(held);
  }

  // By somebody there, or by what was sent.
  set(values: Values): void {
    harness.server.advance(1000);
    this.at = harness.server.time;
    this.item = { ...this.item, ...values };
  }

  private fail(): Loses {
    const { loses } = this;
    this.loses = undefined;
    if (loses === "refused" || loses === "declined") {
      this.asked = undefined;
      throw loses === "refused" ? new Refused("no") : new Declined("not mine");
    }
    if (loses === "before") throw new Unreachable("not sent");
    return loses;
  }

  private make({ kind, item }: Change): string | undefined {
    if (kind !== "created") return undefined;
    const values = this.valuesOf(item.properties);
    const first = (this.asked ??= values);
    const asked = this.journaled ? first : values;
    const loses = this.fail();
    const { finds } = this;
    this.finds = undefined;
    this.isFound = this.item !== undefined || finds !== undefined;
    if (this.item === undefined)
      this.hold({
        ...this.starts,
        ...asked,
        ...(this.isApart && { status: "open" }),
      });
    if (loses === "after") throw new Unreachable("no answer");
    finds?.();
    return "v1";
  }

  private take({ kind, item, changed }: Change): Entry | undefined {
    if (kind === "trashed") {
      this.isGone = true;
      this.held.gone?.set(item.id, "v1");
      return undefined;
    }
    if (kind === "created") return this.answer();
    if (changed.size > 0) {
      const values = Object.fromEntries(
        [...changed].map((name) => [
          name,
          (item.properties[name] ?? null) as string | null,
        ]),
      );
      this.edits.push(values);
      this.isFound = false;
      this.hold(values);
    }
    return this.answer();
  }

  private answer(): Entry | undefined {
    return this.answers && !this.isFound ? this.entry() : undefined;
  }
}

const places = ["own", "mapped"] as const;
const placed = (place: (typeof places)[number], to: Values = {}): void => {
  if (place === "own") return;
  const { mapping } = harness.server;
  mapping.version += 1;
  mapping.kinds["entry"] = {
    enabled: true,
    target_type: target,
    owner_items: true,
    fields: Object.fromEntries(
      names.map((name) => [to[name] ?? name, { from: name }]),
    ),
  };
  harness.server.saveMapping();
};

const whens = ["under way", "waits", "got no answer"] as const;
const ways = places.flatMap((place) =>
  [true, false].flatMap((answers) =>
    [true, false].map((journaled) => ({ place, answers, journaled })),
  ),
);

describe.each(ways)(
  "an item changed while it is made, $place, answers $answers, journaled $journaled",
  ({ place, answers, journaled }) => {
    let service: Service;
    let id: string;
    const said = new Set<string>();
    const run = async (times = 1): Promise<void> => {
      for (let left = times; left > 0; left -= 1) {
        harness.server.advance(60_000);
        const code = await harness.twoWay(service.held);
        expect(code, harness.lines.join("\n")).toBe(0);
        for (const key of Object.keys(harness.problems()))
          if (!key.startsWith("unreachable:")) said.add(key);
      }
    };
    const row = (): Record<string, unknown> =>
      harness.server.byId(id).properties;
    const make = (values: Values): void => {
      ({ id } = harness.server.insert(
        undefined,
        { title: "One", ...values },
        place === "own" ? own : target,
        "person",
      ));
    };
    const edit = (values: Values): void => {
      harness.server.advance(1000);
      harness.server.edit(id, values);
    };
    // Makes the row, and changes it at that moment of its create.
    const meanwhile = async (
      when: (typeof whens)[number],
      values: Values,
      edits: () => void,
    ): Promise<void> => {
      make(values);
      if (when === "under way") {
        service.held.duringChange = ({ kind }) => {
          if (kind !== "created") return;
          service.held.duringChange = undefined;
          edits();
        };
        await run();
      } else {
        service.loses = when === "waits" ? "before" : "after";
        await run();
        edits();
      }
      await run(4);
    };
    const quiet = async (): Promise<void> => {
      const sent = service.held.changes.length;
      await run(2);
      expect(service.held.changes).toHaveLength(sent);
    };

    beforeEach(async () => {
      said.clear();
      placed(place);
      service = new Service(answers, journaled);
      await run();
    });

    it.each(whens)(
      "keeps the words that the service holds as others, set as its create %s",
      async (when) => {
        await meanwhile(when, { status: "open" }, () => {
          edit({ status: "dropped", note: "urgent" });
        });
        expect(service.item).toMatchObject({ status: "done", note: "high" });
        expect(row()).toMatchObject({ status: "dropped", note: "urgent" });
        expect([...said]).toEqual([]);
        await quiet();
      },
    );

    it("keeps such words where the create carried them", async () => {
      make({ status: "dropped", note: "urgent" });
      await run(3);
      expect(service.item).toMatchObject({ status: "done", note: "high" });
      expect(row()).toMatchObject({ status: "dropped", note: "urgent" });
      expect([...said]).toEqual([]);
      expect(service.held.changes).toHaveLength(1);
    });

    it.each(whens)(
      "ends with no text where a person empties it as its create %s",
      async (when) => {
        await meanwhile(when, { note: "Words" }, () => {
          edit({ note: "" });
        });
        expect(service.item?.["note"] ?? null).toBeNull();
        expect(row()["note"]).toBe("");
        expect([...said]).toEqual([]);
        await quiet();
      },
    );

    it("agrees on an empty text that the create carries as none", async () => {
      make({ note: "" });
      await run(3);
      expect(service.item?.["note"] ?? null).toBeNull();
      expect(row()["note"]).toBe("");
      expect([...said]).toEqual([]);
      expect(service.held.changes).toHaveLength(1);
    });

    it.each(whens)(
      "takes the text that the service fills in where a person's was undone as its create %s",
      async (when) => {
        service.starts["note"] = "Filled in";
        await meanwhile(when, {}, () => {
          edit({ note: "Words" });
          edit({ note: "" });
        });
        expect(service.item?.["note"]).toBe("Filled in");
        expect(row()["note"]).toBe("Filled in");
        expect([...said]).toEqual([]);
        await quiet();
      },
    );

    it.each(whens)(
      "takes an instant in either form for one, set as its create %s",
      async (when) => {
        const [due, note] = [
          "2026-10-06T09:00:00+01:00",
          "2026-10-05T09:00:00+01:00",
        ];
        service.starts["note"] = "2026-10-05T08:00:00.000Z";
        await meanwhile(when, { due }, () => {
          edit({ note });
        });
        expect(service.item).toMatchObject({
          due: "2026-10-06T08:00:00.000Z",
          note: "2026-10-05T08:00:00.000Z",
        });
        expect(row()).toMatchObject({ due, note });
        expect([...said]).toEqual([]);
        await quiet();
      },
    );

    describe("found again after its create got no answer", () => {
      beforeEach(async () => {
        service.settles = true;
        make({ note: "Words", due: "day 1" });
        service.loses = "after";
        await run();
      });

      it("keeps what somebody changed there since, and sends what a person changed", async () => {
        service.set({ note: "Theirs" });
        edit({ due: "day 2" });
        await run(4);
        expect(service.item).toMatchObject({ note: "Theirs", due: "day 2" });
        expect(row()).toMatchObject({ note: "Theirs", due: "day 2" });
        expect(service.edits).toEqual([{ due: "day 2" }]);
        expect([...said]).toEqual([]);
        await quiet();
      });

      it.each([
        ["the person's", "kept", "Mine"],
        ["the service's", "lost", "Theirs"],
      ] as const)(
        "names the conflict where both changed a text, %s last",
        async (_, end, text) => {
          const acts = [
            () => {
              service.set({ note: "Theirs" });
            },
            () => {
              edit({ note: "Mine" });
            },
          ];
          for (const act of end === "kept" ? acts : acts.reverse()) act();
          await run(4);
          expect(service.item?.["note"]).toBe(text);
          expect(row()["note"]).toBe(text);
          expect([...said]).toEqual([`conflict-${end}:${id}`]);
          await quiet();
        },
      );

      if (journaled)
        it("goes by when a person set a text, where the connector acknowledges the create with no answer", async () => {
          service.settles = false;
          edit({ note: "Mine" });
          service.set({ note: "Theirs" });
          await run(4);
          expect(service.item?.["note"]).toBe("Theirs");
          expect(row()["note"]).toBe("Theirs");
          expect([...said]).toEqual([`conflict-lost:${id}`]);
          await quiet();
        });

      it.each([
        ["the service's", "lost", "Theirs"],
        ["the person's", "kept", null],
      ] as const)(
        "goes by when a person emptied a text that both changed, %s last",
        async (_, end, text) => {
          const acts = [
            () => {
              edit({ note: "" });
            },
            () => {
              service.set({ note: "Theirs" });
            },
          ];
          for (const act of end === "lost" ? acts : acts.reverse()) {
            harness.server.advance(3_600_000);
            act();
          }
          await run(4);
          expect(service.item?.["note"] ?? null).toBe(text);
          expect(row()["note"] ?? "").toBe(text ?? "");
          expect([...said]).toEqual([`conflict-${end}:${id}`]);
          await quiet();
        },
      );

      it.each([
        ["Mine", "Theirs"],
        ["Mine", undefined],
        ["", "Theirs"],
        ["", undefined],
      ])(
        "goes by when a person set a text to %j though a run came between, with %s there since",
        async (mine, theirs) => {
          edit({ note: mine });
          service.held.unreachable = new Set([id]);
          await run();
          service.held.unreachable = undefined;
          harness.server.advance(3_600_000);
          if (theirs !== undefined) service.set({ note: theirs });
          await run(4);
          expect(service.item?.["note"] ?? "").toBe(theirs ?? mine);
          expect(row()["note"] ?? "").toBe(theirs ?? mine);
          expect([...said]).toEqual(
            theirs === undefined ? [] : [`conflict-lost:${id}`],
          );
          await quiet();
        },
      );

      it.each(["Mine", "Words"])(
        "keeps the service's text and names %s where the agreement doesn't say what the create sent",
        async (mine) => {
          edit({ note: mine });
          for (const kept of harness.server.agreements.values())
            Reflect.deleteProperty(kept.record, "sent");
          await run(4);
          // The request that a journal keeps says it.
          const note = journaled ? mine : "Words";
          expect(service.item).toMatchObject({ note, due: "day 1" });
          expect(row()).toMatchObject({ note, due: "day 1" });
          expect([...said]).toEqual(
            note === mine ? [] : ["replaced:test.entry:note"],
          );
          await quiet();
        },
      );

      // The request that a journal keeps says it.
      if (!journaled)
        it("sends a text where the agreement doesn't say what the create sent and the service holds none", async () => {
          service.set({ note: null });
          for (const kept of harness.server.agreements.values())
            Reflect.deleteProperty(kept.record, "sent");
          await run(4);
          expect(service.item?.["note"]).toBe("Words");
          expect(row()["note"]).toBe("Words");
          expect([...said]).toEqual([]);
          await quiet();
        });

      if (journaled)
        it("takes a text that somebody set last to what the row held at a try that sent another", async () => {
          edit({ note: "Mine" });
          service.loses = "after";
          await run();
          edit({ note: "Words" });
          harness.server.advance(3_600_000);
          service.set({ note: "Mine" });
          await run(4);
          expect(service.item?.["note"]).toBe("Mine");
          expect(row()["note"]).toBe("Mine");
          expect([...said]).toEqual([`conflict-lost:${id}`]);
          await quiet();
        });

      it("keeps a person's text over an earlier one of the service's though a run came between", async () => {
        service.set({ note: "Theirs" });
        harness.server.advance(3_600_000);
        edit({ note: "Mine" });
        service.held.unreachable = new Set([id]);
        await run();
        service.held.unreachable = undefined;
        await run(4);
        expect(service.item?.["note"]).toBe("Mine");
        expect(row()["note"]).toBe("Mine");
        expect([...said]).toEqual([`conflict-kept:${id}`]);
        await quiet();
      });

      it.each([
        ["the person's, over what the service filled in", { due: "filled in" }],
        ["the person's, where the service gave none", {}],
      ])(
        "ends with a date that no earlier try sent, though a run came between: %s",
        async (_, there) => {
          Reflect.deleteProperty(service, "item");
          harness.server.purgeById(id);
          make({ note: "Words" });
          service.loses = "after";
          await run();
          service.set(there);
          harness.server.advance(3_600_000);
          edit({ due: "day 2" });
          service.held.unreachable = new Set([id]);
          await run();
          service.held.unreachable = undefined;
          await run(4);
          expect(service.item).toMatchObject({ note: "Words", due: "day 2" });
          expect(row()).toMatchObject({ note: "Words", due: "day 2" });
          await quiet();
        },
      );

      it("names no conflict where the second try made it and a person edits it as that finds it", async () => {
        Reflect.deleteProperty(service, "item");
        harness.server.purgeById(id);
        make({ note: "Words" });
        service.loses = "before";
        await run();
        edit({ note: "Mine" });
        service.finds = () => {
          edit({ note: "Later" });
        };
        await run(4);
        expect(service.item?.["note"]).toBe("Later");
        expect(row()["note"]).toBe("Later");
        expect([...said]).toEqual([]);
        await quiet();
      });

      it("takes the text that a person sets again while the run finds it", async () => {
        edit({ note: "Mine" });
        service.set({ note: "Theirs" });
        service.held.duringChange = () => {
          service.held.duringChange = undefined;
          edit({ note: "Later" });
        };
        await run(4);
        expect(service.item?.["note"]).toBe("Later");
        expect(row()["note"]).toBe("Later");
        expect([...said]).toEqual([`conflict-kept:${id}`]);
        await quiet();
      });

      const lost = async (values: Values, loses: Loses): Promise<void> => {
        edit(values);
        service.loses = loses;
        await run();
      };

      it.each([
        ["the first try", "after", "Words"],
        ["the first try, and then none", "after", ""],
        ["the second", "before", "Words"],
        ["the second, and then none", "before", ""],
      ] as const)(
        "keeps a text that a person set back last, over the service's, made by %s",
        async (_, first, again) => {
          Reflect.deleteProperty(service, "item");
          harness.server.purgeById(id);
          make({ note: again });
          service.loses = first;
          await run();
          await lost({ note: "Mine" }, "after");
          harness.server.advance(3_600_000);
          service.set({ note: "Theirs" });
          harness.server.advance(3_600_000);
          edit({ note: again });
          await run(4);
          expect(service.item?.["note"] ?? "").toBe(again);
          expect(row()["note"] ?? "").toBe(again);
          expect([...said]).toEqual([`conflict-kept:${id}`]);
          await quiet();
        },
      );

      // The service may hold none since the first try made it so.
      it("sends a text that a person wrote after a try with none, where the service holds none", async () => {
        Reflect.deleteProperty(service, "item");
        harness.server.purgeById(id);
        make({});
        service.loses = "before";
        await run();
        await lost({ note: "Words" }, "after");
        service.set({ note: null });
        await run(4);
        expect(service.item?.["note"]).toBe("Words");
        expect(row()["note"]).toBe("Words");
        expect([...said]).toEqual([]);
        await quiet();
      });

      if (!journaled) {
        it("keeps a status that a person set back last, over the service's, where it takes a second request", async () => {
          Reflect.deleteProperty(service, "item");
          harness.server.purgeById(id);
          service.isApart = true;
          make({ status: "open" });
          service.loses = "after";
          await run();
          await lost({ status: "done" }, "before");
          harness.server.advance(3_600_000);
          service.set({ status: "done" });
          harness.server.advance(3_600_000);
          edit({ status: "open" });
          await run(4);
          expect(service.item?.["status"]).toBe("open");
          expect(row()["status"]).toBe("open");
          expect([...said]).toEqual([`conflict-kept:${id}`]);
          await quiet();
        });

        it("sends a status by its second request where the service refused the first try", async () => {
          Reflect.deleteProperty(service, "item");
          harness.server.purgeById(id);
          service.isApart = true;
          make({ note: "Words", status: "done" });
          service.loses = "refused";
          await run();
          edit({ title: "Two" });
          said.clear();
          service.finds = () => undefined;
          await run(4);
          expect(service.item).toMatchObject({ title: "Two", status: "done" });
          expect(row()["status"]).toBe("done");
          expect([...said]).toEqual([]);
          await quiet();
        });

        type Step = readonly ["here" | "there", Values];
        const here = (status: string | null): Step => ["here", { status }];
        const there = (values: Values): Step => ["there", values];
        it.each<[string, string | undefined, Step[], string, string?]>([
          ["somebody's close", "open", [there({ status: "done" })], "done"],
          ["a close of none", undefined, [there({ status: "done" })], "done"],
          [
            "a person's close",
            "open",
            [here("done"), there({ title: "Theirs" })],
            "done",
          ],
          ["what it was made at", "done", [], "done"],
          // The create sends its own close only once the row is linked.
          [
            "somebody's close after a person opened it",
            "done",
            [here("open"), there({ status: "done" })],
            "done",
            "conflict-lost",
          ],
          [
            "what a person opened after somebody's close",
            "done",
            [there({ status: "done" }), here("open")],
            "open",
            "conflict-kept",
          ],
          [
            "what a person first set, to open, after somebody's close",
            undefined,
            [there({ status: "done" }), here("open")],
            "open",
            "conflict-kept",
          ],
          [
            "none where a person emptied it last",
            "open",
            [there({ status: "done" }), here(null)],
            "",
            "conflict-kept",
          ],
          ["an open one", "open", [], "open"],
        ])(
          "keeps %s where a status takes a second request",
          async (_, made, steps, status, named) => {
            Reflect.deleteProperty(service, "item");
            harness.server.purgeById(id);
            service.isApart = true;
            make({
              note: "Words",
              ...(made !== undefined && { status: made }),
            });
            service.loses = "after";
            await run();
            expect(service.item?.["status"]).toBe("open");
            for (const [side, values] of steps) {
              harness.server.advance(3_600_000);
              if (side === "here") edit(values);
              else service.set(values);
            }
            await run(4);
            expect(row()["status"] ?? "").toBe(status);
            expect(service.item?.["status"] ?? "").toBe(
              coarser[status] ?? status,
            );
            expect([...said]).toEqual(
              named === undefined ? [] : [`${named}:${id}`],
            );
            await quiet();
          },
        );
      }

      if (place === "own") return;

      it("names a text that a person emptied before the mapping moved it, and keeps the service's", async () => {
        edit({ note: "" });
        placed(place, { note: "summary" });
        await run(4);
        expect(service.item?.["note"]).toBe("Words");
        expect(row()["summary"]).toBe("Words");
        // As of a row that was linked before.
        expect([...said].sort()).toEqual([
          `conflict-lost:${id}`,
          `edit-left:${id}`,
        ]);
        await quiet();
      });

      it("makes it again with the text whose field the mapping moved, trashed and restored since", async () => {
        placed(place, { note: "summary" });
        harness.server.trash(id);
        await run();
        Reflect.deleteProperty(service, "item");
        harness.server.restore(id);
        await run(4);
        expect(service.item?.["note"]).toBe("Words");
        expect(row()["summary"]).toBe("Words");
        expect([...said]).toEqual([]);
        await quiet();
      });

      if (journaled)
        it("names an edit that no try sent, though the row held it at one, where the mapping then moves its field", async () => {
          edit({ note: "Mine" });
          service.loses = "after";
          await run();
          placed(place, { note: "summary" });
          await run(4);
          expect(service.item?.["note"]).toBe("Words");
          expect(row()).toMatchObject({ note: "Mine", summary: "Words" });
          expect([...said]).toEqual([`edit-left:${id}`]);
          await quiet();
        });

      it("goes on where the mapping moved a field that every object answers", async () => {
        const { entry } = harness.server.mapping.kinds;
        Object.assign(entry?.fields ?? {}, { summary: { from: "toString" } });
        harness.server.mapping.version += 1;
        harness.server.saveMapping();
        await run(4);
        expect(row()).toMatchObject({ note: "Words", vendor_id: "v1" });
        expect([...said]).toEqual([]);
        await quiet();
      });

      it("names an edit made before the mapping moved its field", async () => {
        edit({ note: "Mine" });
        placed(place, { note: "summary" });
        await run(4);
        expect(service.item?.["note"]).toBe("Words");
        expect(row()).toMatchObject({ note: "Mine", summary: "Words" });
        expect([...said]).toEqual([`edit-left:${id}`]);
        await quiet();
      });

      it("ends with no text where a person empties the field that the mapping moved it to", async () => {
        Reflect.deleteProperty(service, "item");
        placed(place, { note: "summary" });
        edit({ summary: "Reworded" });
        service.loses = "after";
        await run();
        edit({ summary: "" });
        await run(4);
        expect(service.item?.["note"] ?? null).toBeNull();
        expect(row()["summary"] ?? "").toBe("");
        await quiet();
      });
    });

    if (journaled)
      it.each(
        (["declined", "refused"] as const).flatMap((loses) =>
          ["Mine", null].map((note) => ({ loses, note })),
        ),
      )(
        "sends what a person changed around a try that is $loses, where an earlier one landed: $note",
        async ({ loses, note }) => {
          make({ note: "Words" });
          service.loses = "after";
          await run();
          if (note !== null) edit({ note });
          service.loses = loses;
          await run();
          edit(note === null ? { note } : { title: "Two" });
          await run(4);
          expect(service.item?.["note"] ?? null).toBe(note);
          expect(row()["note"] ?? null).toBe(note);
          expect([...said].filter((key) => key.startsWith("conflict"))).toEqual(
            [],
          );
          await quiet();
        },
      );

    if (place === "mapped") {
      if (journaled)
        it.each([
          ["declined", "Words", ["declined"]],
          ["refused", undefined, ["change-refused", "edit-left"]],
        ] as const)(
          "goes by a create that the service %s, where the mapping then moves the field of its text",
          async (loses, note, named) => {
            make({ note: "Words" });
            service.loses = loses;
            await run();
            placed(place, { note: "summary" });
            edit({ title: "Two" });
            await run(4);
            expect(service.item?.["note"] ?? undefined).toBe(note);
            expect(row()["note"]).toBe("Words");
            expect(row()["summary"] ?? undefined).toBe(note);
            expect([...said].sort()).toEqual(
              named.map((one) => `${one}:${id}`),
            );
            await quiet();
          },
        );

      it("names no edit where the mapping has moved all that a lost create sent", async () => {
        make({});
        service.loses = "after";
        await run();
        placed(place, { title: "summary" });
        service.set({ title: "Theirs" });
        await run(4);
        expect(service.item).toMatchObject({ title: "Theirs" });
        expect(row()).toMatchObject({ title: "One", summary: "Theirs" });
        expect([...said]).toEqual([]);
        await quiet();
      });

      it.each([
        ["once", [{ note: "summary" }]],
        [
          "and then another",
          [{ note: "summary" }, { note: "summary", due: "when" }],
        ],
        ["and then back", [{ note: "summary" }, {}]],
      ] as [string, Values[]][])(
        "ends with the text of a lost create whose field the mapping moved %s since",
        async (_, moves) => {
          service.settles = true;
          make({ note: "Words", due: "day 1" });
          service.loses = "after";
          await run();
          for (const to of moves) {
            service.held.unreachable = new Set(to === moves.at(-1) ? [] : [id]);
            placed(place, to);
            await run();
          }
          await run(4);
          expect(service.item).toMatchObject({ note: "Words", due: "day 1" });
          expect(row()).toMatchObject({
            title: "One",
            ...Object.fromEntries(
              Object.entries({ note: "Words", due: "day 1" }).map(
                ([name, value]) => [moves.at(-1)?.[name] ?? name, value],
              ),
            ),
          });
          expect([...said]).toEqual([]);
          await quiet();
        },
      );
    }

    if (!journaled) return;

    // Each is completed at most once, on the day that the row showed.
    const isOn = (day: string, completed: readonly string[]): void => {
      expect(service.completed).toEqual(completed);
      expect(service.item).toMatchObject({ due: day, status: "open" });
    };
    const reported = (): string =>
      harness.server.runs.map(({ summary }) => summary).join("\n");

    it.each(
      whens.flatMap((when) => [false, true].map((there) => ({ when, there }))),
    )(
      "is completed once where it repeats and a person completes it as its create $when, completed there too $there",
      async ({ when, there }) => {
        service.repeats = true;
        await meanwhile(when, { due: "day 1", status: "open" }, () => {
          edit({ status: "done" });
          if (there && service.item !== undefined)
            service.set({ due: "day 2" });
        });
        // Nobody can complete there what isn't made yet.
        const isDoneThere = there && when === "got no answer";
        isOn("day 2", isDoneThere ? [] : ["day 1"]);
        expect(row()).toMatchObject({ due: "day 2", status: "open" });
        expect(reported().includes("so no completion is sent now")).toBe(
          isDoneThere,
        );
        expect([...said]).toEqual([]);
        await quiet();
      },
    );

    it.each([undefined, "before", "after"] as const)(
      "is completed once where it repeats and is made completed, its create lost %s",
      async (loses) => {
        service.repeats = true;
        make({ due: "day 1", status: "done" });
        service.loses = loses;
        await run(4);
        isOn("day 2", ["day 1"]);
        expect(row()).toMatchObject({ due: "day 2", status: "open" });
        expect([...said]).toEqual([]);
        await quiet();
      },
    );

    describe("binned before a run reads what the service started it with", () => {
      const binned = async (there: boolean): Promise<void> => {
        service.repeats = true;
        Object.assign(service.starts, {
          note: "Filled in",
          due: "day 1",
          status: "open",
        });
        service.isRead = false;
        make({});
        await run();
        service.held.duringChange = undefined;
        if (there) service.set({ due: "day 2" });
        service.isRead = true;
        harness.server.advance(1000);
        harness.server.trash(id);
        await run(2);
      };
      const restored = async (): Promise<void> => {
        harness.server.advance(1000);
        harness.server.restore(id);
        await run(4);
      };
      const edits = (): void => {
        edit({ status: "done", note: "Mine" });
      };

      it.each([
        { there: false, day: "day 1" },
        { there: true, day: "day 2" },
      ])("comes back on $day with that", async ({ there, day }) => {
        await binned(there);
        await restored();
        isOn(day, []);
        expect(service.item?.["note"]).toBe("Filled in");
        expect(row()).toMatchObject({ due: day, note: "Filled in" });
        expect([...said]).toEqual([]);
        await quiet();
      });

      it.each(["as it was made", "in the bin"])(
        "comes back completed once, with the note set %s",
        async (when) => {
          if (when === "as it was made")
            service.held.duringChange = ({ kind }) => {
              if (kind === "created") edits();
            };
          await binned(false);
          if (when === "in the bin") edits();
          await restored();
          isOn("day 2", ["day 1"]);
          expect(service.item?.["note"]).toBe("Mine");
          expect(row()).toMatchObject({ due: "day 2", note: "Mine" });
          expect([...said]).toEqual([]);
          await quiet();
        },
      );

      it("isn't completed where the service had moved it on", async () => {
        await binned(true);
        edits();
        await restored();
        isOn("day 2", []);
        expect(service.item?.["note"]).toBe("Mine");
        expect(row()).toMatchObject({ due: "day 2", note: "Mine" });
        expect(reported()).toContain("so no completion is sent now");
        // With no answer, nothing says that only its date moved.
        expect([...said]).toEqual(answers ? [] : [`conflict-kept:${id}`]);
        await quiet();
      });
    });

    if (place === "own") return;

    it.each(
      (["before", "after"] as const).flatMap((loses) =>
        [false, true].map((there) => ({ loses, there })),
      ),
    )(
      "is completed once where the mapping moves its date while a create lost $loses waits, completed there too $there",
      async ({ loses, there }) => {
        service.repeats = true;
        make({ due: "day 1", status: "open", note: "Words" });
        service.loses = loses;
        await run();
        placed(place, { due: "when", note: "summary" });
        edit({ status: "done" });
        const isDoneThere = there && service.item !== undefined;
        if (isDoneThere) service.set({ due: "day 2" });
        await run(4);
        isOn("day 2", isDoneThere ? [] : ["day 1"]);
        expect(service.item?.["note"]).toBe("Words");
        expect(row()).toMatchObject({
          due: "day 1",
          when: "day 2",
          note: "Words",
          summary: "Words",
          status: "open",
        });
        expect([...said]).toEqual([]);
        await quiet();
      },
    );
  },
);

it.each([
  ["put it off", true, []],
  ["gave no answer", false, ["conflict-kept"]],
])(
  "takes what an answer with no time says of a later try for its own start only where the service %s before",
  async (_, requestNotApplied, conflicts) => {
    let note = "Filled in";
    let isMade = false;
    const entry = (): Entry => ({
      source_id: "a:1",
      properties: { title: "One", note, vendor_id: "v1" },
    });
    const held: Vendor = {
      ...vendor(),
      journaled: true,
      direction: "both",
      vendorIdFor: ({ kind }) => (kind === "created" ? "v1" : undefined),
      answer: ({ item, changed }) => {
        isMade = true;
        if (changed.has("note")) note = String(item.properties["note"]);
        return entry();
      },
      twoWayRead: async (context) => {
        if (isMade) await context.upsert(own, [entry()]);
      },
    };
    const { server } = harness;
    server.mapping.kinds["entry"] = {
      enabled: true,
      target_type: own,
      owner_items: true,
    };
    server.saveMapping();
    const { id } = server.insert(undefined, { title: "One" }, own, "person");
    held.pushFail = {
      id,
      error: new Unreachable("busy", {
        ...(requestNotApplied && {
          requestNotApplied: true as const,
          retryAt: new Date(server.time + 1000).toISOString(),
        }),
      }),
    };
    await harness.twoWay(held);
    server.advance(60_000);
    server.edit(id, { note: "Mine" });
    const said = new Set<string>();
    for (let run = 0; run < 3; run += 1) {
      server.advance(60_000);
      expect(await harness.twoWay(held)).toBe(0);
      for (const key of Object.keys(harness.problems()))
        said.add(key.replace(/:.*/, ""));
    }
    expect([...said]).toEqual(conflicts);
    expect(note).toBe("Mine");
    expect(server.byId(id).properties["note"]).toBe("Mine");
  },
);
