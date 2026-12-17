import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith, newMemory, type Memory } from "../src/definition.js";
import { VoiceMemosStub } from "./bridge.js";

export const recordingType = "apple.voice_memos.recording";
export const folderType = "apple.voice_memos.folder";
export const types = [recordingType, folderType];
export const edges = ["in-collection"];

export function coreTypes(marfa: ScriptedServer): void {
  const strings = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { type: "string" }]));
  marfa.types.set("core.note", {
    id: "core.note",
    fields: strings("title", "body", "language", "notes"),
  });
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: strings("title", "description"),
  });
}

export interface World {
  readonly marfa: ScriptedServer;
  readonly harness: Harness;
  readonly bridge: VoiceMemosStub;
  readonly memory: Memory;
  once(settings?: Record<string, unknown>): Promise<number>;
  close(): Promise<void>;
}

export async function world(): Promise<World> {
  const marfa = await new ScriptedServer("apple-voice-memos", {
    types,
    edges,
  }).start();
  marfa.kindTypes = { recording: recordingType, folder: folderType };
  coreTypes(marfa);
  const harness = new Harness(marfa);
  const bridge = await new VoiceMemosStub().start();
  const memory = newMemory();
  const built = connectorWith(memory);
  // The plugin's types are installed, as the kit never registers them.
  marfa.install(built());
  return {
    marfa,
    harness,
    bridge,
    memory,
    once(settings = {}) {
      return start(
        built,
        harness.runtime(["--once"], {
          apple_bridge_key: stubKey,
          apple_bridge_port: bridge.port,
          ...settings,
        }),
      );
    },
    async close() {
      await marfa.stop();
      await bridge.close();
    },
  };
}

export function rowOf(w: World, key: string): Row {
  const found = w.marfa.rows.find((one) => one.source_id === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
}
