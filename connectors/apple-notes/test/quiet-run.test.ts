import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { AppleNotesStub } from "../../../scripts/proof/apple-notes-stub.js";
import { connector } from "../src/definition.js";
import { coreTypes, edges, types } from "./world.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("apple-notes", {
      types,
      edges,
    }).start();
    coreTypes(marfa);
    marfa.install(connector());
    const bridge = await new AppleNotesStub().start();
    bridge.account("iCloud");
    const home = bridge.folder("Home");
    const work = bridge.folder("Work", { parent: home.id });
    for (let at = 0; at < size; at += 1) {
      const note = bridge.note(
        at % 2 === 0 ? home : work,
        `Note ${String(at)}`,
        `Body ${String(at)}`,
        { tags: at % 3 === 0 ? ["home"] : [], pinned: at % 5 === 0 },
      );
      if (at % 10 === 0)
        bridge.attach(
          note,
          `file-${String(at)}.txt`,
          Buffer.from(`file ${String(at)}`),
          "text/plain",
        );
    }
    return {
      marfa,
      remove(kind, id) {
        const named = lastPart(id);
        if (kind === "note") bridge.deleteOnPhone(named);
        else if (kind === "file") bridge.attachments.delete(named);
        else {
          for (const one of bridge.folders.values())
            if (one.parent === named) one.parent = null;
          for (const one of bridge.notes.values())
            if (one.folder === named) bridge.deleteOnPhone(one.id);
          bridge.folders.delete(named);
        }
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            apple_bridge_key: stubKey,
            MARFA_APPLE_BRIDGE_PORT: bridge.port,
          }),
        });
      },
      async stop() {
        await marfa.stop();
        await bridge.close();
      },
    };
  },
});
