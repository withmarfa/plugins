import { ScriptedServer } from "../../../kit/test/scripted-server.js";

export async function scriptedMarfa(): Promise<ScriptedServer> {
  const marfa = await new ScriptedServer("podcasts", {
    types: ["podcast.show", "podcast.episode"],
    edges: ["in-collection"],
  }).start();
  // Marfa ships these, and a series is a container, so an episode can be in-collection of its show.
  marfa.types.set("core.media", { id: "core.media" });
  marfa.types.set("core.media.series", {
    id: "core.media.series",
    parent: "core.media",
    roles: ["container"],
  });
  marfa.types.set("core.media.episode", {
    id: "core.media.episode",
    parent: "core.media",
  });
  return marfa;
}
