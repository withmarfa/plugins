import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { hashed } from "@withmarfa/feeds";
import type { Item } from "@withmarfa/connector";
import {
  attachTranscripts,
  gettingTranscript,
  maxTranscriptBytes,
  transcriptsPass,
  type GetTranscript,
} from "../src/transcripts.js";
import type { Refusals } from "../src/files.js";
import { toWebVtt } from "../src/vtt.js";
import type { Row } from "../src/rows.js";
import { privateHosts } from "../src/settings.js";
import { must } from "./must.js";
import { FakeScope } from "./fake-scope.js";
import { stub } from "./http-stub.js";

const type = "podcast.transcript";
const fixture = (name: string): Uint8Array =>
  new Uint8Array(
    readFileSync(resolve(import.meta.dirname, "fixtures/transcripts", name)),
  );

const episode = (
  key: string,
  transcript: string | undefined,
  more = {},
): [string, Row] => [
  key,
  {
    state: "active",
    id: `id-${key}`,
    title: `Title ${key}`,
    ...(transcript !== undefined && { transcript }),
    ...more,
  },
];

function serving(answers: Record<string, Uint8Array | "soon" | "later">) {
  const asked: string[] = [];
  const get: GetTranscript = (address) => {
    asked.push(address);
    const answer = answers[address] ?? "later";
    return Promise.resolve(
      typeof answer === "string" ? answer : { bytes: answer },
    );
  };
  return { asked, get };
}

interface Transcribed {
  made: number;
  refused: number;
  left: number;
  repaired: number;
  refusals: Refusals;
  removed: string[];
}

async function pass(
  scope: FakeScope,
  episodes: Map<string, Row>,
  get: GetTranscript,
  more: {
    refusals?: Refusals;
    removed?: Set<string>;
    audio?: boolean;
    now?: () => number;
  } = {},
): Promise<Transcribed> {
  const removed = new Set(more.removed);
  const one = transcriptsPass(scope.scope, {
    privateHosts: privateHosts(undefined),
    refusals: more.refusals ?? {},
    removed,
    audio: more.audio ?? true,
    get,
    ...(more.now !== undefined && { now: more.now }),
  });
  await one.visit({ id: "show:s", row: undefined }, episodes);
  return {
    ...one.done,
    refusals: one.refusals(),
    removed: [...removed].filter((hash) => !more.removed?.has(hash)),
  };
}

