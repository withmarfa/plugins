import type { PrivateHosts } from "@withmarfa/connector/network";
import { privateHosts } from "../src/settings.js";
import { describe, expect, it } from "vitest";
import { RefusedAddress } from "@withmarfa/connector/network";
import {
  BodyTooLarge,
  FetchRefused,
  SandboxRefused,
} from "@withmarfa/connector/fetch";
import {
  gettingAudio,
  audioPass,
  sniffed,
  waitingText,
  type GetAudio,
} from "../src/audio.js";
import type { Refusals } from "../src/files.js";
import type { Row } from "../src/rows.js";
import { must } from "./must.js";
import { FakeScope } from "./fake-scope.js";
import { stub, type Handler } from "./http-stub.js";

const type = "podcast.audio";
const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(2000, 1)]);

const library = (
  key: string,
  media: string | undefined,
  more = {},
): [string, Row] => [
  key,
  {
    state: "active",
    tier: "library",
    id: `id-${key}`,
    title: `Title ${key}`,
    ...(media !== undefined && { media }),
    ...more,
  },
];

const streamOf = (bytes: Buffer): ReadableStream<Uint8Array> =>
  new Response(bytes).body as ReadableStream<Uint8Array>;

function serving(answers: Record<string, Buffer | "soon" | "later" | "large">) {
  const asked: string[] = [];
  const get: GetAudio = (address) => {
    asked.push(address);
    const answer = answers[address] ?? "later";
    if (typeof answer === "string") {
      return Promise.reject(
        answer === "large"
          ? new BodyTooLarge(1)
          : answer === "later"
            ? new FetchRefused("too_many_redirects", 6)
            : new Error("broken"),
      );
    }
    return Promise.resolve({ stream: streamOf(answer), mime: "audio/mpeg" });
  };
  return { asked, get };
}

interface Audioed {
  made: number;
  refused: number;
  left: number;
  refusals: Refusals;
  removed: string[];
}

