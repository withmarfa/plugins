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
import { attachedMark } from "../src/transcripts.js";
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

  const onType = (fields: Record<string, { type: string }>): void => {
    marfa.types.set("my.episode", { id: "my.episode", fields });
    marfa.mapping.kinds["episode"] = {
      enabled: true,
      target_type: "my.episode",
      tier: "library",
    };
    marfa.saveMapping();
  };

  it("saves the files of episodes mapped onto another type from a feed that has not changed since", async () => {
    onType({ title: { type: "string" } });
    marfa.mapping.kinds["transcript"] = { enabled: false };
    serve(withFiles(1));
    serveFiles(1);
    must(feeds.served["/show.xml"]).etag = '"1"';
    await once();
    expect(transcripts()).toHaveLength(0);
    marfa.mapping.kinds["transcript"] = { enabled: true };
    audioKind(true);
    await once();
    expect(
      feeds.asked
        .filter(({ path }) => path === "/show.xml")
        .map(({ answered }) => answered),
    ).toEqual([200, 304]);
    expect(transcripts()).toHaveLength(1);
    expect(rowsOf("podcast.audio")).toHaveLength(1);
    expect(rowsOf("my.episode").map(({ properties }) => properties)).toEqual([
      { title: "Episode 1" },
    ]);
  });

  it("saves the files of an episode that left its feed, once the mapping gives their address a field", async () => {
    onType({ title: { type: "string" }, link: { type: "string" } });
    marfa.mapping.kinds["transcript"] = { enabled: false };
    serve(withFiles(1));
    serveFiles(1);
    await once();
    serve([]);
    due();
    marfa.mapping.kinds["episode"] = {
      ...must(marfa.mapping.kinds["episode"]),
      fields: { title: { from: "title" }, link: { from: "transcript_url" } },
    };
    marfa.mapping.kinds["transcript"] = { enabled: true };
    audioKind(true);
    await once();
    expect(transcripts()).toHaveLength(1);
    expect(rowsOf("podcast.audio")).toHaveLength(1);
  });

  it("saves the files of an unmapped episode that left its feed before the kit kept their addresses", async () => {
    marfa.mapping.kinds["transcript"] = { enabled: false };
    serve(withFiles(1));
    serveFiles(1);
    await once();
    serve([]);
    toLibrary();
    due();
    for (const { record } of marfa.agreements.values() as Iterable<{
      record: { beside?: unknown };
    }>)
      delete record.beside;
    marfa.mapping.kinds["transcript"] = { enabled: true };
    audioKind(true);
    await once();
    expect(transcripts()).toHaveLength(1);
    expect(rowsOf("podcast.audio")).toHaveLength(1);
  });

  it("asks no host for an address a mapping once put where the feed's origin goes", async () => {
    marfa.mapping.kinds["episode"] = {
      enabled: true,
      target_type: "podcast.episode",
      tier: "library",
      fields: {
        title: { from: "title" },
        transcript_url: { from: "transcript_url" },
        feed_origin: { from: "transcript_url" },
      },
    };
    marfa.saveMapping();
    marfa.mapping.kinds["transcript"] = { enabled: false };
    const [episode] = withFiles(1);
    const url = `${feeds.base.replace("127.0.0.1", "localhost")}/t-0.vtt`;
    serve([{ ...must(episode), transcripts: [{ url, type: "text/vtt" }] }]);
    serveFiles(1);
    const listed = { podcasts_private_hosts: "127.0.0.1 localhost" };
    await once(listed);
    serve([]);
    due();
    for (const { record } of marfa.agreements.values() as Iterable<{
      record: { beside?: unknown };
    }>)
      delete record.beside;
    await once(listed);
    onType({ title: { type: "string" } });
    marfa.mapping.kinds["transcript"] = { enabled: true };
    due();
    await once(listed);
    expect(asked("/t-0.vtt")).toBe(0);
  });

  it("reads the chapters of an episode mapped onto a type that has no field for their address", async () => {
    onType({
      title: { type: "string" },
      chapters: { type: "array" },
    });
    feeds.served["/chapters.json"] = {
      bytes: Buffer.from('{"chapters":[{"startTime":0,"title":"Start"}]}'),
      type: "application/json+chapters",
    };
    serve(withFiles(1));
    const show = must(feeds.served["/show.xml"]);
    show.body = must(show.body).replace(
      "</item>",
      `<podcast:chapters url="${feeds.base}/chapters.json" type="application/json+chapters"/></item>`,
    );
    await once();
    const [episode] = rowsOf("my.episode");
    expect(episode?.properties["chapters"]).toMatchObject([{ title: "Start" }]);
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
    for (const row of transcripts())
      expect(edgesOf(row.id, "attached-to")).toEqual([
        marfa.row(String(row.source_id).replace(/#transcript$/, "")).id,
      ]);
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

  it("keeps a templated title of a transcript it writes again from what Marfa holds", async () => {
    marfa.mapping.version = 1;
    marfa.mapping.kinds["transcript"] = {
      enabled: true,
      fields: {
        title: { template: "{{ title }} (words)" },
        source_url: { from: "source_url" },
        language: { from: "language" },
        blob_ref: { from: "blob_ref" },
        mime_type: { from: "mime_type" },
      },
    };
    marfa.saveMapping();
    serve(withFiles(1));
    serveFiles(1);
    await once();
    const titled = transcripts()[0]?.properties["title"];
    expect(titled).toMatch(/\.vtt \(words\)$/);

    toLibrary();
    audioKind(true);
    await once();
    const [transcript] = transcripts();
    expect(edgesOf(transcript?.id ?? "", "derived-from")).toContain(
      audio()[0]?.id,
    );
    expect(transcript?.properties["title"]).toBe(titled);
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
  describe("attaching transcripts to their episodes", () => {
    const episodeOf = (row: { source_id: string | undefined }) =>
      marfa.row(String(row.source_id).replace(/#transcript$/, ""));
    const attached = () =>
      transcripts().flatMap((row) => edgesOf(row.id, "attached-to"));
    const writesSince = (before: number) =>
      marfa.requests
        .slice(before)
        .filter(
          (one) =>
            one.method !== "GET" &&
            one.path !== "/items/lookup" &&
            /^\/(items|edges)\b/.test(one.path),
        );
    const listingsSince = (before: number) =>
      marfa.requests
        .slice(before)
        .filter(
          (one) =>
            one.method === "GET" &&
            one.path === "/items" &&
            one.query.get("type") === "podcast.transcript",
        );

    // What a release before transcripts were attached left: the same rows and
    // agreements, no attached-to edge and no mark of the catch-up. The edges go
    // without an event, as they were never drawn.
    function asAnEarlierReleaseLeftThem(): void {
      const ids = new Set(transcripts().map((row) => row.id));
      marfa.edges = marfa.edges.filter(
        (edge) => !(edge.edge_type === "attached-to" && ids.has(edge.from_id)),
      );
      for (const id of ids) {
        const connections = marfa.agreements.get(id)?.record["connections"] as
          Record<string, unknown> | undefined;
        if (connections !== undefined)
          Reflect.deleteProperty(connections, "attached-to");
      }
      Reflect.deleteProperty(vendor(), attachedMark);
      expect(attached()).toEqual([]);
    }

    it("attaches a new transcript to its episode, and keeps it derived from it", async () => {
      serve(withFiles(2));
      serveFiles(2);
      await once();
      expect(transcripts()).toHaveLength(2);
      for (const row of transcripts()) {
        const episode = episodeOf(row);
        expect(edgesOf(row.id, "derived-from")).toEqual([episode.id]);
        expect(edgesOf(row.id, "attached-to")).toEqual([episode.id]);
      }
    });

    for (const withAudio of [false, true])
      it(`attaches the transcripts an earlier release saved, once, ${withAudio ? "with" : "without"} audio saved`, async () => {
        if (withAudio) await savedAudio(3);
        else {
          serve(withFiles(3));
          serveFiles(3);
          await once();
        }
        expect(audio()).toHaveLength(withAudio ? 3 : 0);
        asAnEarlierReleaseLeftThem();

        let before = marfa.requests.length;
        expect(await once()).toContain(
          "transcripts: 3 attached to their episodes",
        );
        for (const row of transcripts()) {
          const episode = episodeOf(row);
          const recording = audio().find(
            (one) => one.source_id === `${String(episode.source_id)}#audio`,
          );
          expect(edgesOf(row.id, "attached-to")).toEqual([episode.id]);
          expect(edgesOf(row.id, "derived-from").sort()).toEqual(
            [
              episode.id,
              ...(recording === undefined ? [] : [recording.id]),
            ].sort(),
          );
        }
        // The witness for the run after: this one wrote and listed.
        expect(writesSince(before).length).toBeGreaterThan(0);
        expect(listingsSince(before).length).toBeGreaterThan(0);

        before = marfa.requests.length;
        await once();
        expect(writesSince(before)).toEqual([]);
        expect(listingsSince(before)).toEqual([]);
        expect(attached()).toHaveLength(3);
      });

    it("leaves a transcript a person put in the bin there, and one they archived archived", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [binned, archived, other] = transcripts();
      marfa.trash(must(binned).id);
      marfa.transition(must(archived).id, "archived");

      await once();
      expect(must(binned).state).toBe("trashed");
      expect(edgesOf(must(binned).id, "attached-to")).toEqual([]);
      expect(must(archived).state).toBe("archived");
      expect(edgesOf(must(archived).id, "attached-to")).toEqual([
        episodeOf(must(archived)).id,
      ]);
      // The witness: in the same run, the active one is attached.
      expect(edgesOf(must(other).id, "attached-to")).toEqual([
        episodeOf(must(other)).id,
      ]);

      const before = marfa.requests.length;
      await once();
      expect(must(binned).state).toBe("trashed");
      expect(writesSince(before)).toEqual([]);
    });

    it("finishes a catch-up whose progress was not saved on the next run, drawing no edge twice", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      const saved = marfa.requests.find(
        (one) => one.method === "PUT" && one.path.endsWith("/state"),
      );
      asAnEarlierReleaseLeftThem();
      marfa.refuseWhere(
        `PUT ${must(saved).path}`,
        (one) => JSON.stringify(one.body).includes(attachedMark),
        503,
        "unavailable",
      );
      await once().catch(() => undefined);
      // The edges landed; the mark that they had did not.
      expect(attached()).toHaveLength(3);
      expect(vendor()[attachedMark]).toBeUndefined();

      marfa.stopRefusing();
      let before = marfa.requests.length;
      await once();
      expect(writesSince(before)).toEqual([]);
      expect(vendor()[attachedMark]).toEqual([]);
      expect(attached()).toHaveLength(3);

      before = marfa.requests.length;
      await once();
      expect(listingsSince(before)).toEqual([]);
    });

    it("puts a transcript in the bin with its episode and brings it back with it, and keeps it when the audio goes", async () => {
      await savedAudio(3);
      const [first, second] = transcripts();
      const episode = episodeOf(must(first));
      marfa.trash(episode.id);
      expect(must(first).state).toBe("trashed");
      marfa.restore(episode.id);
      expect(must(first).state).toBe("active");

      const recording = marfa.row(
        `${String(episodeOf(must(second)).source_id)}#audio`,
      );
      marfa.trash(recording.id);
      due();
      await once();
      expect(must(second).state).toBe("active");
      expect(transcripts().map((row) => row.state)).toEqual([
        "active",
        "active",
        "active",
      ]);
      expect(attached()).toHaveLength(3);
    });
    it("draws the edge of a transcript whose episode is in the bin once the episode comes back", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first] = transcripts();
      const episode = episodeOf(must(first));
      marfa.trash(episode.id);
      await once();
      expect(must(first).state).toBe("active");
      expect(edgesOf(must(first).id, "attached-to")).toEqual([]);
      // The witness: in the same run, the other two are attached.
      expect(attached()).toHaveLength(2);
      expect(vendor()[attachedMark]).toEqual([]);

      marfa.restore(episode.id);
      await once();
      expect(edgesOf(must(first).id, "attached-to")).toEqual([episode.id]);
      expect(vendor()[attachedMark]).toEqual([]);
      marfa.trash(episode.id);
      expect(must(first).state).toBe("trashed");
    });

    // Drawn under the earlier release, whose watch passed its event by, so it
    // goes in without one.
    const drawn = (from: string, to: string): void => {
      const at = new Date().toISOString();
      marfa.edges.push({
        id: `edge-${from}-${to}`,
        from_id: from,
        to_id: to,
        edge_type: "attached-to",
        properties: {},
        created_at: at,
        updated_at: at,
        version: 1,
      });
    };

    it("keeps an attachment a person drew while the episode was in the bin, and draws the episode's", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first, second] = transcripts();
      const episode = episodeOf(must(first));
      const theirs = episodeOf(must(second)).id;
      marfa.trash(episode.id);
      await once();
      drawn(must(first).id, theirs);

      marfa.restore(episode.id);
      await once();
      expect(edgesOf(must(first).id, "attached-to").sort()).toEqual(
        [theirs, episode.id].sort(),
      );
      expect(vendor()[attachedMark]).toEqual([]);
      // The witness: the other two were attached in the first run.
      expect(attached()).toHaveLength(4);
    });

    it("keeps an attachment a person drew after restoring a transcript from the bin, and draws the episode's", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first, second] = transcripts();
      const theirs = episodeOf(must(second)).id;
      marfa.trash(must(first).id);
      await once();
      expect(vendor()[attachedMark]).toEqual([must(first).source_id]);

      marfa.restore(must(first).id);
      drawn(must(first).id, theirs);
      await once();
      expect(edgesOf(must(first).id, "attached-to").sort()).toEqual(
        [theirs, episodeOf(must(first)).id].sort(),
      );
      expect(vendor()[attachedMark]).toEqual([]);
      // The witness: the other two were attached in the first run.
      expect(attached()).toHaveLength(4);
    });

    it("names the episode of a transcript that is back from the bin while the episode is in it, and the edge is drawn once the episode is back", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first] = transcripts();
      const episode = episodeOf(must(first));
      marfa.trash(must(first).id);
      marfa.trash(episode.id);
      await once();
      marfa.restore(must(first).id);
      await once();
      expect(edgesOf(must(first).id, "attached-to")).toEqual([]);
      expect(vendor()[attachedMark]).toEqual([]);

      marfa.restore(episode.id);
      await once();
      expect(edgesOf(must(first).id, "attached-to")).toEqual([episode.id]);
      expect(vendor()[attachedMark]).toEqual([]);
    });

    for (const kind of ["transcript", "episode"])
      it(`leaves the catch-up and its kept list alone while the ${kind} kind is off`, async () => {
        serve(withFiles(3));
        serveFiles(3);
        await once();
        asAnEarlierReleaseLeftThem();
        const [first] = transcripts();
        marfa.trash(must(first).id);
        marfa.mapping.kinds[kind] = { enabled: false };
        marfa.saveMapping();
        let before = marfa.requests.length;
        await once();
        // Nothing is caught up: no mark, and no transcript attached.
        expect(vendor()[attachedMark]).toBeUndefined();
        expect(attached()).toEqual([]);
        expect(listingsSince(before)).toEqual([]);

        marfa.mapping.kinds[kind] = { enabled: true };
        marfa.saveMapping();
        await once();
        // The witness: the same run with the kind on catches up.
        expect(vendor()[attachedMark]).toEqual([must(first).source_id]);
        expect(attached()).toHaveLength(2);

        marfa.mapping.kinds[kind] = { enabled: false };
        marfa.saveMapping();
        marfa.restore(must(first).id);
        before = marfa.requests.length;
        await once();
        expect(vendor()[attachedMark]).toEqual([must(first).source_id]);
        expect(edgesOf(must(first).id, "attached-to")).toEqual([]);
        expect(
          marfa.requests
            .slice(before)
            .filter(
              (one) =>
                one.path === "/items/lookup" &&
                JSON.stringify(one.body).includes(
                  String(must(first).source_id),
                ),
            ),
        ).toEqual([]);
      });

    it("logs how many transcripts it attached to an episode out of the bin, and says nothing when it attached none", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first, second] = transcripts();
      marfa.trash(must(first).id);
      marfa.trash(episodeOf(must(second)).id);
      const log = await once();
      // The second's episode is in the bin: its edge is drawn once it returns.
      expect(log).toContain("transcripts: 1 attached to their episodes");

      marfa.purge(String(must(first).source_id));
      const quiet = await once();
      expect(vendor()[attachedMark]).toEqual([]);
      expect(quiet).not.toContain("attached to their episodes");
    });

    it("attaches no transcript to an episode it was not derived from", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first, second, third] = transcripts();
      // Each transcript's key now names the other's episode.
      const one = episodeOf(must(first));
      const other = episodeOf(must(second));
      [one.source_id, other.source_id] = [other.source_id, one.source_id];

      await once();
      expect(edgesOf(must(first).id, "attached-to")).toEqual([]);
      expect(edgesOf(must(second).id, "attached-to")).toEqual([]);
      // The witness: in the same run, the third is attached.
      expect(edgesOf(must(third).id, "attached-to")).toEqual([
        episodeOf(must(third)).id,
      ]);
    });

    it("keeps an attachment a person drew when the catch-up attaches the transcript to its episode", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      await once();
      asAnEarlierReleaseLeftThem();
      const [first, second] = transcripts();
      const theirs = episodeOf(must(second)).id;
      drawn(must(first).id, theirs);
      await once();
      expect(edgesOf(must(first).id, "attached-to").sort()).toEqual(
        [theirs, episodeOf(must(first)).id].sort(),
      );
      expect(attached()).toHaveLength(4);
    });

    // Each runs with a person's attachment to another episode and, as its
    // witness, without: there the transcript is attached to its episode alone.
    const disturbances: [string, () => Promise<void>][] = [
      [
        "a watch event on the transcript",
        async () => {
          const [first] = transcripts();
          const note = marfa.insert(
            undefined,
            { body: "mine" },
            "core.note",
            "person",
          );
          marfa.drawEdge(must(first).id, note.id, "derived-from");
          await once();
          await once();
        },
      ],
      [
        "a new transcript address in the feed",
        async () => {
          serve(
            withFiles(3).map((episode, at) => ({
              ...episode,
              transcripts: [
                {
                  url: `${feeds.base}/t-${String(at)}-b.vtt`,
                  type: "text/vtt",
                },
              ],
            })),
          );
          for (let at = 0; at < 3; at += 1)
            feeds.served[`/t-${String(at)}-b.vtt`] = {
              bytes: vtt,
              type: "text/vtt",
            };
          await once();
        },
      ],
      [
        "a new key for the episode",
        async () => {
          serve(
            withFiles(3).map((episode) => ({
              ...episode,
              guid: `moved-${episode.guid ?? ""}`,
            })),
          );
          await once();
        },
      ],
    ];
    for (const [disturbance, disturb] of disturbances)
      for (const person of [true, false])
        it(`${person ? "keeps an attachment a person drew" : "attaches a transcript to its episode alone"} across ${disturbance}`, async () => {
          serve(withFiles(3));
          serveFiles(3);
          await once();
          await once();
          const [first, second] = transcripts();
          const theirs = episodeOf(must(second)).id;
          const own = episodeOf(must(first)).id;
          if (person) marfa.drawEdge(must(first).id, theirs, "attached-to");
          await once();
          await disturb();
          expect(edgesOf(must(first).id, "attached-to").sort()).toEqual(
            (person ? [own, theirs] : [own]).sort(),
          );
          expect(episodeOf(must(first)).id).toBe(own);
        });

    it("attaches a transcript that was in the bin during the catch-up once it is restored, and forgets one deleted", async () => {
      serve(withFiles(3));
      serveFiles(3);
      await once();
      asAnEarlierReleaseLeftThem();
      const [first, second] = transcripts();
      const keys = [must(first), must(second)].map((row) =>
        String(row.source_id),
      );
      marfa.trash(must(first).id);
      marfa.trash(must(second).id);
      await once();
      expect(attached()).toHaveLength(1);

      const waiting = (before: number) =>
        marfa.requests.slice(before).filter((one) => {
          const body = one.body as { type?: string; source_ids?: string[] };
          return (
            one.path === "/items/lookup" &&
            body.type === "podcast.transcript" &&
            JSON.stringify(body.source_ids?.slice().sort()) ===
              JSON.stringify(keys.slice().sort())
          );
        });
      let before = marfa.requests.length;
      await once();
      expect(waiting(before)).toHaveLength(1);
      expect(writesSince(before)).toEqual([]);

      marfa.restore(must(first).id);
      marfa.purge(keys[1] ?? "");
      before = marfa.requests.length;
      await once();
      // The witness for the run after: this one read the waiting keys.
      expect(waiting(before)).toHaveLength(1);
      expect(must(first).state).toBe("active");
      expect(edgesOf(must(first).id, "attached-to")).toEqual([
        episodeOf(must(first)).id,
      ]);
      expect(vendor()[attachedMark]).toEqual([]);

      before = marfa.requests.length;
      await once();
      expect(waiting(before)).toEqual([]);
      expect(listingsSince(before)).toEqual([]);
      expect(writesSince(before)).toEqual([]);
    });
  });
});
