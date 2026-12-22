import { afterEach, beforeEach, expect, test } from "vitest";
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

test("a rewrite back to the kind's own type sends Google nothing it did not change", async () => {
  // `new Harness` in `World.open` replaces the kinds' own types that the stub answers a rewrite from.
  w.marfa.kindTypes = { task: "google.tasks.task", list: "google.tasks.list" };
  w.marfa.types.set("my.task", {
    id: "my.task",
    fields: { title: { type: "string" } },
  });
  const task = w.tasks.add("One", { notes: "Notes one" });
  await w.once();
  const rewrite = (target: string, number: number) => {
    w.marfa.mapping.version += 1;
    w.marfa.mapping.kinds["task"] = {
      enabled: true,
      target_type: target,
      tier: "feed",
    };
    w.marfa.saveMapping();
    w.marfa.mapping.rewrites = [
      {
        number,
        version: w.marfa.mapping.version,
        kinds: ["task"],
        requested_at: "2026-12-01T00:00:00.000Z",
      },
    ];
  };
  rewrite("my.task", 1);
  await w.once();
  w.later();
  w.tasks.edit(task, { notes: "Notes changed at Google" });
  await w.once();
  w.later();
  rewrite("google.tasks.task", 2);
  await w.once();
  expect(task.notes).toBe("Notes changed at Google");
  expect(w.row(task).properties["body"]).toBe("Notes changed at Google");
});