async function pass(
  scope: FakeScope,
  episodes: Map<string, Row>,
  get: GetAudio,
  more: {
    refusals?: Refusals;
    capMb?: number;
    removed?: Set<string>;
    now?: () => number;
  } = {},
): Promise<Audioed> {
  const removed = new Set(more.removed);
  const one = audioPass(scope.scope, {
    privateHosts: privateHosts(undefined),
    refusals: more.refusals ?? {},
    removed,
    capMb: more.capMb ?? 500,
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

describe("saving audio", () => {
  it("saves only active episodes in the library that name an enclosure, attached to the episode", async () => {
    const scope = new FakeScope();
    const episodes = new Map<string, Row>([
      library("s:1", "https://a.example/1.mp3"),
      ["s:2", { state: "active", id: "id-s:2" }],
      library("s:3", undefined),
      library("s:4", "https://a.example/4.mp3", { state: "archived" }),
    ]);
    const files = serving({ "https://a.example/1.mp3": mp3 });
    const done = await pass(scope, episodes, files.get);
    expect(files.asked).toEqual(["https://a.example/1.mp3"]);
    expect(done.made).toBe(1);
    const row = scope.rows.get(`${type} s:1#audio`);
    expect(row?.properties["mime_type"]).toBe("audio/mpeg");
    expect(row?.edges?.["attached-to"]?.data.map((edge) => edge.to_id)).toEqual(
      ["id-s:1"],
    );
  });

  it("asks the host again where the file is loaded a second time, since the first stream was read", async () => {
    const scope = new FakeScope();
    scope.loadsEach = 2;
    const files = serving({ "https://a.example/1.mp3": mp3 });
    const done = await pass(
      scope,
      new Map([library("s:1", "https://a.example/1.mp3")]),
      files.get,
    );
    expect(done.made).toBe(1);
    expect(files.asked).toHaveLength(2);
    expect(scope.rows.get(`${type} s:1#audio`)?.properties["bytes"]).toBe(
      mp3.length,
    );
  });

  it("saves three files a run and goes on with the rest, in turn, next run", async () => {
    const scope = new FakeScope();
    const keys = ["s:1", "s:2", "s:3", "s:4", "s:5"];
    const episodes = new Map(
      keys.map((key) => library(key, `https://a.example/${key}.mp3`)),
    );
    const files = serving(
      Object.fromEntries(
        keys.map((key) => [`https://a.example/${key}.mp3`, mp3]),
      ),
    );
    const first = await pass(scope, episodes, files.get);
    expect([first.made, first.left]).toEqual([3, 2]);
    const second = await pass(scope, episodes, files.get, {
      refusals: first.refusals,
    });
    expect([second.made, second.left]).toEqual([2, 0]);
    expect(scope.of(type)).toHaveLength(5);
  });

  it("does not stop a started file at the run's time budget, and starts none past it", async () => {
    const scope = new FakeScope();
    let clock = 0;
    const episodes = new Map([
      library("s:1", "https://a.example/1.mp3"),
      library("s:2", "https://a.example/2.mp3"),
    ]);
    const files = serving({
      "https://a.example/1.mp3": mp3,
      "https://a.example/2.mp3": mp3,
    });
    const get: GetAudio = (address, options) => {
      clock += 31 * 60_000;
      return files.get(address, options);
    };
    const done = await pass(scope, episodes, get, { now: () => clock });
    expect([done.made, done.left]).toEqual([1, 1]);
  });

  it("does not save a file again once saved, but does when the feed names another enclosure", async () => {
    const scope = new FakeScope();
    const episodes = new Map([library("s:1", "https://a.example/1.mp3?x=1")]);
    const files = serving({
      "https://a.example/1.mp3?x=1": mp3,
      "https://a.example/new.mp3": Buffer.concat([mp3, Buffer.from("more")]),
    });
    await pass(scope, episodes, files.get);
    episodes.set("s:1", {
      ...must(episodes.get("s:1")),
      media: "https://a.example/1.mp3?x=2",
    });
    await pass(scope, episodes, files.get);
    expect(files.asked).toEqual(["https://a.example/1.mp3?x=1"]);
    episodes.set("s:1", {
      ...must(episodes.get("s:1")),
      media: "https://a.example/new.mp3",
    });
    await pass(scope, episodes, files.get);
    expect(files.asked).toHaveLength(2);
    expect(scope.of(type)).toHaveLength(1);
  });

  it("keeps the file when the episode is moved back to the feed, and never saves what a person removed", async () => {
    const scope = new FakeScope();
    const episodes = new Map([
      library("s:1", "https://a.example/1.mp3"),
      library("s:2", "https://a.example/2.mp3"),
    ]);
    const files = serving({
      "https://a.example/1.mp3": mp3,
      "https://a.example/2.mp3": mp3,
    });
    await pass(scope, episodes, files.get);
    episodes.set("s:1", { state: "active", id: "id-s:1" });
    scope.purge(type, "s:2#audio");
    const done = await pass(scope, episodes, files.get);
    expect(scope.rows.has(`${type} s:1#audio`)).toBe(true);
    expect(scope.rows.has(`${type} s:2#audio`)).toBe(false);
    expect(files.asked).toHaveLength(2);
    expect(done.removed).toHaveLength(1);
    scope.state(type, "s:1#audio", "trashed");
    episodes.set("s:1", library("s:1", "https://a.example/other.mp3")[1]);
    await pass(scope, episodes, files.get);
    expect(files.asked).toHaveLength(2);
  });

  it("holds a file too large until the setting rises, and a missing file for a week", async () => {
    const scope = new FakeScope();
    const clock = 1_000_000;
    const episodes = new Map([
      library("s:1", "https://a.example/big.mp3"),
      library("s:2", "https://a.example/gone.mp3"),
    ]);
    const files = serving({
      "https://a.example/big.mp3": "large",
      "https://a.example/gone.mp3": "later",
    });
    let done = await pass(scope, episodes, files.get, {
      now: () => clock,
      capMb: 100,
    });
    expect(done.refused).toBe(2);
    done = await pass(scope, episodes, files.get, {
      now: () => clock + 30 * 86_400_000,
      capMb: 100,
      refusals: done.refusals,
    });
    expect(files.asked).toEqual([
      "https://a.example/big.mp3",
      "https://a.example/gone.mp3",
      "https://a.example/gone.mp3",
    ]);
    await pass(scope, episodes, files.get, {
      now: () => clock + 30 * 86_400_000,
      capMb: 200,
      refusals: done.refusals,
    });
    expect(files.asked.at(-1)).toBe("https://a.example/big.mp3");
  });

  it("backs a broken download off for 30 minutes, then saves it once the host answers", async () => {
    const scope = new FakeScope();
    let clock = 1_000_000;
    const episodes = new Map([library("s:1", "https://a.example/1.mp3")]);
    const answers: Record<string, Buffer | "soon"> = {
      "https://a.example/1.mp3": "soon",
    };
    const files = serving(answers);
    let done = await pass(scope, episodes, files.get, { now: () => clock });
    expect(scope.of(type)).toHaveLength(0);
    answers["https://a.example/1.mp3"] = mp3;
    clock += 10 * 60_000;
    done = await pass(scope, episodes, files.get, {
      now: () => clock,
      refusals: done.refusals,
    });
    expect(files.asked).toHaveLength(1);
    clock += 25 * 60_000;
    done = await pass(scope, episodes, files.get, {
      now: () => clock,
      refusals: done.refusals,
    });
    expect(done.made).toBe(1);
    expect(scope.of(type)).toHaveLength(1);
  });
  it("asks again after 30 minutes when the connection to this machine was refused, since the owner can open it", async () => {
    const scope = new FakeScope();
    let clock = 1_000_000;
    const episodes = new Map([library("s:1", "http://127.0.0.1/1.mp3")]);
    const asked: string[] = [];
    const get: GetAudio = (address) => {
      asked.push(address);
      return Promise.reject(new SandboxRefused(0));
    };
    const done = await pass(scope, episodes, get, { now: () => clock });
    expect(done.refused).toBe(1);
    clock += 35 * 60_000;
    await pass(scope, episodes, get, {
      now: () => clock,
      refusals: done.refusals,
    });
    expect(asked).toHaveLength(2);
  });

  it("carries an audio file attached to the episode under another key, and fetches nothing", async () => {
    const scope = new FakeScope();
    await scope.scope.upsert(type, [
      {
        source_id: "old:1#audio",
        properties: {
          title: "A",
          source_url: "https://a.example/old.mp3",
          blob_ref: "sha256:aa",
          mime_type: "audio/mpeg",
        },
        connections: {
          "attached-to": [{ type: "podcast.episode", id: "s:1" }],
        },
      },
    ]);
    const files = serving({ "https://a.example/1.mp3": mp3 });
    await pass(
      scope,
      new Map([library("s:1", "https://a.example/1.mp3")]),
      files.get,
    );
    expect(files.asked).toEqual([]);
    expect(scope.of(type).map((row) => row.source_id)).toEqual(["s:1#audio"]);
    expect(scope.rows.get(`${type} s:1#audio`)?.properties["source_url"]).toBe(
      "https://a.example/1.mp3",
    );
  });

  it("titles a file within 200 characters without splitting one", async () => {
    const scope = new FakeScope();
    const title = `a${"\u{1F600}".repeat(250)}`;
    await pass(
      scope,
      new Map([library("s:1", "https://a.example/1.mp3", { title })]),
      serving({ "https://a.example/1.mp3": mp3 }).get,
    );
    const saved = String(
      scope.rows.get(`${type} s:1#audio`)?.properties["title"],
    );
    expect(saved).toBe(`a${"\u{1F600}".repeat(199)}`);
  });
});

describe("fetching audio over HTTP", () => {
  const options = (hosts: PrivateHosts | undefined, more = {}) => ({
    privateHosts: hosts,
    capBytes: 10_000,
    enclosureType: undefined,
    signal: new AbortController().signal,
    counted: () => undefined,
    failed: () => undefined,
    ...more,
  });
  const body =
    (bytes: Buffer, type?: string): Handler =>
    (_req, res) => {
      res
        .writeHead(200, { ...(type !== undefined && { "Content-Type": type }) })
        .end(bytes);
    };
  const read = async (stream: ReadableStream<Uint8Array>): Promise<number> =>
    (await new Response(stream).arrayBuffer()).byteLength;

  it("takes its type from the answer, else the enclosure's, else the first bytes", async () => {
    const server = await stub({
      "/typed": body(mp3, "audio/x-m4a; charset=binary"),
      "/plain": body(mp3, "application/octet-stream"),
      "/page": body(Buffer.from("<html>"), "text/html"),
      "/unknown": body(
        Buffer.from("not audio at all"),
        "application/octet-stream",
      ),
    });
    try {
      expect(
        (await gettingAudio(`${server.base}/typed`, options(server.hosts)))
          .mime,
      ).toBe("audio/x-m4a");
      expect(
        (
          await gettingAudio(
            `${server.base}/plain`,
            options(server.hosts, { enclosureType: "audio/mp4" }),
          )
        ).mime,
      ).toBe("audio/mp4");
      const sniff = await gettingAudio(
        `${server.base}/plain`,
        options(server.hosts),
      );
      expect(sniff.mime).toBe("audio/mpeg");
      expect(await read(sniff.stream)).toBe(mp3.length);
      await expect(
        gettingAudio(`${server.base}/page`, options(server.hosts)),
      ).rejects.toThrow();
      await expect(
        gettingAudio(`${server.base}/unknown`, options(server.hosts)),
      ).rejects.toThrow();
    } finally {
      await server.stop();
    }
  });

  it("follows a chain of 8 redirects, and refuses a redirect to a private host the owner did not list", async () => {
    const hops: Record<string, Handler> = {};
    for (let at = 0; at < 8; at += 1)
      hops[`/hop${String(at)}`] = (_req, res) =>
        res.writeHead(302, { Location: `/hop${String(at + 1)}` }).end();
    hops["/hop8"] = body(mp3, "audio/mpeg");
    const server = await stub({
      ...hops,
      "/inward": (_req, res) =>
        res.writeHead(302, { Location: "http://127.0.0.2/x" }).end(),
    });
    try {
      const got = await gettingAudio(
        `${server.base}/hop0`,
        options(server.hosts),
      );
      expect(await read(got.stream)).toBe(mp3.length);
      await expect(
        gettingAudio(`${server.base}/inward`, options(server.hosts)),
      ).rejects.toBeInstanceOf(RefusedAddress);
      await expect(
        gettingAudio(`${server.base}/hop0`, options(server.hosts)),
      ).resolves.toBeDefined();
      await expect(
        gettingAudio(`${server.base}/hop0`, options(undefined)),
      ).rejects.toBeInstanceOf(RefusedAddress);
    } finally {
      await server.stop();
    }
  });

  it("gives up on an endless redirect", async () => {
    const server = await stub({
      "/loop": (_req, res) => res.writeHead(302, { Location: "/loop" }).end(),
    });
    try {
      await expect(
        gettingAudio(`${server.base}/loop`, options(server.hosts)),
      ).rejects.toMatchObject({ reason: "too_many_redirects" });
    } finally {
      await server.stop();
    }
  });

  it("refuses a file over the cap by its declared length, and by its bytes when none is declared", async () => {
    const big = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(20_000)]);
    const server = await stub({
      "/declared": body(big, "audio/mpeg"),
      "/undeclared": (_req, res) => {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.write(big.subarray(0, 8_000));
        setTimeout(() => res.end(big.subarray(8_000)), 20);
      },
      "/lies": (_req, res) => {
        res
          .writeHead(200, {
            "Content-Type": "audio/mpeg",
            "Content-Length": "100",
          })
          .end(big.subarray(0, 100));
      },
    });
    try {
      await expect(
        gettingAudio(`${server.base}/declared`, options(server.hosts)),
      ).rejects.toBeInstanceOf(BodyTooLarge);
      const streamed = await gettingAudio(
        `${server.base}/undeclared`,
        options(server.hosts),
      );
      await expect(read(streamed.stream)).rejects.toBeInstanceOf(BodyTooLarge);
      // The enclosure's own length is no judge: a small answer under a large claim is saved.
      const fine = await gettingAudio(
        `${server.base}/lies`,
        options(server.hosts),
      );
      expect(await read(fine.stream)).toBe(100);
    } finally {
      await server.stop();
    }
  });

  it("cuts a stream that goes quiet, however long the run has", async () => {
    const server = await stub({
      "/quiet": (_req, res) => {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.write(mp3);
      },
    });
    try {
      let failure: unknown;
      const got = await gettingAudio(
        `${server.base}/quiet`,
        options(server.hosts, {
          quietMs: 100,
          failed: (error: unknown) => {
            failure = error;
          },
        }),
      );
      await expect(read(got.stream)).rejects.toThrow();
      expect((failure as Error).message).toContain("quiet");
    } finally {
      await server.stop();
    }
  });
  it("refuses a file far shorter than its episode, by its declared length or its bytes", async () => {
    const short = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(997, 1)]);
    const server = await stub({
      "/declared": (_req, res) =>
        res
          .writeHead(200, {
            "Content-Type": "audio/mpeg",
            "Content-Length": String(short.length),
          })
          .end(short),
      "/streamed": (_req, res) => {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.write(short.subarray(0, 500));
        setTimeout(() => res.end(short.subarray(500)), 20);
      },
    });
    try {
      await expect(
        gettingAudio(
          `${server.base}/declared`,
          options(server.hosts, { minBytes: 5_000 }),
        ),
      ).rejects.toThrow();
      let failure: unknown;
      const streamed = await gettingAudio(
        `${server.base}/streamed`,
        options(server.hosts, {
          minBytes: 5_000,
          failed: (error: unknown) => {
            failure = error;
          },
        }),
      );
      await expect(read(streamed.stream)).rejects.toThrow();
      expect(failure).toBeDefined();
      const enough = await gettingAudio(
        `${server.base}/streamed`,
        options(server.hosts, { minBytes: 1_000 }),
      );
      expect(await read(enough.stream)).toBe(1_000);
    } finally {
      await server.stop();
    }
  });

  it("waits on a reader that stops taking bytes while the host keeps sending", async () => {
    const chunk = Buffer.alloc(64 * 1024, 1);
    const server = await stub({
      "/steady": (_req, res) => {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        for (let at = 0; at < 40; at += 1) res.write(chunk);
        res.end();
      },
    });
    try {
      const got = await gettingAudio(
        `${server.base}/steady`,
        options(server.hosts, { quietMs: 100, capBytes: 10 * 1024 * 1024 }),
      );
      const reader = got.stream.getReader();
      let total = (await reader.read()).value?.length ?? 0;
      // An upload to Marfa that stalls stops taking bytes for longer than the host may go quiet.
      await new Promise((done) => setTimeout(done, 400));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
      }
      expect(total).toBe(40 * chunk.length);
    } finally {
      await server.stop();
    }
  });
});

describe("telling audio from its first bytes", () => {
  it("knows the common containers", () => {
    expect(sniffed(Buffer.from("ID3\x04"))).toBe("audio/mpeg");
    expect(sniffed(Buffer.from([0xff, 0xfb, 0x90]))).toBe("audio/mpeg");
    expect(sniffed(Buffer.from("\0\0\0\x20ftypM4A "))).toBe("audio/mp4");
    expect(sniffed(Buffer.from("OggS"))).toBe("audio/ogg");
    expect(sniffed(Buffer.from("RIFF\0\0\0\0WAVE"))).toBe("audio/wav");
    expect(sniffed(Buffer.from("<html>"))).toBeUndefined();
  });
});

describe("saying how many episodes wait for their audio", () => {
  it("gives the exact count when every show was visited, and a floor when some were not", () => {
    expect(waitingText(1, false)).toBe(
      "an episode in the library waits for its audio; up to 3 are saved a run",
    );
    expect(waitingText(2, false)).toBe(
      "2 episodes in the library wait for their audio; up to 3 are saved a run",
    );
    expect(waitingText(2, true)).toBe(
      "at least 2 episodes in the library wait for their audio, with more shows still to visit; up to 3 are saved a run",
    );
  });
});
