import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { bundleProof } from "./bundle-proof.js";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  hostMintedKey,
  registration,
  type Item,
} from "./connector.js";
import {
  clientId,
  clientSecret,
  GoogleProvider,
  signInToGoogle,
} from "./google-provider.js";
import { managerKeyAt, setSettings } from "./host.js";
import type { ProofServer } from "./server.js";
import { YoutubeStub } from "./youtube-stub.js";

const plugin = "youtube";
const videoType = "youtube.video";
const channelType = "youtube.channel";
const playlistType = "youtube.playlist";
const account = "proof-account";
const source = resolve(import.meta.dirname, "../../proof/youtube-connector.ts");

const likesPage = (token: string): RegExp =>
  new RegExp(`playlistItems\\?(?=.*playlistId=LL)(?=.*pageToken=${token})`);

export async function proveYoutube(
  marfa: MarfaClient,
  url: string,
  armFault: ProofServer["armFault"],
): Promise<void> {
  const youtube = await new YoutubeStub().start();
  const provider = new GoogleProvider([
    "https://www.googleapis.com/auth/youtube.readonly",
  ]);
  youtube.other = (path, body) => provider.answer(path, body);
  const directory = await mkdtemp(join(tmpdir(), "proof-youtube-"));
  const owner = createClient({ baseUrl: url, credential: managerKeyAt(url) });
  try {
    await armFault("sign-in-provider", youtube.url);
    const key = await hostMintedKey(url, plugin);
    await setSettings(url, plugin, {
      google_client_id: clientId,
      google_client_secret: clientSecret,
    });
    await signInToGoogle(url, plugin, "proof-code");
    const entry = join(directory, "youtube.connector.mjs");
    await bundleProof(source, entry);
    const connector = new ConnectorUnderProof(
      plugin,
      url,
      key.key,
      { PROOF_GOOGLE_URL: youtube.url },
      entry,
      false,
    );
    const run = async (code = 0): Promise<string> => {
      const ran = await connector.once();
      assert.equal(ran.code, code, ran.output);
      return ran.output;
    };
    const problems = async (): Promise<string> =>
      Object.entries((await registration(owner, key.id)).problems)
        .map(([name, said]) => `${name}: ${said}`)
        .join("\n");

    const rows = async (type: string): Promise<Item[]> => {
      const { data, error } = await marfa.GET("/items", {
        params: { query: { type, state: "any", limit: 200 } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data.map((row) => ("item" in row ? row.item : row));
    };
    const rowOf = async (type: string, id: string): Promise<Item | undefined> =>
      (await rows(type)).find(
        (row) => row.source_id === `${account}:${type.slice(8)}:${id}`,
      );
    const held = async (type: string, id: string): Promise<Item> => {
      const row = await rowOf(type, id);
      assert.ok(row, `no row holds ${type} ${id}`);
      return row;
    };
    const stateOf = async (type: string, id: string): Promise<string> =>
      (await held(type, id)).state;
    /** The playlists and channels a video is in, by YouTube's ID, in order. */
    const placesOf = async (id: string): Promise<string[]> => {
      const row = await held(videoType, id);
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: row.id }, query: { edge_type: "in-collection" } },
      });
      assert.ok(data, JSON.stringify(error));
      const all = [...(await rows(playlistType)), ...(await rows(channelType))];
      return data.data
        .map((edge) =>
          String(all.find((one) => one.id === edge.to_id)?.source_id)
            .split(":")
            .slice(2)
            .join(":"),
        )
        .sort();
    };
    const picture = async (): Promise<string[]> =>
      (
        await Promise.all(
          [videoType, channelType, playlistType].map((type) => rows(type)),
        )
      )
        .flat()
        .map(({ id, version, state }) => `${id} ${String(version)} ${state}`);
    /** Two more runs, the second of which changes nothing in Marfa. */
    const settled = async (): Promise<void> => {
      await run();
      const before = await picture();
      await run();
      assert.deepEqual(await picture(), before);
    };
    const unitsOfARun = async (): Promise<number> => {
      const before = youtube.units;
      await run();
      return youtube.units - before;
    };

    youtube.subscribe("UCwatched");
    youtube.subscribe("UCsecond");
    const name = (at: number): string => `vid${String(at).padStart(3, "0")}`;
    for (let at = 0; at < 130; at += 1)
      youtube.liked(name(at), {
        channel: at % 10 === 0 ? "UCwatched" : "UCother",
      });
    youtube.liked("special", { channel: "UCsecond" });
    const deleted = youtube.videos.get(name(5));
    assert.ok(deleted);
    deleted.shown = "deleted";
    youtube.video("only");
    youtube.playlist("PLmine", [name(1), name(120)], "Mine");
    youtube.playlist("PLonly", ["only"], "Only");

    await check(
      "youtube: the first run pages through 131 likes, 2 playlists and 2 channels, a deleted video among them, and the run after changes nothing in Marfa",
      async () => {
        const first = youtube.units;
        await run();
        const units = youtube.units - first;
        assert.equal(
          youtube.calls.filter((call) => call.includes("playlistId=LL")).length,
          3,
        );
        assert.equal((await rows(videoType)).length, 132);
        assert.equal((await rows(channelType)).length, 2);
        assert.equal((await rows(playlistType)).length, 3);
        assert.deepEqual(await placesOf(name(1)), ["LL", "PLmine"]);
        assert.deepEqual(await placesOf(name(10)), ["LL", "UCwatched"]);
        assert.deepEqual(await placesOf("only"), ["PLonly"]);
        const gone = (await held(videoType, name(5))).properties;
        assert.deepEqual(
          [gone["unavailable"], gone["title"]],
          [true, "Deleted video"],
        );
        assert.equal(
          (await held(videoType, name(7))).properties["duration"],
          200,
        );
        assert.equal(await problems(), "");
        await settled();
        return `${String(units)} units of quota for the first run, ${String(await unitsOfARun())} for one with nothing new`;
      },
    );

    await check(
      "youtube: each change made at YouTube reaches Marfa: a like, an unlike in a playlist and in none, a deleted video, a renamed playlist and an unsubscribe",
      async () => {
        youtube.liked("fresh");
        youtube.unlike(name(2));
        youtube.unlike(name(1));
        const gone = youtube.videos.get(name(10));
        assert.ok(gone);
        gone.shown = "deleted";
        const playlist = youtube.playlists.get("PLmine");
        assert.ok(playlist);
        playlist.title = "Mine, renamed";
        youtube.subscriptions.splice(
          youtube.subscriptions.findIndex((one) => one.channel === "UCsecond"),
          1,
        );
        await settled();
        assert.deepEqual(await placesOf("fresh"), ["LL"]);
        assert.equal(await stateOf(videoType, name(2)), "archived");
        assert.equal(await stateOf(videoType, name(1)), "active");
        assert.deepEqual(await placesOf(name(1)), ["PLmine"]);
        assert.equal(
          (await held(videoType, name(10))).properties["unavailable"],
          true,
        );
        assert.equal(
          (await held(playlistType, "PLmine")).properties["title"],
          "Mine, renamed",
        );
        assert.equal(await stateOf(channelType, "UCsecond"), "archived");
        assert.equal(await stateOf(channelType, "UCwatched"), "active");
        assert.equal(await problems(), "");
        return "a like and an unlike read, a deleted video kept, a playlist renamed and a channel archived";
      },
    );

    await check(
      "youtube: likes past the list's window stay in Marfa with a note to the owner, and the note goes when the list reaches them again",
      async () => {
        const before = await picture();
        youtube.window = 100;
        await run();
        assert.deepEqual(await picture(), before);
        assert.match(
          await problems(),
          /youtube:window: .*more likes than it lists/,
        );
        assert.equal(await stateOf(videoType, name(0)), "active");
        youtube.window = 5_000;
        await settled();
        assert.equal(await problems(), "");
        return "30 older likes stayed while the list showed 100, and nothing was archived";
      },
    );

    await check(
      "youtube: a connector stopped midway, between two pages of likes, writes nothing and reads again from the start",
      async () => {
        youtube.liked("midway");
        const before = await picture();
        youtube.arm(likesPage("50"), { kind: "hung" });
        await connector.stopped(["--once"], () => youtube.hung());
        youtube.disarm();
        assert.deepEqual(await picture(), before);
        assert.equal(await rowOf(videoType, "midway"), undefined);
        await settled();
        assert.deepEqual(await placesOf("midway"), ["LL"]);
        return "the like made as it stopped arrived at the next run";
      },
    );

    await check(
      "youtube: once access is removed the connector stops with exit 4 and asks for a sign-in, keeps every row, and after it reads what changed meanwhile",
      async () => {
        await provider.end();
        const before = await picture();
        await run(4);
        assert.match(await problems(), /google:reconnect: /);
        assert.deepEqual(await picture(), before);
        youtube.liked("while-away");
        await run(4);
        assert.equal(await rowOf(videoType, "while-away"), undefined);
        provider.ended = false;
        await signInToGoogle(url, plugin, "proof-code-2");
        await settled();
        assert.deepEqual(await placesOf("while-away"), ["LL"]);
        assert.equal(await problems(), "");
        return "nothing archived while away, then the like made meanwhile arrived";
      },
    );

    await check(
      "youtube: a spent quota on the last page of likes fails the run, writes nothing and raises a condition, and no run asks YouTube again until the next midnight in Pacific time",
      async () => {
        youtube.liked("late");
        youtube.unlike(name(3));
        const before = await picture();
        youtube.arm(likesPage("100"), { kind: "quota" }, 1_000);
        const output = await run(1);
        youtube.disarm();
        assert.match(output, /quota/i);
        assert.deepEqual(await picture(), before);
        assert.match(await problems(), /youtube:quota: /);
        const calls = youtube.calls.length;
        const waiting = await run(1);
        assert.equal(youtube.calls.length, calls);
        const until = /requests wait until (\S+Z)/.exec(waiting)?.[1];
        assert.ok(until, waiting);
        assert.match(until, /T0[78]:00:00\.000Z$/);
        const ahead = Date.parse(until) - Date.now();
        assert.ok(ahead > 0 && ahead <= 25 * 3_600_000, until);
        return `no write, no archive, and the next run waits until ${until}`;
      },
    );
  } finally {
    await youtube.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
