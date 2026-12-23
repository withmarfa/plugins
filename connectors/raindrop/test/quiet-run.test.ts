import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { backdate, lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { RaindropStub } from "../../../scripts/proof/raindrop-stub.js";
import { connector } from "../src/definition.js";
import { coreTypes, edges, token, types } from "./world.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("raindrop", {
      types,
      edges,
    }).start();
    coreTypes(marfa);
    marfa.install(connector());
    const raindrop = await new RaindropStub(token).start();
    const reading = raindrop.collection("Reading");
    for (let at = 0; at < size; at += 1) {
      const bookmark = raindrop.bookmark(`Bookmark ${String(at)}`, {
        ...(at % 2 === 0 && { collection: { $id: reading._id } }),
      });
      if (at % 4 === 0)
        raindrop.highlight(bookmark._id, `Passage ${String(at)}`);
      if (at === 0) raindrop.copy(bookmark._id, Buffer.from("<p>Page</p>"));
      if (at === Math.min(1, size - 1))
        raindrop.upload(bookmark._id, "file.pdf", Buffer.from("A file"));
    }
    return {
      marfa,
      remove(kind, id) {
        const named = lastPart(id);
        if (kind === "collection") raindrop.removeCollection(Number(named));
        else if (kind === "highlight") {
          for (const one of raindrop.bookmarks.values())
            if (one.highlights.some(({ _id }) => _id === named))
              raindrop.edit(one._id, {
                highlights: one.highlights.filter(({ _id }) => _id !== named),
              });
        } else raindrop.remove(Number(named));
        backdate(marfa, "swept");
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            raindrop_token: token,
            raindrop_api_url: raindrop.url,
          }),
        });
      },
      async stop() {
        await marfa.stop();
        await raindrop.close();
      },
    };
  },
});
