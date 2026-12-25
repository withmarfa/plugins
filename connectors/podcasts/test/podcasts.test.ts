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
      // The stub serves on this machine, which the owner's setting names.
      podcasts_private_hosts: "127.0.0.1",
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

  it("writes episodes onto a type with no field for a file, with the fields both have", async () => {
    marfa.types.set("core.note", {
      id: "core.note",
      fields: { title: { type: "string" }, body: { type: "string" } },
    });
    marfa.mapping.version = 1;
    marfa.mapping.kinds["episode"] = {
      enabled: true,
      target_type: "core.note",
      tier: "feed",
    };
    serve("/show.xml", episodesOf(3));
    const { code, output } = await once();
    expect(code, output).toBe(0);
    const notes = marfa.rows.filter(({ type }) => type === "core.note");
    expect(notes.map(({ properties }) => properties["title"]).sort()).toEqual([
      "Episode 1",
      "Episode 2",
      "Episode 3",
    ]);
    for (const { properties } of notes)
      expect(properties).not.toHaveProperty("mime_type");
    expect(marfa.problems.get("podcasts") ?? {}).toEqual({});
  });

  // Titled apart, since episodes of one title and date are the same show's.
  const otherShow = (count: number) =>
    episodesOf(count, "other").map((episode) => ({
      ...episode,
      title: episode.title.replace("Episode", "Other"),
    }));

  it("keeps episodes in shows mapped onto a series, run after run", async () => {
    marfa.mapping.version = 1;
    marfa.mapping.kinds["show"] = {
      enabled: true,
      target_type: "core.media.series",
      tier: "feed",
    };
    serve("/show.xml", episodesOf(3));
    for (let runs = 0; runs < 3; runs += 1) {
      const ran = await once();
      expect(ran.code, ran.output).toBe(0);
    }
    const shows = marfa.rows.filter((row) => row.type === "core.media.series");
    expect(shows).toHaveLength(1);
    expect(
      episodeRows().map((row) => marfa.targetsOf(row.id, "in-collection")),
    ).toEqual(Array(3).fill([shows[0]?.id]));
    expect(marfa.problems.get(marfa.keySource) ?? {}).toEqual({});
  });

  it("with shows on a type that holds nothing, keeps every episode whose key changes, and archives an unfollowed show alone", async () => {
    marfa.types.set("user.show", {
      id: "user.show",
      fields: { title: { type: "string" } },
    });
    marfa.mapping.version = 1;
    marfa.mapping.kinds["show"] = {
      enabled: true,
      target_type: "user.show",
      tier: "feed",
    };
    serve("/show.xml", episodesOf(3));
    serve("/other.xml", otherShow(2), { title: "Other" });
    const both = `${feeds.base}/show.xml\n${feeds.base}/other.xml`;
    for (let runs = 0; runs < 3; runs += 1) {
      const ran = await once(both);
      expect(ran.code, ran.output).toBe(0);
      expect(ran.output).not.toContain("not all done this run");
    }
    const before = episodeRows();
    expect(before).toHaveLength(5);
    expect(marfa.edges).toEqual([]);
    expect(Object.keys(marfa.problems.get(marfa.keySource) ?? {})).toEqual([
      "mapping-connection:episode:in-collection",
    ]);

    serve("/show.xml", episodesOf(3, "new"));
    const rekeyed = await once(both);
    expect(rekeyed.code, rekeyed.output).toBe(0);
    expect(episodeRows().map((row) => row.id)).toEqual(
      before.map((row) => row.id),
    );
    expect(
      episodeRows().filter((row) => row.source_id?.includes(":new-")),
    ).toHaveLength(3);

    await once();
    const shows = marfa.rows.filter((row) => row.type === "user.show");
    expect(
      Object.fromEntries(
        shows.map((row) => [String(row.properties["title"]), row.state]),
      ),
    ).toMatchObject({ Other: "archived" });
    expect(shows.filter((row) => row.state === "active")).toHaveLength(1);
    expect(episodeRows().map((row) => row.state)).toEqual(
      Array(5).fill("active"),
    );
  });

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

  describe("a private address the owner did not give", () => {
    // The owner lists the stub as localhost; the same stub as 127.0.0.1 is a
    // private address podcasts_private_hosts does not name.
    const own = () => `http://localhost:${new URL(feeds.base).port}`;
    const onlyOwn = { podcasts_private_hosts: "localhost" };
    const both = { podcasts_private_hosts: "localhost 127.0.0.1" };
    const asked = () => feeds.asked.map((one) => one.path);
    const feedState = () =>
      marfa.connectorState?.["state"] as {
        feeds: Record<string, Record<string, unknown>>;
        apple?: Record<string, unknown>;
      };

    it("is never fetched as a feed's itunes:new-feed-url", async () => {
      serve("/new.xml", episodesOf(5));
      serve("/show.xml", episodesOf(5), {
        newFeedUrl: `${feeds.base}/new.xml`,
      });
      expect((await once(`${own()}/show.xml`, onlyOwn)).code).toBe(0);
      expect((await once(`${own()}/show.xml`, onlyOwn)).code).toBe(0);
      expect(asked()).toEqual(["/show.xml", "/show.xml"]);
      // Witness: with its host named, the new address is fetched once the
      // feed changes and is read again.
      serve("/show.xml", episodesOf(6), {
        newFeedUrl: `${feeds.base}/new.xml`,
      });
      feeds.asked = [];
      expect((await once(`${own()}/show.xml`, both)).code).toBe(0);
      expect(asked()).toEqual(["/show.xml", "/new.xml"]);
    });

    it("is never fetched as a move a past run stored", async () => {
      serve("/moved.xml", episodesOf(5));
      serve("/show.xml", episodesOf(5));
      const address = `${own()}/show.xml`;
      expect((await once(address, onlyOwn)).code).toBe(0);
      const move = () => {
        const held = feedState().feeds[feedKey(address)];
        if (held === undefined) throw new Error("no state for the feed");
        held["moved"] = `${feeds.base}/moved.xml`;
      };
      move();
      feeds.asked = [];
      expect((await once(address, onlyOwn)).code).toBe(0);
      expect(asked()).toEqual(["/show.xml"]);
      // Witness: with its host named, the stored move is fetched.
      move();
      feeds.asked = [];
      expect((await once(address, both)).code).toBe(0);
      expect(asked()).toEqual(["/moved.xml"]);
    });

    it("is never fetched as the feed Apple's lookup named", async () => {
      serve("/show.xml", episodesOf(5));
      serve("/apple.xml", episodesOf(5));
      expect((await once(`${own()}/show.xml`, onlyOwn)).code).toBe(0);
      // A lookup's answer, kept, so the run asks Apple nothing.
      const cache = () => {
        feedState().apple = {
          "101": { u: `${feeds.base}/apple.xml`, t: Date.now() },
        };
      };
      cache();
      const link = "https://podcasts.apple.com/us/podcast/a/id101";
      feeds.asked = [];
      await once(link, onlyOwn);
      expect(asked()).toEqual([]);
      expect(summary()).toContain(
        "is on this machine or a private network, which is read only when podcasts_private_hosts names its host",
      );
      // Witness: with its host named, the address the lookup gave is fetched.
      cache();
      expect((await once(link, both)).code).toBe(0);
      expect(asked()).toEqual(["/apple.xml"]);
    });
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

    serve("/other.xml", otherShow(5), { title: "Another" });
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

  it("archives a show unfollowed while the show kind was off once the kind is on again", async () => {
    serve("/show.xml", episodesOf(1));
    serve("/other.xml", episodesOf(1, "other"), { title: "Other" });
    const one = `${feeds.base}/show.xml`;
    await once(`${one}\n${feeds.base}/other.xml`);
    const turn = (enabled: boolean) => {
      marfa.mapping.version += 1;
      marfa.mapping.kinds["show"] = { enabled };
    };
    turn(false);
    await once(one);
    turn(true);
    await once(one);
    expect(
      Object.fromEntries(
        showRows().map((row) => [row.properties["title"], row.state]),
      ),
    ).toMatchObject({ Other: "archived" });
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

  it("keeps every row of a back catalogue whose keys all change, the oldest written included", async () => {
    const more = { podcasts_back_catalogue: true };
    serve("/show.xml", episodesOf(12));
    await once(`${feeds.base}/show.xml`, more);
    expect(episodeRows()).toHaveLength(12);
    serve("/show.xml", episodesOf(12, "new"));
    await once(`${feeds.base}/show.xml`, more);
    expect(summary()).toMatch(/^created 0, updated 12,/);
    expect(episodeRows()).toHaveLength(12);
  });

  it("keeps every row of a show whose keys change over several runs", async () => {
    const more = { podcasts_back_catalogue: true };
    serve("/show.xml", episodesOf(342));
    await once(`${feeds.base}/show.xml`, more);
    expect(episodeRows()).toHaveLength(342);
    // Markdown escapes each asterisk, so about 170 episodes fit the characters a run converts.
    const notes = `<p>${"*".repeat(49_000)}</p>`;
    serve(
      "/show.xml",
      episodesOf(342, "new").map((episode) => ({ ...episode, notes })),
    );
    const summaries: string[] = [];
    for (let run = 0; run < 3; run += 1) {
      await once(`${feeds.base}/show.xml`, more);
      summaries.push(summary());
    }
    expect(summaries.map((one) => /^created (\d+)/.exec(one)?.[1])).toEqual([
      "0",
      "0",
      "0",
    ]);
    expect(episodeRows()).toHaveLength(342);
    expect(
      episodeRows().filter((row) => row.source_id?.includes(":new-")),
    ).toHaveLength(342);
  }, 90_000);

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
    expect(summary()).not.toMatch(/ran out of time/);
    await once(`${feeds.base}/show.xml`, { podcasts_back_catalogue: true });
    expect(summary()).toMatch(/^created 0, updated 0, archived 0, unchanged 0/);
  }, 90_000);

  it("keeps writing the late new episodes of a feed that was cut for want of room to wait, though its bytes stay the same", async () => {
    const others = Array.from(
      { length: 4 },
      (_, at) => `${feeds.base}/other-${String(at)}.xml`,
    );
    const list = [`${feeds.base}/show.xml`, ...others].join("\n");
    serve("/show.xml", episodesOf(10));
    expect((await once(list)).code).toBe(0);
    // Four other feeds each hold the 2,000 episodes a feed may keep waiting, which is all the state keeps.
    const state = marfa.connectorState?.["state"] as {
      feeds: Record<string, unknown>;
    };
    for (const address of others)
      state.feeds[feedKey(address)] = {
        pending: Array.from({ length: 2_000 }, (_, at) => `k${String(at)}`),
      };
    const notes = `<p>${"*".repeat(49_000)}</p>`;
    const newer = Array.from({ length: 300 }, (_, at) => ({
      guid: `new-${String(at)}`,
      title: `New ${String(at)}`,
      date: new Date(
        Date.parse("2026-12-02T09:00:00Z") + at * 60_000,
      ).toISOString(),
      notes,
    }));
    serve("/show.xml", [...newer, ...episodesOf(10)]);
    expect((await once(list)).code).toBe(0);
    const first = episodeRows().length;
    expect(first).toBeGreaterThan(20);
    expect(first).toBeLessThan(310);
    await once(list);
    expect(episodeRows().length).toBeGreaterThan(first);
  }, 90_000);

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

  const paths = () => feeds.asked.map((one) => one.path);

  it("writes nothing from a permanent redirect to a different podcast, and stores no move", async () => {
    serve("/show.xml", episodesOf(5));
    await once();
    serve("/other.xml", otherShow(5), { title: "Another" });
    feeds.served["/show.xml"] = { redirect: "/other.xml", redirectStatus: 301 };
    await once();
    expect(summary()).toMatch(
      /feed 1 in podcasts_feeds \([^)]*\) now redirects to a different podcast, so nothing is written from it/,
    );
    expect(episodeRows().map((row) => row.properties["title"])).not.toContain(
      "Other 5",
    );
    feeds.asked = [];
    await once();
    expect(paths()[0]).toBe("/show.xml");
  });

  it("follows a permanent redirect of a show it holds to the same show", async () => {
    serve("/show.xml", episodesOf(5));
    await once();
    serve("/new.xml", episodesOf(6));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    await once();
    expect(episodeRows()).toHaveLength(6);
    feeds.asked = [];
    await once();
    expect(paths()).toEqual(["/new.xml"]);
  });

  it("knows a moved show by any episode it holds, after more than 20 came out unread", async () => {
    serve("/new.xml", episodesOf(5));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    await once();
    serve("/new.xml", episodesOf(30));
    const later = await once();
    expect(later.code, later.output).toBe(0);
    expect(episodeRows().map((row) => row.properties["title"])).toContain(
      "Episode 30",
    );
  });

  it("stores a permanent redirect's own address, not where the redirects end", async () => {
    serve("/b.xml", episodesOf(3));
    feeds.served["/show.xml"] = { redirect: "/a.xml", redirectStatus: 301 };
    feeds.served["/a.xml"] = { redirect: "/b.xml", redirectStatus: 302 };
    await once();
    feeds.asked = [];
    await once();
    expect(paths()).toEqual(["/a.xml", "/b.xml"]);
  });

  it("stores no move for an address that carries credentials, and follows the redirect each run", async () => {
    const list = `${feeds.base.replace("http://", "http://listener:pa55word@")}/show.xml`;
    serve("/new.xml", episodesOf(3));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    await once(list);
    expect(episodeRows()).toHaveLength(3);
    feeds.asked = [];
    await once(list);
    expect(paths()).toEqual(["/show.xml", "/new.xml"]);
    expect(feeds.asked[0]?.headers.authorization).toMatch(/^Basic /);
  });

  it("stores no permanent redirect for a week after a move was given up", async () => {
    serve("/new.xml", episodesOf(3));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    await once();
    feeds.served["/new.xml"] = { status: 404 };
    serve("/show.xml", episodesOf(3));
    await once();
    serve("/new.xml", episodesOf(4));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    await once();
    expect(episodeRows()).toHaveLength(4);
    feeds.asked = [];
    await once();
    expect(paths()[0]).toBe("/show.xml");
  });

  it("reads the configured address again when the moved one answers with something unreadable or another podcast", async () => {
    serve("/new.xml", episodesOf(3));
    feeds.served["/show.xml"] = { redirect: "/new.xml", redirectStatus: 301 };
    await once();
    feeds.served["/new.xml"] = { body: "<html>not a feed</html>" };
    serve("/show.xml", episodesOf(4));
    expect((await once()).code).toBe(0);
    expect(episodeRows()).toHaveLength(4);

    serve("/new2.xml", episodesOf(3, "two"));
    feeds.served["/show2.xml"] = {
      redirect: "/new2.xml",
      redirectStatus: 301,
    };
    await once(`${feeds.base}/show2.xml`);
    serve("/new2.xml", otherShow(3), { title: "Another" });
    serve("/show2.xml", episodesOf(4, "two"));
    expect((await once(`${feeds.base}/show2.xml`)).code).toBe(0);
    const titles = episodeRows().map((row) => row.properties["title"]);
    expect(titles).not.toContain("Other 3");
    expect(
      episodeRows().filter((row) => row.source_id?.includes(":two-4")),
    ).toHaveLength(1);
  });

  it("sends the feed's validators while a person has archived its show", async () => {
    feeds.served["/show.xml"] = {
      body: feedOf({}, episodesOf(3)),
      etag: '"v1"',
    };
    await once();
    const show = showRows()[0];
    if (show !== undefined) show.state = "archived";
    feeds.asked = [];
    await once();
    expect(feeds.asked.map((one) => one.answered)).toEqual([304]);
  });

  it("never lists every episode it holds, on a run that writes one", async () => {
    serve("/show.xml", episodesOf(12));
    await once();
    serve("/show.xml", episodesOf(13));
    const asked = marfa.requests.length;
    await once();
    expect(episodeRows()).toHaveLength(11);
    expect(
      marfa.requests
        .slice(asked)
        .filter(
          (one) =>
            one.method === "GET" &&
            one.path === "/items" &&
            one.query.get("type") === "podcast.episode" &&
            one.query.get("filter") === null,
        ),
    ).toEqual([]);
  });

  it("reads none of a show's episodes to adopt when only back catalogue is new", async () => {
    serve("/show.xml", episodesOf(30));
    await once();
    const asked = marfa.requests.length;
    await once(`${feeds.base}/show.xml`, { podcasts_back_catalogue: true });
    expect(episodeRows()).toHaveLength(30);
    const requests = marfa.requests.slice(asked);
    const written = requests.findIndex((one) => one.path === "/items/bulk");
    // The sweep for thumbnails and chapters lists the show's episodes after they are written.
    expect(
      requests
        .slice(0, written)
        .filter((one) => one.query.get("filter")?.includes("in-collection")),
    ).toEqual([]);
  });

  it("gives a second entry for a show the show it already has, and reads only the first", async () => {
    serve("/b.xml", episodesOf(3));
    await once(`${feeds.base}/b.xml`);
    serve("/mirror.xml", episodesOf(3));
    const both = `${feeds.base}/mirror.xml\n${feeds.base}/b.xml`;
    await once(both);
    expect(showRows()).toHaveLength(1);
    expect(episodeRows()).toHaveLength(3);
    expect(summary()).toMatch(
      /feed 2 in podcasts_feeds \([^)]*\) is the same show as feed 1 in podcasts_feeds/,
    );
    await once(both);
    expect(showRows().map((row) => row.state)).toEqual(["active"]);
    expect(summary()).toMatch(
      /feed 2 in podcasts_feeds \([^)]*\) is the same show/,
    );
  });

  it("writes again at most 2,000 episodes it wrote before in a run, and the rest in the next", async () => {
    const shows = Array.from({ length: 40 }, (_, show) => `s${String(show)}`);
    const list = shows.map((show) => `${feeds.base}/${show}.xml`).join("\n");
    const serveAll = (tracked: boolean) => {
      for (const show of shows)
        serve(
          `/${show}.xml`,
          episodesOf(60, show).map((episode) => ({
            ...episode,
            ...(tracked && {
              audio: `https://track.example/${show}/${episode.title}.mp3`,
            }),
          })),
          { title: show },
        );
    };
    const more = { podcasts_back_catalogue: true };
    const updated = () =>
      Number(/^created 0, updated (\d+),/.exec(summary())?.[1] ?? -1);
    serveAll(false);
    await once(list, more);
    expect(episodeRows()).toHaveLength(2_400);
    serveAll(true);
    await once(list, more);
    const first = updated();
    expect(first).toBeGreaterThan(1_900);
    expect(first).toBeLessThanOrEqual(2_000);
    await once(list, more);
    expect(updated()).toBe(2_400 - first);
    await once(list, more);
    expect(summary()).toMatch(
      /^created 0, updated 0, archived 0, unchanged 0,/,
    );
  }, 120_000);

  it("writes 10 of a season that shares one date, then only episodes after it", async () => {
    const season = Array.from({ length: 24 }, (_, at) => ({
      guid: `s-${String(24 - at)}`,
      title: `Chapter ${String(24 - at)}`,
      date: "2026-11-01T09:00:00Z",
    }));
    serve("/show.xml", season);
    await once();
    expect(episodeRows()).toHaveLength(10);
    serve("/show.xml", [
      { guid: "later", title: "Later", date: "2026-12-01T09:00:00Z" },
      ...season,
    ]);
    await once();
    expect(episodeRows()).toHaveLength(11);
    expect(episodeRows().map((row) => row.properties["title"])).toContain(
      "Later",
    );
  });

  it("writes new episodes of an oldest-first feed whose early entries are undated", async () => {
    const undated = Array.from({ length: 12 }, (_, at) => ({
      guid: `u-${String(at)}`,
      title: `Undated ${String(at)}`,
    }));
    const dated = (count: number) =>
      Array.from({ length: count }, (_, at) => ({
        guid: `d-${String(at)}`,
        title: `Dated ${String(at)}`,
        date: new Date(
          Date.parse("2026-11-01T09:00:00Z") + at * 86_400_000,
        ).toISOString(),
      }));
    serve("/show.xml", [...undated, ...dated(5)]);
    await once();
    serve("/show.xml", [...undated, ...dated(6)]);
    await once();
    expect(episodeRows().map((row) => row.properties["title"])).toContain(
      "Dated 5",
    );
  });

  it("archives no show for an address changed in the settings while the new address fails", async () => {
    serve("/show.xml", episodesOf(3));
    serve("/other.xml", otherShow(1), { title: "Another" });
    await once(`${feeds.base}/show.xml\n${feeds.base}/other.xml`);
    feeds.served["/moved.xml"] = { status: 500 };
    // The other feed reads, so the run goes on to its archives.
    const edited = `${feeds.base}/moved.xml\n${feeds.base}/other.xml`;
    expect((await once(edited)).code).toBe(0);
    expect(showRows().map((row) => row.state)).toEqual(["active", "active"]);
    expect(summary()).toMatch(
      /a show removed from podcasts_feeds is not archived while feed 1 in podcasts_feeds \(http:\/\/127\.0\.0\.1:\d+\) cannot be read/,
    );
    serve("/moved.xml", episodesOf(4));
    await once(edited);
    expect(showRows().map((row) => row.state)).toEqual(["active", "active"]);
    expect(episodeRows()).toHaveLength(5);
  });

  it.each([404, 410])(
    "archives a show removed from the settings while the entry that replaced it answers %i",
    async (status) => {
      serve("/show.xml", episodesOf(3));
      serve("/other.xml", otherShow(1), { title: "Another" });
      await once(`${feeds.base}/show.xml\n${feeds.base}/other.xml`);
      feeds.served["/typo.xml"] = { status };
      await once(`${feeds.base}/typo.xml\n${feeds.base}/other.xml`);
      expect(showRows().map((row) => row.state)).toEqual([
        "archived",
        "active",
      ]);
      expect(summary()).not.toMatch(/is not archived/);
    },
  );

  it("counts a feed waiting out a 410 as neither tried nor failed", async () => {
    feeds.served["/show.xml"] = { status: 410 };
    await once();
    const waiting = await once();
    expect(waiting.code, waiting.output).toBe(0);
  });

  it("asks a new-feed-url that leads back to the feed only once a week", async () => {
    serve("/self.xml", episodesOf(5), { newFeedUrl: `${feeds.base}/back.xml` });
    feeds.served["/back.xml"] = { redirect: "/self.xml", redirectStatus: 302 };
    await once(`${feeds.base}/self.xml`);
    serve("/self.xml", episodesOf(6), { newFeedUrl: `${feeds.base}/back.xml` });
    feeds.asked = [];
    await once(`${feeds.base}/self.xml`);
    expect(paths()).toEqual(["/self.xml"]);
  });
});
