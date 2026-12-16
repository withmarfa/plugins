import type { MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  hostMintedKey,
  lastRun,
  moved,
  rowsOf,
  type Given,
  type Item,
} from "./connector.js";
import { episodesOf, feedOf, FeedStub, type Episode } from "./podcasts-stub.js";

const showType = "podcast.show";
const episodeType = "podcast.episode";

export async function provePodcasts(
  marfa: MarfaClient,
  url: string,
  manager: MarfaClient,
): Promise<void> {
  const feeds = await new FeedStub().start();
  try {
    const key = await hostMintedKey(url, "podcasts");
    const at = (path: string): string => `${feeds.base}${path}`;
    const listOf = (paths: readonly string[]): string =>
      paths.map(at).join("\n");
    const runner = (list: readonly string[], more: Given = {}) =>
      new ConnectorUnderProof("podcasts", url, key.key, {
        podcasts_feeds: listOf(list),
        ...more,
      });
    const once = async (
      list: readonly string[],
      more: Given = {},
    ): Promise<{ code: number; output: string }> => runner(list, more).once();
    const ran = async (
      list: readonly string[],
      more: Given = {},
    ): Promise<string> => {
      const { code, output } = await once(list, more);
      if (code !== 0)
        throw new Error(`the run exited ${String(code)}: ${output}`);
      return output;
    };
    const shows = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, showType, key.source);
    const episodes = (): Promise<Map<string, Item>> =>
      rowsOf(marfa, episodeType, key.source);
    const titled = (rows: Map<string, Item>, prefix: string): Item[] =>
      [...rows.values()].filter((row) =>
        String(row.properties["title"]).startsWith(prefix),
      );
    const showTitled = async (title: string): Promise<Item> => {
      const found = titled(await shows(), title).find(
        (row) => row.properties["title"] === title,
      );
      if (found === undefined) throw new Error(`no show "${title}"`);
      return found;
    };
    const serve = (
      path: string,
      title: string,
      list: readonly Episode[],
    ): void => {
      feeds.served[path] = { body: feedOf({ title }, list) };
    };

    const show = "/show.xml";
    // Episodes after the first 25 are dated a day apart after them, so the first 25 keep their dates.
    const upTo = (last: number): Episode[] => [
      ...Array.from({ length: last - 25 }, (_, back) => ({
        guid: `ep-${String(last - back)}`,
        title: `Episode ${String(last - back)}`,
        date: new Date(
          Date.parse("2026-12-01T09:00:00Z") + (last - back - 25) * 86_400_000,
        ).toISOString(),
      })),
      ...episodesOf(25),
    ];
    serve(show, "The Show", upTo(25));

    await check(
      "podcasts: the first run writes the show and its newest 10 episodes, each in the show's collection",
      async () => {
        await ran([show]);
        const row = await showTitled("The Show");
        const written = [...(await episodes()).values()];
        const outside: string[] = [];
        for (const one of written) {
          const { data, error } = await marfa.GET("/items/{id}/edges", {
            params: {
              path: { id: one.id },
              query: { edge_type: "in-collection" },
            },
          });
          if (data === undefined)
            throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
          const targets = data.data
            .filter((edge) => edge.from_id === one.id)
            .map((edge) => edge.to_id);
          if (JSON.stringify(targets) !== JSON.stringify([row.id]))
            outside.push(String(one.properties["title"]));
        }
        const newest = written
          .map((one) => Number(String(one.properties["title"]).slice(8)))
          .sort((a, b) => a - b);
        if (
          written.length !== 10 ||
          newest[0] !== 16 ||
          newest.at(-1) !== 25 ||
          outside.length > 0
        )
          throw new Error(
            `${String(written.length)} episodes, numbered ${newest.join(", ")}; outside the show's collection: ${outside.join(", ") || "none"}`,
          );
        return `the show and episodes 16 to 25, each in its collection`;
      },
    );

    await check(
      "podcasts: a new episode in the feed is written, and nothing else moves",
      async () => {
        const before = await episodes();
        const showsBefore = await shows();
        serve(show, "The Show", upTo(26));
        await ran([show]);
        const after = await episodes();
        const changed = [
          ...moved(before, after),
          ...moved(showsBefore, await shows()),
        ];
        const added = titled(after, "Episode 26");
        if (after.size !== 11 || added.length !== 1 || changed.length !== 1)
          throw new Error(
            `${String(after.size)} episodes; moved ${changed.join(", ") || "nothing"}`,
          );
        return `episode 26 written; moved ${changed.join(", ")}`;
      },
    );

    await check(
      "podcasts: a run with nothing new in the feed writes nothing",
      async () => {
        const before = await episodes();
        const showsBefore = await shows();
        await ran([show]);
        const changed = [
          ...moved(before, await episodes()),
          ...moved(showsBefore, await shows()),
        ];
        // The witness is the statement before, where the same comparison saw the new episode.
        if (changed.length > 0) throw new Error(`moved ${changed.join(", ")}`);
        const { summary } = await lastRun(manager, key.id);
        return `no row moved; reported ${String(summary)}`;
      },
    );

    await check(
      "podcasts: a feed that fails fails the run and keeps its rows, and is read again once it answers",
      async () => {
        feeds.served[show] = { status: 500 };
        const failing = await once([show]);
        const failed = await lastRun(manager, key.id);
        const kept = [...(await episodes()).values()].filter(
          (row) => row.state === "active",
        );
        serve(show, "The Show", upTo(27));
        await ran([show]);
        const after = await episodes();
        if (
          failing.code === 0 ||
          failed.outcome !== "failed" ||
          failed.error?.includes(
            "the podcast in podcasts_feeds could not be read",
          ) !== true ||
          kept.length !== 11 ||
          after.size !== 12
        )
          throw new Error(
            `the failing run exited ${String(failing.code)}, reported ${failed.outcome}: ${String(failed.error)}; ${String(kept.length)} episodes kept; ${String(after.size)} once it answered`,
          );
        return `the failing run exited ${String(failing.code)}: ${failed.error}; 11 episodes kept, and episode 27 written once it answered`;
      },
    );

    await check(
      "podcasts: a run stopped between checkpoints of a back catalogue goes on from the last one",
      async () => {
        const catalogue = "/catalogue.xml";
        const slow = "/slow.xml";
        serve(
          catalogue,
          "The Catalogue",
          episodesOf(1_200, "cat").map((one) => ({
            ...one,
            title: one.title.replace("Episode", "Catalogue"),
          })),
        );
        feeds.served[slow] = { hang: true };
        const back = { podcasts_back_catalogue: true };
        let over = false;
        // The catalogue's checkpoints are saved before the next feed is asked for, and that one never answers.
        await runner([show, catalogue, slow], back).stopped(
          ["--once"],
          async () => {
            while (!over && !feeds.asked.some((one) => one.path === slow))
              await new Promise((done) => setTimeout(done, 50));
          },
        );
        over = true;
        const counts = [titled(await episodes(), "Catalogue").length];
        for (let run = 0; run < 2; run += 1) {
          await ran([show, catalogue], back);
          counts.push(titled(await episodes(), "Catalogue").length);
        }
        if (JSON.stringify(counts) !== JSON.stringify([510, 1_010, 1_200]))
          throw new Error(
            `the catalogue's episodes after each run: ${counts.join(", ")}`,
          );
        return `the catalogue's episodes after the stopped run and the two after: ${counts.join(", ")}`;
      },
    );

    const small = Array.from(
      { length: 21 },
      (_, n) => `/small-${String(n)}.xml`,
    );
    for (const [n, path] of small.entries())
      serve(path, `Small ${String(n)}`, episodesOf(1, `s${String(n)}`));
    const kept = [show, "/catalogue.xml"];

    await check(
      "podcasts: unfollowing 21 of 23 shows is held until confirmed, then archives those shows alone",
      async () => {
        await ran([...kept, ...small]);
        const episodesBefore = await episodes();
        const held = await ran(kept);
        const value = /podcasts_confirm_archives=(\S+) for one run/.exec(
          held,
        )?.[1];
        const activeWhileHeld = [...(await shows()).values()].filter(
          (row) => row.state === "active",
        ).length;
        if (value === undefined || activeWhileHeld !== 23)
          throw new Error(
            `${String(activeWhileHeld)} shows active after the held run: ${held}`,
          );
        await ran(kept, { podcasts_confirm_archives: value });
        const active = [...(await shows()).values()]
          .filter((row) => row.state === "active")
          .map((row) => String(row.properties["title"]))
          .sort();
        const episodesAfter = await episodes();
        const archivedEpisodes = [...episodesAfter.values()].filter(
          (row) => row.state !== "active",
        );
        if (
          JSON.stringify(active) !==
            JSON.stringify(["The Catalogue", "The Show"]) ||
          archivedEpisodes.length > 0 ||
          episodesAfter.size !== episodesBefore.size
        )
          throw new Error(
            `active shows ${active.join(", ")}; ${String(archivedEpisodes.length)} episodes not active of ${String(episodesAfter.size)}`,
          );
        return `held with 23 shows active, then 21 archived on podcasts_confirm_archives; all ${String(episodesAfter.size)} episodes still active`;
      },
    );

    await check(
      "podcasts: following an unfollowed show again brings back the same row",
      async () => {
        const before = await showTitled("Small 0");
        await ran([...kept, small[0] ?? ""]);
        const after = await showTitled("Small 0");
        const active = [...(await shows()).values()].filter(
          (row) => row.state === "active",
        ).length;
        if (
          before.state !== "archived" ||
          after.id !== before.id ||
          after.state !== "active" ||
          active !== 3
        )
          throw new Error(
            `Small 0 was ${before.state} as ${before.id}, is ${after.state} as ${after.id}; ${String(active)} shows active`,
          );
        return `Small 0 active again as ${after.id}, with 3 shows active`;
      },
    );
  } finally {
    await feeds.stop();
  }
}
