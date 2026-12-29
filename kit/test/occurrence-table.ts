import { describe, expect, it } from "vitest";
import {
  dayAfter,
  firstDay,
  mapOntoTask,
  type RepeatingItem,
} from "./repeating-sequences.js";

/** An item that repeats, whose service reads its date in a zone that can move. */
export interface DatedItem extends RepeatingItem {
  readonly moveZone: () => void;
}

const setDay = "2026-10-20";
const nextDay = dayAfter(firstDay);
const everyField = ["title", "status", "due_at", "precision", "timezone"];
const withoutZone = ["title", "status", "due_at"];
const withoutDate = ["title", "status"];

interface Case {
  readonly from?: readonly string[];
  // Once the person completed the row, and before the run.
  readonly to?: readonly string[];
  readonly isZoneMoved?: true;
}

const changes: Readonly<Record<string, Case>> = {
  "nothing changes": {},
  "the zone moves": { isZoneMoved: true },
  "the mapping leaves the zone out": { from: withoutZone },
  "the mapping leaves the zone out, which moves": {
    from: withoutZone,
    isZoneMoved: true,
  },
};
const mappings: Readonly<Record<string, Case>> = {
  "the mapping leaves the date out": { from: withoutDate },
  "the mapping leaves the date out, and the zone moves": {
    from: withoutDate,
    isZoneMoved: true,
  },
  "the mapping takes the date in": { from: withoutDate, to: everyField },
  "the mapping takes the date in without its zone, which moves": {
    from: withoutDate,
    to: withoutZone,
    isZoneMoved: true,
  },
  "the mapping lets the date go": { from: everyField, to: withoutDate },
};

const paths = ["answered", "without an answer", "killed"] as const;

/** Completes the item once, whatever form its date has on either side. */
export function completesOnceInEveryForm(
  kind: string,
  there: Readonly<Record<string, () => Promise<DatedItem>>>,
  written: Readonly<Record<string, (day: string) => Record<string, unknown>>>,
): void {
  const completes = async (
    make: () => Promise<DatedItem>,
    { from, to, isZoneMoved }: Case,
    path: (typeof paths)[number] | "completed there as well",
    date: Record<string, unknown> = {},
  ): Promise<void> => {
    const item = await make();
    const { marfa } = item;
    const run = async (losesAnswers = false): Promise<void> => {
      marfa.advance(60_000);
      await item.run(losesAnswers);
    };
    try {
      if (from !== undefined) mapOntoTask(marfa, kind, from);
      await run();
      marfa.advance(60_000);
      marfa.edit(item.row().id, { ...date, status: "completed" });
      marfa.advance(60_000);
      if (to !== undefined) mapOntoTask(marfa, kind, to);
      if (isZoneMoved === true) item.moveZone();
      if (path === "completed there as well") item.completeThere();
      if (path === "without an answer") {
        await run(true);
        await run(true);
      } else if (path === "killed") {
        const sends = item.sends();
        marfa.beforeAnswer = ({ method, path: asked }) => {
          // A hold not let go keeps the next run from starting.
          if (asked.endsWith("/hold") || item.sends() === sends) return;
          marfa.refuseWhere(
            `${method} ${asked}`,
            () => true,
            503,
            "unavailable",
          );
        };
        await run();
        marfa.beforeAnswer = undefined;
        marfa.stopRefusing();
      }
      for (let runs = 0; runs < 3; runs += 1) await run();
      const isSet = Object.keys(date).length > 0;
      const day = isSet ? setDay : firstDay;
      expect(item.completed()).toEqual(
        path === "completed there as well" ? [] : [day],
      );
      expect(item.there()).toMatchObject({ day: dayAfter(day), isOpen: true });
      const row = item.row();
      expect(row.properties["status"]).toBe("not_started");
      if ((to ?? from)?.includes("due_at") !== false)
        expect(item.dayOf(row)).toBe(dayAfter(day));
      const copies = marfa.rows.filter(({ id }) =>
        marfa.tags.get(id)?.includes("conflicted-copy"),
      );
      // Which of a date and its completion landed isn't known after a kill, so
      // the date is kept beside the row.
      if (!(isSet && path === "killed")) expect(copies).toEqual([]);
    } finally {
      await item.close();
    }
  };
  const casesOf = (
    all: Readonly<Record<string, Case>>,
    on: readonly string[],
  ) => Object.keys(all).flatMap((change) => on.map((path) => [change, path]));

  describe.each(Object.keys(there))("%s", (form) => {
    const make = there[form];
    if (make === undefined) throw new Error(`no ${form}`);
    const all = { ...changes, ...mappings };
    it.each(casesOf(all, [...paths, "completed there as well"]))(
      "is completed once where %s, %s",
      async (change, path) => {
        await completes(make, all[change] ?? {}, path as "killed");
      },
    );
    describe.each(Object.keys(written))("set as %s", (as) => {
      it.each(casesOf(changes, paths))(
        "is completed on that day once where %s, %s",
        async (change, path) => {
          await completes(
            make,
            changes[change] ?? {},
            path as "killed",
            written[as]?.(setDay),
          );
        },
      );
    });
  });
}

