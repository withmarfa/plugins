import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { named, World } from "./world.js";

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const world = await World.open();
    const group = world.people.addGroup("Club");
    for (let at = 0; at < size; at += 1)
      world.people.add(named(`Contact ${String(at)}`), [group]);
    return {
      marfa: world.marfa,
      async run() {
        const code = await world.once();
        if (code !== 0) throw new Error(`the run exited ${String(code)}`);
      },
      stop: () => world.close(),
      remove(kind, id) {
        const { people } = world;
        if (kind === "group") people.dropGroup(people.group(lastPart(id)));
        const person = people.people.get(lastPart(id));
        if (person !== undefined) people.bin(person);
        world.later();
      },
    };
  },
});
