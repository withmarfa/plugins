// Copy to connectors/todoist/test/ at 70587ec, with the connector built.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { start } from "../../../kit/dist/main.js";
import { Harness } from "../../../kit/test/harness.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import { TodoistStub } from "../../../scripts/proof/todoist-stub.js";
import { connector } from "../src/definition.js";

const token = "todoist-test-token-value";
const words = { recurrence_text: "zzqx blorp" };
const daily = (date: string) => ({ date, string: "every day", lang: "en", timezone: null, is_recurring: true });
const once = (date: string, string: string) => ({ ...daily(date), string, is_recurring: false });
let marfa: ScriptedServer;
let todoist: TodoistStub;
let harness: Harness;
beforeEach(async () => {
  marfa = await new ScriptedServer("todoist", { types: ["todoist.task"] }).start();
  todoist = await new TodoistStub(token).start();
  harness = new Harness(marfa);
});
afterEach(async () => { await marfa.stop(); await todoist.close(); });
const clock = (): void => { todoist.now = new Date(marfa.time).toISOString().replace("Z", "000Z"); };
const row = (): Row => marfa.row(`${todoist.account}:r`);
const due = () => todoist.tasks.get("r")?.due;
const refusal = (): string => String(marfa.problems.get("todoist")?.[`change-refused:${row().id}`] ?? "");
const inMarfa = (properties: Record<string, unknown>): void => { marfa.advance(10_000); marfa.edit(row().id, properties); };
const inTodoist = (patch: Parameters<TodoistStub["edit"]>[1]): void => { marfa.advance(10_000); clock(); todoist.edit("r", patch); };
async function run(how?: "lost" | "stopped"): Promise<void> {
  marfa.advance(60_000);
  clock();
  const sent = todoist.commands().length;
  if (how === "lost") todoist.loseAnswer("item_update");
  if (how === "stopped")
    marfa.beforeAnswer = ({ method, path }) => {
      if (path.endsWith("/hold") || todoist.commands().length === sent) return;
      marfa.refuseWhere(`${method} ${path}`, () => true, 503, "unavailable");
    };
  await start(connector(), harness.runtime(["--once"], { todoist_api_token: token, todoist_api_url: todoist.url }));
  marfa.beforeAnswer = undefined;
  marfa.stopRefusing();
}

describe("words that Todoist refused, sent again with a later edit whose answer is lost", () => {
  beforeEach(async () => {
    todoist.put(todoist.task("r", { due: daily("2026-10-05") }));
    await run();
    inMarfa(words);
    await run();
    expect(due()).toMatchObject({ string: "every day", is_recurring: true });
    inMarfa({ title: "New title" });
    await run("lost");
    await run();
    await run();
  });
  it("A1: gives the task its old repeat again (fails on main too)", () => {
    expect(due()).toMatchObject({ string: "every day", is_recurring: true });
  });
  it("A2: doesn't say that a task due once keeps its repeat (passes on main)", () => {
    expect([due()?.["is_recurring"], /keeps/.test(refusal())]).not.toEqual([false, true]);
  });
});

it("B: a repeat that a person ended in Todoist stays ended, with every answer received (passes on main)", async () => {
  todoist.put(todoist.task("r", { due: daily("2026-10-05") }));
  await run();
  inTodoist({ due: once("2026-10-09", "9 Oct") });
  inMarfa(words);
  await run();
  expect(due()).toMatchObject({ is_recurring: false });
  inMarfa({ title: "New title" });
  await run();
  await run();
  expect(due()).toMatchObject({ is_recurring: false });
});

it("C: a reopening in Marfa after a stopped run reaches Todoist (passes on main)", async () => {
  todoist.put(todoist.task("r", { due: once("2026-10-09", "9 Oct") }));
  await run();
  inMarfa(words);
  await run("lost");
  inMarfa({ status: "completed" });
  await run();
  inTodoist({ checked: true, completed_at: todoist.now });
  await run("stopped");
  inMarfa({ status: "not_started" });
  await run();
  await run();
  expect([row().properties["status"], todoist.tasks.get("r")?.checked]).toEqual(["not_started", false]);
});