type Edits = readonly (readonly [
  string,
  (item: DatedItem) => Record<string, unknown>,
])[];
const tick = ["completes it", () => ({ status: "completed" })] as const;
const untick = ["reopens it", () => ({ status: "not_started" })] as const;
const move = [
  "sets another day",
  (item: DatedItem) => item.dateOn(setDay),
] as const;
const zone = [
  "changes its zone",
  () => ({ timezone: "America/New_York" }),
] as const;

/** Completes a day only for a completion that a person made for it. */
export function completesNoOtherDay(
  kind: string,
  make: () => Promise<DatedItem>,
): void {
  const using = async (
    use: (
      item: DatedItem,
      edit: (properties: Record<string, unknown>) => void,
      run: () => Promise<void>,
    ) => Promise<void>,
  ): Promise<void> => {
    const item = await make();
    const { marfa } = item;
    try {
      await use(
        item,
        (properties) => {
          marfa.advance(60_000);
          marfa.edit(item.row().id, properties);
        },
        async () => {
          marfa.advance(60_000);
          await item.run(false);
        },
      );
    } finally {
      await item.close();
    }
  };
  const ends = (item: DatedItem, completed: string[], day: string): void => {
    expect(item.completed()).toEqual(completed);
    expect(item.there()).toMatchObject({ day, isOpen: true });
    expect(item.row().properties["status"]).toBe("not_started");
  };

  const cases: readonly (readonly [Edits, string[], string])[] = [
    [[untick, tick, move], [firstDay], setDay],
    [[move], [firstDay], setDay],
    [[untick, zone, tick], [firstDay], nextDay],
    // The witnesses: a completion of the day that was set.
    [[untick, move, tick], [firstDay, setDay], dayAfter(setDay)],
    [[move, untick, tick], [firstDay, setDay], dayAfter(setDay)],
  ];
  it.each(
    cases.map(
      ([edits, ...rest]) =>
        [edits.map(([what]) => what).join(", "), edits, ...rest] as const,
    ),
  )(
    "once a completion was sent, where a person %s",
    async (_what, edits, completed, day) => {
      await using(async (item, edit, run) => {
        await run();
        edit({ status: "completed" });
        await run();
        for (const [, properties] of edits) edit(properties(item));
        await run();
        await run();
        ends(item, completed, day);
        expect(item.dayOf(item.row())).toBe(day);
      });
    },
  );

  it("where it was completed right after another edit while a run was under way, and moved later", async () => {
    await using(async (item, edit, run) => {
      const { marfa } = item;
      await run();
      edit({ title: "One" });
      marfa.beforeAnswer = ({ method, path }) => {
        // The run has read the log, and not yet the row.
        if (method !== "GET" || !path.endsWith("/agreements")) return;
        marfa.beforeAnswer = undefined;
        edit({ title: "Two" });
        edit({ status: "completed" });
      };
      await run();
      expect(item.completed()).toEqual([firstDay]);
      edit(item.dateOn(setDay));
      await run();
      await run();
      ends(item, [firstDay], setDay);
    });
  });

  it.each([
    ["with its date", everyField],
    ["without its date", withoutDate],
  ])(
    "and the next one too, where a run stopped right after it wrote the row %s",
    async (_what, fields) => {
      await using(async (item, edit, run) => {
        const { marfa } = item;
        mapOntoTask(marfa, kind, fields);
        await run();
        edit({ status: "completed" });
        await run();
        marfa.beforeAnswer = ({ method, path }) => {
          // A hold not let go keeps the next run from starting.
          if (
            path.endsWith("/hold") ||
            item.row().properties["status"] === "completed"
          )
            return;
          marfa.refuseWhere(
            `${method} ${path}`,
            () => true,
            503,
            "unavailable",
          );
        };
        await run();
        marfa.beforeAnswer = undefined;
        marfa.stopRefusing();
        ends(item, [firstDay], nextDay);
        edit({ status: "completed" });
        await run();
        await run();
        ends(item, [firstDay, nextDay], dayAfter(nextDay));
      });
    },
  );
}

