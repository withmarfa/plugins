import { start } from "../../../kit/dist/main.js";
import { Harness } from "../../../kit/test/harness.js";
import type { DatedItem } from "../../../kit/test/occurrence-table.js";
import {
  dayAfter,
  firstDay,
  type RepeatingItem,
} from "../../../kit/test/repeating-sequences.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { TodoistStub } from "../../../scripts/proof/todoist-stub.js";
import { connector } from "../src/definition.js";

const token = "todoist-test-token-value";
interface Form {
  /** What follows the day in the due date, such as `T09:00:00`. */
  readonly time?: string;
  readonly timezone?: string;
  readonly isOnce?: boolean;
}

/** A task due on the first day only. */
export const dueOnce = (): Promise<DatedItem> =>
  repeating({ time: "T08:00:00Z", timezone: "Europe/London", isOnce: true });

/** A task that repeats each day from the first, with its due date in this form. */
export async function repeating({
  time = "",
  timezone,
  isOnce = false,
}: Form = {}): Promise<DatedItem> {
  const dueOn = (day: string) => ({
    date: `${day}${time}`,
    string: isOnce ? day : "every day",
    lang: "en",
    timezone: timezone ?? null,
    is_recurring: !isOnce,
  });
  const marfa = await new ScriptedServer("todoist", {
    types: ["todoist.task"],
  }).start();
  const harness = new Harness(marfa);
  const todoist = await new TodoistStub(token).start();
  todoist.put(todoist.task("r", { due: dueOn(firstDay) }));
  const completed: string[] = [];
  const known = new Set<string>();
  let last = todoist.tasks.get("r");
  // Made again under another ID by a restore, and as it was while it's deleted.
  const task = () => {
    last =
      [...todoist.tasks.values()].findLast((one) => !one.is_deleted) ?? last;
    if (last === undefined) throw new Error("no task");
    return last;
  };
  const dayThere = (): string => String(task().due?.["date"]).slice(0, 10);
  todoist.before = ({ commands = [] }) => {
    for (const { type, uuid } of commands) {
      if (type === "item_close" && !known.has(uuid)) completed.push(dayThere());
      known.add(uuid);
    }
  };
  const setClock = (): void => {
    todoist.now = new Date(marfa.time).toISOString().replace("Z", "000Z");
  };
  const editThere: RepeatingItem["editThere"] = (change) => {
    setClock();
    todoist.edit(
      task().id,
      "day" in change
        ? { due: { ...task().due, date: `${change.day}${time}` } }
        : { content: change.title },
    );
  };
  let row: string | undefined;
  return {
    marfa,
    isOnce,
    row: () => marfa.byId((row ??= marfa.row(`${todoist.account}:r`).id)),
    // A whole day read from Todoist starts at midnight in the account's zone.
    dayOf: ({ properties: { due_at: due } }) =>
      typeof due !== "string"
        ? undefined
        : due.length === 10
          ? due
          : new Date(Date.parse(due) + 3_600_000).toISOString().slice(0, 10),
    dateOn: (day) => ({ due_at: day }),
    there: () => ({
      day: dayThere(),
      title: task().content,
      isOpen: !task().checked,
      ...(!isOnce && { repeats: task().due?.["is_recurring"] === true }),
    }),
    repeat: {
      readable: (nth) => ({
        recurrence_text: `every day for ${String(nth + 1)} weeks`,
      }),
      unreadable: { recurrence_text: "zzqx blorp" },
    },
    completeThere: () => {
      setClock();
      if (isOnce) todoist.complete(task().id);
      else editThere({ day: dayAfter(dayThere()) });
    },
    editThere,
    moveZone: () => {
      todoist.renameZone("America/New_York");
    },
    completed: () => completed,
    sends: () => todoist.commands().length,
    run: async (losesAnswers) => {
      setClock();
      const types = ["item_close", "item_update"];
      if (losesAnswers) for (const type of types) todoist.loseAnswer(type);
      const code = await start(
        connector(),
        harness.runtime(["--once"], {
          todoist_api_token: token,
          todoist_api_url: todoist.url,
        }),
      );
      for (const type of types) todoist.loseAnswer(type, 0);
      return code;
    },
    close: async () => {
      await marfa.stop();
      await todoist.close();
    },
  };
}
