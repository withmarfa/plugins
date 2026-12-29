import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change, Entry, TypeDefinition } from "../src/define.js";
import { checkDefinition } from "../src/environment.js";
import { Unreachable } from "../src/rows.js";
import {
  Harness,
  linkedType,
  testFields,
  testType,
  twoWayConnector,
  vendor,
  type Vendor,
} from "./harness.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(async () => {
  await harness.close();
});

type Values = Record<string, string | null>;
type Fails = "before" | "after" | "killed";

const kindType: TypeDefinition = {
  ...linkedType,
  fields: {
    ...linkedType.fields,
    due: { type: "string" },
    status: {
      type: "status",
      status_values: [
        { value: "open", group: "not_started" },
        { value: "started", group: "in_progress" },
        { value: "done", group: "completed" },
        { value: "dropped", group: "canceled" },
      ],
    } as never,
  },
};
const coarser: Record<string, string> = {
  urgent: "high",
  started: "open",
  dropped: "done",
};

const inItsForm = (value: string): string =>
  /^\d{4}-.*T/.test(value) ? new Date(value).toISOString() : value;

// A service with fewer words than Marfa, which answers an empty text as none and
// an instant in one form.
class Service {
  values: Values = { title: "One", note: null, status: "open", due: null };
  repeats = false;
  // What the row has no field for, which an item made again gets all the same.
  omits: readonly string[] = [];
  fails: Fails | undefined;
  sent: Values[] = [];
  // What any run said of a conflict, which a later run no longer says.
  readonly conflicts: string[] = [];
  readonly held: Vendor = vendor();
  private at = harness.server.time;
  private down = false;
  private link = "v1";
  private isGone = false;

  constructor(journaled: boolean) {
    Object.assign(this.held, {
      kindType,
      kindFields: [...testFields, "due", "status"],
      journaled,
      finer: (row: Values, entry: Values) =>
        ["note", "status"].filter(
          (field) =>
            row[field] !== entry[field] &&
            coarser[row[field] ?? ""] === entry[field],
        ),
      occurrences: {
        of: (entry: Values) =>
          this.repeats ? (entry["due"] ?? undefined) : undefined,
        isShown: (row: Values, entry: Values) => row["due"] === entry["due"],
        dates: ["due"],
        completedBy: (row: Values) =>
          row["status"] === "done" ? ["status"] : [],
      },
      answer: (change: Change) => {
        this.take(change);
      },
      now: () => this.entry(),
      twoWayRead: (context: Parameters<NonNullable<Vendor["twoWayRead"]>>[0]) =>
        context.upsert(testType.id, this.isGone ? [] : [this.entry()]),
      gone: new Map<string, string>(),
      last: () => this.entry(),
      remaking: ({ item, statusAsAgreed }: Change) => {
        this.link = "v2";
        this.isGone = false;
        this.hold(
          Object.fromEntries(
            Object.keys(this.values)
              // It has the status as it was when the item went.
              .filter((field) => field !== "status" || statusAsAgreed !== true)
              .filter((field) => !this.omits.includes(field))
              .map((field) => [
                field,
                (item.properties[field] ?? null) as string | null,
              ]),
          ),
        );
      },
    });
  }

  entry(): Entry {
    return {
      source_id: this.link === "v1" ? "a:1" : "a:2",
      properties: { ...this.values, vendor_id: this.link },
      changed_at: new Date(this.at).toISOString(),
    };
  }

  // Later than what was done in Marfa before.
  set(values: Values): void {
    harness.server.advance(1000);
    this.at = harness.server.time;
    Object.assign(this.values, values);
  }

  private take({ item, changed, kind }: Change): void {
    if (kind === "trashed") {
      this.held.gone?.set(item.id, "v2");
      this.isGone = true;
      return;
    }
    const values = Object.fromEntries(
      [...changed].map((field) => [
        field,
        (item.properties[field] ?? null) as string | null,
      ]),
    );
    this.sent.push(values);
    const { fails } = this;
    this.fails = undefined;
    if (fails === "before") throw new Unreachable("not sent");
    this.hold(values);
    this.down = fails === "killed";
    if (fails === "after") throw new Unreachable("no answer");
  }