describe("saving transcripts", () => {
  it("saves each shape as WebVTT, titled for its episode, derived from it", async () => {
    const shapes = [
      "buzzsprout.vtt",
      "buzzsprout.srt",
      "buzzsprout.json",
      "omny.srt",
      "omny.vtt",
      "redcircle.vtt",
      "flightcast.vtt",
      "captivate.srt",
    ];
    const scope = new FakeScope();
    const address = (name: string): string => `https://t.example/${name}`;
    const episodes = new Map(
      shapes.map((name, at) => episode(`s:${String(at)}`, address(name))),
    );
    const { get } = serving(
      Object.fromEntries(shapes.map((name) => [address(name), fixture(name)])),
    );
    const done = await pass(scope, episodes, get);
    expect(done.made).toBe(shapes.length);
    for (const [at, name] of shapes.entries()) {
      const row = scope.rows.get(`${type} s:${String(at)}#transcript`);
      expect(row?.properties["mime_type"]).toBe("text/vtt");
      expect(row?.properties["title"]).toBe(`Title s:${String(at)}.vtt`);
      expect(row?.properties["source_url"]).toBe(address(name));
      expect(
        row?.edges?.["derived-from"]?.data.map((edge) => edge.to_id),
      ).toEqual([`id-s:${String(at)}`]);
    }
  });

  it("saves the same text once whatever the address, and fetches only when it has none or the address changed", async () => {
    const scope = new FakeScope();
    const episodes = new Map([episode("s:1", "https://t.example/a.vtt")]);
    const files = serving({
      "https://t.example/a.vtt": fixture("buzzsprout.vtt"),
      "https://t.example/b.vtt": fixture("buzzsprout.vtt"),
    });
    await pass(scope, episodes, files.get);
    await pass(scope, episodes, files.get);
    expect(files.asked).toEqual(["https://t.example/a.vtt"]);
    episodes.set("s:1", {
      ...must(episodes.get("s:1")),
      transcript: "https://t.example/b.vtt",
    });
    await pass(scope, episodes, files.get);
    expect(files.asked).toEqual([
      "https://t.example/a.vtt",
      "https://t.example/b.vtt",
    ]);
    expect(scope.of(type)).toHaveLength(1);
    expect(scope.of(type)[0]?.properties["source_url"]).toBe(
      "https://t.example/b.vtt",
    );
    // The same bytes under another address are not uploaded again.
    expect(scope.loads).toEqual(["s:1#transcript"]);
  });

  it("leaves a transcript a person trashed or purged, whatever the address becomes", async () => {
    const scope = new FakeScope();
    const episodes = new Map([
      episode("s:1", "https://t.example/a.vtt"),
      episode("s:2", "https://t.example/a.vtt"),
    ]);
    const files = serving({
      "https://t.example/a.vtt": fixture("buzzsprout.vtt"),
      "https://t.example/b.vtt": fixture("omny.vtt"),
    });
    await pass(scope, episodes, files.get);
    scope.state(type, "s:1#transcript", "trashed");
    scope.purge(type, "s:2#transcript");
    for (const key of ["s:1", "s:2"])
      episodes.set(key, {
        ...must(episodes.get(key)),
        transcript: "https://t.example/b.vtt",
      });
    const done = await pass(scope, episodes, files.get);
    expect(files.asked).toEqual([
      "https://t.example/a.vtt",
      "https://t.example/a.vtt",
    ]);
    expect(scope.rows.get(`${type} s:1#transcript`)?.state).toBe("trashed");
    expect(scope.rows.has(`${type} s:2#transcript`)).toBe(false);
    expect(done.removed.sort()).toEqual(
      [hashed("s:1#transcript"), hashed("s:2#transcript")].sort(),
    );
  });

  it("does not make a transcript again for an episode whose key changed after a person removed it", async () => {
    const scope = new FakeScope();
    const episodes = new Map([episode("s:new", "https://t.example/a.vtt")]);
    const files = serving({
      "https://t.example/a.vtt": fixture("buzzsprout.vtt"),
    });
    await pass(scope, episodes, files.get, {
      removed: new Set([hashed("s:new#transcript")]),
    });
    expect(files.asked).toEqual([]);
    expect(scope.of(type)).toHaveLength(0);
    // The witness: the same episode with no removal on record is made.
    await pass(scope, episodes, files.get);
    expect(files.asked).toEqual(["https://t.example/a.vtt"]);
  });

  it("skips what is not a transcript, and asks again after a back-off, sooner for a hiccup than a missing file", async () => {
    const scope = new FakeScope();
    let clock = 1_000_000;
    const episodes = new Map([
      episode("s:1", "https://t.example/page.html"),
      episode("s:2", "https://t.example/down"),
      episode("s:3", "https://t.example/missing"),
    ]);
    const files = serving({
      "https://t.example/page.html": new TextEncoder().encode(
        "<html><body>Hello</body></html>",
      ),
      "https://t.example/down": "soon",
      "https://t.example/missing": "later",
    });
    let done = await pass(scope, episodes, files.get, { now: () => clock });
    expect(done.made).toBe(0);
    expect(done.refused).toBe(3);
    expect(files.asked).toHaveLength(3);
    clock += 10 * 60_000;
    done = await pass(scope, episodes, files.get, {
      now: () => clock,
      refusals: done.refusals,
    });
    expect(files.asked).toHaveLength(3);
    clock += 25 * 60_000;
    done = await pass(scope, episodes, files.get, {
      now: () => clock,
      refusals: done.refusals,
    });
    expect(files.asked.slice(3)).toEqual(["https://t.example/down"]);
    clock += 8 * 24 * 60 * 60_000;
    await pass(scope, episodes, files.get, {
      now: () => clock,
      refusals: done.refusals,
    });
    expect(files.asked.slice(4)).toContain("https://t.example/missing");
  });

  it("asks Marfa for the transcripts it holds 500 keys at a time", async () => {
    const scope = new FakeScope();
    const episodes = new Map(
      Array.from({ length: 1_200 }, (_, at) =>
        episode(`s:${String(at)}`, `https://t.example/${String(at)}.vtt`),
      ),
    );
    const files = serving({});
    await pass(scope, episodes, files.get, { audio: false });
    expect(scope.inspected.slice(0, 3)).toEqual([500, 500, 200]);
  });

  it("connects a transcript to its audio as well once the audio is saved", async () => {
    const scope = new FakeScope();
    const episodes = new Map([episode("s:1", "https://t.example/a.vtt")]);
    const files = serving({
      "https://t.example/a.vtt": fixture("buzzsprout.vtt"),
    });
    await pass(scope, episodes, files.get);
    await scope.scope.upsert("podcast.audio", [
      {
        source_id: "s:1#audio",
        properties: {
          title: "A",
          source_url: "https://a.example/a.mp3",
          blob_ref: "sha256:aa",
        },
        connections: {
          "attached-to": [{ type: "podcast.episode", id: "s:1" }],
        },
      },
    ]);
    const done = await pass(scope, episodes, files.get);
    expect(done.repaired).toBe(1);
    const targets = scope.rows
      .get(`${type} s:1#transcript`)
      ?.edges?.["derived-from"]?.data.map((edge) => edge.to_id);
    expect(targets).toEqual([
      "id-s:1",
      scope.rows.get("podcast.audio s:1#audio")?.id,
    ]);
    expect((await pass(scope, episodes, files.get)).repaired).toBe(0);
  });
  it("titles a transcript within 200 characters without splitting one", async () => {
    const scope = new FakeScope();
    const episodes = new Map([
      episode("s:1", "https://t.example/a.vtt", {
        title: `a${"\u{1F600}".repeat(250)}`,
      }),
    ]);
    await pass(
      scope,
      episodes,
      serving({ "https://t.example/a.vtt": fixture("buzzsprout.vtt") }).get,
    );
    const title = String(
      scope.rows.get(`${type} s:1#transcript`)?.properties["title"],
    );
    expect(title).toBe(`a${"\u{1F600}".repeat(195)}.vtt`);
  });
});

