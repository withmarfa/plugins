import { expect, it } from "vitest";
import { start } from "../../../kit/dist/main.js";
import { systemClock } from "../../../kit/dist/runtime.js";
import {
  episodesOf,
  feedOf,
  FeedStub,
} from "../../../scripts/proof/podcasts-stub.js";
import { connector } from "../src/definition.js";
import { scriptedMarfa } from "./marfa.js";

it("keeps a show whose feed is put back after the run that missed it stopped", async () => {
  const marfa = await scriptedMarfa();
  const feeds = await new FeedStub().start();
  const paths = [0, 1, 2].map((at) => `/${String(at)}.xml`);
  for (const path of paths)
    feeds.served[path] = {
      body: feedOf({ title: path }, episodesOf(1, path)),
    };
  const once = (followed: readonly string[], stops = false) => {
    const built = connector();
    return start(
      () => ({
        ...built,
        run: async (context) => {
          await built.run(context);
          if (stops) throw new Error("stopped");
        },
      }),
      {
        argv: ["--once"],
        env: marfa.processEnv({
          MARFA_API_URL: marfa.url,
          MARFA_API_KEY: marfa.key,
          podcasts_feeds: followed
            .map((path) => `${feeds.base}${path}`)
            .join("\n"),
          podcasts_private_hosts: "127.0.0.1",
        }),
        write: () => undefined,
        clock: systemClock,
        requestTimeoutMs: 30_000,
        random: Math.random,
        onStop: () => undefined,
        onWake: () => undefined,
      },
    );
  };
  try {
    expect(await once(paths)).toBe(0);
    expect(await once(paths.slice(1), true)).not.toBe(0);
    expect(await once(paths)).toBe(0);
    expect(
      marfa.rows
        .filter(({ type }) => type === "podcast.show")
        .map(({ state }) => state),
    ).toEqual(["active", "active", "active"]);
  } finally {
    await marfa.stop();
    await feeds.stop();
  }
});