  // Each value as the service has it.
  private hold(values: Values): void {
    const taken = Object.fromEntries(
      Object.entries(values).map(([field, value]) => [
        field,
        value === null || value === ""
          ? null
          : (coarser[value] ?? inItsForm(value)),
      ]),
    );
    if (taken["status"] === "done" && this.repeats) {
      taken["status"] = "open";
      taken["due"] = this.next(taken["due"] ?? this.values["due"] ?? "");
    }
    this.set(taken);
  }

  next(due: string): string {
    return `day ${String(Number(due.slice(4)) + 1)}`;
  }

  async run(): Promise<void> {
    const { server } = harness;
    server.beforeAnswer = ({ method, path }) => {
      // A hold not let go keeps the next run from starting.
      if (this.down && !path.endsWith("/hold"))
        server.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
    };
    const code = await harness.twoWay(this.held);
    server.beforeAnswer = undefined;
    server.stopRefusing();
    expect(code, JSON.stringify(server.runs.at(-1))).toBe(this.down ? 1 : 0);
    this.conflicts.push(
      ...Object.keys(harness.problems()).filter((key) =>
        key.startsWith("conflict"),
      ),
    );
    this.down = false;
  }

  async runs(times = 3): Promise<void> {
    for (let run = 0; run < times; run += 1) await this.run();
  }

  // Changed in Marfa, and sent by a run that then fails so.
  async lose(values: Values, fails: Fails = "after"): Promise<void> {
    edit(values);
    this.fails = fails;
    await this.run();
  }
}

const row = () =>
  harness.server.rows.find(({ source_id }) =>
    ["a:1", "a:2"].includes(source_id ?? ""),
  );
const valueOf = (field: string): unknown => row()?.properties[field] ?? null;
function edit(values: Values): void {
  harness.server.advance(1000);
  harness.server.edit(row()?.id ?? "", values);
}
function settled(service: Service, values: Values, there = values): void {
  for (const [field, value] of Object.entries(values))
    expect([field, valueOf(field)]).toEqual([field, value]);
  expect(service.values).toMatchObject(there);
  expect(service.conflicts).toEqual([]);
  expect(harness.problems()).toEqual({});
  expect(harness.server.rows).toHaveLength(1);
}

describe.each([
  ["directly", false],
  ["through the journal", true],
])("a change sent %s without an answer", (_how, journaled) => {
  let service: Service;
  beforeEach(async () => {
    service = new Service(journaled);
    await service.runs(2);
  });

  describe.each<Fails>(["before", "after", "killed"])(
    "where the run failed %s",
    (fails) => {
      it.each([
        [{ note: "urgent" }, { note: "high" }],
        [{ status: "started" }, { status: "open" }],
        [{ status: "dropped" }, { status: "done" }],
      ])("keeps the finer %j on its row", async (finer, there) => {
        await service.lose(finer, fails);
        await service.runs();
        settled(service, finer, { ...service.values, ...there });
      });

      it.each(["2026-10-05T08:00:00Z", "2026-10-05T09:00:00+01:00"])(
        "takes %s for the instant that the service gives back",
        async (due) => {
          await service.lose({ due }, fails);
          service.set({ title: "Two" });
          await service.runs();
          settled(service, { due, title: "Two" }, { due: inItsForm(due) });
        },
      );

      it("takes an instant that is later by less than a millisecond for another", async () => {
        await service.lose({ due: "2026-10-05T08:00:00.123Z" }, fails);
        service.set({ due: "2026-10-05T08:00:00.123456Z" });
        await service.run();
        await service.run();
        expect(valueOf("due")).toBe("2026-10-05T08:00:00.123456Z");
        expect(service.values["due"]).toBe("2026-10-05T08:00:00.123456Z");
      });

      it.each([
        [{ note: "urgent" }, { note: null }],
        [{ status: "dropped" }, { status: "open" }],
        [{ title: "Two" }, { title: "One" }],
      ])("lets a person undo %j", async (finer, back) => {
        await service.lose(finer, fails);
        edit(back);
        await service.runs();
        settled(service, back);
      });

      it("takes a later change of the service's", async () => {
        await service.lose({ note: "urgent" }, fails);
        service.set({ note: "low" });
        await service.run();
        await service.run();
        expect(valueOf("note")).toBe("low");
        expect(service.values["note"]).toBe("low");
      });
    },
  );

  it("agrees on the last of several, some finer than the service states", async () => {
    await service.lose({ note: "high" }, "before");
    await service.lose({ note: "urgent" });
    await service.runs();
    settled(service, { note: "urgent" }, { note: "high" });
    edit({ note: null });
    await service.runs();
    settled(service, { note: null });
  });

  it.each(["before", "after"] as const)(
    "sends a finer value again where the service already held the coarser one and the run failed %s",
    async (fails) => {
      edit({ note: "high" });
      await service.runs(2);
      service.sent = [];
      await service.lose({ note: "urgent" }, fails);
      await service.runs();
      settled(service, { note: "urgent" }, { note: "high" });
      expect(service.sent).toEqual([{ note: "urgent" }, { note: "urgent" }]);
    },
  );

  it("agrees on a finer value where another field was edited since", async () => {
    await service.lose({ note: "urgent" });
    edit({ title: "Two" });
    await service.runs();
    settled(service, { note: "urgent", title: "Two" }, { note: "high" });
  });

  it.each([
    ["", "a text put back", "Words"],
    [null, "a text put back", "Words"],
    ["", "another text", "New words"],
  ])("emptied as %j keeps %s", async (emptied, _what, text) => {
    edit({ note: "Words" });
    await service.runs(2);
    await service.lose({ note: emptied });
    edit({ note: text });
    await service.runs();
    settled(service, { note: text });
  });

  it.each(["", null])(
    "emptied as %j ends empty on both sides",
    async (emptied) => {
      edit({ note: "Words" });
      await service.runs(2);
      await service.lose({ note: emptied });
      service.sent = [];
      await service.runs();
      expect(valueOf("note") ?? "").toBe("");
      expect(service.values["note"]).toBeNull();
      expect(harness.problems()).toEqual({});
      if (!journaled) expect(service.sent).toEqual([]);
    },
  );
});

