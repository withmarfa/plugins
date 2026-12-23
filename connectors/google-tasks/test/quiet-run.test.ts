import { backdate, lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { World } from "./world.js";

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const world = await World.open();
    world.tasks.addList("Other");
    for (let at = 0; at < size; at += 1) world.tasks.add(`Task ${String(at)}`);
    return {
      marfa: world.marfa,
      async run() {
        const code = await world.once();
        if (code !== 0) throw new Error(`the run exited ${String(code)}`);
      },
      stop: () => world.close(),
      remove(kind, id) {
        const { tasks, marfa } = world;
        const list = tasks.lists.get(lastPart(id));
        const task = tasks.tasks.get(lastPart(id));
        if (kind === "list" && list !== undefined) tasks.dropList(list);
        if (kind === "task" && task !== undefined) tasks.remove(task);
        backdate(marfa, "checked");
      },
    };
  },
});
