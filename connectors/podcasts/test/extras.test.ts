import { describe, expect, it } from "vitest";
import { thumbnailFrom } from "../../../kit/test/picture-fixtures.js";
import {
  chaptersIn,
  fetchChapters,
  makeThumbnails,
  maxChaptersPerRun,
  maxThumbnailsPerRun,
  privateHostsFor,
  type GetChapters,
} from "../src/extras.js";
import type { Row } from "../src/rows.js";

const made = new Map<string, string>();
const madeFrom = (address: string): string => made.get(address) ?? "";
const making = async (address: string) => {
  made.set(address, await thumbnailFrom(address));
  return { ok: true, changed: true, uri: madeFrom(address) } as never;
};

function recording() {
  const derived: {
    type: string;
    keys: string[];
    values: Record<string, unknown>;
    when: unknown;
  }[] = [];
  return {
    derived,
    context: {
      signal: new AbortController().signal,
      derive: (
        type: string,
        keys: readonly string[],
        values: Readonly<Record<string, unknown>>,
        options?: { when?: unknown },
      ) => {
        derived.push({
          type,
          keys: [...keys],
          values: { ...values },
          when: options?.when,
        });
        return Promise.resolve();
      },
    },
  };
}

describe("making thumbnails", () => {
  it("gives an episode showing its show's artwork the show's thumbnail with no fetch, and fetches its own otherwise", async () => {
    const art = "https://cdn.example/art.jpg";
    const shows = new Map<string, Row>([
      [
        "show:abc",
        { state: "active", image: art, origin: "https://feeds.example" },
      ],
    ]);
    const episodes = new Map<string, Row>([
      ["abc:1", { state: "active", image: art }],
      ["abc:2", { state: "active", image: art }],
      ["abc:3", { state: "active", image: "https://cdn.example/3.jpg" }],
      ["abc:4", { state: "archived", image: "https://cdn.example/4.jpg" }],
    ]);
    const asked: string[] = [];
    const { context, derived } = recording();
    const done = await makeThumbnails(
      context,
      { shows, episodes },
      {
        privateHosts: new Set(),
        refusals: {},
        make: (address) => {
          asked.push(address);
          return making(address);
        },
      },
    );
    expect(asked).toEqual([art, "https://cdn.example/3.jpg"]);
    expect(derived.map(({ type, keys }) => [type, keys])).toEqual([
      ["podcast.show", ["show:abc"]],
      ["podcast.episode", ["abc:3"]],
      ["podcast.episode", ["abc:1", "abc:2"]],
    ]);
    expect(derived[2]?.values).toEqual({ thumbnail: madeFrom(art) });
    expect(derived[2]?.when).toEqual({ image_url: art });
    expect(done.made).toBe(4);
  });

  it("fetches no more than its share a run, and leaves the rest for the next", async () => {
    const episodes = new Map<string, Row>(
      Array.from({ length: maxThumbnailsPerRun + 3 }, (_, at) => [
        `abc:${String(at).padStart(3, "0")}`,
        { state: "active", image: `https://cdn.example/${String(at)}.jpg` },
      ]),
    );
    let fetched = 0;
    const done = await makeThumbnails(
      recording().context,
      { shows: new Map(), episodes },
      {
        privateHosts: new Set(),
        refusals: {},
        make: (address) => {
          fetched += 1;
          return making(address);
        },
      },
    );
    expect(fetched).toBe(maxThumbnailsPerRun);
    expect(done.left).toBe(3);
    expect(done.cursor).toBe(
      `abc:${String(maxThumbnailsPerRun - 1).padStart(3, "0")}`,
    );
  });
});