it("takes no coarser word for the service's own, though the next edit came before a run read it", async () => {
  const service = new Service(false);
  await service.runs(2);
  for (const [first, then] of [
    ["urgent", "low"],
    ["urgent", null],
  ] as const) {
    edit({ note: first });
    await service.run();
    edit({ note: then });
    await service.runs();
    settled(service, { note: then });
  }
});

it("tells an emptied text from none by neither side's form", async () => {
  const service = new Service(false);
  await service.runs(2);
  for (const emptied of ["", null, ""]) edit({ note: emptied });
  await service.runs();
  expect(service.sent).toEqual([]);
  service.set({ note: "Theirs" });
  await service.run();
  settled(service, { note: "Theirs" });
});

describe.each([
  ["directly", false],
  ["through the journal", true],
])(
  "an item that goes to the bin and comes back, sent %s",
  (_what, journaled) => {
    const move = async (to: "trash" | "restore"): Promise<void> => {
      harness.server.advance(1000);
      harness.server[to](row()?.id ?? "");
      await service.runs(to === "trash" ? 2 : 3);
    };
    const newer = (): unknown =>
      (
        harness.server.agreements.get(row()?.id ?? "")?.record as
          Values | undefined
      )?.["newer"];
    let service: Service;
    beforeEach(async () => {
      service = new Service(journaled);
      service.values["note"] = "Words";
      await service.runs(2);
    });

    const instant = "2026-10-05T09:00:00+01:00";
    it.each<[Values, Values]>([
      [{ note: "" }, { note: null }],
      [{ note: "urgent" }, { note: "high" }],
      [{ status: "dropped" }, { status: "done" }],
      [{ due: instant }, { due: "2026-10-05T08:00:00.000Z" }],
    ])(
      "has nothing newer where the service took %j, which it holds as %j, without an answer",
      async (sent, there) => {
        await service.lose(sent);
        expect(service.values).toMatchObject(there);
        await move("trash");
        expect(newer()).toBeUndefined();
        await move("restore");
        settled(service, sent, there);
      },
    );

    it.each<[Values, Values]>([
      [{ note: "" }, { note: "Theirs" }],
      [{ note: "urgent" }, { note: "low" }],
      [{ status: "started" }, { status: "done" }],
      [{ due: instant }, { due: "2026-10-06T08:00:00.000Z" }],
    ])(
      "has what the service changed once it took %j without an answer: %j",
      async (sent, since) => {
        await service.lose(sent);
        service.set(since);
        await move("trash");
        expect(newer()).toMatchObject({ properties: since });
        await move("restore");
        for (const [field, value] of Object.entries(since))
          expect(valueOf(field)).toBe(value);
        expect(service.values).toMatchObject(since);
      },
    );

    it("keeps a word that the service reads back as another", async () => {
      Object.assign(service.held, {
        finer: undefined,
        readBack: { dropped: "done" },
      });
      await service.lose({ status: "dropped" });
      await move("trash");
      expect(newer()).toBeUndefined();
      await move("restore");
      settled(service, { status: "dropped" }, { status: "done" });
    });

    it("holds an empty text that the service states as no value", async () => {
      service.set({ note: "" });
      await service.runs(2);
      service.set({ note: null, title: "Two" });
      await move("trash");
      expect(newer()).toMatchObject({ properties: { title: "Two" } });
      expect(newer()).not.toHaveProperty("properties.note");
      await move("restore");
      settled(service, { title: "Two" });
    });
  },
);

