import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  AppleBridgeStub,
  stubKey,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { connector } from "../src/definition.js";
import { coreTypes, edges, types } from "./world.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("apple-reminders", {
      types,
      edges,
    }).start();
    coreTypes(marfa);
    marfa.install(connector());
    const bridge = await new AppleBridgeStub().start();
    bridge.account("iCloud");
    const inbox = bridge.list("Reminders");
    const work = bridge.list("Work", { sectionNames: ["Soon"] });
    for (let at = 0; at < size; at += 1) {
      const parent = bridge.reminder(
        `Reminder ${String(at)}`,
        at % 2 === 0 ? inbox : work,
        {
          tags: at % 3 === 0 ? ["home"] : [],
          flagged: at % 5 === 0,
        },
      );
      if (at % 10 === 0)
        bridge.reminder(`Step of ${String(at)}`, at % 2 === 0 ? inbox : work, {
          parent: parent.id,
        });
    }
    return {
      marfa,
      remove(kind, id) {
        const named = lastPart(id);
        if (kind === "reminder") bridge.deleteOnPhone(named);
        else {
          bridge.lists.delete(named);
          for (const one of bridge.reminders.values())
            if (one.list === named) bridge.reminders.delete(one.id);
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
