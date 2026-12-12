import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { AppleNotesStub } from "../../../scripts/proof/apple-notes-stub.js";
import { connectorWith } from "../src/definition.js";
import { newMemory, type Memory } from "../src/memory.js";

export const noteType = "apple.notes.note";
export const folderType = "apple.notes.folder";
export const fileType = "apple.notes.file";
export const types = [noteType, folderType, fileType];
// The instance edge types the connector writes: its `child-of` is the shipped `parent-of` read from the child.
export const edges = [
  "in-collection",
  "parent-of",
  "references",
  "attached-to",
];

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
  marfa.types.set("core.file", {
    id: "core.file",
    fields: {
      ...strings("title", "description", "blob_ref", "mime_type"),
    },
  });
}

export interface World {
  readonly marfa: ScriptedServer;
  readonly harness: Harness;
  readonly bridge: AppleNotesStub;
  readonly memory: Memory;
  // What the connector reads as now, by default long after every row changed,
  // so a row's change is still long enough to carry.
  readonly clock: { at: number };
  once(settings?: Record<string, unknown>): Promise<number>;
  // Runs on a schedule, looking at Marfa between runs, until the harness stops it.
  every(settings?: Record<string, unknown>): Promise<number>;
  close(): Promise<void>;
}

export async function world(): Promise<World> {
  const marfa = await new ScriptedServer("apple-notes", {
    types,
    edges,
  }).start();
  marfa.kindTypes = { note: noteType, folder: folderType, file: fileType };
  coreTypes(marfa);
  const harness = new Harness(marfa);
  const bridge = await new AppleNotesStub().start();
  bridge.wall = () => harness.clock.now().getTime();
  bridge.account("iCloud");
  const memory = newMemory();
  const clock = { at: Date.parse("2027-01-01T00:00:00Z") };
  const built = connectorWith(memory, () => clock.at);
  // The plugin's types are installed, as the kit never registers them.
  marfa.install(built());
  return {
    marfa,
    harness,
    bridge,
    memory,
    clock,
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
    every(settings = {}) {
      return start(
        built,
        harness.runtime(["--every", "15m"], {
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