describe("one occurrence of an item that repeats", () => {
  let service: Service;
  beforeEach(async () => {
    service = new Service(false);
    service.repeats = true;
    service.values["due"] = "day 1";
    await service.runs(2);
  });
  const completions = (): number =>
    service.sent.filter(({ status }) => status === "done").length;
  const said = (): string => String(harness.server.runs.at(-1)?.summary);

  it.each<[string, Fails | undefined, number]>([
    ["once", undefined, 1],
    ["once where the answer is lost", "after", 1],
    ["once where the run is killed", "killed", 1],
    ["once a later run gets through", "before", 2],
  ])("is completed %s, and then the next", async (_what, fails, sends) => {
    for (const day of ["day 2", "day 3"]) {
      service.sent = [];
      if (fails === undefined) edit({ status: "done" });
      else await service.lose({ status: "done" }, fails);
      await service.runs();
      settled(service, { status: "open", due: day });
      expect(completions()).toBe(sends);
    }
  });

  it("is not completed again where the service is past it, as a run reads it or right before the write", async () => {
    edit({ status: "done", title: "Two" });
    service.set({ due: "day 2" });
    await service.runs();
    settled(service, { status: "open", due: "day 2", title: "Two" });

    edit({ status: "done", title: "Three" });
    let isRead = false;
    service.held.now = () => {
      if (!isRead) service.set({ due: "day 3" });
      isRead = true;
      return service.entry();
    };
    await service.runs();
    settled(service, { status: "open", due: "day 3", title: "Three" });
    expect(completions()).toBe(0);
  });

  it("is completed on the date a person moved it to, whether that landed or not", async () => {
    edit({ due: "day 5" });
    await service.run();
    edit({ status: "done" });
    await service.runs();
    settled(service, { status: "open", due: "day 6" });
    await service.lose({ due: "day 8" });
    edit({ status: "done" });
    await service.runs();
    settled(service, { status: "open", due: "day 9" });
    await service.lose({ due: "day 12", status: "done" }, "before");
    await service.runs();
    settled(service, { status: "open", due: "day 13" });
  });

  it.each<[string, Fails | undefined]>([
    ["taken", undefined],
    ["taken without an answer", "after"],
    ["taken by a run that was then killed", "killed"],
    ["not taken", "before"],
  ])(
    "is completed on the last date that a person gave it, where the one before was %s",
    async (_what, fails) => {
      if (fails === undefined) {
        edit({ due: "day 5" });
        await service.run();
      } else await service.lose({ due: "day 5" }, fails);
      edit({ due: "day 8", status: "done" });
      await service.runs();
      settled(service, { status: "open", due: "day 9" });
      expect(completions()).toBe(1);
      expect(said()).not.toContain("was completed");
    },
  );

  it.each<[string, Fails | undefined, Values, string]>([
    ["was completed", undefined, { status: "done" }, "for day 1"],
    ["lost its answer", "before", { status: "done" }, "for day 1"],
  ])(
    "is named in the run's report where the item %s and is at another date",
    async (_what, fails, values, then) => {
      if (fails === undefined) edit(values);
      else await service.lose(values, fails);
      service.set({ due: "day 4" });
      service.sent = [];
      await service.run();
      expect(said()).toContain(
        `${row()?.id ?? ""} was completed in Marfa ${then}, but the vendor has it at day 4, so no completion is sent now`,
      );
      await service.run();
      expect(said()).not.toContain("was completed");
      settled(service, { status: "open", due: "day 4" });
      expect(completions()).toBe(0);
    },
  );

  const copies = () =>
    harness.server.rows.filter((one) =>
      harness.server.tags.get(one.id)?.includes("conflicted-copy"),
    );

  describe("keeps the date that a person set", () => {
    beforeEach(() => {
      service.held.conflictedCopy = { create: false };
    });

    it.each([
      ["in the edit that completes it", false],
      ["before that, in an edit that waited while the service was down", true],
    ])(
      "%s, as a copy where the service completed it later",
      async (_what, waits) => {
        if (waits) await service.lose({ due: "day 20" }, "before");
        edit({ status: "done", ...(!waits && { due: "day 20" }) });
        service.set({ due: "day 2" });
        await service.runs();
        expect(service.values).toMatchObject({ status: "open", due: "day 2" });
        expect([valueOf("status"), valueOf("due")]).toEqual(["open", "day 2"]);
        expect(copies().map(({ properties }) => properties["due"])).toEqual([
          "day 20",
        ]);
        expect(completions()).toBe(0);
      },
    );

    it("at the service, where that completed it earlier", async () => {
      service.set({ due: "day 2" });
      edit({ due: "day 20", status: "done" });
      await service.runs();
      expect(service.values).toMatchObject({ status: "open", due: "day 20" });
      expect([valueOf("status"), valueOf("due")]).toEqual(["open", "day 20"]);
      expect(service.conflicts).toEqual([
        expect.stringContaining("conflict-kept:"),
      ]);
      expect(copies()).toEqual([]);
      expect(completions()).toBe(0);
    });
  });

  it("is not completed by the next tick, made before a run read the next date onto the row", async () => {
    service.held.now = () => {
      service.held.now = () => service.entry();
      service.set({ due: "day 2" });
      return service.entry();
    };
    edit({ status: "done" });
    await service.run();
    expect([valueOf("status"), valueOf("due")]).toEqual(["open", "day 1"]);
    edit({ status: "done" });
    await service.runs();
    settled(service, { status: "open", due: "day 2" });
    expect(completions()).toBe(0);
  });

  it("is refused with a date that the kind doesn't hold", () => {
    Object.assign(service.held.occurrences ?? {}, { dates: ["due", "zone"] });
    expect(() => {
      checkDefinition(twoWayConnector(service.held));
    }).toThrow(
      "the dates of test.entry's occurrences among its fields, where zone is not",
    );
  });

  it("fails the run where the connector names its date as what completes it", async () => {
    Object.assign(service.held.occurrences ?? {}, {
      completedBy: () => ["status", "due"],
    });
    edit({ status: "done" });
    expect(await harness.twoWay(service.held)).toBe(1);
    expect(harness.server.runs.at(-1)?.error).toContain("due is a date");
    expect(service.sent).toEqual([]);
  });

  it("is not completed where the service moved back from the date that it was sent", async () => {
    edit({ due: "day 5" });
    await service.run();
    service.set({ due: "day 1" });
    edit({ status: "done" });
    await service.run();
    expect(said()).toContain("was completed in Marfa for day 5");
    await service.runs();
    settled(service, { status: "open", due: "day 1" });
    expect(completions()).toBe(0);
  });

  it.each<[string, Fails | undefined, number]>([
    ["answered", undefined, 2],
    ["not answered", "after", 2],
    ["taken by a run that was then killed", "killed", 2],
    ["not taken", "before", 2],
  ])(
    "is completed on a new date though the row was reopened since one %s",
    async (_what, fails, sends) => {
      if (fails === undefined) {
        edit({ status: "done" });
        await service.run();
      } else await service.lose({ status: "done" }, fails);
      edit({ status: "open" });
      edit({ due: "day 9" });
      edit({ status: "done" });
      await service.runs();
      expect(service.values).toMatchObject({ status: "open", due: "day 10" });
      expect([valueOf("status"), valueOf("due")]).toEqual(["open", "day 10"]);
      expect(completions()).toBe(sends);
    },
  );

  it("is completed once where the row was reopened and completed again on the same date", async () => {
    edit({ status: "done" });
    await service.run();
    edit({ status: "open" });
    edit({ status: "done" });
    await service.runs();
    settled(service, { status: "open", due: "day 2" });
    expect(completions()).toBe(1);
  });

  it("is not completed on the service's date by a tick made while a run settles another", async () => {
    service.held.conflictedCopy = { create: false };
    edit({ due: "day 20" });
    service.held.now = () => {
      service.held.now = () => service.entry();
      edit({ status: "done" });
      service.set({ due: "day 2" });
      return service.entry();
    };
    await service.runs();
    expect(service.values).toMatchObject({ status: "open", due: "day 2" });
    expect([valueOf("status"), valueOf("due")]).toEqual(["open", "day 2"]);
    expect(copies().map(({ properties }) => properties["due"])).toEqual([
      "day 20",
    ]);
    expect(completions()).toBe(0);
  });

  it("is not completed on the date that the service answers another edit with", async () => {
    const answers = service.held.answer;
    service.held.answer = (change) => {
      service.held.answer = answers;
      answers?.(change);
      edit({ status: "done" });
      service.set({ due: "day 2" });
      return service.entry();
    };
    edit({ title: "Two" });
    await service.runs();
    settled(service, { status: "open", due: "day 2", title: "Two" });
    expect(completions()).toBe(0);
  });

  it("keeps a date that a person sets once the completion was sent", async () => {
    edit({ status: "done" });
    await service.run();
    edit({ due: "day 9" });
    await service.runs();
    expect(valueOf("due")).toBe("day 9");
    expect(service.values).toMatchObject({ due: "day 9", status: "open" });
    expect(completions()).toBe(1);
  });

  it.each([
    ["at a restore", true],
    ["right before a write", false],
  ])(
    "is written once more at most where Marfa refuses the row %s",
    async (_what, isBinned) => {
      const { server } = harness;
      const { id } = row() ?? { id: "" };
      if (isBinned) {
        service.set({ due: "day 2" });
        server.advance(1000);
        server.trash(id);
        await service.run();
        edit({ due: "day 20", status: "done" });
        server.restore(id);
      } else {
        edit({ due: "day 20", status: "done" });
        service.held.now = () => {
          // Earlier than the person's own date, which stands.
          service.values["due"] = "day 2";
          return service.entry();
        };
      }
      let asked = 0;
      server.refuseWhere(
        `PATCH /items/${id}`,
        () => (asked += 1) <= 100,
        400,
        "invalid_properties",
      );
      await harness.twoWay(service.held);
      expect(asked).toBeGreaterThan(0);
      expect(asked).toBeLessThanOrEqual(2);
      server.stopRefusing();
      await service.runs();
      expect(service.values).toMatchObject({ status: "open", due: "day 20" });
      expect([valueOf("status"), valueOf("due")]).toEqual(["open", "day 20"]);
      expect(completions()).toBe(0);
    },
  );

  it("is completed through the bin where the service gave it another time on the same day", async () => {
    const dayOf = ({ due }: Values): number =>
      Math.floor(Number(due?.slice("day ".length)));
    Object.assign(service.held.occurrences ?? {}, {
      isShown: (one: Values, entry: Values) => dayOf(one) === dayOf(entry),
    });
    const { server } = harness;
    const { id } = row() ?? { id: "" };
    service.set({ due: "day 1.5" });
    edit({ status: "done" });
    server.trash(id);
    await service.run();
    server.restore(id);
    await service.runs();
    settled(service, { status: "open", due: "day 2.5" });
  });

  it("is completed where the item doesn't repeat, though its date moved", async () => {
    service.repeats = false;
    await service.run();
    edit({ status: "done" });
    service.set({ due: "day 2" });
    await service.runs();
    settled(service, { status: "done", due: "day 2" });
  });
});

