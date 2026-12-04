import {
  thumbnailFetcher,
  type thumbnailFromAddress,
} from "@withmarfa/connector/thumbnails";
import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { stubPictures } from "../../../scripts/proof/raindrop-pictures.js";
import { RaindropStub } from "../../../scripts/proof/raindrop-stub.js";
import { connector } from "../src/definition.js";

export const token = "raindrop-test-token-value";

export const types = [
  "raindrop.bookmark",
  "raindrop.collection",
  "raindrop.highlight",
  "raindrop.copy",
  "raindrop.file",
];
/** The instance edge types the connector writes: its `child-of` is the
 *  shipped `parent-of` read from the child. */
export const edges = [
  "in-collection",
  "parent-of",
  "excerpt-of",
  "attached-to",
];

/** The core types the connector's types are children of, as far as a
 *  scripted server needs them. */
export function coreTypes(marfa: ScriptedServer): void {
  const strings = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { type: "string" }]));
  marfa.types.set("core.bookmark", {
    id: "core.bookmark",
    fields: {
      ...strings(
        "body",
        "title",
        "description",
        "source_title",
        "author",
        "notes",
      ),
      url: { type: "url" },
      image_url: { type: "url" },
      source_url: { type: "url" },
    },
  });
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: strings("title", "description"),
  });
  marfa.types.set("core.highlight", {
    id: "core.highlight",
    fields: {
      ...strings("text", "note", "start_location", "end_location"),
      color: {
        type: "enum",
        enum_values: ["yellow", "blue", "green", "pink", "orange", "purple"],
      },
    },
  });
  marfa.types.set("core.file", {
    id: "core.file",
    fields: strings("title", "blob_ref", "mime_type"),
  });
}

export interface World {
  marfa: ScriptedServer;
  harness: Harness;
  raindrop: RaindropStub;
  once(settings?: Record<string, unknown>): Promise<number>;
  /** A run whose promise is handed back before it ends, with `args` in
   *  place of `--once` where given. */
  begin(settings?: Record<string, unknown>, args?: string[]): Promise<number>;
  close(): Promise<void>;
}

export interface WorldOptions {
  /** Makes a thumbnail from a cover's address; the default reads the stub's
   *  covers over http. */
  readonly thumbnail?: typeof thumbnailFromAddress;
}

export async function world(options: WorldOptions = {}): Promise<World> {
  const marfa = await new ScriptedServer("raindrop", { types, edges }).start();
  marfa.kindTypes = {
    bookmark: "raindrop.bookmark",
    collection: "raindrop.collection",
    highlight: "raindrop.highlight",
    copy: "raindrop.copy",
    file: "raindrop.file",
  };
  coreTypes(marfa);
  const harness = new Harness(marfa);
  const raindrop = await new RaindropStub(token).start();
  raindrop.wall = () => harness.clock.now().getTime();
  const begin = (
    settings: Record<string, unknown> = {},
    args: string[] = ["--once"],
  ): Promise<number> => {
    const built = connector({
      now: () => harness.clock.now(),
      // The pacer counts its waits on the harness's clock.
      clock: {
        now: () => harness.clock.now().getTime(),
        wall: () => harness.clock.now().getTime(),
        sleep: (ms, signal) => harness.clock.sleep(ms, signal),
      },
      thumbnail: options.thumbnail ?? thumbnailFetcher(stubPictures()),
    });
    // The plugin's types are installed, as the kit never registers them.
    marfa.install(built);
    return start(
      built,
      harness.runtime(args, {
        raindrop_token: token,
        raindrop_api_url: raindrop.url,
        // Roomy, so a test that is not about the budget never waits on it.
        raindrop_requests_per_minute: 1_000_000,
        ...settings,
      }),
    );
  };
  return {
    marfa,
    harness,
    raindrop,
    once: begin,
    begin,
    async close() {
      await marfa.stop();
      await raindrop.close();
    },
  };
}
