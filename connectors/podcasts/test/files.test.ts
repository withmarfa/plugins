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

  async function once(more: Record<string, unknown> = {}): Promise<void> {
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

  it("refuses a setting below 1 or above 4,096 megabytes", async () => {
    serve(withFiles(1));
    for (const value of [0, 4_097]) {
      await expect(
        once({ podcasts_audio_max_mb: value }),
      ).rejects.toMatchObject({ code: 4 });
    }
  });
});
