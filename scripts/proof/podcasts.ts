import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  hostMintedKey,
  lastRun,
  moved,
  purge,
  restore,
  rowsOf,
  trash,
  type Given,
  type Item,
} from "./connector.js";
import { installerKeyAt } from "./install.js";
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
        // The stub serves on this machine, which the owner's setting names.
        podcasts_private_hosts: "127.0.0.1",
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

    const filesFeed = "/files.xml";
    const word = "zephyrine";
    feeds.served["/f-1.vtt"] = {
      bytes: Buffer.from(
        `WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n<v Host>A ${word} wind carries the show.\n`,
      ),
      type: "text/vtt",
    };
    feeds.served["/f-1.mp3"] = {
      bytes: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(3_000, 5)]),
      type: "audio/mpeg",
    };
    // A feed of its own, with an episode more each time it is wanted read again.
    const filesAt = (count: number): void => {
      feeds.served[filesFeed] = {
        body: feedOf(
          { title: "The Files" },
          Array.from({ length: count }, (_, at) => ({
            guid: `f-${String(at + 1)}`,
            title: `File ${String(at + 1)}`,
            date: new Date(
              Date.parse("2026-12-01T09:00:00Z") + at * 86_400_000,
            ).toISOString(),
            audio: `${feeds.base}/f-${String(at + 1)}.mp3`,
            duration: "0:03",
            transcripts:
              at === 0
                ? [
                    { url: `${feeds.base}/f-1.html`, type: "text/html" },
                    { url: `${feeds.base}/f-1.vtt`, type: "text/vtt" },
                  ]
                : [{ url: `${feeds.base}/f-2.html`, type: "text/html" }],
          })),
        ),
      };
    };
    const fileRows = (type: string): Promise<Map<string, Item>> =>
      rowsOf(marfa, type, key.source);
    const fileEpisode = async (title: string): Promise<Item> => {
      const found = titled(await episodes(), title).find(
        (row) => row.properties["title"] === title,
      );
      if (found === undefined) throw new Error(`no episode "${title}"`);
      return found;
    };
    const targetsOf = async (row: Item, edge: string): Promise<string[]> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: row.id }, query: { edge_type: edge } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      return data.data
        .filter((edge) => edge.from_id === row.id)
        .map((edge) => edge.to_id);
    };

    await check(
      "podcasts: an episode's transcript is saved as WebVTT, derived from it, and found by search once Marfa has read it",
      async () => {
        filesAt(2);
        await ran([filesFeed]);
        const saved = [...(await fileRows("podcast.transcript")).values()];
        const first = await fileEpisode("File 1");
        const [only] = saved;
        if (
          saved.length !== 1 ||
          only?.properties["mime_type"] !== "text/vtt" ||
          JSON.stringify(await targetsOf(only, "derived-from")) !==
            JSON.stringify([first.id])
        )
          throw new Error(
            `${String(saved.length)} transcripts, saved as ${String(only?.properties["mime_type"])}`,
          );
        // Marfa reads the file in its own sweep, so the proof waits for it to find the text.
        const deadline = Date.now() + 120_000;
        for (;;) {
          const { data } = await marfa.GET("/search", {
            params: { query: { q: word } },
          });
          const found = data?.data.some((hit) => hit.item.id === only.id);
          if (found === true)
            return `one transcript for the episode with a VTT, derived from it, found by searching for "${word}"; the HTML-only episode has none`;
          if (Date.now() > deadline)
            throw new Error(`search never found "${word}" in the transcript`);
          await new Promise((done) => setTimeout(done, 1_000));
        }
      },
    );

    await check(
      "podcasts: an episode moved to the library has its audio saved once the owner turns the kind on, and the file stays when it is moved back",
      async () => {
        const owner = createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        });
        const { data: mapping, error } = await owner.GET(
          "/plugins/{name}/connector/mapping",
          { params: { path: { name: "podcasts" } } },
        );
        if (mapping === undefined)
          throw new Error(`the mapping was refused: ${JSON.stringify(error)}`);
        const first = await fileEpisode("File 1");
        const tier = async (row: Item, to: "library" | "feed") => {
          const { error: refused } = await marfa.PATCH("/items/{id}", {
            params: { path: { id: row.id } },
            body: { version: row.version, tier: to },
          });
          if (refused !== undefined)
            throw new Error(`the move was refused: ${JSON.stringify(refused)}`);
        };
        await tier(first, "library");
        filesAt(3);
        await ran([filesFeed]);
        const before = (await fileRows("podcast.audio")).size;
        const { error: enabled } = await owner.PUT(
          "/plugins/{name}/connector/mapping",
          {
            params: { path: { name: "podcasts" } },
            body: {
              version: mapping.version,
              kinds: {
                ...mapping.kinds,
                audio: { ...mapping.kinds["audio"], enabled: true },
              },
            },
          },
        );
        if (enabled !== undefined)
          throw new Error(
            `the mapping was refused: ${JSON.stringify(enabled)}`,
          );
        filesAt(4);
        await ran([filesFeed]);
        const saved = [...(await fileRows("podcast.audio")).values()];
        const [only] = saved;
        if (
          before !== 0 ||
          saved.length !== 1 ||
          only?.properties["mime_type"] !== "audio/mpeg" ||
          typeof only.properties["blob_ref"] !== "string" ||
          JSON.stringify(await targetsOf(only, "attached-to")) !==
            JSON.stringify([first.id])
        )
          throw new Error(
            `${String(before)} audio files before the kind was on, ${String(saved.length)} after`,
          );
        const library = await fileEpisode("File 1");
        await tier(library, "feed");
        filesAt(5);
        await ran([filesFeed]);
        const after = [...(await fileRows("podcast.audio")).values()];
        const fetched = feeds.asked.filter(
          (one) => one.path === "/f-1.mp3",
        ).length;
        if (
          after.length !== 1 ||
          after[0]?.state !== "active" ||
          after[0].id !== only.id ||
          fetched !== 1
        )
          throw new Error(
            `${String(after.length)} audio files, ${String(after[0]?.state)}; the file was fetched ${String(fetched)} times`,
          );
        return `none saved while the kind was off; one saved for the library episode once on, attached to it; still active, and fetched once, after the episode moved back to the feed`;
      },
    );

    await check(
      "podcasts: a transcript is attached to its episode, goes to the bin with it and comes back with it, and stays when its audio is deleted",
      async () => {
        const first = await fileEpisode("File 1");
        const episodeKey = String(first.source_id);
        const transcriptOf = async (): Promise<Item | undefined> =>
          (await fileRows("podcast.transcript")).get(
            `${episodeKey}#transcript`,
          );
        const transcript = await transcriptOf();
        const recording = (await fileRows("podcast.audio")).get(
          `${episodeKey}#audio`,
        );
        if (transcript === undefined || recording === undefined)
          throw new Error("File 1 has no transcript or no audio");
        const attached = await targetsOf(transcript, "attached-to");
        const derived = (await targetsOf(transcript, "derived-from")).sort();
        if (
          JSON.stringify(attached) !== JSON.stringify([first.id]) ||
          JSON.stringify(derived) !==
            JSON.stringify([first.id, recording.id].sort())
        )
          throw new Error(
            `attached to ${attached.join(", ") || "nothing"}, derived from ${derived.join(", ") || "nothing"}`,
          );
        await trash(marfa, recording.id);
        await purge(marfa, recording.id);
        const afterAudio = (await transcriptOf())?.state;
        await trash(marfa, first.id);
        const withEpisode = (await transcriptOf())?.state;
        await restore(marfa, first.id);
        const restored = (await transcriptOf())?.state;
        filesAt(6);
        await ran([filesFeed]);
        const after = await transcriptOf();
        const still =
          after === undefined ? [] : await targetsOf(after, "attached-to");
        if (
          afterAudio !== "active" ||
          withEpisode !== "trashed" ||
          restored !== "active" ||
          after?.state !== "active" ||
          after.id !== transcript.id ||
          JSON.stringify(still) !== JSON.stringify([first.id])
        )
          throw new Error(
            `the transcript was ${String(afterAudio)} once the audio was deleted, ${String(withEpisode)} with its episode in the bin, ${String(restored)} once it was restored, and ${String(after?.state)} after a run`,
          );
        return "attached to the episode and derived from it and its audio; active once the audio was purged, in the bin with its episode, back with it, and still attached after a run";
      },
    );

    await check(
      "podcasts: an episode mapped onto a note, which has no field for a file or its address, arrives as one with its transcript",
      async () => {
        const owner = createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        });
        const path = { name: "podcasts" };
        const { data: mapping, error } = await owner.GET(
          "/plugins/{name}/connector/mapping",
          { params: { path } },
        );
        if (mapping === undefined)
          throw new Error(`the mapping was refused: ${JSON.stringify(error)}`);
        const { error: refused } = await owner.PUT(
          "/plugins/{name}/connector/mapping",
          {
            params: { path },
            body: {
              version: mapping.version,
              kinds: {
                ...mapping.kinds,
                episode: {
                  enabled: true,
                  target_type: "core.note",
                },
              },
            },
          },
        );
        if (refused !== undefined)
          throw new Error(
            `the mapping was refused: ${JSON.stringify(refused)}`,
          );
        const noted = "/noted.xml";
        serve(noted, "The Notes", [
          {
            guid: "noted",
            title: "Noted",
            date: "2026-12-01T09:00:00Z",
            transcripts: [{ url: `${feeds.base}/f-1.vtt`, type: "text/vtt" }],
          },
        ]);
        await ran([noted]);
        const notes = [
          ...(await rowsOf(marfa, "core.note", key.source)).values(),
        ];
        const [only] = notes;
        const transcript = (await fileRows("podcast.transcript")).get(
          `${String(only?.source_id)}#transcript`,
        );
        const derived =
          transcript === undefined
            ? []
            : await targetsOf(transcript, "derived-from");
        if (
          notes.length !== 1 ||
          only?.properties["title"] !== "Noted" ||
          Object.hasOwn(only.properties, "mime_type") ||
          Object.hasOwn(only.properties, "transcript_url") ||
          JSON.stringify(derived) !== JSON.stringify([only.id])
        )
          throw new Error(
            `${String(notes.length)} notes: ${JSON.stringify(only?.properties)}; the transcript is derived from ${derived.join(", ") || "nothing"}`,
          );
        return "the episode arrived as one note, with its title and without mime_type or transcript_url, and its transcript is derived from it";
      },
    );
  } finally {
    await feeds.stop();
  }
}