/** Bins an item that is due once and restores it: a person's edit counts, whenever it was made, and so does what changed at the service before the trash. */
export function keepsEditsThroughTheBin(
  make: () => Promise<DatedItem>,
  // Each with whether the service then has the item open.
  edits: Readonly<Record<string, readonly [Record<string, unknown>, boolean]>>,
): void {
  const whens = [
    "before the trash",
    "in the bin",
    "after the restore",
    "after the restore and a run",
  ] as const;
  const changes = {
    "sets another day": { day: setDay },
    "renames it": { title: "Theirs" },
  };
  it.each(
    Object.entries(changes).flatMap(([what, change]) =>
      Object.entries(edits).flatMap(([edit, [properties, isOpen]]) =>
        whens.map(
          (when) => [what, edit, when, change, properties, isOpen] as const,
        ),
      ),
    ),
  )(
    "where somebody %s at the service, and a person %s %s",
    async (_what, _edit, when, change, properties, isOpen) => {
      const item = await make();
      const { marfa } = item;
      const tick = (): void => {
        marfa.advance(60_000);
      };
      const run = async (): Promise<void> => {
        tick();
        expect(await item.run(false)).toBe(0);
        tick();
      };
      try {
        await run();
        const { id } = item.row();
        const acts = (now: (typeof whens)[number]): void => {
          if (now === when) marfa.edit(id, properties);
          tick();
        };
        item.editThere(change);
        tick();
        acts("before the trash");
        marfa.trash(id);
        await run();
        acts("in the bin");
        marfa.restore(id);
        tick();
        acts("after the restore");
        await run();
        acts("after the restore and a run");
        for (let runs = 0; runs < 3; runs += 1) await run();
        const row = marfa.byId(id);
        expect(row.properties).toMatchObject({
          status: "not_started",
          ...properties,
        });
        const day = item.dayOf(row);
        expect(day).toBe(
          properties["due_at"] === undefined && "day" in change
            ? setDay
            : item.dayOf({
                ...row,
                properties: { due_at: firstDay, ...properties },
              }),
        );
        expect(item.there()).toEqual({
          day,
          title: row.properties["title"],
          isOpen,
        });
        if ("title" in change)
          expect(row.properties["title"]).toBe(change.title);
        expect(
          marfa.rows.filter((one) =>
            marfa.tags.get(one.id)?.includes("conflicted-copy"),
          ),
        ).toEqual([]);
      } finally {
        await item.close();
      }
    },
  );
}

type Step =
  | "run"
  | "unanswered run"
  | "ticked"
  | "completed there"
  | "binned"
  | "restored";

/** Bins the item and restores it: a completion still counts for its own day alone. */
export function completesOnceThroughTheBin(
  kind: string,
  make: () => Promise<DatedItem>,
): void {
  const trash: readonly Step[] = ["binned", "run", "restored"];
  // `isNoted` where the report says that a completion wasn't sent.
  const cases: readonly {
    steps: readonly Step[];
    completes: number;
    isNoted?: true;
  }[] = [
    { steps: trash, completes: 0 },
    { steps: ["ticked", ...trash], completes: 1 },
    { steps: [...trash, "ticked"], completes: 1 },
    { steps: ["completed there", ...trash], completes: 0 },
    {
      steps: ["completed there", ...trash, "run", "run", "ticked"],
      completes: 1,
    },
    {
      steps: ["completed there", "ticked", ...trash],
      completes: 0,
      isNoted: true,
    },
    {
      steps: ["ticked", "completed there", ...trash],
      completes: 0,
      isNoted: true,
    },
    {
      steps: ["completed there", ...trash, "ticked"],
      completes: 0,
      isNoted: true,
    },
    { steps: ["ticked", "run", ...trash], completes: 1 },
    {
      steps: ["ticked", "unanswered run", ...trash],
      completes: 1,
      isNoted: true,
    },
  ];
  describe.each([
    ["with every field", undefined],
    ["with its date alone", withoutZone],
    ["without its date", withoutDate],
  ])("%s", (_what, fields) => {
    it.each(cases.map((one) => [one.steps.join(", "), one] as const))(
      "%s",
      async (_steps, { steps, completes, isNoted = false }) => {
        const item = await make();
        const { marfa } = item;
        const isDated = fields?.includes("due_at") !== false;
        const run = (losesAnswers = false) => item.run(losesAnswers);
        try {
          if (fields !== undefined) mapOntoTask(marfa, kind, fields);
          await run();
          const { id } = item.row();
          const act: Record<Step, () => unknown> = {
            run,
            "unanswered run": () => run(true),
            ticked: () => {
              marfa.edit(id, { status: "completed" });
            },
            "completed there": item.completeThere,
            binned: () => {
              marfa.trash(id);
            },
            restored: () => {
              marfa.restore(id);
            },
          };
          for (const step of steps) {
            marfa.advance(60_000);
            await act[step]();
          }
          marfa.advance(60_000);
          await run();
          expect(
            [...marfa.problems.values()]
              .flatMap((problems) => Object.keys(problems))
              .filter((key) => key.startsWith("restore-waits")),
          ).toEqual([]);
          for (let runs = 0; runs < 2; runs += 1) {
            marfa.advance(60_000);
            await run();
          }
          expect(item.completed()).toHaveLength(completes);
          const row = marfa.byId(id);
          expect(row).toMatchObject({
            state: "active",
            properties: { status: "not_started" },
          });
          const moves = completes + (steps.includes("completed there") ? 1 : 0);
          if (isDated)
            expect(item.dayOf(row)).toBe(
              [firstDay, nextDay, dayAfter(nextDay)][moves],
            );
          expect(
            marfa.runs.some(({ summary }) =>
              String(summary).includes("was completed in Marfa"),
            ),
          ).toBe(isNoted);
        } finally {
          await item.close();
        }
      },
    );
  });
}
