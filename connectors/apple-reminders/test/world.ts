import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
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
  const strings = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { type: "string" }]));
  const groups = ["not_started", "in_progress", "completed", "canceled"];
  marfa.types.set("core.task", {
    id: "core.task",
    fields: {
      ...strings("title", "description", "body", "place", "notes", "timezone"),
      due_at: { type: "datetime" },
      starts_at: { type: "datetime" },
      completed_at: { type: "datetime" },
      status: {
        type: "status",
        status_values: groups.map((value) => ({ value, group: value })),
      },
      priority: {
        type: "enum",
        enum_values: ["low", "medium", "high", "urgent"],
      },
      precision: {
        type: "enum",
        enum_values: ["year", "month", "day", "time"],
      },
      url: { type: "url" },
      recurrence: { type: "array", items_type: "string" },
    },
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
  marfa.kindTypes = { reminder: reminderType, list: listType };
  coreTypes(marfa);
  const harness = new Harness(marfa);
  const bridge = await new AppleBridgeStub().start();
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
