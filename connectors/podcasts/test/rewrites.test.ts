import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { hashed } from "@withmarfa/feeds";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScriptedServer } from "../../../kit/test/scripted-server.js";
import {
  episodesOf,
  feedOf,
  FeedStub,
  type Episode,
  type Show,
} from "../../../scripts/proof/podcasts-stub.js";
import { bucketOf, depthFor } from "../src/rewrite.js";
import { scriptedMarfa } from "./marfa.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

// How many of `guids` share the bucket of `guid` once all of them are written.
function bucketSize(guid: string, guids: readonly string[]): number {
  const depth = depthFor(guids.length);
  const of = (one: string) => bucketOf(hashed(one).slice(0, 12), depth);
  return guids.filter((one) => of(one) === of(guid)).length;
}

describe("writing again the episodes a feed changed", () => {
  let marfa: ScriptedServer;
  let feeds: FeedStub;
  let fetches = 0;

  beforeEach(async () => {
    marfa = await scriptedMarfa();
    feeds = await new FeedStub().start();
    fetches = 0;
  });

  afterEach(async () => {
    await marfa.stop();
    await feeds.stop();
  });

  const back = { podcasts_back_catalogue: true };

  async function once(
    more: Record<string, unknown> = {},
    list = `${feeds.base}/show.xml`,
  ): Promise<string> {
    try {
      const { stderr } = await run("node", [built, "--once"], {
        env: marfa.processEnv({
          PATH: process.env["PATH"],
          MARFA_API_URL: marfa.url,
          MARFA_API_KEY: marfa.key,
          podcasts_feeds: list,
          podcasts_private_hosts: "127.0.0.1",
          ...more,
        }),
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return stderr;
    } catch (error) {
      throw new Error((error as { stderr: string }).stderr, { cause: error });
    }
  }

  // Serves the feed with a lastBuildDate and an ETag of its own each time, as many hosts do.
  const churn = (episodes: readonly Episode[], show: Show = {}) => {
    fetches += 1;
    feeds.served["/show.xml"] = {
      body: feedOf(
        {
          ...show,
          built: new Date(Date.UTC(2026, 11, 10, 0, fetches)).toUTCString(),
        },
        episodes,
      ),
      etag: `"v${String(fetches)}"`,
    };
  };

  const counts = () => {
    const [, created, updated, unchanged] =
      /^created (\d+), updated (\d+), archived \d+, unchanged (\d+)/.exec(
        marfa.runs.at(-1)?.summary ?? "",
      ) ?? [];
    return {
      created: Number(created),
      updated: Number(updated),
      unchanged: Number(unchanged),
    };
  };
  // Episodes written again, leaving out the show, which every run that reads the feed writes.
  const rewritten = () => {
    const { updated, unchanged } = counts();
    return Math.max(0, updated + unchanged - 1);
  };
  // Lookups the connector makes by source ID, which the kit's own start-of-run lookups never do.
  const lookups = (from: number) =>
    marfa.requests
      .slice(from)
      .filter(
        (one) =>
          one.path === "/items/lookup" &&
          JSON.stringify(one.body).includes("source_ids"),
      ).length;
  const quiet = /^created 0, updated 0, archived 0, unchanged 0,/;
  const summary = () => marfa.runs.at(-1)?.summary ?? "";
  const episode = (title: string) =>
    marfa.rows.find(
      (row) =>
        row.type === "podcast.episode" && row.properties["title"] === title,
    );
  // Episodes `oldest` to `newest`, each on the same date whatever the feed around it holds.
  const noted = (
    newest: number,
    changed: Record<string, string> = {},
    prefix = "ep",
    oldest = 1,
  ): Episode[] =>
    episodesOf(3_000, prefix)
      .slice(3_000 - newest, 3_001 - oldest)
      .map((one) => ({
        ...one,
        notes: `<p>${changed[one.title] ?? `Notes for ${one.title}`}</p>`,
      }));
  const guids = (count: number) =>
    Array.from({ length: count }, (_, at) => `ep-${String(at + 1)}`);

  // Brings every episode with the back catalogue, then confirms a run with nothing new writes nothing.
  async function writeAll(episodes: readonly Episode[]): Promise<void> {
    churn(episodes);
    do await once(back);
    while (counts().created > 0);
    expect(
      marfa.rows.filter((row) => row.type === "podcast.episode"),
    ).toHaveLength(episodes.length);
    expect(summary()).toMatch(quiet);
  }

  it("reads, writes and sweeps nothing for a feed whose bytes change while its episodes do not, and writes the one episode that does", async () => {
    churn(noted(12));
    await once();
    const asked = marfa.requests.length;
    churn(noted(12));
    await once();
    expect(summary()).toMatch(quiet);
    expect(feeds.asked.at(-1)?.headers["if-none-match"]).toBe('"v1"');
    expect(lookups(asked)).toBe(0);
    expect(
      marfa.requests
        .slice(asked)
        .filter((one) => one.method === "GET" && one.path === "/items")
        .map((one) => one.query.get("type")),
    ).toEqual(["podcast.show"]);
    // The witness: one changed episode in the same churn is written.
    const witnessed = marfa.requests.length;
    churn(noted(12, { "Episode 5": "Fixed" }));
    await once();
    expect(lookups(witnessed)).toBeGreaterThan(0);
    expect(counts()).toMatchObject({ created: 0, updated: 1 });
    expect(episode("Episode 5")?.properties["body"]).toBe("Fixed");
  });

  it("writes again only the bucket of one old episode edited in a feed of 2,000", async () => {
    await writeAll(noted(2_000));
    churn(noted(2_000, { "Episode 1": "Fixed oldest" }));
    await once(back);
    expect(counts().updated).toBe(1);
    expect(rewritten()).toBe(bucketSize("ep-1", guids(2_000)));
    expect(rewritten()).toBeLessThanOrEqual(64);
    expect(episode("Episode 1")?.properties["body"]).toBe("Fixed oldest");
    churn(noted(2_000, { "Episode 1": "Fixed oldest" }));
    await once(back);
    expect(summary()).toMatch(quiet);
  }, 120_000);

  it("writes a new episode alone, and nothing on the next run whose bytes change", async () => {
    await writeAll(noted(200));
    churn(noted(201));
    await once(back);
    expect(counts()).toEqual({ created: 1, updated: 0, unchanged: 1 });
    churn(noted(201));
    await once(back);
    expect(summary()).toMatch(quiet);
  });

  it("writes again at most the one bucket the oldest episode leaves, as a feed rolls", async () => {
    await writeAll(noted(200));
    churn(noted(201, {}, "ep", 2));
    await once(back);
    expect(counts().created).toBe(1);
    expect(rewritten()).toBe(bucketSize("ep-1", guids(200)) - 1);
    churn(noted(202, {}, "ep", 3));
    await once(back);
    expect(counts().created).toBe(1);
    expect(rewritten()).toBe(bucketSize("ep-2", guids(201).slice(1)) - 1);
  });

  it("writes every episode of a bulk change while the bytes and a new episode change every run, then goes quiet", async () => {
    // Entries that answer 404 count among the feeds, which must not shrink a feed's share.
    const list = [
      `${feeds.base}/show.xml`,
      ...Array.from(
        { length: 39 },
        (_, at) => `${feeds.base}/missing-${String(at)}.xml`,
      ),
    ].join("\n");
    churn(noted(600));
    do await once(back, list);
    while (counts().created > 0);
    const prefixed = (count: number) =>
      noted(count).map((one) => ({
        ...one,
        audio: `https://track.example/${encodeURIComponent(one.title)}.mp3`,
      }));
    const runs: number[] = [];
    for (let count = 601; runs.length < 6; count += 1) {
      churn(prefixed(count));
      await once(back, list);
      runs.push(rewritten());
      if (counts().updated === 0) break;
    }
    expect(runs.every((one) => one <= 500)).toBe(true);
    expect(runs.at(-1)).toBe(0);
    expect(
      marfa.rows
        .filter((row) => row.type === "podcast.episode")
        .every((row) =>
          String(row.properties["media_url"]).startsWith(
            "https://track.example/",
          ),
        ),
    ).toBe(true);
  }, 120_000);

  it("shares the room to write again among the feeds waiting, so a feed behind others that change on every read still settles", async () => {
    const prefixes = ["a", "b", "c", "d", "e"];
    const list = prefixes
      .map((prefix) => `${feeds.base}/${prefix}.xml`)
      .join("\n");
    // Titled apart, since episodes of one title and date are the same show's.
    const serveAll = (versions: Record<string, number>) => {
      for (const prefix of prefixes) {
        const version = versions[prefix] ?? 0;
        fetches += 1;
        feeds.served[`/${prefix}.xml`] = {
          body: feedOf(
            {
              title: `Show ${prefix}`,
              built: new Date(Date.UTC(2026, 11, 10, 0, fetches)).toUTCString(),
            },
            noted(520, {}, prefix).map((one) => ({
              ...one,
              title: `${prefix} ${one.title}`,
              ...(version > 0 && {
                audio: `https://track.example/${prefix}/${one.title}.mp3?v=${String(version)}`,
              }),
            })),
          ),
          etag: `"v${String(fetches)}"`,
        };
      }
    };
    serveAll({});
    do await once(back, list);
    while (counts().created > 0);
    expect(
      marfa.rows.filter((row) => row.type === "podcast.episode"),
    ).toHaveLength(2_600);
    // The first four change on every read, and the last once, though together they ask for more than a run may write again.
    for (let version = 1; version <= 5; version += 1) {
      serveAll({ a: version, b: version, c: version, d: version, e: 1 });
      await once(back, list);
    }
    const last = marfa.rows.filter(
      (row) =>
        row.type === "podcast.episode" &&
        String(row.properties["title"]).startsWith("e "),
    );
    expect(last).toHaveLength(520);
    expect(
      last.every((row) => String(row.properties["media_url"]).includes("?v=1")),
    ).toBe(true);
  }, 240_000);

  it("redoes a bucket that changes again after it settled, and leaves the others", async () => {
    await writeAll(noted(200));
    churn(noted(200, { "Episode 50": "Once" }));
    await once(back);
    expect(rewritten()).toBe(bucketSize("ep-50", guids(200)));
    churn(noted(200, { "Episode 50": "Twice" }));
    await once(back);
    expect(counts().updated).toBe(1);
    expect(rewritten()).toBe(bucketSize("ep-50", guids(200)));
    expect(episode("Episode 50")?.properties["body"]).toBe("Twice");
  });

  it("finishes next run a bucket it ran out of room in, though the feed's bytes stay the same", async () => {
    await writeAll(noted(200));
    // Markdown escapes each asterisk, so about 170 episodes fit the characters a run converts.
    const heavy = `<p>${"*".repeat(49_000)}</p>`;
    const changed = episodesOf(200).map((one) => ({ ...one, notes: heavy }));
    churn(changed);
    const first = await once(back);
    expect(rewritten()).toBeGreaterThan(100);
    expect(rewritten()).toBeLessThan(200);
    expect(first).not.toMatch(/ran out of time/);
    await once(back);
    expect(rewritten()).toBeGreaterThan(0);
    expect(
      marfa.rows
        .filter((row) => row.type === "podcast.episode")
        .every((row) => String(row.properties["body"]).startsWith("\\*")),
    ).toBe(true);
    await once(back);
    expect(summary()).toMatch(quiet);
  }, 120_000);

  it("writes everything again once, 500 at a time, when the fields it writes change, and nothing when the back catalogue is turned on or off", async () => {
    churn(noted(30));
    await once();
    churn(noted(30));
    await once(back);
    expect(counts()).toEqual({ created: 20, updated: 0, unchanged: 1 });
    churn(noted(30));
    await once();
    expect(summary()).toMatch(quiet);

    await writeAll(noted(1_200));
    const stored = marfa.types.get("podcast.episode");
    if (stored === undefined) throw new Error("no stored type");
    const fields = { ...(stored["fields"] as Record<string, unknown>) };
    Reflect.deleteProperty(fields, "transcript_url");
    marfa.types.set("podcast.episode", { ...stored, fields });
    const runs: number[] = [];
    do {
      await once(back);
      runs.push(rewritten());
    } while (runs.at(-1) !== 0 && runs.length < 6);
    expect(runs.slice(0, -1).every((one) => one > 0 && one <= 500)).toBe(true);
    expect(runs.reduce((sum, one) => sum + one, 0)).toBe(1_200);
  }, 120_000);

  it("leaves no bucket dirty for an episode a person purged", async () => {
    await writeAll(noted(200));
    marfa.purge(
      marfa.rows.find((row) => row.properties["title"] === "Episode 50")
        ?.source_id ?? "",
    );
    churn(noted(201));
    await once(back);
    expect(rewritten()).toBe(bucketSize("ep-50", guids(200)) - 1);
    churn(noted(202));
    await once(back);
    expect(counts().created).toBe(1);
    expect(rewritten()).toBe(0);
  });

  it("writes again the episodes a move to another origin and a new show image change", async () => {
    await writeAll(noted(40));
    const elsewhere = await new FeedStub().start();
    try {
      elsewhere.served["/show.xml"] = { body: feedOf({}, noted(40)) };
      feeds.served["/show.xml"] = {
        redirect: `${elsewhere.base}/show.xml`,
        redirectStatus: 301,
      };
      await once(back);
      expect(
        marfa.rows
          .filter((row) => row.type === "podcast.episode")
          .map((row) => row.properties["feed_origin"]),
      ).toEqual(Array(40).fill(elsewhere.base));
      const own = "https://art.example/own.jpg";
      elsewhere.served["/show.xml"] = {
        body: feedOf(
          { image: "https://art.example/show.jpg", author: "A Host" },
          noted(40),
        ).replace(
          "<title>Episode 7</title>",
          `<title>Episode 7</title><itunes:image href="${own}"/>`,
        ),
      };
      await once(back);
      expect(counts().updated).toBe(41);
      const images = marfa.rows
        .filter((row) => row.type === "podcast.episode")
        .map((row) => [row.properties["image_url"], row.properties["author"]]);
      expect(images.filter(([image]) => image === own)).toHaveLength(1);
      expect(
        images.filter(
          ([image, author]) =>
            image === "https://art.example/show.jpg" && author === "A Host",
        ),
      ).toHaveLength(39);
    } finally {
      await elsewhere.stop();
    }
  });

  it("moves no bucket's hash past a row the server refused, and writes it once it takes it", async () => {
    await writeAll(noted(200));
    const buckets = () =>
      /"buckets":"([^"]*)"/.exec(JSON.stringify(marfa.connectorState))?.[1];
    const before = buckets();
    marfa.refuseWhere(
      `PATCH /items/${episode("Episode 50")?.id ?? ""}`,
      () => true,
      400,
      "invalid_properties",
    );
    churn(noted(200, { "Episode 50": "Refused once", "Episode 120": "Taken" }));
    await once(back);
    expect(episode("Episode 120")?.properties["body"]).toBe("Taken");
    expect(episode("Episode 50")?.properties["body"]).toBe(
      "Notes for Episode 50",
    );
    expect(buckets()).toBe(before);
    marfa.stopRefusing();
    await once(back);
    expect(episode("Episode 50")?.properties["body"]).toBe("Refused once");
    expect(buckets()).not.toBe(before);
    await once(back);
    expect(summary()).toMatch(quiet);
  });

  it("leaves no bucket dirty once a show's episodes are adopted under new keys", async () => {
    churn(noted(12));
    await once(back);
    churn(noted(12, {}, "new"));
    await once(back);
    expect(counts()).toMatchObject({ created: 0, updated: 12 });
    churn(noted(13, {}, "new"));
    await once(back);
    expect(counts()).toEqual({ created: 1, updated: 0, unchanged: 1 });
  });
});
