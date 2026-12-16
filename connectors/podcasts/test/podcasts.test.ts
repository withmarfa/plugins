import { execFile, spawn } from "node:child_process";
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
import { feedKey } from "@withmarfa/feeds";
import { scriptedMarfa } from "./marfa.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

describe("the connector, run as a process", () => {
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

  const env = (list: string, more: Record<string, unknown> = {}) =>
    marfa.processEnv({
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      podcasts_feeds: list,
      ...more,
    });

  async function once(
    list = `${feeds.base}/show.xml`,
    more: Record<string, unknown> = {},
  ): Promise<{ code: number | null; output: string }> {
    try {
      const { stderr } = await run("node", [built, "--once"], {
        env: env(list, more),
        timeout: 30_000,
      });
      return { code: 0, output: stderr };
    } catch (error) {
      const failed = error as { code: number | null; stderr: string };
      return { code: failed.code, output: failed.stderr };
    }
  }

  const episodeRows = () =>
    marfa.rows.filter((row) => row.type === "podcast.episode");
  const showRows = () =>
    marfa.rows.filter((row) => row.type === "podcast.show");
  const summary = () => marfa.runs.at(-1)?.summary ?? "";
  const serve = (
    path: string,
    episodes: readonly Episode[],
    show = {},
    more = {},
  ) => {
    feeds.served[path] = { body: feedOf(show, episodes), ...more };
  };

  it("writes the show and its newest 10 episodes, each in the show's collection", async () => {
    serve("/show.xml", episodesOf(25), {
      title: "The Show",
      guid: "5f9c6b06-9f8e-5a2b-8d2a-6a1e2f9c0b11",
    });
    const first = await once();
    expect(first.code, first.output).toBe(0);
    expect(showRows()).toHaveLength(1);
    const show = showRows()[0];
    expect(show?.source_id).toBe("show:5f9c6b06-9f8e-5a2b-8d2a-6a1e2f9c0b11");
    expect(show?.properties["title"]).toBe("The Show");
    expect(show?.properties["feed_hash"]).toBe(
      feedKey(`${feeds.base}/show.xml`),
    );
    expect(episodeRows().map((row) => row.properties["title"])).toEqual(
      Array.from({ length: 10 }, (_, at) => `Episode ${String(25 - at)}`),
    );
    const episode = episodeRows()[0];
    expect(episode?.source_id).toBe(
      "5f9c6b06-9f8e-5a2b-8d2a-6a1e2f9c0b11:ep-25",
    );
    expect(episode?.properties["duration"]).toBe(1800);
    expect(episode?.properties["body"]).toBe("Notes for Episode 25");
    for (const row of episodeRows()) {
      expect(
        marfa.edges
          .filter(
            (one) =>
              one.from_id === row.id && one.edge_type === "in-collection",
          )
          .map((one) => one.to_id),
      ).toEqual([show?.id]);
    }
  });

  it("writes a new episode, then nothing when the feed is unchanged, and never a backdated one", async () => {
    serve("/show.xml", episodesOf(12));
    await once();
    expect(episodeRows()).toHaveLength(10);
    serve("/show.xml", episodesOf(13));
    await once();
    expect(episodeRows()).toHaveLength(11);
    expect(summary()).toMatch(/^created 1,/);
    const asked = marfa.requests.length;
    await once();
    expect(summary()).toMatch(/^created 0, updated 0, archived 0, unchanged 0/);
    // A quiet run lists the shows it holds and never its episodes, and writes no item.
    expect(
      marfa.requests
        .slice(asked)
        .filter(
          (one) =>
            one.path.startsWith("/items") && one.path !== "/items/lookup",
        )
        .map(
          (one) => `${one.method} ${one.path} ${one.query.get("type") ?? ""}`,
        ),
    ).toEqual(["GET /items podcast.show"]);
    // Episode 4, dated 22 November, is the oldest written; an insert below it is back catalogue.
    const inserted = (title: string, date: string) => [
      ...episodesOf(13),
      { guid: title, title, date },
    ];
    serve("/show.xml", inserted("Below the floor", "2026-11-21T21:00:00Z"));
    await once();
    expect(episodeRows().map((row) => row.properties["title"])).not.toContain(
      "Below the floor",
    );
    serve("/show.xml", inserted("Above the floor", "2026-11-25T21:00:00Z"));
    await once();
    expect(episodeRows().map((row) => row.properties["title"])).toContain(
      "Above the floor",
    );
  });

  it("brings the back catalogue 500 at a time, and goes on from where a stopped run left it", async () => {
    serve("/show.xml", episodesOf(1_200));
    feeds.served["/slow.xml"] = { hang: true };
    const list = `${feeds.base}/show.xml\n${feeds.base}/slow.xml`;
    const child = spawn("node", [built, "--once"], {
      env: env(list, { podcasts_back_catalogue: true }),
      stdio: "ignore",
    });
    // The first feed's checkpoint is saved before the second is asked for, which never answers.
    while (!feeds.asked.some((one) => one.path === "/slow.xml")) {
      await new Promise((done) => setTimeout(done, 50));
    }
    child.kill("SIGTERM");
    await new Promise((done) => child.once("exit", done));
    expect(episodeRows()).toHaveLength(510);
    feeds.served["/slow.xml"] = { status: 404 };
    await once(list, { podcasts_back_catalogue: true });
    expect(episodeRows()).toHaveLength(1_010);
    await once(list, { podcasts_back_catalogue: true });
    expect(episodeRows()).toHaveLength(1_200);
  }, 120_000);

  it("follows a permanent redirect, and reads from the new address from then on", async () => {
    serve("/new.xml", episodesOf(3));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    const first = await once();
    expect(first.output).toMatch(
      /feed 1 in podcasts_feeds \(http:\/\/127\.0\.0\.1:\d+\) has moved/,
    );
    feeds.asked = [];
    await once();
    expect(feeds.asked.map((one) => one.path)).toEqual(["/new.xml"]);
    expect(showRows()).toHaveLength(1);
  });

  it("follows itunes:new-feed-url only to the same show at another address, and not one that leads back", async () => {
    serve("/new.xml", episodesOf(5));
    serve("/show.xml", episodesOf(5), { newFeedUrl: `${feeds.base}/new.xml` });
    await once();
    feeds.asked = [];
    await once();
    expect(feeds.asked.map((one) => one.path)).toEqual(["/new.xml"]);

    serve("/self.xml", episodesOf(5), { newFeedUrl: `${feeds.base}/back.xml` });
    feeds.served["/back.xml"] = { redirect: "/self.xml", redirectStatus: 302 };
    await once(`${feeds.base}/self.xml`);
    feeds.asked = [];
    await once(`${feeds.base}/self.xml`);
    expect(feeds.asked[0]?.path).toBe("/self.xml");

    serve("/other.xml", episodesOf(5, "other"), { title: "Another" });
    serve("/mine.xml", episodesOf(5), {
      newFeedUrl: `${feeds.base}/other.xml`,
    });
    const refused = await once(`${feeds.base}/mine.xml`);
    expect(refused.output).toMatch(/not the same show/);
    feeds.asked = [];
    await once(`${feeds.base}/mine.xml`);
    expect(feeds.asked.map((one) => one.path)).toEqual(["/mine.xml"]);
  });

  it("raises a condition while a feed fails, keeps what it wrote, and reads it again once it answers", async () => {
    serve("/show.xml", episodesOf(3));
    await once();
    feeds.served["/show.xml"] = { status: 500 };
    const failing = await once();
    expect(failing.code).not.toBe(0);
    expect(marfa.runs.at(-1)?.error).toMatch(/could not be read/);
    expect(episodeRows()).toHaveLength(3);
    serve("/show.xml", episodesOf(4));
    expect((await once()).code).toBe(0);
    expect(episodeRows()).toHaveLength(4);
  });

  it("asks a feed that answered 410 once a day", async () => {
    serve("/show.xml", episodesOf(3));
    serve("/gone.xml", []);
    feeds.served["/gone.xml"] = { status: 410 };
    const list = `${feeds.base}/show.xml\n${feeds.base}/gone.xml`;
    await once(list);
    expect(summary()).toMatch(
      /feed 2 in podcasts_feeds \(http:\/\/127\.0\.0\.1:\d+\) answered 410/,
    );
    feeds.asked = [];
    await once(list);
    expect(feeds.asked.map((one) => one.path)).toEqual(["/show.xml"]);
    expect(summary()).toMatch(/answered 410/);
  });

  it("archives an unfollowed show alone, holds a large unfollow, and brings a show back when followed again", async () => {
    const paths = Array.from(
      { length: 23 },
      (_, at) => `/show-${String(at)}.xml`,
    );
    for (const [at, path] of paths.entries()) {
      serve(path, episodesOf(1, `s${String(at)}`), {
        title: `Show ${String(at)}`,
      });
    }
    const listOf = (chosen: readonly string[]) =>
      chosen.map((path) => `${feeds.base}${path}`).join("\n");
    const state = (title: string) =>
      showRows().find((row) => row.properties["title"] === title)?.state;
    await once(listOf(paths));
    expect(showRows()).toHaveLength(23);

    await once(listOf(paths.slice(1)));
    expect(state("Show 0")).toBe("archived");
    expect(episodeRows().map((row) => row.state)).toEqual(
      Array(23).fill("active"),
    );

    // Unfollowing 21 of 22 is over 20 rows and a quarter of them, so the kit holds it.
    const held = await once(listOf(paths.slice(22)));
    expect(held.code, held.output).toBe(0);
    expect(showRows().filter((row) => row.state === "active")).toHaveLength(22);
    const value = /podcasts_confirm_archives=(\S+) for one run/.exec(
      held.output,
    )?.[1];
    expect(value, held.output).toBeDefined();
    await once(listOf(paths.slice(22)), { podcasts_confirm_archives: value });
    expect(
      showRows()
        .filter((row) => row.state === "active")
        .map((row) => row.properties["title"]),
    ).toEqual(["Show 22"]);
    expect(episodeRows().map((row) => row.state)).toEqual(
      Array(23).fill("active"),
    );

    await once(listOf([paths[0] ?? "", paths[22] ?? ""]));
    expect(state("Show 0")).toBe("active");
    expect(showRows()).toHaveLength(23);
  });

  it("keeps an episode's row when its feed gives it a new guid with the same title and date", async () => {
    serve("/show.xml", episodesOf(3));
    await once();
    const before = episodeRows()
      .map((row) => row.id)
      .sort();
    serve(
      "/show.xml",
      episodesOf(3).map((episode) => ({
        ...episode,
        guid: `moved-${episode.guid ?? ""}`,
      })),
    );
    await once();
    expect(
      episodeRows()
        .map((row) => row.id)
        .sort(),
    ).toEqual(before);
    expect(
      episodeRows().every(
        (row) => row.source_id?.includes(":moved-ep-") ?? false,
      ),
    ).toBe(true);
  });

  it("keeps a show whose address changes in the settings, by its guid", async () => {
    serve("/show.xml", episodesOf(3), {
      guid: "8a0c1c1e-6c0e-5a7b-9c55-0f6b1a2b3c4d",
    });
    await once();
    serve("/moved.xml", episodesOf(4), {
      guid: "8a0c1c1e-6c0e-5a7b-9c55-0f6b1a2b3c4d",
    });
    await once(`${feeds.base}/moved.xml`);
    expect(showRows()).toHaveLength(1);
    expect(showRows()[0]?.state).toBe("active");
    expect(episodeRows()).toHaveLength(4);
  });

  it("keeps a show whose address changes in the settings, by the episodes it holds", async () => {
    serve("/show.xml", episodesOf(12));
    await once();
    serve("/moved.xml", episodesOf(13));
    await once(`${feeds.base}/moved.xml`);
    expect(showRows()).toHaveLength(1);
    expect(episodeRows()).toHaveLength(11);
  });

  it("makes a new show for a different podcast at a new address, and archives the old one", async () => {
    serve("/show.xml", episodesOf(3));
    await once();
    serve("/other.xml", episodesOf(3, "other"), { title: "Other" });
    await once(`${feeds.base}/other.xml`);
    expect(
      showRows().map((row) => [row.properties["title"], row.state]),
    ).toEqual([
      ["A Show", "archived"],
      ["Other", "active"],
    ]);
  });

  it("writes episodes past 32 Mi characters of notes in a later run, and moves its floor only past those written", async () => {
    // Markdown escapes each asterisk, so the notes read to more characters than the feed holds.
    const notes = `<p>${"*".repeat(49_000)}</p>`;
    serve(
      "/show.xml",
      episodesOf(300).map((episode) => ({ ...episode, notes })),
    );
    const first = await once(`${feeds.base}/show.xml`, {
      podcasts_back_catalogue: true,
    });
    expect(first.code, first.output).toBe(0);
    const written = episodeRows().length;
    expect(summary()).toBe(
      `created ${String(written + 1)}, updated 0, archived 0, unchanged 0, skipped 0`,
    );
    expect(written).toBeGreaterThan(100);
    expect(written).toBeLessThan(300);
    await once(`${feeds.base}/show.xml`, { podcasts_back_catalogue: true });
    expect(episodeRows()).toHaveLength(Math.min(300, written * 2));
    await once(`${feeds.base}/show.xml`, { podcasts_back_catalogue: true });
    expect(episodeRows()).toHaveLength(300);
  }, 60_000);

  it("reads one show listed twice once, and says so", async () => {
    serve("/show.xml", episodesOf(3), {
      guid: "8a0c1c1e-6c0e-5a7b-9c55-0f6b1a2b3c4d",
    });
    serve("/mirror.xml", episodesOf(3), {
      guid: "8a0c1c1e-6c0e-5a7b-9c55-0f6b1a2b3c4d",
    });
    await once(`${feeds.base}/show.xml\n${feeds.base}/mirror.xml`);
    expect(showRows()).toHaveLength(1);
    expect(summary()).toMatch(
      /feed 2 in podcasts_feeds \([^)]*\) is the same show as feed 1 in podcasts_feeds/,
    );
  });

  it("reads a gzipped feed, and never writes a private feed's address where it shows", async () => {
    const token = "s3cr3t-t0ken-4ab9";
    feeds.served[`/private/${token}/feed.xml`] = {
      body: feedOf({}, episodesOf(2)),
      gzip: true,
    };
    serve("/show.xml", episodesOf(1, "public"), { title: "Public" });
    // Two feeds, so the kit's redaction of the whole setting does not cover either address.
    const list = `${feeds.base}/private/${token}/feed.xml\n${feeds.base}/show.xml`;
    const done = await once(list);
    expect(done.code, done.output).toBe(0);
    expect(episodeRows()).toHaveLength(3);
    feeds.served[`/private/${token}/feed.xml`] = {
      redirect: `/private/${token}/next.xml`,
      redirectStatus: 301,
    };
    const failed = await once(list);
    expect(
      feeds.asked
        .filter((one) => one.path.includes(token))
        .map((one) => one.answered),
    ).toEqual([200, 301, 404]);
    for (const text of [
      done.output,
      failed.output,
      JSON.stringify(marfa.rows),
      JSON.stringify(marfa.runs),
    ]) {
      expect(text).not.toContain(token);
    }
  });
});
