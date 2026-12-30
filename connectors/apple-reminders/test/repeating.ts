import type { DatedItem } from "../../../kit/test/occurrence-table.js";
import { firstDay } from "../../../kit/test/repeating-sequences.js";
import type { Row } from "../../../kit/test/scripted-server.js";
import { reminderKey } from "../src/rows.js";
import { world } from "./world.js";

interface Form {
  readonly time: string | null;
  readonly timeZone: string | null;
}
const eight: Form = { time: "08:00", timeZone: "Etc/UTC" };

/** A reminder due on the first day only, which Reminders can delete for good at once. */
export const dueOnce = (isForgotten = false): Promise<DatedItem> =>
  repeating(eight, { isOnce: true, isForgotten });

/** A reminder that repeats each day from the first, with its due date in this form. */
export async function repeating(
  form = eight,
  { isOnce = false, isForgotten = false } = {},
): Promise<DatedItem> {
  const dueOn = (date: string) => ({ date, ...form });
  const w = await world();
  const { marfa, bridge } = w;
  bridge.wall = () => marfa.time;
  const { id } = bridge.reminder("Daily", w.inbox, {
    repeat: isOnce ? null : [{ frequency: 0, interval: 1 }],
    due: dueOn(firstDay),
  });
  let rowId: string | undefined;
  const row = () => {
    rowId ??= marfa.rows.find(
      ({ source_id: key }) => key === reminderKey(id),
    )?.id;
    if (rowId === undefined) throw new Error("no row");
    return marfa.byId(rowId);
  };
  let last = bridge.reminders.get(id);
  // Made again under another ID by a restore, and as it was while it's deleted.
  const there = () => {
    const link = rowId === undefined ? id : row().properties["reminder_id"];
    last = bridge.reminders.get(String(link)) ?? last;
    if (last === undefined) throw new Error("no reminder");
    return last;
  };
  // Reminders keeps a completed copy of each occurrence.
  const copies = () =>
    [...bridge.reminders.values()].filter(({ completed }) => completed);
  const onPhone = new Set<string>();
  const deletes = /\/delete$/;
  let fails: "dropNext" | "loseNext" | undefined;
  return {
    marfa,
    isOnce,
    row,
    // A time on the day is read in London, where a day starts an hour early.
    dayOf: ({ properties: { due_at: due } }: Row) =>
      typeof due !== "string"
        ? undefined
        : due.length === 10
          ? due
          : new Date(Date.parse(due) + 3_600_000).toISOString().slice(0, 10),
    dateOn: (day) => ({ due_at: `${day}T08:00:00.000Z` }),
    there: () => ({
      day: there().due?.date ?? "",
      title: there().title ?? "",
      isOpen: !there().completed,
    }),
    completeThere: () => {
      const before = new Set(copies());
      bridge.completeOnPhone(there().id);
      for (const copy of copies()) if (!before.has(copy)) onPhone.add(copy.id);
    },
    editThere: (change) => {
      bridge.edit(
        there().id,
        "day" in change ? { due: dueOn(change.day) } : { title: change.title },
      );
    },
    moveZone: () => {
      bridge.timeZone = "America/New_York";
    },
    completed: () =>
      copies()
        .filter((copy) => !onPhone.has(copy.id))
        .map(({ due }) => due?.date ?? ""),
    sends: () => bridge.writes().length,
    run: async (losesAnswers) => {
      bridge.loseNext = losesAnswers ? /\/change$/ : undefined;
      if (fails !== undefined) bridge[fails] = deletes;
      fails = undefined;
      const code = await w.once();
      bridge.loseNext = undefined;
      if (isForgotten)
        for (const one of bridge.deleted.keys()) bridge.forget(one);
      return code;
    },
    bin: {
      isGone: () => !bridge.reminders.has(there().id),
      bringBack: () => {
        bridge.restoreOnPhone(there().id);
      },
      loseNext: (isUnsent) => {
        fails = isUnsent ? "dropNext" : "loseNext";
      },
    },
    close: () => w.close(),
  };
}
