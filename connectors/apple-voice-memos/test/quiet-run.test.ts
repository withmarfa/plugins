import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { connector } from "../src/definition.js";
import { VoiceMemosStub } from "./bridge.js";
import { coreTypes, edges, types } from "./world.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await new ScriptedServer("apple-voice-memos", {
      types,
      edges,
    }).start();
    coreTypes(marfa);
    marfa.install(connector());
    const bridge = await new VoiceMemosStub().start();
    const home = bridge.folder("Home");
    const work = bridge.folder("Work");
    for (let at = 0; at < size; at += 1)
      bridge.recording(at % 2 === 0 ? home : work, `Recording ${String(at)}`, {
        state: at % 3 === 0 ? "present" : at % 10 === 1 ? "unknown" : "none",
        transcript: `Words ${String(at)}`,
      });
    return {
      marfa,
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            apple_bridge_key: stubKey,
            apple_bridge_port: bridge.port,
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
