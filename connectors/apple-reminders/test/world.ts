import { portVariable } from "@withmarfa/apple-bridge/port";
import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import {
  coreTask,
  ScriptedServer,
  type Row,
} from "../../../kit/test/scripted-server.js";
import {
  AppleBridgeStub,
  stubKey,
  type StubList,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith } from "../src/definition.js";
import { newMemory, type Memory } from "../src/memory.js";

export const reminderType = "apple.reminders.reminder";
export const listType = "apple.reminders.list";
export const types = [reminderType, listType];
// The instance edge types the connector writes: its `child-of` is the shipped `parent-of` read from the child.
export const edges = ["in-collection", "parent-of"];

export function coreTypes(marfa: ScriptedServer): void {
  marfa.store(coreTask);
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: { title: { type: "string" }, description: { type: "string" } },
  });
}

export interface World {
  readonly marfa: ScriptedServer;
  readonly harness: Harness;
  readonly bridge: AppleBridgeStub;
  readonly memory: Memory;
  /** The list a new reminder goes to. */
  readonly inbox: StubList;
  once(settings?: Record<string, unknown>): Promise<number>;
  close(): Promise<void>;
}

export async function world(): Promise<World> {
  const marfa = await new ScriptedServer("apple-reminders", {
    types,
    edges,
  }).start();
  coreTypes(marfa);
  const harness = new Harness(marfa);
  const bridge = await new AppleBridgeStub().start();
  process.env[portVariable] = String(bridge.port);
  bridge.wall = () => harness.clock.now().getTime();
  bridge.account("iCloud");
  const inbox = bridge.list("Reminders");
  const memory = newMemory();
  const built = connectorWith(memory);
  // The plugin's types are installed, as the kit never registers them.
  marfa.install(built());
  return {
    marfa,
    harness,
    bridge,
    memory,
    inbox,
    once(settings = {}) {
      return start(
        built,
        harness.runtime(["--once"], {
          apple_bridge_key: stubKey,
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