describe("fetching chapters", () => {
  const answer = {
    version: "1.2.0",
    chapters: [
      { startTime: 0, title: "Intro" },
      {
        startTime: 61.5,
        title: "<b>Main</b>",
        url: "https://link.example/",
        img: "https://img.example/1.jpg",
      },
      { title: "No start" },
    ],
  };

  it("reads a chapters file and writes it only while the episode still names that address", async () => {
    const episodes = new Map<string, Row>([
      ["abc:1", { state: "active", chaptersUrl: "https://c.example/1.json" }],
      [
        "abc:2",
        {
          state: "active",
          chaptersUrl: "https://c.example/2.json",
          chapters: [],
        },
      ],
      ["abc:3", { state: "active" }],
    ]);
    const asked: string[] = [];
    const { context, derived } = recording();
    const done = await fetchChapters(context, episodes, {
      privateHosts: new Set(),
      refusals: {},
      get: (address) => {
        asked.push(address);
        return Promise.resolve({ json: answer });
      },
    });
    expect(asked).toEqual(["https://c.example/1.json"]);
    expect(derived).toEqual([
      {
        type: "podcast.episode",
        keys: ["abc:1"],
        values: {
          chapters: [
            { start_time: 0, title: "Intro" },
            {
              start_time: 61.5,
              title: "Main",
              url: "https://link.example/",
              image_url: "https://img.example/1.jpg",
            },
          ],
        },
        when: { chapters_url: "https://c.example/1.json" },
      },
    ]);
    expect(done.made).toBe(1);
  });

  it("keeps a refusal for its address alone, and asks again once the address changes", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const get: GetChapters = () => Promise.resolve("later");
    const episodes = new Map<string, Row>([
      ["abc:1", { state: "active", chaptersUrl: "https://c.example/1.json" }],
    ]);
    let asked = 0;
    const counting: GetChapters = (...args) => {
      asked += 1;
      return get(...args);
    };
    const first = await fetchChapters(recording().context, episodes, {
      privateHosts: new Set(),
      refusals: {},
      now,
      get: counting,
    });
    clock += 60_000;
    const second = await fetchChapters(recording().context, episodes, {
      privateHosts: new Set(),
      refusals: first.refusals,
      now,
      get: counting,
    });
    expect(asked).toBe(1);
    expect(second.refused).toBe(1);
    episodes.set("abc:1", {
      state: "active",
      chaptersUrl: "https://c.example/new.json",
    });
    await fetchChapters(recording().context, episodes, {
      privateHosts: new Set(),
      refusals: second.refusals,
      now,
      get: counting,
    });
    expect(asked).toBe(2);
    expect(JSON.stringify(second.refusals)).not.toContain("c.example");
  });

  it("fetches no more than its share a run", async () => {
    const episodes = new Map<string, Row>(
      Array.from({ length: maxChaptersPerRun + 2 }, (_, at) => [
        `abc:${String(at)}`,
        {
          state: "active",
          chaptersUrl: `https://c.example/${String(at)}.json`,
        },
      ]),
    );
    let asked = 0;
    const done = await fetchChapters(recording().context, episodes, {
      privateHosts: new Set(),
      refusals: {},
      get: () => {
        asked += 1;
        return Promise.resolve({ json: answer });
      },
    });
    expect(asked).toBe(maxChaptersPerRun);
    expect(done.left).toBe(2);
  });

  it("reads nothing from a file that is not a chapters file", () => {
    expect(chaptersIn({ chapters: "no" })).toBeUndefined();
    expect(chaptersIn(null)).toBeUndefined();
    expect(chaptersIn({ chapters: [{ startTime: "1" }] })).toEqual([]);
  });
});

describe("the private hosts a picture may use", () => {
  it("allows only the listed host the feed itself is on", () => {
    const listed = new Set(["media.home.arpa"]);
    expect([
      ...privateHostsFor(
        listed,
        "http://media.home.arpa:8080",
        "http://media.home.arpa/a.jpg",
      ),
    ]).toEqual(["media.home.arpa"]);
    expect(
      privateHostsFor(
        listed,
        "https://feeds.example",
        "http://media.home.arpa/a.jpg",
      ).size,
    ).toBe(0);
  });
});
