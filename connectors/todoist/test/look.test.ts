import { afterEach, beforeEach, expect, it } from "vitest";
import { start } from "../../../kit/dist/main.js";
import { defaultLookMs } from "../../../kit/dist/schedule.js";
import { Harness } from "../../../kit/test/harness.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { TodoistStub } from "../../../scripts/proof/todoist-stub.js";
import { connector } from "../src/definition.js";

const token = "todoist-test-token-value";
let marfa: ScriptedServer;
let todoist: TodoistStub;

beforeEach(async () => {
  marfa = await new ScriptedServer("todoist", {
    types: ["todoist.task"],
  }).start();
  todoist = await new TodoistStub(token).start();
});
afterEach(async () => {
  await marfa.stop();
  await todoist.close();
});

it("takes what changed in Todoist before a run a change in Marfa started, and what changed during it at the next", async () => {
  for (const id of ["mine", "theirs", "after", "gone"])
    todoist.put(todoist.task(id));
  const harness = new Harness(marfa);
  const built = connector();
  marfa.install(built);
  const exit = start(
    built,
    harness.runtime(["--every", "1h"], {
      todoist_api_token: token,
      todoist_api_url: todoist.url,
    }),
  );
  const row = (id: string) => marfa.row(`${todoist.account}:${id}`);
  const looked = async (title: string): Promise<string[]> => {
    const asked = todoist.received.length;
    marfa.edit(row("mine").id, { title });
    await harness.clock.wake(defaultLookMs);
    await harness.clock.sleeping(defaultLookMs);
    expect(harness.lastRun().outcome, harness.lines.join("\n")).toBe(
      "succeeded",
    );
    return todoist.received
      .slice(asked)
      .map(({ path, syncToken }) => (syncToken === undefined ? path : "delta"));
  };
  await harness.clock.sleeping(defaultLookMs);

  expect(await looked("Marfa")).toEqual([
    "delta",
    "/api/v1/tasks/mine",
    "/api/v1/sync",
  ]);

  todoist.edit("theirs", { content: "Todoist" });
  todoist.delete("gone");
  todoist.before = ({ commands }) => {
    if (commands === undefined) return;
    todoist.before = undefined;
    todoist.edit("after", { content: "Meanwhile" });
  };
  await looked("Marfa again");
  expect(row("theirs").properties["title"]).toBe("Todoist");
  expect(row("gone").state).toBe("archived");
  expect(row("after").properties["title"]).toBe("Task after");

  await looked("Marfa once more");
  expect(row("after").properties["title"]).toBe("Meanwhile");
  expect(todoist.commands("item_update")).toHaveLength(3);
  expect(harness.problems()).toEqual({});
  harness.stop();
  expect(await exit).toBe(0);
});
