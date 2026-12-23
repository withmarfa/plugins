import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StubTask } from "../../../scripts/proof/google-tasks-stub.js";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(async () => {
  await w.close();
});

test("sends Google nothing from before a field was left out of the mapping", async () => {
  const carry = (...names: string[]) => {
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type: "google.tasks.task",
      tier: "feed",
      fields: Object.fromEntries(names.map((name) => [name, { from: name }])),
    };
    w.marfa.saveMapping();
  };
  const task = w.tasks.add("One", { notes: "Notes one" });
  carry("task_id", "title", "status", "body");
  await w.once();
  carry("task_id", "title", "status");
  await w.once();
  w.later();
  w.tasks.edit(task, { notes: "Notes changed at Google" });
  await w.once();
  w.later();
  w.marfa.edit(w.row(task).id, { description: "A line of my own" });
  await w.once();
  carry("task_id", "title", "status", "body");
  await w.once();
  expect(task.notes).toBe("Notes changed at Google");
  expect(w.row(task).properties["body"]).toBe("Notes changed at Google");
});

const rewrite = (target: string) => {
  const { mapping } = w.marfa;
  mapping.version += 1;
  mapping.kinds["task"] = { enabled: true, target_type: target, tier: "feed" };
  w.marfa.saveMapping();
  mapping.rewrites = [
    {
      number: mapping.version,
      version: mapping.version,
      kinds: ["task"],
      requested_at: "2026-12-01T00:00:00.000Z",
    },
  ];
};

describe("a rewrite back to the kind's own type", () => {
  beforeEach(() => {
    // `new Harness` in `World.open` replaces the kinds' own types that the stub answers a rewrite from.
    w.marfa.kindTypes = {
      task: "google.tasks.task",
      list: "google.tasks.list",
    };
    w.marfa.types.set("my.task", {
      id: "my.task",
      fields: { title: { type: "string" } },
    });
  });

  test("sends Google nothing it did not change", async () => {
    const task = w.tasks.add("One", { notes: "Notes one" });
    await w.once();
    rewrite("my.task");
    await w.once();
    w.later();
    w.tasks.edit(task, { notes: "Notes changed at Google" });
    await w.once();
    w.later();
    rewrite("google.tasks.task");
    await w.once();
    expect(task.notes).toBe("Notes changed at Google");
    expect(w.row(task).properties["body"]).toBe("Notes changed at Google");
  });

  test("sends Google the notes a person wrote after it stopped", async () => {
    const tasks = ["One", "Two"].map((title) =>
      w.tasks.add(title, { notes: `Notes ${title}` }),
    );
    await w.once();
    rewrite("my.task");
    await w.once();
    w.later();
    rewrite("google.tasks.task");
    const own = "google.tasks.task";
    const moved = () => tasks.filter((task) => w.row(task).type === own);
    for (const task of tasks)
      w.marfa.refuseWhere(
        `PATCH /items/${w.row(task).id}`,
        () => moved().length > 0,
        500,
        "internal",
      );
    expect(await w.once()).toBe(1);
    w.marfa.stopRefusing();
    const [task] = moved() as [StubTask];
    w.later();
    w.marfa.edit(w.row(task).id, { body: "Notes of my own" });
    await w.once();
    expect(moved()).toHaveLength(2);
    expect(task.notes).toBe("Notes of my own");
    expect(w.row(task).properties["body"]).toBe("Notes of my own");
  });
});
