import { describe, expect, it } from "vitest";
import { thumbnailFrom } from "../../../kit/test/picture-fixtures.js";
import type { Item } from "@withmarfa/connector";
import {
  chaptersIn,
  chaptersPass,
  maxChaptersPerRun,
  maxSweptEpisodes,
  maxThumbnailsPerRun,
  privateHostsFor,
  sweep,
  thumbnailPass,
  type GetChapters,
  type Pass,
} from "../src/extras.js";
import type { ChapterRefusals } from "../src/extras.js";
import type { Row } from "../src/rows.js";
import { privateHosts } from "../src/settings.js";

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
    const pass = thumbnailPass(context, {
      kinds: { shows: true, episodes: true },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make: (address) => {
        asked.push(address);
        return making(address);
      },
    });
    await pass.visit({ id: "show:abc", row: shows.get("show:abc") }, episodes);
    expect(asked).toEqual([art, "https://cdn.example/3.jpg"]);
    expect(derived.map(({ type, keys }) => [type, keys])).toEqual([
      ["podcast.show", ["show:abc"]],
      ["podcast.episode", ["abc:3"]],
      ["podcast.episode", ["abc:1", "abc:2"]],
    ]);
    expect(derived[2]?.values).toEqual({ thumbnail: madeFrom(art) });
    expect(derived[2]?.when).toEqual({ image_url: art });
    expect(pass.done.made).toBe(4);
  });

  it("makes each kind's thumbnails only while its type takes them", async () => {
    const art = "https://cdn.example/art.jpg";
    const show = { id: "show:abc", row: { state: "active", image: art } };
    const episodes = new Map<string, Row>([
      ["abc:1", { state: "active", image: art }],
      ["abc:2", { state: "active", image: art }],
      ["abc:3", { state: "active", image: "https://cdn.example/3.jpg" }],
    ]);
    const asked: string[] = [];
    const make = (address: string) => {
      asked.push(address);
      return making(address);
    };
    const episodesOnly = recording();
    await thumbnailPass(episodesOnly.context, {
      kinds: { shows: false, episodes: true },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make,
    }).visit(show, episodes);
    expect(asked).toEqual([art, "https://cdn.example/3.jpg"]);
    expect(episodesOnly.derived.map(({ type, keys }) => [type, keys])).toEqual([
      ["podcast.episode", ["abc:3"]],
      ["podcast.episode", ["abc:1", "abc:2"]],
    ]);
    const showsOnly = recording();
    await thumbnailPass(showsOnly.context, {
      kinds: { shows: true, episodes: false },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make,
    }).visit(show, episodes);
    expect(showsOnly.derived.map(({ type, keys }) => [type, keys])).toEqual([
      ["podcast.show", ["show:abc"]],
    ]);
  });

  it("fetches no more than its share a run, and leaves the rest for the next", async () => {
    const episodes = new Map<string, Row>(
      Array.from({ length: maxThumbnailsPerRun + 3 }, (_, at) => [
        `abc:${String(at).padStart(3, "0")}`,
        { state: "active", image: `https://cdn.example/${String(at)}.jpg` },
      ]),
    );
    let fetched = 0;
    const pass = thumbnailPass(recording().context, {
      kinds: { shows: true, episodes: true },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make: (address) => {
        fetched += 1;
        return making(address);
      },
    });
    await pass.visit({ id: "show:abc", row: undefined }, episodes);
    expect(fetched).toBe(maxThumbnailsPerRun);
    expect(pass.done.left).toBe(3);
    expect(pass.spent).toBe(true);
  });

  it("spends none of its share on an address that is not an address", async () => {
    const episodes = new Map<string, Row>(
      Array.from({ length: maxThumbnailsPerRun + 3 }, (_, at) => [
        `abc:${String(at).padStart(3, "0")}`,
        { state: "active", image: `https://cdn.example/${String(at)}.jpg` },
      ]),
    );
    const pass = thumbnailPass(recording().context, {
      kinds: { shows: true, episodes: true },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make: () => Promise.resolve({ ok: false, reason: "invalid_address" }),
    });
    await pass.visit({ id: "show:abc", row: undefined }, episodes);
    expect(pass.done.refused).toBe(maxThumbnailsPerRun + 3);
    expect(pass.done.left).toBe(0);
    expect(pass.spent).toBe(false);
  });

  it("spends its share on a picture that redirects to http, since a request was made", async () => {
    const episodes = new Map<string, Row>(
      Array.from({ length: maxThumbnailsPerRun + 3 }, (_, at) => [
        `abc:${String(at).padStart(3, "0")}`,
        { state: "active", image: `http://cdn.example/${String(at)}.jpg` },
      ]),
    );
    let asked = 0;
    const pass = thumbnailPass(recording().context, {
      kinds: { shows: true, episodes: true },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make: () => {
        asked += 1;
        return Promise.resolve({ ok: false, reason: "not_https" });
      },
    });
    await pass.visit({ id: "show:abc", row: undefined }, episodes);
    expect(asked).toBe(maxThumbnailsPerRun);
    expect(pass.done.refused).toBe(maxThumbnailsPerRun);
    expect(pass.done.left).toBe(3);
    expect(pass.spent).toBe(true);
  });

  it.each(["http://cdn.example:8080", "ftp://cdn.example"])(
    "spends none of its share on %s, which is refused before any request",
    async (origin) => {
      const episodes = new Map<string, Row>(
        Array.from({ length: maxThumbnailsPerRun + 3 }, (_, at) => [
          `abc:${String(at).padStart(3, "0")}`,
          { state: "active", image: `${origin}/${String(at)}.jpg` },
        ]),
      );
      const pass = thumbnailPass(recording().context, {
        kinds: { shows: true, episodes: true },
        privateHosts: privateHosts(undefined),
        refusals: {},
        make: () => Promise.resolve({ ok: false, reason: "not_https" }),
      });
      await pass.visit({ id: "show:abc", row: undefined }, episodes);
      expect(pass.done.refused).toBe(maxThumbnailsPerRun + 3);
      expect(pass.done.left).toBe(0);
      expect(pass.spent).toBe(false);
    },
  );

  it("spends its share on an https picture that redirects to http, since a request was made", async () => {
    const episodes = new Map<string, Row>(
      Array.from({ length: maxThumbnailsPerRun + 3 }, (_, at) => [
        `abc:${String(at).padStart(3, "0")}`,
        { state: "active", image: `https://cdn.example/${String(at)}.jpg` },
      ]),
    );
    const pass = thumbnailPass(recording().context, {
      kinds: { shows: true, episodes: true },
      privateHosts: privateHosts(undefined),
      refusals: {},
      make: () => Promise.resolve({ ok: false, reason: "not_https" }),
    });
    await pass.visit({ id: "show:abc", row: undefined }, episodes);
    expect(pass.done.left).toBe(3);
    expect(pass.spent).toBe(true);
  });
});

