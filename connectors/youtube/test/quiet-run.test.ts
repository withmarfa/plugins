import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { World } from "./world.js";

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const world = await World.open();
    world.youtube.subscribe("UCwatched");
    for (let at = 0; at < size; at += 1)
      world.youtube.liked(`video${String(at).padStart(4, "0")}`, {
        channel: "UCwatched",
      });
    world.youtube.playlist(
      "PLmine",
      Array.from(
        { length: Math.min(size, 60) },
        (_, at) => `video${String(at).padStart(4, "0")}`,
      ),
    );
    return {
      marfa: world.marfa,
      async run() {
        const code = await world.once();
        if (code !== 0) throw new Error(`the run exited ${String(code)}`);
      },
      stop: () => world.close(),
      remove(kind, id) {
        const { youtube } = world;
        const named = lastPart(id);
        if (kind === "channel")
          youtube.subscriptions.splice(
            youtube.subscriptions.findIndex((one) => one.channel === named),
            1,
          );
        const list = youtube.playlists.get(named);
        if (list !== undefined) list.gone = true;
        if (kind !== "video") return;
        youtube.unlike(named);
        for (const { items } of youtube.playlists.values()) {
          const at = items.findIndex((one) => one.video === named);
          if (at >= 0) items.splice(at, 1);
        }
      },
    };
  },
});
