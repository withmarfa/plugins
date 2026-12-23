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

const row = (id: string) => marfa.row(`${todoist.account}:${id}`);

async function running(
  during: (look: () => Promise<string[]>, harness: Harness) => Promise<void>,
): Promise<void> {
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
  await harness.clock.sleeping(defaultLookMs);
  await during(async () => {
    const asked = todoist.received.length;
    await harness.clock.wake(defaultLookMs);
    await harness.clock.sleeping(defaultLookMs);
    expect(harness.lastRun().outcome, harness.lines.join("\n")).toBe(
      "succeeded",
    );
    return todoist.received
      .slice(asked)
      .map(({ path, syncToken }) => (syncToken === undefined ? path : "delta"));
  }, harness);
  harness.stop();
  expect(await exit).toBe(0);
}

it("takes what changed in Todoist before a run a change in Marfa started, and what changed during it at the next", async () => {
  for (const id of ["mine", "theirs", "after", "gone"])
    todoist.put(todoist.task(id));
  await running(async (look, harness) => {
    marfa.edit(row("mine").id, { title: "Marfa" });
    expect(await look()).toEqual([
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
    marfa.edit(row("mine").id, { title: "Marfa again" });
    await look();
    expect(row("theirs").properties["title"]).toBe("Todoist");
    expect(row("gone").state).toBe("archived");
    expect(row("after").properties["title"]).toBe("Task after");

    marfa.edit(row("mine").id, { title: "Marfa once more" });
    await look();
    expect(row("after").properties["title"]).toBe("Meanwhile");
    expect(todoist.commands("item_update")).toHaveLength(3);
    expect(harness.problems()).toEqual({});
  });
});

it("asks only on the schedule about the tasks Todoist doesn't answer for, save one with a change to send", async () => {
  const lost = Array.from({ length: 30 }, (_, at) => `lost-${String(at)}`);
  for (const id of ["mine", ...lost]) todoist.put(todoist.task(id));
  await running(() => Promise.resolve());
  for (const id of lost) todoist.tasks.delete(id);
  marfa.states.delete("todoist");
  await running(async (look) => {
    expect(
      todoist.received.filter(({ path }) => path.includes("/tasks/lost-")),
    ).toHaveLength(lost.length);
    marfa.edit(row("mine").id, { title: "Marfa" });
    expect(await look()).toHaveLength(3);
    todoist.put(todoist.task("lost-7", { content: "Back" }));
    todoist.edit("mine", { content: "Todoist" });
    marfa.edit(row("lost-7").id, { description: "Marfa" });
    expect(await look()).toContain("/api/v1/tasks/lost-7");
    expect(row("lost-7").properties["title"]).toBe("Back");
    expect(todoist.tasks.get("lost-7")?.description).toBe("Marfa");
  });
});

it("sends no change to a task Todoist refuses to show until it shows it, and holds back no other", async () => {
  for (const id of ["mine", "closed"]) todoist.put(todoist.task(id));
  await running(() => Promise.resolve());
  todoist.tasks.delete("closed");
  marfa.states.delete("todoist");
  await running(async (look, harness) => {
    // Not `put`, which would send it with the next delta.
    const shown = todoist.task("closed", { description: "Todoist" });
    todoist.tasks.set("closed", shown);
    todoist.refuseNext(403, { when: ({ path }) => path.endsWith("/closed") });
    marfa.edit(row("closed").id, { title: "Marfa" });
    marfa.setTags(row("closed").id, ["marfa"]);
    marfa.edit(row("mine").id, { title: "Marfa" });
    await look();
    expect(todoist.tasks.get("mine")?.content).toBe("Marfa");
    expect(todoist.tasks.get("closed")).toMatchObject({
      content: "Task closed",
      labels: [],
    });
    expect(harness.problems()).toHaveProperty("task-unanswered:closed");
    marfa.edit(row("mine").id, { title: "Marfa again" });
    await look();
    expect(todoist.tasks.get("closed")).toMatchObject({
      content: "Marfa",
      labels: ["marfa"],
    });
    expect(row("closed").properties["description"]).toBe("Todoist");
  });
});

it("reads a task changed in Marfa before it sends the change, while a create stays unanswered", async () => {
  for (const id of ["newer", "quiet", "tagged", "closed"])
    todoist.put(todoist.task(id));
  await running(async (look, harness) => {
    const closed = row("closed").id;
    marfa.refuseNext(`PATCH /items/${closed}`, 400, "invalid_properties");
    todoist.edit("closed", { description: "Todoist" });
    marfa.edit(row("quiet").id, { description: "Marfa" });
    await look();
    expect(harness.kept()["waitingRows"]).toHaveLength(1);

    const made = marfa.insert(
      undefined,
      { title: "Made", status: "not_started" },
      "todoist.task",
      "person",
    );
    todoist.loseAnswer("item_add");
    const down = (request: { commands?: { type: string }[] }): boolean =>
      request.commands?.some(({ type }) => type === "item_add") === true;
    for (let at = 0; at < 10; at += 1)
      todoist.refuseNext(429, {
        when: down,
        headers: { "Retry-After": "3600" },
      });
    marfa.edit(row("newer").id, { title: "Marfa" });
    marfa.edit(row("quiet").id, { title: "Marfa" });
    marfa.setTags(row("tagged").id, ["marfa"]);
    marfa.edit(row("closed").id, { title: "Marfa" });
    todoist.refuseNext(403, { when: ({ path }) => path.endsWith("/closed") });
    todoist.now = "2030-01-01T00:00:00.000000Z";
    todoist.edit("newer", { content: "Todoist, later" });
    todoist.edit("tagged", { content: "Todoist", labels: ["todoist"] });
    await look();
    expect(marfa.byId(made.id).properties["todoist_id"]).toBeUndefined();
    expect(harness.problems()).toHaveProperty("create-unanswered");
    expect(todoist.tasks.get("newer")?.content).toBe("Todoist, later");
    expect(row("newer").properties["title"]).toBe("Todoist, later");
    expect(todoist.tasks.get("quiet")?.content).toBe("Marfa");
    expect(row("closed").properties["description"]).toBe("Todoist");
    expect(todoist.tasks.get("closed")?.content).toBe("Task closed");
    expect(todoist.tasks.get("tagged")?.labels.toSorted()).toEqual([
      "marfa",
      "todoist",
    ]);
    expect(row("tagged").properties["title"]).toBe("Todoist");
    expect(
      marfa.rows.filter(({ properties }) => properties["title"] === "Made"),
    ).toHaveLength(1);
  });
});

it("sends a change to a task that moved to a new project while a create stays unanswered, and names one whose project is gone or whose read fails", async () => {
  for (const id of ["moved", "shelved", "slow"]) todoist.put(todoist.task(id));
  await running(async (look, harness) => {
    marfa.insert(
      undefined,
      { title: "Made", status: "not_started" },
      "todoist.task",
      "person",
    );
    for (let at = 0; at < 10; at += 1)
      todoist.refuseNext(429, {
        when: ({ commands }) =>
          commands?.some(({ type }) => type === "item_add") === true,
        headers: { "Retry-After": "3600" },
      });
    todoist.project("work");
    todoist.edit("moved", { project_id: "work" });
    todoist.project("old");
    todoist.edit("shelved", { project_id: "old" });
    todoist.archiveProject("old");
    for (const id of ["moved", "shelved"])
      marfa.edit(row(id).id, { title: "Marfa" });
    await look();
    expect(todoist.tasks.get("moved")?.content).toBe("Marfa");
    expect(row("moved").properties["project_id"]).toBe("work");
    expect(todoist.tasks.get("shelved")?.content).toBe("Task shelved");
    expect(harness.problems()).toHaveProperty("task-project-unlisted:shelved");
    todoist.refuseNext(429, {
      when: ({ path }) => path.endsWith("/slow"),
      headers: { "Retry-After": "3600" },
    });
    marfa.edit(row("slow").id, { title: "Marfa" });
    await look();
    expect(harness.problems()["unasked"]).toContain("slow");
  });
});

it("asks first after the task Todoist last failed to answer for, while a create stays unanswered", async () => {
  for (const id of ["never", "other"]) todoist.put(todoist.task(id));
  await running(async (look, harness) => {
    marfa.insert(
      undefined,
      { title: "Made", status: "not_started" },
      "todoist.task",
      "person",
    );
    for (let at = 0; at < 20; at += 1)
      todoist.refuseNext(429, {
        when: ({ commands, path }) =>
          path.endsWith("/never") ||
          commands?.some(({ type }) => type === "item_add") === true,
        headers: { "Retry-After": "3600" },
      });
    for (const id of ["never", "other"])
      marfa.edit(row(id).id, { title: "Marfa" });
    await look();
    expect(todoist.tasks.get("other")?.content).toBe("Task other");
    marfa.edit(row("never").id, { title: "Marfa again" });
    harness.clock.advance(3_600_000);
    await look();
    expect(harness.problems()).toHaveProperty("create-unanswered");
    expect(todoist.tasks.get("other")?.content).toBe("Marfa");
    expect(todoist.tasks.get("never")?.content).toBe("Task never");
  });
});
