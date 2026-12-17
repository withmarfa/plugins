import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  episodesOf,
  feedOf,
  FeedStub,
  type Episode,
} from "../../../scripts/proof/podcasts-stub.js";
import { scriptedMarfa } from "./marfa.js";
import { must } from "./must.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const vtt = readFileSync(
  resolve(import.meta.dirname, "fixtures/transcripts/buzzsprout.vtt"),
);
const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(4000, 7)]);

describe("the connector's transcripts and audio, run as a process", () => {
  let marfa: ScriptedServer;
  let feeds: FeedStub;

  beforeEach(async () => {
    marfa = await scriptedMarfa();
    feeds = await new FeedStub().start();
  });

  afterEach(async () => {
    await marfa.stop();
    await feeds.stop();
  });

  async function once(more: Record<string, unknown> = {}): Promise<string> {
    const { stderr } = await run("node", [built, "--once"], {
      env: marfa.processEnv({
        PATH: process.env["PATH"],
        MARFA_API_URL: marfa.url,
        MARFA_API_KEY: marfa.key,
        podcasts_feeds: `${feeds.base}/show.xml`,
        podcasts_private_hosts: "127.0.0.1",
        ...more,
      }),
      timeout: 30_000,
    });
    expect(stderr).not.toMatch(/failed/);
    if (process.env["SHOW_RUN"] !== undefined) console.log(stderr);
    return stderr;
  }

  const rowsOf = (type: string) =>
    marfa.rows.filter((row) => row.type === type);
  const transcripts = () => rowsOf("podcast.transcript");
  const audio = () => rowsOf("podcast.audio");
  const asked = (path: string): number =>
    feeds.asked.filter((one) => one.path === path).length;
  const serve = (episodes: readonly Episode[]): void => {
    feeds.served["/show.xml"] = {
      body: feedOf({ guid: "5f9c6b06-9f8e-5a2b-8d2a-6a1e2f9c0b11" }, episodes),
    };
  };
  const withFiles = (count: number, prefix = "ep"): Episode[] =>
    episodesOf(count, prefix).map((episode, at) => ({
      ...episode,
      audio: `${feeds.base}/audio-${String(at)}.mp3`,
      duration: "0:03",
      transcripts: [
        { url: `${feeds.base}/t-${String(at)}.vtt`, type: "text/vtt" },
        { url: `${feeds.base}/t-${String(at)}.html`, type: "text/html" },
      ],
    }));
  const serveFiles = (count: number): void => {
    for (let at = 0; at < count; at += 1) {
      feeds.served[`/t-${String(at)}.vtt`] = { bytes: vtt, type: "text/vtt" };
      feeds.served[`/audio-${String(at)}.mp3`] = {
        bytes: mp3,
        type: "audio/mpeg",
      };
    }
  };
  const edgesOf = (id: string, type: string) =>
    marfa.edges
      .filter((edge) => edge.from_id === id && edge.edge_type === type)
      .map((edge) => edge.to_id);
  const vendor = () =>
    (marfa.connectorState?.["state"] ?? {}) as Record<string, unknown>;
  const raised = (): Record<string, string> =>
    Object.assign({}, ...marfa.problems.values()) as Record<string, string>;
  const toLibrary = (): void => {
    for (const episode of rowsOf("podcast.episode")) episode.tier = "library";
  };
  const audioKind = (enabled: boolean): void => {
    marfa.mapping.kinds["audio"] = { enabled };
    marfa.saveMapping();
  };
  // With nothing new in the feed, the sweep runs once an hour; this makes it due.
  const due = (): void => {
    const extras = vendor()["extras"] as { at?: number } | undefined;
    if (extras !== undefined) extras.at = 0;
  };

  it("keeps a transcript of each episode, derived from it, and fetches it again only when the feed names another address", async () => {
    serve(withFiles(2));
    serveFiles(2);
    await once();
    expect(transcripts()).toHaveLength(2);
    const [first] = transcripts();
    expect(first?.properties["mime_type"]).toBe("text/vtt");
    const episode = rowsOf("podcast.episode").find(
      (row) => row.source_id === first?.source_id?.replace("#transcript", ""),
    );
    expect(edgesOf(first?.id ?? "", "derived-from")).toEqual([episode?.id]);
    expect(asked("/t-0.html")).toBe(0);
    await once();
    expect(asked("/t-0.vtt") + asked("/t-1.vtt")).toBe(2);
    const moved = withFiles(2);
    feeds.served["/new.vtt"] = {
      bytes: Buffer.concat([
        vtt,
        Buffer.from("\n\n00:09:00.000 --> 00:09:02.000\nMore\n"),
      ]),
      type: "text/vtt",
    };
    moved[0] = {
      ...must(moved[0]),
      transcripts: [{ url: `${feeds.base}/new.vtt`, type: "text/vtt" }],
    };
    serve(moved);
    await once();
    expect(asked("/new.vtt")).toBe(1);
    expect(transcripts()).toHaveLength(2);
  });

  it("never makes a transcript again that its owner put in the bin", async () => {
    serve(withFiles(1));
    serveFiles(1);
    await once();
    const [row] = transcripts();
    marfa.trash(row?.id ?? "");
    feeds.served["/new.vtt"] = { bytes: vtt, type: "text/vtt" };
    serve([
      {
        ...must(withFiles(1)[0]),
        transcripts: [{ url: `${feeds.base}/new.vtt`, type: "text/vtt" }],
      },
    ]);
    await once();
    expect(asked("/new.vtt")).toBe(0);
    expect(transcripts().map((one) => one.state)).toEqual(["trashed"]);
  });

  it("keeps a transcript with its episode when the feed gives the episode a new guid", async () => {
    serve(withFiles(2));
    serveFiles(2);
    await once();
    const before = transcripts()
      .map((row) => row.id)
      .sort();
    serve(
      withFiles(2).map((episode) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
      })),
    );
    await once();
    expect(
      transcripts()
        .map((row) => row.id)
        .sort(),
    ).toEqual(before);
    expect(
      transcripts().every((row) => row.source_id?.includes(":moved-ep-")),
    ).toBe(true);
    expect(asked("/t-0.vtt") + asked("/t-1.vtt")).toBe(2);
  });

  it("moves the transcript and audio of exactly the episodes a changing key adopts, over several runs", async () => {
    const more = { podcasts_back_catalogue: true };
    const files = (prefix: string, notes?: string): Episode[] =>
      withFiles(342, prefix).map((episode, at) => ({
        ...episode,
        ...(notes !== undefined && { notes }),
        ...((at % 100 !== 0 || at > 200) && { transcripts: [] }),
      }));
    serve(files("ep"));
    serveFiles(342);
    await once(more);
    for (const episode of rowsOf("podcast.episode")) {
      const at = Number(/ep-(\d+)$/.exec(episode.source_id ?? "")?.[1]);
      if (at >= 141 && at % 100 === 41) episode.tier = "library";
    }
    marfa.mapping.kinds["audio"] = { enabled: true };
    marfa.saveMapping();
    await once(more);
    const before = [...transcripts(), ...audio()].map((row) => row.id).sort();
    expect(before).toHaveLength(6);
    const fetched = asked("/t-0.vtt") + asked("/audio-0.mp3");

    // Markdown escapes each asterisk, so about 170 episodes fit the characters a run converts.
    serve(files("new", `<p>${"*".repeat(49_000)}</p>`));
    for (let run = 0; run < 3; run += 1) await once(more);
    expect([...transcripts(), ...audio()].map((row) => row.id).sort()).toEqual(
      before,
    );
    expect(
      [...transcripts(), ...audio()].every((row) =>
        row.source_id?.includes(":new-"),
      ),
    ).toBe(true);
    expect(asked("/t-0.vtt") + asked("/audio-0.mp3")).toBe(fetched);
  }, 120_000);

  it("saves no audio until the kind is turned on, and then only for episodes in the library", async () => {
    serve(withFiles(3));
    serveFiles(3);
    await once();
    const episodes = rowsOf("podcast.episode");
    for (const episode of episodes) episode.tier = "library";
    await once();
    expect(audio()).toHaveLength(0);
    expect(asked("/audio-0.mp3")).toBe(0);

    marfa.mapping.kinds["audio"] = { enabled: true };
    marfa.saveMapping();
    const [newest, second] = episodes;
    if (second !== undefined) second.tier = "feed";
    await once();
    expect(audio()).toHaveLength(2);
    expect(
      audio().every((row) => row.properties["mime_type"] === "audio/mpeg"),
    ).toBe(true);
    const row = audio().find(
      (one) => one.source_id === `${newest?.source_id ?? ""}#audio`,
    );
    expect(edgesOf(row?.id ?? "", "attached-to")).toEqual([newest?.id]);
  });

  async function savedAudio(count: number): Promise<void> {
    serve(withFiles(count));
    serveFiles(count);
    await once();
    for (const episode of rowsOf("podcast.episode")) episode.tier = "library";
    marfa.mapping.kinds["audio"] = { enabled: true };
    marfa.saveMapping();
    await once();
  }

  it("keeps the file of an episode moved back to the feed, and bins it with the episode", async () => {
    await savedAudio(2);
    expect(audio()).toHaveLength(2);
    const [first, second] = rowsOf("podcast.episode");
    if (first !== undefined) first.tier = "feed";
    // A new episode makes the feed be read, which makes the pass due.
    serve(withFiles(3));
    await once();
    expect(audio().map((row) => row.state)).toEqual(["active", "active"]);
    expect(asked("/audio-0.mp3") + asked("/audio-1.mp3")).toBe(2);
    marfa.trash(second?.id ?? "");
    const cascaded = audio().find(
      (row) => row.source_id === `${second?.source_id ?? ""}#audio`,
    );
    expect(cascaded?.state).toBe("trashed");
    expect(
      audio().find((row) => row.source_id === `${first?.source_id ?? ""}#audio`)
        ?.state,
    ).toBe("active");
  });

  it("saves the audio of an episode moved to the library in a show whose feed stays quiet, once the hour is due", async () => {
    audioKind(true);
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 0, minute));
    // Only the channel's build date and the validators change: the feed is read and judged quiet.
    const churn = (minute: number): void => {
      feeds.served["/show.xml"] = {
        body: feedOf(
          {
            guid: "5f9c6b06-9f8e-5a2b-8d2a-6a1e2f9c0b11",
            built: at(minute).toUTCString(),
          },
          withFiles(3),
        ),
        etag: `"v${String(minute)}"`,
      };
    };
    serveFiles(3);
    churn(1);
    await once();
    expect(rowsOf("podcast.episode")).toHaveLength(3);
    expect(audio()).toHaveLength(0);

    toLibrary();
    churn(2);
    await once();
    expect(marfa.runs.at(-1)?.summary).toMatch(/^created 0, updated 0,/);
    expect(audio()).toHaveLength(0);

    due();
    churn(3);
    await once();
    expect(rowsOf("podcast.episode")).toHaveLength(3);
    expect(audio()).toHaveLength(3);
    expect(asked("/audio-0.mp3")).toBe(1);
  });

  it("does not save audio again that its owner put in the bin", async () => {
    await savedAudio(1);
    const [row] = audio();
    marfa.trash(row?.id ?? "");
    serve(withFiles(2));
    await once();
    expect(asked("/audio-0.mp3")).toBe(1);
    expect(audio().map((one) => one.state)).toEqual(["trashed"]);
  });

  it("keeps one audio file and one transcript when an episode with both gets a new guid", async () => {
    await savedAudio(2);
    const before = [...audio(), ...transcripts()].map((row) => row.id).sort();
    serve(
      withFiles(2).map((episode) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
      })),
    );
    await once();
    expect([...audio(), ...transcripts()].map((row) => row.id).sort()).toEqual(
      before,
    );
    expect(audio().every((row) => row.source_id?.includes(":moved-ep-"))).toBe(
      true,
    );
    expect(asked("/audio-0.mp3") + asked("/audio-1.mp3")).toBe(2);
  });

  it("finds the files it holds by key and never lists a type of them", async () => {
    await savedAudio(3);
    expect([audio().length, transcripts().length]).toEqual([3, 3]);
    const before = marfa.requests.length;
    // A new episode makes the feed be read, which makes the sweep due.
    serve(withFiles(4));
    serveFiles(4);
    await once();
    const requests = marfa.requests.slice(before);
    expect(
      requests.filter(
        (one) =>
          one.method === "GET" &&
          one.path === "/items" &&
          one.query.get("filter") === null &&
          ["podcast.audio", "podcast.transcript"].includes(
            one.query.get("type") ?? "",
          ),
      ),
    ).toEqual([]);
    const keys = requests
      .filter((one) => one.path === "/items/lookup")
      .flatMap((one) => JSON.stringify(one.body));
    expect(keys.some((body) => body.includes("#transcript"))).toBe(true);
    expect(keys.some((body) => body.includes("#audio"))).toBe(true);
  });

  it("saves no file past the largest size the owner allows, and says nothing about the address", async () => {
    serve(withFiles(1));
    serveFiles(1);
    feeds.served["/audio-0.mp3"] = {
      bytes: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(1_200_000)]),
      type: "audio/mpeg",
    };
    await once();
    for (const episode of rowsOf("podcast.episode")) episode.tier = "library";
    marfa.mapping.kinds["audio"] = { enabled: true };
    marfa.saveMapping();
    await once({ podcasts_audio_max_mb: 1 });
    expect(audio()).toHaveLength(0);
    expect(asked("/audio-0.mp3")).toBe(1);
    serve([
      ...withFiles(1),
      { guid: "extra", title: "Extra", date: "2026-12-02T09:00:00Z" },
    ]);
    await once({ podcasts_audio_max_mb: 2 });
    expect(audio()).toHaveLength(1);
  });

  it("keeps a file it could not fetch waiting across runs, longer each time", async () => {
    serve(withFiles(1));
    feeds.served["/audio-0.mp3"] = { status: 503 };
    await once();
    toLibrary();
    audioKind(true);
    await once();
    due();
    await once();
    expect(asked("/audio-0.mp3")).toBe(1);
    const waits: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const refusals = vendor()["audio_refusals"] as Record<
        string,
        { u: number; n: number }
      >;
      const [held] = Object.values(refusals);
      expect(held?.n).toBe(round + 1);
      waits.push((held?.u ?? 0) - Date.now());
      if (held !== undefined) held.u = 0;
      due();
      await once();
    }
    expect(asked("/audio-0.mp3")).toBe(4);
    expect(waits[1]).toBeGreaterThan(waits[0] ?? 0);
    expect(waits[2]).toBeGreaterThan(waits[1] ?? 0);
  });

  it("saves another show's audio while every file of the show swept before it fails", async () => {
    const first = "00000000-0000-5000-8000-000000000000";
    const second = "ffffffff-ffff-5fff-8fff-ffffffffffff";
    const episodes = (prefix: string): Episode[] =>
      episodesOf(3, prefix).map((episode, at) => ({
        ...episode,
        audio: `${feeds.base}/${prefix}-${String(at)}.mp3`,
        duration: "0:03",
      }));
    feeds.served["/a.xml"] = { body: feedOf({ guid: first }, episodes("a")) };
    feeds.served["/b.xml"] = {
      body: feedOf({ guid: second }, episodes("b").slice(0, 1)),
    };
    for (let at = 0; at < 3; at += 1)
      feeds.served[`/a-${String(at)}.mp3`] = { status: 503 };
    feeds.served["/b-0.mp3"] = { bytes: mp3, type: "audio/mpeg" };
    const both = {
      podcasts_feeds: `${feeds.base}/a.xml\n${feeds.base}/b.xml`,
    };
    await once(both);
    toLibrary();
    audioKind(true);
    await once(both);
    expect(asked("/b-0.mp3")).toBe(0);
    due();
    await once(both);
    expect(audio()).toHaveLength(1);
    expect(asked("/b-0.mp3")).toBe(1);
    expect([0, 1, 2].map((at) => asked(`/a-${String(at)}.mp3`))).toEqual([
      1, 1, 1,
    ]);
  });

  it("does not call a file saved when the new address its feed names cannot be fetched", async () => {
    await savedAudio(1);
    const [row] = audio();
    const moved = withFiles(1).map((episode) => ({
      ...episode,
      audio: `${feeds.base}/gone-0.mp3`,
    }));
    serve(moved);
    const said = await once();
    expect(said).toContain("audio: 0 saved, 1 refused");
    expect(row?.properties["source_url"]).toBe(`${feeds.base}/audio-0.mp3`);
    for (let run = 0; run < 2; run += 1) {
      due();
      expect(await once()).toContain("audio: 0 saved, 1 refused");
    }
    expect(asked("/gone-0.mp3")).toBe(1);
  });

  it("carries audio, binned audio included, across a key change made while the audio kind is off, and fetches none of it again", async () => {
    await savedAudio(3);
    const [, binned] = audio();
    marfa.trash(binned?.id ?? "");
    // A run sees the bin while the kind is on; it cannot see it once the kind is off.
    due();
    await once();
    audioKind(false);
    serve(
      withFiles(3).map((episode) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
      })),
    );
    await once();
    audioKind(true);
    await once();
    due();
    await once();
    expect(audio()).toHaveLength(3);
    expect(
      audio()
        .map((row) => `${row.state} ${String(row.source_id?.split(":")[1])}`)
        .sort(),
    ).toEqual([
      "active moved-ep-1#audio",
      "active moved-ep-3#audio",
      "trashed ep-2#audio",
    ]);
    expect([0, 1, 2].map((at) => asked(`/audio-${String(at)}.mp3`))).toEqual([
      1, 1, 1,
    ]);
  });

  it("treats a carried file as current when the episode's key and its enclosure's address both change", async () => {
    await savedAudio(2);
    const ids = audio()
      .map((row) => row.id)
      .sort();
    for (let at = 0; at < 2; at += 1)
      feeds.served[`/moved/audio-${String(at)}.mp3`] = {
        bytes: mp3,
        type: "audio/mpeg",
      };
    serve(
      withFiles(2).map((episode, at) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
        audio: `${feeds.base}/moved/audio-${String(at)}.mp3`,
      })),
    );
    await once();
    due();
    await once();
    expect(
      audio()
        .map((row) => row.id)
        .sort(),
    ).toEqual(ids);
    expect(asked("/moved/audio-0.mp3") + asked("/moved/audio-1.mp3")).toBe(0);
    expect(
      audio()
        .map((row) => row.properties["source_url"])
        .sort(),
    ).toEqual([
      `${feeds.base}/moved/audio-0.mp3`,
      `${feeds.base}/moved/audio-1.mp3`,
    ]);
  });

  it("says how many episodes' audio is over the size the owner allows, and nothing else about it", async () => {
    serve(withFiles(2));
    serveFiles(2);
    const big = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(1_200_000)]);
    for (let at = 0; at < 2; at += 1)
      feeds.served[`/audio-${String(at)}.mp3`] = {
        bytes: big,
        type: "audio/mpeg",
        headers: { "Content-Length": String(big.length) },
      };
    await once();
    toLibrary();
    audioKind(true);
    await once({ podcasts_audio_max_mb: 1 });
    const conditions = raised();
    expect(conditions["audio:too-large"]).toBe(
      "2 episodes' audio is larger than podcasts_audio_max_mb (1 MB), so it is not saved; raise the setting to save it",
    );
    expect(
      Object.keys(conditions).filter((key) => key.startsWith("file-unloaded")),
    ).toEqual([]);
    await once({ podcasts_audio_max_mb: 1 });
    expect(raised()["audio:too-large"]).toBeDefined();
    await once({ podcasts_audio_max_mb: 2 });
    expect(audio()).toHaveLength(2);
    expect(raised()["audio:too-large"]).toBeUndefined();
  });

  it("keeps no file far shorter than its episode, and asks again later", async () => {
    serve(withFiles(1).map((episode) => ({ ...episode, duration: "1:00:00" })));
    // Thirty seconds at 128 kbit/s, sent with no length declared.
    feeds.served["/audio-0.mp3"] = {
      bytes: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(479_997, 1)]),
      type: "audio/mpeg",
    };
    await once();
    toLibrary();
    audioKind(true);
    await once();
    expect(audio()).toHaveLength(0);
    due();
    await once();
    expect(asked("/audio-0.mp3")).toBe(1);
    const [held] = Object.values(
      vendor()["audio_refusals"] as Record<string, { u: number }>,
    );
    expect((held?.u ?? 0) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
  });

  it("derives a transcript from its recording when both are saved in one run", async () => {
    serve(withFiles(1).map((episode) => ({ ...episode, transcripts: [] })));
    serveFiles(1);
    await once();
    toLibrary();
    audioKind(true);
    serve(withFiles(1));
    await once();
    const [recording] = audio();
    const [transcript] = transcripts();
    expect(recording).toBeDefined();
    expect(edgesOf(transcript?.id ?? "", "derived-from")).toContain(
      recording?.id,
    );
  });

  it("never chooses a transcript the feed labels text/plain, whatever its text", async () => {
    const plain = (at: number) => ({
      url: `${feeds.base}/p-${String(at)}.txt`,
      type: "text/plain",
    });
    serve(
      withFiles(2).map((episode, at) => ({
        ...episode,
        transcripts:
          at === 1
            ? [plain(at), { url: `${feeds.base}/t-1.vtt`, type: "text/vtt" }]
            : [plain(at)],
      })),
    );
    serveFiles(2);
    feeds.served["/p-0.txt"] = {
      bytes: readFileSync(
        resolve(import.meta.dirname, "fixtures/transcripts/omny.txt"),
      ),
      type: "text/plain",
    };
    await once();
    await once();
    expect(transcripts().map((row) => row.properties["source_url"])).toEqual([
      `${feeds.base}/t-1.vtt`,
    ]);
    expect(asked("/p-0.txt") + asked("/p-1.txt")).toBe(0);
  });

  it("keeps what it learned about files when another row of the run is refused, run after run", async () => {
    serve(withFiles(2));
    serveFiles(2);
    feeds.served["/audio-0.mp3"] = { status: 503 };
    feeds.served["/t-0.vtt"] = { status: 503 };
    marfa.mapping.kinds["transcript"] = { enabled: false };
    await once();
    toLibrary();
    audioKind(true);
    marfa.mapping.kinds["transcript"] = { enabled: true };
    const other = rowsOf("podcast.episode").find((row) =>
      row.source_id?.endsWith(must(withFiles(2)[1]).guid ?? ""),
    );
    serve(
      withFiles(2).map((episode, at) =>
        at === 1 ? { ...episode, title: "Retitled" } : episode,
      ),
    );
    marfa.refuseWhere(
      `PATCH /items/${other?.id ?? ""}`,
      () => true,
      400,
      "invalid_properties",
    );
    for (let run = 0; run < 4; run += 1) {
      due();
      await once();
    }
    expect([asked("/audio-0.mp3"), asked("/t-0.vtt")]).toEqual([1, 1]);
  });

  it("carries audio and a transcript across a key change made while their kinds are off, in a run another row holds back, and fetches none of it again", async () => {
    serve(withFiles(4));
    serveFiles(4);
    await once();
    toLibrary();
    audioKind(true);
    await once();
    due();
    await once();
    expect(audio()).toHaveLength(4);
    expect(transcripts()).toHaveLength(4);
    const held = rowsOf("podcast.episode").find((row) =>
      row.source_id?.endsWith(must(withFiles(4)[3]).guid ?? ""),
    );
    marfa.mapping.kinds["transcript"] = { enabled: false };
    audioKind(false);
    serve(
      withFiles(4).map((episode, at) =>
        at < 3
          ? { ...episode, guid: `moved-${episode.guid ?? ""}` }
          : { ...episode, title: "Retitled" },
      ),
    );
    marfa.refuseWhere(
      `PATCH /items/${held?.id ?? ""}`,
      () => true,
      400,
      "invalid_properties",
    );
    await once();
    marfa.stopRefusing();
    marfa.mapping.kinds["transcript"] = { enabled: true };
    audioKind(true);
    for (let run = 0; run < 2; run += 1) {
      due();
      await once();
    }
    const moved = (rows: typeof marfa.rows): number =>
      rows.filter(
        (row) =>
          row.state === "active" && row.source_id?.includes(":moved-ep-"),
      ).length;
    expect(audio()).toHaveLength(4);
    expect(transcripts()).toHaveLength(4);
    expect([moved(audio()), moved(transcripts())]).toEqual([3, 3]);
    expect([0, 1, 2, 3].map((at) => asked(`/audio-${String(at)}.mp3`))).toEqual(
      [1, 1, 1, 1],
    );
    expect([0, 1, 2, 3].map((at) => asked(`/t-${String(at)}.vtt`))).toEqual([
      1, 1, 1, 1,
    ]);
    expect(vendor()).not.toHaveProperty("follower_moves");
  });

  it("never makes a transcript again that its owner binned, across a key change made while the kind is off", async () => {
    serve(withFiles(3));
    serveFiles(3);
    await once();
    const [, binned] = transcripts();
    marfa.trash(binned?.id ?? "");
    due();
    await once();
    marfa.mapping.kinds["transcript"] = { enabled: false };
    serve(
      withFiles(3).map((episode) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
      })),
    );
    await once();
    marfa.mapping.kinds["transcript"] = { enabled: true };
    await once();
    due();
    await once();
    expect(
      transcripts()
        .map((row) => `${row.state} ${String(row.source_id?.split(":")[1])}`)
        .sort(),
    ).toEqual([
      "active moved-ep-1#transcript",
      "active moved-ep-3#transcript",
      "trashed ep-2#transcript",
    ]);
    expect([0, 1, 2].map((at) => asked(`/t-${String(at)}.vtt`))).toEqual([
      1, 1, 1,
    ]);
  });

  it("never makes a transcript again that its owner binned, though a later feed fails the run after the key change", async () => {
    const second = `${feeds.base}/second.xml`;
    const both = { podcasts_feeds: `${feeds.base}/show.xml\n${second}` };
    const other = (guid: string): Episode[] =>
      episodesOf(3, guid).map((episode) => ({
        ...episode,
        title: `Other ${episode.title}`,
      }));
    const serveOther = (guid: string): void => {
      feeds.served["/second.xml"] = {
        body: feedOf(
          { title: "Other Show", guid: "b0e8c1c2-3d4f-5a6b-9c7d-1e2f3a4b5c6d" },
          other(guid),
        ),
      };
    };
    serve(withFiles(3));
    serveOther("o");
    serveFiles(3);
    await once(both);
    const [, binned] = transcripts();
    marfa.trash(binned?.id ?? "");
    due();
    await once(both);
    serve(
      withFiles(3).map((episode) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
      })),
    );
    serveOther("p");
    for (const row of rowsOf("podcast.episode"))
      if (String(row.properties["title"]).startsWith("Other"))
        marfa.refuseWhere(
          `PATCH /items/${row.id}`,
          () => true,
          500,
          "internal",
        );
    await expect(once(both)).rejects.toThrow();
    marfa.stopRefusing();
    await once(both);
    due();
    await once(both);
    expect(
      transcripts()
        .filter((row) => row.source_id?.includes(":moved-ep-") ?? false)
        .map((row) => `${row.state} ${String(row.source_id?.split(":")[1])}`)
        .sort(),
    ).toEqual(["active moved-ep-1#transcript", "active moved-ep-3#transcript"]);
  });

  it("waits a week for a file that is far shorter than its feed says, and says so", async () => {
    serve(withFiles(1).map((episode) => ({ ...episode, duration: "1:00:00" })));
    feeds.served["/audio-0.mp3"] = {
      bytes: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(479_997, 1)]),
      type: "audio/mpeg",
    };
    await once();
    toLibrary();
    audioKind(true);
    await once();
    expect(raised()["audio:too-short"]).toBeUndefined();
    const refusals = vendor()["audio_refusals"] as Record<
      string,
      { u: number }
    >;
    const [first] = Object.values(refusals);
    if (first !== undefined) first.u = 0;
    due();
    await once();
    expect(asked("/audio-0.mp3")).toBe(2);
    expect(raised()["audio:too-short"]).toBe(
      "an episode's audio is far shorter than its feed says, so it is not saved; the feed may overstate the duration",
    );
    const [held] = Object.values(
      vendor()["audio_refusals"] as Record<string, { u: number }>,
    );
    expect((held?.u ?? 0) - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60_000);
    due();
    await once();
    expect(asked("/audio-0.mp3")).toBe(2);
    expect(raised()["audio:too-short"]).toBeDefined();
  });

  it("says how many episodes in the library wait for their audio", async () => {
    serve(withFiles(5));
    serveFiles(5);
    await once();
    toLibrary();
    audioKind(true);
    await once();
    expect(raised()["audio:waiting"]).toBe(
      "2 episodes in the library wait for their audio; up to 3 are saved a run",
    );
    await once();
    expect(audio()).toHaveLength(5);
    expect(raised()["audio:waiting"]).toBeUndefined();
  });

  it("refuses a setting below 1 or above 4,096 megabytes", async () => {
    serve(withFiles(1));
    for (const value of [0, 4_097]) {
      await expect(
        once({ podcasts_audio_max_mb: value }),
      ).rejects.toMatchObject({ code: 4 });
    }
  });
});
