import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { quietRun } from "../../../kit/test/quiet-run.js";
import {
  episodesOf,
  feedOf,
  FeedStub,
} from "../../../scripts/proof/podcasts-stub.js";
import { scriptedMarfa } from "./marfa.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

quietRun({
  sizes: [20, 420],
  async hold(size) {
    const marfa = await scriptedMarfa();
    const feeds = await new FeedStub().start();
    feeds.served["/show.xml"] = { body: feedOf({}, episodesOf(size)) };
    return {
      marfa,
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            podcasts_feeds: `${feeds.base}/show.xml`,
            podcasts_private_hosts: "127.0.0.1",
            podcasts_back_catalogue: true,
          }),
        });
      },
      async stop() {
        await marfa.stop();
        await feeds.stop();
      },
    };
  },
});