describe("an item that doesn't repeat, of a kind whose items can", () => {
  let service: Service;
  beforeEach(async () => {
    service = new Service(false);
    service.values["due"] = "day 1";
    await service.runs(2);
  });

  it.each(
    ["done", "dropped"].flatMap((status) =>
      ["before its trash", "in the bin", "after the restore"].map(
        (when) => [status, when] as const,
      ),
    ),
  )(
    "keeps the word %s that a person set %s, where the service had given it a new date",
    async (status, when) => {
      const { server } = harness;
      const { id } = row() ?? { id: "" };
      const acts = (now: string): void => {
        if (now === when) edit({ status });
      };
      service.set({ due: "day 2" });
      acts("before its trash");
      server.advance(1000);
      server.trash(id);
      await service.run();
      acts("in the bin");
      server.advance(1000);
      server.restore(id);
      acts("after the restore");
      await service.runs();
      settled(
        service,
        { status, due: "day 2" },
        { status: "done", due: "day 2" },
      );
    },
  );

  it("stays open where somebody reopened it at the service after a person completed it again on a new date", async () => {
    edit({ status: "done" });
    await service.run();
    edit({ status: "open" });
    edit({ due: "day 9" });
    edit({ status: "done" });
    service.set({ status: "open" });
    await service.runs();
    settled(service, { status: "open", due: "day 9" });
  });
});

