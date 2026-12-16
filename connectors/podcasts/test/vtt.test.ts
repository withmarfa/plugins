import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { toWebVtt } from "../src/vtt.js";

const fixture = (name: string): Buffer =>
  readFileSync(resolve(import.meta.dirname, "fixtures/transcripts", name));

const cueLines = (vtt: string | undefined): string[] =>
  (vtt ?? "").split("\n").filter((line) => line.includes("-->"));

describe("writing a transcript as WebVTT", () => {
  it("keeps Buzzsprout's WebVTT, with its speaker labels as voice spans", () => {
    const vtt = toWebVtt(fixture("buzzsprout.vtt"));
    expect(vtt?.startsWith("WEBVTT\n\n00:00:00.080 --> 00:00:02.080\n")).toBe(
      true,
    );
    expect(vtt).toContain(
      "<v SPEAKER_00>I saw a brilliant exchange on Blue Sky.",
    );
  });

  it("reads Buzzsprout's SRT: commas to points, cue numbers dropped, the speaker label as a voice span", () => {
    const vtt = toWebVtt(fixture("buzzsprout.srt")) ?? "";
    expect(
      vtt.startsWith(
        "WEBVTT\n\n00:00:00.080 --> 00:00:02.080\n<v SPEAKER_00>I saw a brilliant\nexchange on Blue Sky.\n\n",
      ),
    ).toBe(true);
    expect(vtt).not.toMatch(/^\d+$/m);
    expect(cueLines(vtt).some((line) => line.includes(","))).toBe(false);
  });

  it("joins Buzzsprout's word-level JSON into cues by speaker, ending at a sentence end", () => {
    const vtt = toWebVtt(fixture("buzzsprout.json")) ?? "";
    expect(vtt.startsWith("WEBVTT\n\n00:00:00.080 --> ")).toBe(true);
    const [first] = vtt.split("\n\n").slice(1);
    expect(first).toMatch(
      /\n<v SPEAKER_00>I saw a brilliant exchange on Blue Sky\.$/,
    );
    for (const cue of vtt.split("\n\n").slice(1)) {
      const [timing = "", ...text] = cue.trim().split("\n");
      const [from = "", to = ""] = timing.split(" --> ");
      const seconds = (stamp: string): number => {
        const [h = "0", m = "0", s = "0"] = stamp.split(":");
        return Number(h) * 3600 + Number(m) * 60 + Number(s);
      };
      expect(seconds(to) - seconds(from)).toBeLessThanOrEqual(7.5);
      expect(text.join("\n").length).toBeLessThanOrEqual(230);
    }
  });

  it("ends a JSON cue at 7 seconds or 200 characters, and on a change of speaker", () => {
    const words = (speaker: string, count: number, step: number, from = 0) =>
      Array.from({ length: count }, (_, at) => ({
        speaker,
        startTime: from + at * step,
        endTime: from + at * step + step,
        body: "word",
      }));
    const slow = toWebVtt(
      Buffer.from(JSON.stringify({ segments: words("A", 20, 1) })),
    );
    expect(cueLines(slow)).toHaveLength(3);
    const long =
      toWebVtt(
        Buffer.from(JSON.stringify({ segments: words("A", 60, 0.01) })),
      ) ?? "";
    expect(cueLines(long)).toHaveLength(2);
    expect(long.split("\n").every((line) => line.length <= 230)).toBe(true);
    const turns = toWebVtt(
      Buffer.from(
        JSON.stringify({
          segments: [...words("A", 2, 1), ...words("B", 2, 1, 2)],
        }),
      ),
    );
    expect(turns).toContain("<v A>word word");
    expect(turns).toContain("<v B>word word");
  });

  it("reads Omny's single-digit hours, as WebVTT and as SRT served as plain text", () => {
    const vtt = toWebVtt(fixture("omny.vtt")) ?? "";
    expect(vtt).toContain(
      "00:00:01.250 --> 00:00:06.120\n<v Speaker 1>Hey, and welcome",
    );
    const srt = toWebVtt(fixture("omny.srt")) ?? "";
    expect(srt).toContain(
      "00:00:01.250 --> 00:00:06.120\n<v Speaker 1>Hey, and welcome",
    );
  });

  it("reads RedCircle's minutes and seconds with bracketed speaker labels", () => {
    const vtt = toWebVtt(fixture("redcircle.vtt")) ?? "";
    expect(vtt).toContain(
      "00:00:05.615 --> 00:00:28.646\n<v SPEAKER_01>Hello, welcome to the MMQB",
    );
  });

  it("drops Flightcast's cue numbers, and reads Podnews's padded text and header", () => {
    const flight = toWebVtt(fixture("flightcast.vtt")) ?? "";
    expect(flight).toContain(
      "00:00:00.051 --> 00:00:05.876\nThis is the crown of thorns",
    );
    expect(flight).not.toMatch(/^\d+$/m);
    const news = toWebVtt(fixture("podnews.vtt")) ?? "";
    expect(
      news.startsWith(
        "WEBVTT\n\n00:00:00.500 --> 00:00:04.800\nFrom our free daily newsletter",
      ),
    ).toBe(true);
  });

  it("reads Captivate's SRT and its JSON", () => {
    expect(toWebVtt(fixture("captivate.srt"))).toContain(
      "00:00:02.560 --> 00:00:05.360\nThis is a Global Player\noriginal podcast.",
    );
    expect(
      cueLines(toWebVtt(fixture("captivate.json"))).length,
    ).toBeGreaterThan(0);
  });

  it("reads No Agenda's SRT that opens with blank lines", () => {
    expect(toWebVtt(fixture("noagenda.srt"))).toContain(
      "00:00:00.080 --> 00:00:04.470\nFree sauce for meetups!",
    );
  });

  it("refuses markup and plain text with no timings, and an empty body", () => {
    expect(toWebVtt(fixture("buzzsprout.html"))).toBeUndefined();
    expect(toWebVtt(fixture("omny.txt"))).toBeUndefined();
    expect(toWebVtt(Buffer.from(""))).toBeUndefined();
    expect(toWebVtt(Buffer.from('{"segments": []}'))).toBeUndefined();
    expect(toWebVtt(Buffer.from("{broken"))).toBeUndefined();
  });

  it("writes hours past 99 and escapes markup in JSON words", () => {
    const vtt = toWebVtt(
      Buffer.from(
        JSON.stringify({
          segments: [
            { startTime: 360_000, endTime: 360_001, body: "a<b & c." },
          ],
        }),
      ),
    );
    expect(vtt).toBe(
      "WEBVTT\n\n100:00:00.000 --> 100:00:01.000\na&lt;b &amp; c.\n",
    );
  });
});
