import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { quietRun } from "../../../kit/test/quiet-run.js";
import {
  episodesOf,
  feedOf,
  FeedStub,
  type Episode,
} from "../../../scripts/proof/podcasts-stub.js";
import { scriptedMarfa } from "./marfa.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  undeleted: {
    transcript: "A transcript stays while Marfa holds its episode",
    audio: "Audio stays while Marfa holds its episode",
  },
  unchanging: {
    transcript: "A transcript is saved once, by its address",
    audio: "Audio is saved once, by its address",
  },
  sizes: [20, 420],
  async hold(size) {
    const marfa = await scriptedMarfa();
    const feeds = await new FeedStub().start();
    const [newest, ...older] = episodesOf(size);
    if (newest === undefined) throw new Error("no episode");
    const episodes: Episode[] = [
      {
        ...newest,
        audio: `${feeds.base}/newest.mp3`,
        duration: "0:03",
        transcripts: [{ url: `${feeds.base}/newest.vtt`, type: "text/vtt" }],
      },
      ...older,
    ];
    feeds.served["/show.xml"] = { body: feedOf({}, episodes) };
    feeds.served["/newest.mp3"] = {
      bytes: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(3_000, 5)]),
      type: "audio/mpeg",
    };
    feeds.served["/newest.vtt"] = {
      bytes: Buffer.from(
        "WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nThe words.\n",
      ),
      type: "text/vtt",
    };
    let feed = "/show.xml";
    return {
      marfa,
      // An episode that leaves its feed stays, so the show leaves the list.
      remove() {
        feed = "/other.xml";
        feeds.served[feed] = {
          body: feedOf({ title: "Another show", guid: "another" }, [
            {
              guid: "another-1",
              title: "Another",
              date: "2026-12-03T09:00:00Z",
            },
          ]),
        };
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            podcasts_feeds: `${feeds.base}${feed}`,
            podcasts_private_hosts: "127.0.0.1",
            podcasts_back_catalogue: true,
          }),
        });
        // Audio is saved for an episode in the library, once the feed changes.
        for (const row of marfa.rows)
          if (row.properties["title"] === newest.title) row.tier = "library";
        feeds.served["/show.xml"] = {
          body: feedOf({}, [
            { guid: "later", title: "Later", date: "2026-12-02T09:00:00Z" },
            ...episodes,
          ]),
        };
      },
      async stop() {
        await marfa.stop();
        await feeds.stop();
      },
    };
  },
});