describe("an agreement saved by the last release", () => {
  const emptied = createHash("sha1").update('""').digest("hex").slice(0, 16);
  type Marks = Record<string, unknown>;
  const saved = (): Record<string, Marks | undefined> =>
    harness.server.agreements.get(row()?.id ?? "")?.record as Record<
      string,
      Marks | undefined
    >;

  it("holds an emptied text that no run takes for an edit", async () => {
    const service = new Service(false);
    await service.runs(2);
    edit({ note: "" });
    await service.runs(2);
    for (const side of ["vendor", "marfa"])
      Object.assign(saved()[side] ?? {}, { note: emptied });
    service.sent = [];
    service.set({ note: "Theirs" });
    await service.runs();
    expect(service.sent).toEqual([]);
    settled(service, { note: "Theirs" });
  });

  it("holds an emptied text that was sent, which a person then replaced", async () => {
    const service = new Service(false);
    service.values["note"] = "Words";
    await service.runs(2);
    await service.lose({ note: "" });
    saved()["sent"] = { note: [emptied] };
    Object.assign(saved()["edited"] ?? {}, { note: emptied });
    edit({ note: "New words" });
    await service.runs();
    settled(service, { note: "New words" });
  });

  it.each([
    [{ note: "urgent" }, undefined, { note: "urgent" }],
    [{ status: "dropped" }, undefined, { status: "dropped" }],
    [{ status: "dropped" }, { status: "open" }, { status: "open" }],
  ])(
    "holds the mark alone of %j, and a person set %j since",
    async (finer, since, ends) => {
      const service = new Service(false);
      await service.runs(2);
      await service.lose(finer);
      const sent = saved()["sent"] ?? {};
      for (const [field, values] of Object.entries(sent))
        sent[field] = (values as unknown[]).map((one) =>
          Array.isArray(one) ? (one as unknown[])[0] : one,
        );
      if (since !== undefined) edit(since);
      await service.runs();
      for (const [field, value] of Object.entries(ends))
        expect(valueOf(field)).toBe(value);
      expect(harness.problems()).toEqual({});
    },
  );

  it("names no occurrence, and a completion without an answer doesn't go again", async () => {
    const service = new Service(false);
    service.repeats = true;
    service.values["due"] = "day 1";
    await service.runs(2);
    await service.lose({ status: "done" });
    delete saved()["occurrence"];
    await service.runs();
    settled(service, { status: "open", due: "day 2" });
  });

  it("names no occurrence, and a completion that the service never took is sent after another edit", async () => {
    const service = new Service(false);
    service.repeats = true;
    service.values["due"] = "day 1";
    await service.runs(2);
    await service.lose({ status: "done" }, "before");
    delete saved()["occurrence"];
    edit({ title: "Two" });
    await service.runs();
    settled(service, { status: "open", due: "day 2", title: "Two" });
  });

  it("names no occurrence, and the date is on the row that the completion was not for", async () => {
    const service = new Service(false);
    service.repeats = true;
    service.values["due"] = "day 1";
    await service.runs(2);
    await service.lose({ status: "done" }, "before");
    // The last release read the next date onto the row beside the completion.
    service.set({ due: "day 2" });
    edit({ due: "day 2" });
    const { vendor: theirs, marfa } = saved();
    delete saved()["occurrence"];
    const day = createHash("sha1").update('"day 2"').digest("hex").slice(0, 16);
    Object.assign(theirs ?? {}, { due: day });
    Object.assign(marfa ?? {}, { due: day });
    Object.assign(saved(), { changedAt: service.entry().changed_at });
    await service.runs();
    settled(service, { status: "open", due: "day 2" });
  });
});

