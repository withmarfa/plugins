import { ScriptedServer } from "../../../kit/test/scripted-server.js";

export async function scriptedMarfa(): Promise<ScriptedServer> {
  const marfa = await new ScriptedServer("podcasts", {
    types: [
      "podcast.show",
      "podcast.episode",
      "podcast.transcript",
      "podcast.audio",
    ],
    edges: ["in-collection", "derived-from", "attached-to"],
  }).start();
  // Marfa ships these, and a series is a container, so an episode can be in-collection of its show.
  marfa.types.set("core.file", { id: "core.file" });
  marfa.types.set("core.file.audio", {
    id: "core.file.audio",
    parent: "core.file",
  });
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
