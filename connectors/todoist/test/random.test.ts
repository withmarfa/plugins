import { describe } from "vitest";
import { start } from "../../../kit/dist/main.js";
import { Harness } from "../../../kit/test/harness.js";
import {
  dayAfter,
  firstDay,
  runsRandomSequences,
  type RepeatingItem,
} from "../../../kit/test/repeating-sequences.js";
import { coreTask, ScriptedServer } from "../../../kit/test/scripted-server.js";
import { TodoistStub } from "../../../scripts/proof/todoist-stub.js";
import { connector } from "../src/definition.js";

const token = "todoist-test-token-value";
const daily = (date: string) => ({
  date,
  string: "every day",
  lang: "en",
  timezone: null,
  is_recurring: true,
});

async function repeating(hasDate: boolean): Promise<RepeatingItem> {
  const marfa = await new ScriptedServer("todoist", {
    types: ["todoist.task"],
  }).start();
  const harness = new Harness(marfa);
  const todoist = await new TodoistStub(token).start();
  if (!hasDate) {
    marfa.store(coreTask);
    marfa.mapping.version = 1;
    marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type: coreTask.id,
      fields: { title: { from: "title" }, status: { from: "status" } },
    };
    marfa.saveMapping();
  }
  todoist.put(todoist.task("r", { due: daily(firstDay) }));
  const completed: string[] = [];
  const known = new Set<string>();
  const dayThere = (): string => String(todoist.tasks.get("r")?.due?.["date"]);
  todoist.before = ({ commands = [] }) => {
    for (const { type, uuid } of commands) {
      if (type === "item_close" && !known.has(uuid)) completed.push(dayThere());
      known.add(uuid);
    }
  };
  const editThere: RepeatingItem["editThere"] = (change) => {
    todoist.now = new Date(marfa.time).toISOString().replace("Z", "000Z");
    todoist.edit(
      "r",
      "day" in change ? { due: daily(change.day) } : { content: change.title },
    );
  };
  return {
    marfa,
    row: () => marfa.row(`${todoist.account}:r`),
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
      title: String(todoist.tasks.get("r")?.content),
      isOpen: todoist.tasks.get("r")?.checked === false,
    }),
    completeThere: () => {
      editThere({ day: dayAfter(dayThere()) });
    },
    editThere,
    completed: () => completed,
    sends: () => todoist.commands().length,
    run: async (losesAnswers) => {
      todoist.now = new Date(marfa.time).toISOString().replace("Z", "000Z");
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

describe("a repeating task", () => {
  runsRandomSequences(repeating);
});