describe("fetching chapters", () => {
  const show = { id: "show:abc", row: undefined };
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
    const pass = chaptersPass(context, {
      privateHosts: privateHosts(undefined),
      refusals: {},
      get: (address) => {
        asked.push(address);
        return Promise.resolve({ json: answer });
      },
    });
    await pass.visit(show, episodes);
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
    expect(pass.done.made).toBe(1);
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
    const visit = async (refusals: ChapterRefusals) => {
      const pass = chaptersPass(recording().context, {
        privateHosts: privateHosts(undefined),
        refusals,
        now,
        get: counting,
      });
      await pass.visit(show, episodes);
      return { refused: pass.done.refused, refusals: pass.refusals() };
    };
    const first = await visit({});
    clock += 60_000;
    const second = await visit(first.refusals);
    expect(asked).toBe(1);
    expect(second.refused).toBe(1);
    episodes.set("abc:1", {
      state: "active",
      chaptersUrl: "https://c.example/new.json",
    });
    await visit(second.refusals);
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
    const pass = chaptersPass(recording().context, {
      privateHosts: privateHosts(undefined),
      refusals: {},
      get: () => {
        asked += 1;
        return Promise.resolve({ json: answer });
      },
    });
    await pass.visit(show, episodes);
    expect(asked).toBe(maxChaptersPerRun);
    expect(pass.done.left).toBe(2);
  });

  it("reads nothing from a file that is not a chapters file", () => {
    expect(chaptersIn({ chapters: "no" })).toBeUndefined();
    expect(chaptersIn(null)).toBeUndefined();
    expect(chaptersIn({ chapters: [{ startTime: "1" }] })).toEqual([]);
  });
});