// Onto a type of the owner's, with no date.
function mapOntoOther(): void {
  const { server } = harness;
  server.types.set(testType.id, { ...kindType });
  server.installType({
    id: "my.entry",
    fields: {
      title: { type: "string" },
      progress: {
        type: "status",
        status_values: [
          { value: "open", group: "not_started" },
          { value: "done", group: "completed" },
          { value: "dropped", group: "canceled" },
        ],
      },
    },
  });
  server.mapping.version = 1;
  server.mapping.kinds["entry"] = {
    enabled: true,
    target_type: "my.entry",
    fields: { title: { from: "title" }, progress: { from: "status" } },
  };
  server.saveMapping();
}

it("completes an item that starts to repeat on its date, though its row has none", async () => {
  const service = new Service(false);
  service.values["due"] = "day 1";
  mapOntoOther();
  await service.runs(2);
  service.repeats = true;
  service.set({ title: "Two" });
  edit({ progress: "done" });
  await service.runs();
  settled(
    service,
    { title: "Two", progress: "open" },
    { title: "Two", status: "open", due: "day 2" },
  );
});

describe("a repeating item that is binned while its row has no date", () => {
  let service: Service;
  beforeEach(async () => {
    service = new Service(false);
    service.repeats = true;
    service.values["due"] = "day 1";
    service.omits = ["due"];
    mapOntoOther();
    await service.runs(2);
  });

  it("is not completed on its next date, though a later reading before the trash was an older one", async () => {
    const { server } = harness;
    const before = service.entry();
    service.set({ due: "day 2" });
    const answers = service.held.answer;
    service.held.answer = () => {
      throw new Unreachable("no answer");
    };
    server.advance(1000);
    server.trash(row()?.id ?? "");
    await service.run();
    service.held.answer = answers;
    service.held.last = () => before;
    service.held.twoWayRead = (context) => context.upsert(testType.id, []);
    await service.run();
    server.advance(1000);
    server.restore(row()?.id ?? "");
    edit({ progress: "done" });
    await service.runs();
    expect(service.sent).toEqual([]);
    expect(service.values).toMatchObject({ status: "open", due: "day 2" });
    expect(valueOf("progress")).toBe("open");
  });

  it("says what a restore waits for", async () => {
    const { server } = harness;
    const { id } = row() ?? { id: "" };
    service.set({ due: "day 2" });
    server.advance(1000);
    server.trash(id);
    await service.run();
    edit({ progress: "done" });
    server.restore(id);
    server.refuseWhere(
      `PATCH /items/${id}`,
      () => true,
      409,
      "version_conflict",
    );
    await harness.twoWay(service.held);
    expect(harness.problems()).toEqual({
      [`restore-waits:${id}`]: `the restore of ${id} waits for the next run, since the vendor took it on to another occurrence just before its trash, and that could not be written to it in this one`,
    });
    server.stopRefusing();
    await service.runs();
    settled(service, { progress: "open" }, { status: "open", due: "day 2" });
  });
});

it("keeps a finer status on another type of the owner's, and lets a person undo it", async () => {
  const service = new Service(false);
  mapOntoOther();
  await service.runs(2);
  await service.lose({ progress: "dropped" });
  expect(service.values["status"]).toBe("done");
  await service.runs();
  settled(service, { progress: "dropped" }, { status: "done" });
  await service.lose({ progress: "open" });
  await service.lose({ progress: "dropped" });
  edit({ progress: "open" });
  await service.runs();
  settled(service, { progress: "open" }, { status: "open" });
});