describe("fetching a transcript", () => {
  it("reads what the host sends however it labels it: SRT as text/plain, and an encoding it never used", async () => {
    const srt = Buffer.from(fixture("omny.srt"));
    const server = await stub({
      "/plain": (_req, res) =>
        res.writeHead(200, { "Content-Type": "text/plain" }).end(srt),
      // Captivate names an encoding that no HTTP client knows.
      "/base64": (_req, res) =>
        res
          .writeHead(200, {
            "Content-Type": "application/x-subrip",
            "Content-Encoding": "base64",
          })
          .end(Buffer.from(fixture("captivate.srt"))),
      "/gone": (_req, res) => res.writeHead(404).end(),
      "/huge": (_req, res) =>
        res.writeHead(200).end(Buffer.alloc(maxTranscriptBytes + 1)),
    });
    try {
      const get = (path: string) =>
        gettingTranscript(
          `${server.base}${path}`,
          server.hosts,
          new AbortController().signal,
        );
      for (const path of ["/plain", "/base64"]) {
        const got = await get(path);
        expect(typeof got).toBe("object");
        const vtt = toWebVtt((got as { bytes: Uint8Array }).bytes);
        expect(vtt?.startsWith("WEBVTT")).toBe(true);
      }
      expect(await get("/gone")).toBe("later");
      expect(await get("/huge")).toBe("later");
    } finally {
      await server.stop();
    }
  });
});

describe("attaching the transcripts kept for later", () => {
  const key = "one#transcript";
  const episode = { id: "episode-one", source_id: "one", state: "active" };
  const kept = (state: string) =>
    ({
      id: "transcript-one",
      source_id: key,
      state,
      properties: {},
      edges: { "derived-from": { data: [{ to_id: episode.id }] } },
    }) as unknown as Item;

  function scoped(listing: Item, episodeState = "active") {
    const asked: string[] = [];
    const written: string[] = [];
    const saved: unknown[] = [];
    const logged: string[] = [];
    const scope = {
      inspect: (type: string) => {
        asked.push(type);
        return Promise.resolve({
          items: [
            type === "podcast.episode"
              ? ({ ...episode, state: episodeState } as unknown as Item)
              : kept("active"),
          ],
          tombstones: [],
        });
      },
      held: () => Promise.resolve({ rows: [listing], waiting: [] }),
      upsert: (_type: string, entries: readonly { source_id: string }[]) => {
        written.push(...entries.map((entry) => entry.source_id));
        return Promise.resolve();
      },
      state: {
        get: () => [key],
        checkpoint: (_name: string, value: unknown) => {
          saved.push(value);
          return Promise.resolve({ committed: true });
        },
      },
      log: {
        info: (line: string) => logged.push(line),
        condition: () => undefined,
      },
    };
    return { scope, asked, written, saved, logged };
  }

  it("keeps the key of a transcript that went back into the bin before it was listed, and writes nothing for it", async () => {
    const run = scoped(kept("trashed"));
    await attachTranscripts(run.scope as never);
    expect(run.written).toEqual([]);
    expect(run.saved).toEqual([]);

    // The witness: the same run with the transcript still out of the bin attaches it.
    const back = scoped(kept("active"));
    await attachTranscripts(back.scope as never);
    expect(back.written).toEqual([key]);
    expect(back.saved).toEqual([[]]);
  });

  it("looks up no episode while every kept transcript is still in the bin", async () => {
    const run = scoped(kept("trashed"));
    run.scope.inspect = (type: string) => {
      run.asked.push(type);
      return Promise.resolve({ items: [kept("trashed")], tombstones: [] });
    };
    await attachTranscripts(run.scope as never);
    expect(run.asked).toEqual(["podcast.transcript"]);
    expect(run.saved).toEqual([]);
  });

  it("counts only the transcripts whose episode is out of the bin", async () => {
    const binned = scoped(kept("active"), "trashed");
    await attachTranscripts(binned.scope as never);
    expect(binned.written).toEqual([key]);
    expect(binned.logged).toEqual([]);

    // The witness: with the episode out of the bin the same run says so.
    const out = scoped(kept("active"));
    await attachTranscripts(out.scope as never);
    expect(out.logged).toEqual(["transcripts: 1 attached to their episodes"]);
  });
});
