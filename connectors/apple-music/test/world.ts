import { portVariable } from "@withmarfa/apple-bridge/port";
import { expect } from "vitest";
import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import { stubKey } from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith } from "../src/definition.js";
import { newMemory, type Memory } from "../src/session.js";
import {
  MusicStub,
  type StubWrite,
} from "../../../scripts/proof/apple-music-stub.js";

export const songType = "apple.music.song";
export const albumType = "apple.music.album";
export const playlistType = "apple.music.playlist";
export const folderType = "apple.music.folder";
export const types = [songType, albumType, playlistType, folderType];
// The instance edge types the connector writes: its `child-of` is the shipped `parent-of` read from the child.
export const edges = ["in-collection", "parent-of"];

export function coreTypes(marfa: ScriptedServer): void {
  marfa.types.set("core.media", {
    id: "core.media",
    fields: {
      title: { type: "string" },
      author: { type: "string" },
      description: { type: "string" },
      published_at: { type: "datetime" },
      rating: { type: "integer" },
      thumbnail: { type: "thumbnail" },
    },
  });
  marfa.types.set("core.media.song", {
    id: "core.media.song",
    parent: "core.media",
    fields: {
      duration: { type: "number" },
      album: { type: "string" },
      track_number: { type: "integer" },
    },
  });
  marfa.types.set("core.media.album", {
    id: "core.media.album",
    parent: "core.media",
    roles: ["container"],
    fields: { num_tracks: { type: "integer" } },
  });
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: { title: { type: "string" }, description: { type: "string" } },
  });
}

export interface World {
  readonly marfa: ScriptedServer;
  readonly harness: Harness;
  readonly bridge: MusicStub;
  readonly memory: Memory;
  once(settings?: Record<string, unknown>): Promise<number>;
  /** Runs every 15 minutes, looking between runs for changes in Marfa, until `harness.stop()`. */
  running(): Promise<number>;
  close(): Promise<void>;
}

export async function world(): Promise<World> {
  const marfa = await new ScriptedServer("apple-music", {
    types,
    edges,
  }).start();
  coreTypes(marfa);
  const harness = new Harness(marfa);
  const bridge = await new MusicStub().start();
  process.env[portVariable] = String(bridge.port);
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
          ...settings,
        }),
      );
    },
    running() {
      return start(
        built,
        harness.runtime(["--every", "15m"], {
          apple_bridge_key: stubKey,
        }),
      );
    },
    async close() {
      await marfa.stop();
      await bridge.close();
    },
  };
}

export async function ok(
  w: World,
  settings?: Record<string, unknown>,
): Promise<void> {
  const code = await w.once(settings);
  expect(
    code,
    `${JSON.stringify(w.marfa.runs.at(-1))}\n${w.harness.lines.join("\n")}`,
  ).toBe(0);
}

export function rowOf(w: World, key: string): Row {
  const found = w.marfa.rows.find((one) => one.source_id === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
}

export const songRow = (w: World, id: string): Row => rowOf(w, `song:${id}`);
export const albumRow = (w: World, id: string): Row => rowOf(w, `album:${id}`);
export const playlistRow = (w: World, id: string): Row =>
  rowOf(w, `playlist:${id}`);
export const folderRow = (w: World, id: string): Row =>
  rowOf(w, `folder:${id}`);

/** The active songs' `in-collection` edges into `to`, as song id and position, by position. */
export function members(
  w: World,
  to: Row,
): { song: string; position: unknown }[] {
  return w.marfa.edges
    .filter(
      (one) =>
        one.to_id === to.id &&
        one.edge_type === "in-collection" &&
        w.marfa.byId(one.from_id).state === "active",
    )
    .map((one) => ({
      song: String(w.marfa.byId(one.from_id).properties["song_id"]),
      position: one.properties["position"],
    }))
    .sort((a, b) => Number(a.position) - Number(b.position));
}

export function edgeBetween(w: World, from: Row, to: Row): string {
  const found = w.marfa.edges.find(
    (one) => one.from_id === from.id && one.to_id === to.id,
  );
  if (found === undefined) throw new Error("no edge between the two rows");
  return found.id;
}

/** The `parent-of` edge holding `child`, which a `child-of` connection writes. */
export function parentOf(w: World, child: Row): string | undefined {
  return w.marfa.edges.find(
    (one) => one.to_id === child.id && one.edge_type === "parent-of",
  )?.from_id;
}

export const writes = (w: World, path?: RegExp): StubWrite[] =>
  w.bridge.writesTo(path);

export const problems = (w: World): Record<string, string> =>
  w.harness.problems();

export function problem(w: World, prefix: string): string {
  return Object.entries(problems(w))
    .filter(([key]) => key.startsWith(prefix))
    .map(([, message]) => message)
    .join("\n");
}

/** The value a held batch names, from the condition that holds it. */
export function confirmation(w: World, key: string, setting: string): string {
  const held = problems(w)[key] ?? "";
  const value = new RegExp(`${setting}=(\\S+?)\\.? for one run`).exec(
    held,
  )?.[1];
  if (value === undefined) throw new Error(`no hold: ${held}`);
  return value;
}
