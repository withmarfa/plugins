import { expect, vi } from "vitest";
import { Harness } from "../../../kit/test/harness.js";
// The built kit, the same one the connector imports, so the errors it throws
// are the classes the run checks for.
import { start } from "../../../kit/dist/main.js";
import { ScriptedServer, type Row } from "../../../kit/test/scripted-server.js";
import {
  YoutubeStub,
  type StubVideo,
} from "../../../scripts/proof/youtube-stub.js";
import {
  clientSettings,
  GoogleStub,
} from "../../../shared/google/test/stub.js";
import {
  channelType,
  playlistType,
  videoType,
  youtubeScope,
} from "../src/config.js";
import { connector } from "../src/definition.js";
import type { Options } from "../src/thumbnails.js";

export const account = "sub-1111111111";

function coreTypes(marfa: ScriptedServer): void {
  const strings = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { type: "string" }]));
  marfa.types.set("core.media", {
    id: "core.media",
    fields: {
      ...strings("title", "body", "author", "url", "image_url", "language"),
      published_at: { type: "datetime" },
      thumbnail: { type: "thumbnail" },
    },
  });
  marfa.types.set("core.media.series", {
    id: "core.media.series",
    parent: "core.media",
    roles: ["container"],
    fields: {
      medium: {
        type: "enum",
        enum_values: ["tv", "podcast", "radio", "video", "mixed"],
      },
      status: { type: "enum", enum_values: ["ongoing", "ended", "canceled"] },
    },
  });
  marfa.types.set("core.media.episode", {
    id: "core.media.episode",
    parent: "core.media",
    fields: {
      medium: {
        type: "enum",
        enum_values: ["tv", "podcast", "radio", "video", "mixed"],
      },
      duration: { type: "number" },
    },
  });
  marfa.types.set("core.collection", {
    id: "core.collection",
    roles: ["container"],
    fields: strings("title", "description"),
  });
}

/** A day passes in both, so what happens next is the later change. */
export const later = 25 * 3_600_000;

export class World {
  /** The thumbnails the connector makes: none, since no picture is fetched. */
  thumbnails: Options = {
    make: () =>
      Promise.resolve({ ok: false, reason: "bad_status", status: 404 }),
  };
  private processes = 0;

  private constructor(
    readonly marfa: ScriptedServer,
    readonly harness: Harness,
    readonly google: GoogleStub,
    readonly youtube: YoutubeStub,
  ) {}

  static async open(): Promise<World> {
    const marfa = await new ScriptedServer("youtube", {
      types: [videoType, channelType, playlistType],
      edges: ["in-collection"],
    }).start();
    marfa.kindTypes = {
      video: videoType,
      channel: channelType,
      playlist: playlistType,
    };
    coreTypes(marfa);
    const google = await new GoogleStub().start();
    google.scope = `openid ${youtubeScope}`;
    google.sub = account;
    marfa.accessToken = () => google.door();
    const harness = new Harness(marfa);
    google.now = () => harness.clock.now().getTime();
    const youtube = await new YoutubeStub().start();
    marfa.install(connector());
    return new World(marfa, harness, google, youtube);
  }

  async close(): Promise<void> {
    await this.marfa.stop();
    await this.google.stop();
    await this.youtube.stop();
  }

  /** What another process would start with: nothing but what Marfa holds. */
  private fresh() {
    const process = String((this.processes += 1));
    return () =>
      connector({
        endpoints: {
          // The shared package keeps one grant a process, told apart by this.
          userinfo: `${this.google.endpoints.userinfo}?${process}`,
          api: this.youtube.url,
        },
        now: this.google.now,
        thumbnails: this.thumbnails,
      });
  }

  once(settings: Record<string, unknown> = {}): Promise<number> {
    const make = this.fresh();
    return start(
      make,
      this.harness.runtime(["--once"], { ...clientSettings, ...settings }),
    );
  }

  /** A run that ends at the first request, to YouTube or Marfa, that `at` names. */
  async killedWhen(at: (call: string) => boolean): Promise<"killed" | "ended"> {
    const ended = await new Promise<"killed" | "ended">((done) => {
      this.youtube.onCall = (call) => {
        if (!at(call)) return;
        this.youtube.arm(/./, { kind: "hung" });
        done("killed");
      };
      this.marfa.beforeAnswer = async ({ method, path }) => {
        if (!at(`${method} ${path}`)) return;
        done("killed");
        await new Promise(() => undefined);
      };
      void this.once().then(() => {
        done("ended");
      });
    });
    this.youtube.onCall = undefined;
    this.youtube.disarm();
    this.marfa.beforeAnswer = undefined;
    this.marfa.holder = undefined;
    return ended;
  }

  later(ms = later): void {
    this.marfa.advance(ms);
    this.harness.clock.advance(ms);
  }

  get problems(): Record<string, string> {
    return this.harness.problems();
  }

  /** The row for a thing at YouTube. */
  row(kind: "video" | "channel" | "playlist", id: string): Row {
    const found = this.marfa.rows.filter(
      (one) => one.source_id === `${account}:${kind}:${id}`,
    );
    if (found[0] === undefined || found.length > 1)
      throw new Error(`${String(found.length)} rows hold ${kind} ${id}`);
    return found[0];
  }

  has(kind: "video" | "channel" | "playlist", id: string): boolean {
    return this.marfa.rows.some(
      (one) => one.source_id === `${account}:${kind}:${id}`,
    );
  }

  /** The playlists and channels a video is in, by YouTube's ID, with its place in each. */
  placesOf(id: string): Record<string, number | null> {
    const row = this.row("video", id);
    return Object.fromEntries(
      this.marfa.edges
        .filter(
          (one) => one.from_id === row.id && one.edge_type === "in-collection",
        )
        .map((one) => {
          const to = this.marfa.byId(one.to_id);
          const position = one.properties["position"];
          return [
            String(to.source_id).split(":").slice(2).join(":"),
            typeof position === "number" ? position : null,
          ];
        }),
    );
  }

  /** The value a condition asks for to let what waits go ahead. */
  confirmation(): string {
    const said = Object.values(this.harness.problems()).join("\n");
    const found = /youtube_confirm_archives=([^\s`]+)/.exec(said)?.[1];
    if (found === undefined) throw new Error(`nothing waits: ${said}`);
    return found;
  }

  /** A video the person likes and the playlist it is in, as one call. */
  liked(id: string, fields: Partial<Omit<StubVideo, "id">> = {}): StubVideo {
    const made = this.youtube.video(id, fields);
    this.youtube.like(id);
    return made;
  }

  /** Runs until a run changes nothing in Marfa or at YouTube, and says how many ran. */
  async settled(): Promise<number> {
    for (let runs = 1; runs < 10; runs += 1) {
      const before = this.picture();
      await this.once();
      if (
        this.picture() === before &&
        this.harness.lastRun().outcome !== "failed"
      )
        return runs;
    }
    throw new Error(
      `still changing: ${this.harness.lines.slice(-20).join("\n")}`,
    );
  }

  /** Everything Marfa holds of the connector's rows and edges, as one string to compare. */
  picture(): string {
    const { rows, edges } = this.marfa;
    return JSON.stringify([
      rows.map(({ id, version, state }) => [id, version, state]),
      edges.map(({ from_id, to_id, edge_type, properties }) => [
        from_id,
        to_id,
        edge_type,
        properties,
      ]),
    ]);
  }
}

export { expect, vi };
