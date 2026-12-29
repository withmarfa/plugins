import { describe } from "vitest";
import {
  firstDay,
  runsRandomSequences,
  type RepeatingItem,
} from "../../../kit/test/repeating-sequences.js";
import { coreTask, type Row } from "../../../kit/test/scripted-server.js";
import { reminderKey } from "../src/rows.js";
import { world } from "./world.js";

const dueOn = (date: string) => ({ date, time: "08:00", timeZone: "Etc/UTC" });

async function repeating(hasDate: boolean): Promise<RepeatingItem> {
  const w = await world();
  const { marfa, bridge } = w;
  bridge.wall = () => marfa.time;
  if (!hasDate) {
    marfa.mapping.version = 1;
    marfa.mapping.kinds["reminder"] = {
      enabled: true,
      target_type: coreTask.id,
      fields: { title: { from: "title" }, status: { from: "status" } },
    };
    marfa.saveMapping();
  }
  const { id } = bridge.reminder("Daily", w.inbox, {
    repeat: [{ frequency: 0, interval: 1 }],
    due: dueOn(firstDay),
  });
  const there = () => {
    const held = bridge.reminders.get(id);
    if (held === undefined) throw new Error("the reminder is gone");
    return held;
  };
  // Reminders keeps a completed copy of each occurrence.
  const copies = () =>
    [...bridge.reminders.values()].filter(({ completed }) => completed);
  const onPhone = new Set<string>();
  return {
    marfa,
    row: () => {
      const found = marfa.rows.find(
        ({ source_id: key }) => key === reminderKey(id),
      );
      if (found === undefined) throw new Error("no row");
      return found;
    },
    dayOf: ({ properties: { due_at: due } }: Row) =>
      typeof due === "string" ? due.slice(0, 10) : undefined,
    dateOn: (day) => ({ due_at: `${day}T08:00:00.000Z` }),
    there: () => ({
      day: there().due?.date ?? "",
      title: there().title ?? "",
      isOpen: !there().completed,
    }),
    completeThere: () => {
      const before = new Set(copies());
      bridge.completeOnPhone(id);
      for (const copy of copies()) if (!before.has(copy)) onPhone.add(copy.id);
    },
    editThere: (change) => {
      bridge.edit(
        id,
        "day" in change ? { due: dueOn(change.day) } : { title: change.title },
      );
    },
    completed: () =>
      copies()
        .filter((copy) => !onPhone.has(copy.id))
        .map(({ due }) => due?.date ?? ""),
    sends: () => bridge.writes().length,
    run: async (losesAnswers) => {
      bridge.loseNext = losesAnswers ? /\/change$/ : undefined;
      const code = await w.once();
      bridge.loseNext = undefined;
      return code;
    },
    close: () => w.close(),
  };
}

describe("a repeating reminder", () => {
  runsRandomSequences(repeating);
});
