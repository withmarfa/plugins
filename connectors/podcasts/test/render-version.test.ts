import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  episodeProperties,
  podcastConversionMs,
  readPodcast,
  showProperties,
} from "../src/read.js";
import { renderVersion } from "../src/run.js";

// The hash of everything the fixture feeds are written as under `renderVersion`. Change them together.
const pinned = { renderVersion: 2, hash: "f61d4e2c99c48b58" };

const folder = resolve(import.meta.dirname, "fixtures");

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, one]) => [key, sorted(one)]),
        )
      : value;

function written(): string {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const all = readdirSync(folder)
    .filter((name) => name.endsWith(".xml"))
    .sort()
    .map((name) => {
      const podcast = readPodcast(
        readFileSync(resolve(folder, name), "utf8"),
        `https://feeds.example/${name}`,
        now,
      );
      const converting = { spent: 0, budget: podcastConversionMs };
      const counts = { unconverted: 0, substituted: 0, late: 0 };
      return [
        name,
        showProperties(podcast.show, converting, counts),
        podcast.episodes.map((episode) =>
          episodeProperties(episode, converting, counts),
        ),
      ];
    });
  return createHash("sha256")
    .update(JSON.stringify(sorted(all)))
    .digest("hex")
    .slice(0, 16);
}

describe("what the fixture feeds are written as", () => {
  it("changes only with renderVersion, so episodes already written are written again when it does", () => {
    expect(
      { renderVersion, hash: written() },
      "The properties written for the fixture feeds changed. If that was on purpose, raise renderVersion in src/run.ts and update `pinned` in this test to the new version and hash; if not, the change to the conversion or to episodeProperties is a fault.",
    ).toEqual(pinned);
  });
});
