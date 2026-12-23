import { afterEach, beforeEach, expect, test } from "vitest";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(async () => {
  await w.close();
});

test("brings tasks in when the mapping names fields and not Google's ID", async () => {
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["task"] = {
    enabled: true,
    target_type: "google.tasks.task",
    tier: "feed",
    fields: { title: { from: "title" }, status: { from: "status" } },
  };
  w.marfa.saveMapping();
  const task = w.tasks.add("One");
  await w.once();
  expect(w.rowsOf(task.id)).toHaveLength(1);
});