describe("sweeping the shows", () => {
  const shows = new Map<string, Row>(
    ["show:a", "show:b", "show:c", "show:d"].map((id) => [
      id,
      { state: "active" },
    ]),
  );
  const holding = (size: number) => {
    const asked: string[] = [];
    return {
      asked,
      context: {
        held: () => Promise.reject(new Error("every episode was listed")),
        linked: (
          _type: string,
          _connection: string,
          target: { type: string; id: string },
        ) => {
          asked.push(target.id);
          const show = target.id.slice("show:".length);
          return Promise.resolve({
            rows: Array.from(
              { length: size },
              (_, at) =>
                ({
                  id: `${show}-${String(at)}`,
                  type: "podcast.episode",
                  state: "active",
                  source_id: `${show}:${String(at)}`,
                  properties: {},
                }) as unknown as Item,
            ).concat({
              id: "elsewhere",
              type: "podcast.episode",
              state: "active",
              source_id: "other:1",
              properties: {},
            } as unknown as Item),
            waiting: [],
          });
        },
      },
    };
  };
  const counting = (): Pass & { seen: string[] } => {
    const seen: string[] = [];
    return {
      seen,
      spent: false,
      done: { made: 0, refused: 0, left: 0 },
      visit: (_show, episodes) => {
        seen.push(...episodes.keys());
        return Promise.resolve();
      },
    };
  };

  it("reads one show's own episodes at a time: the next show in turn, the shows written this run, then the rest in turn", async () => {
    const { context, asked } = holding(2);
    const pass = counting();
    const done = await sweep(context, shows, [pass], {
      first: new Set(["show:c"]),
      cursor: "show:a",
    });
    expect(asked).toEqual(["show:b", "show:c", "show:d", "show:a"]);
    expect(pass.seen).not.toContain("other:1");
    expect(done).toEqual({ whole: true });
  });

  it("reads the newest episodes once, no more than a run may read, where the mapping dropped the connection, and still a show's own at a time", async () => {
    const listed: unknown[] = [];
    const seen: [string, string[]][] = [];
    const context = {
      linked: () => Promise.resolve(undefined),
      held: (_type: string, options?: { most?: number }) => {
        listed.push(options?.most);
        return Promise.resolve({
          rows: ["a:1", "a:2", "c:1", "other:1"].map(
            (source_id) =>
              ({
                id: source_id,
                type: "podcast.episode",
                state: "active",
                source_id,
                properties: {},
              }) as unknown as Item,
          ),
          waiting: [],
        });
      },
    };
    const done = await sweep(
      context,
      shows,
      [
        {
          ...counting(),
          visit: ({ id }, episodes) => {
            seen.push([id, [...episodes.keys()]]);
            return Promise.resolve();
          },
        },
      ],
      { first: new Set(), cursor: undefined },
    );
    expect(seen).toEqual([
      ["show:a", ["a:1", "a:2"]],
      ["show:b", []],
      ["show:c", ["c:1"]],
      ["show:d", []],
    ]);
    expect(listed).toEqual([maxSweptEpisodes]);
    expect(done).toEqual({ whole: true });
  });

  it("stops past the episodes a run may read, and goes on from there next run", async () => {
    const { context, asked } = holding(maxSweptEpisodes / 2);
    const done = await sweep(context, shows, [counting()], {
      first: new Set(),
      cursor: undefined,
    });
    expect(asked).toEqual(["show:a", "show:b"]);
    expect(done).toEqual({ whole: false, cursor: "show:b" });
    const next = holding(1);
    await sweep(next.context, shows, [counting()], {
      first: new Set(),
      cursor: done.cursor,
    });
    expect(next.asked).toEqual(["show:c", "show:d", "show:a", "show:b"]);
  });

  it("gives every show its turn while the shows written each run hold more than a run may read", async () => {
    const all = new Map<string, Row>(
      [
        "show:big-1",
        "show:big-2",
        "show:big-3",
        "show:quiet-1",
        "show:quiet-2",
      ].map((id) => [id, { state: "active" }]),
    );
    const written = new Set(["show:big-1", "show:big-2", "show:big-3"]);
    const asked: string[] = [];
    const context = {
      held: () => Promise.reject(new Error("every episode was listed")),
      linked: (
        _type: string,
        _connection: string,
        target: { type: string; id: string },
      ) => {
        asked.push(target.id);
        const show = target.id.slice("show:".length);
        return Promise.resolve({
          rows: Array.from(
            { length: written.has(target.id) ? 2_000 : 3 },
            (_, at) =>
              ({
                id: `${show}-${String(at)}`,
                type: "podcast.episode",
                state: "active",
                source_id: `${show}:${String(at)}`,
                properties: {},
              }) as unknown as Item,
          ),
          waiting: [],
        });
      },
    };
    let cursor: string | undefined;
    for (let run = 0; run < 2; run += 1) {
      cursor = (
        await sweep(context, all, [counting()], { first: written, cursor })
      ).cursor;
    }
    expect(asked).toContain("show:quiet-1");
    expect(asked).toContain("show:quiet-2");
  });

  it("starts the next run at the first show a pass had work left in", async () => {
    const { context } = holding(1);
    const done = { made: 0, refused: 0, left: 0 };
    const leaving: Pass = {
      done,
      spent: false,
      visit: (show) => {
        if (show.id === "show:c") done.left += 1;
        return Promise.resolve();
      },
    };
    const swept = await sweep(context, shows, [leaving], {
      first: new Set(),
      cursor: undefined,
    });
    expect(swept).toEqual({ whole: true, cursor: "show:b" });
    const next = holding(1);
    await sweep(next.context, shows, [counting()], {
      first: new Set(),
      cursor: swept.cursor,
    });
    expect(next.asked).toEqual(["show:c", "show:d", "show:a", "show:b"]);
  });

  it("reaches a library episode in every show while another pass leaves work in the same show every run", async () => {
    const ids = ["show:a", "show:b", "show:c", "show:d", "show:e"];
    const all = new Map<string, Row>(
      ids.map((id) => [id, { state: "active" }]),
    );
    // The shape the server answers: each episode carries its tier and its media address.
    const answer = (target: { id: string }): Item[] => {
      const show = target.id.slice("show:".length);
      return Array.from(
        { length: maxSweptEpisodes / 2 },
        (_, at) =>
          ({
            id: `${show}-${String(at)}`,
            type: "podcast.episode",
            state: "active",
            tier: at === 0 && show === "e" ? "library" : "feed",
            source_id: `${show}:${String(at)}`,
            properties: {
              media_url: `https://cdn.example/${show}-${String(at)}.mp3`,
            },
          }) as unknown as Item,
      );
    };
    const context = {
      held: () => Promise.reject(new Error("every episode was listed")),
      linked: (
        _type: string,
        _connection: string,
        target: { type: string; id: string },
      ) => Promise.resolve({ rows: answer(target), waiting: [] }),
    };
    const saving: string[] = [];
    const audio: Pass = {
      spent: false,
      done: { made: 0, refused: 0, left: 0 },
      visit: (_show, episodes) => {
        for (const [key, row] of episodes)
          if (row.media !== undefined) saving.push(key);
        return Promise.resolve();
      },
    };
    const stuck = { made: 0, refused: 0, left: 0 };
    const thumbnails: Pass = {
      spent: true,
      done: stuck,
      visit: (show) => {
        if (show.id === "show:c") stuck.left += 1;
        return Promise.resolve();
      },
    };
    let cursor: string | undefined;
    for (let run = 0; run < 3; run += 1)
      cursor = (
        await sweep(context, all, [thumbnails, audio], {
          first: new Set(),
          cursor,
        })
      ).cursor;
    expect(saving).toContain("e:0");
  });

  it("stops once every pass is spent", async () => {
    const { context, asked } = holding(1);
    const done = await sweep(
      context,
      shows,
      [
        {
          spent: true,
          done: { made: 0, refused: 0, left: 0 },
          visit: () => Promise.resolve(),
        },
      ],
      { first: new Set(), cursor: "show:b" },
    );
    expect(asked).toEqual([]);
    expect(done).toEqual({ whole: false, cursor: "show:b" });
  });
});

describe("the private hosts a picture may use", () => {
  it("allows only the listed host the feed itself is on", () => {
    const listed = privateHosts("media.home.arpa");
    expect(
      privateHostsFor(
        listed,
        "http://media.home.arpa:8080",
        "http://media.home.arpa/a.jpg",
      ),
    ).toBe(listed);
    expect(
      privateHostsFor(
        listed,
        "https://feeds.example",
        "http://media.home.arpa/a.jpg",
      ),
    ).toBeUndefined();
  });
});
