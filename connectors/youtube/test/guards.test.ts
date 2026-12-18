import {
  thumbnailKey,
  thumbnailMadeFrom,
} from "@withmarfa/connector/thumbnails";
import { afterEach, beforeEach, expect, test } from "vitest";
import { thumbnailFrom } from "../../../kit/test/picture-fixtures.js";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const maker = "UCstubmaker00000000000000";

const archived = (): string[] =>
  w.marfa.rows
    .filter((row) => row.state === "archived")
    .map((row) => String(row.source_id).split(":").slice(2).join(":"))
    .sort();

/** Makes a thumbnail as the kit does, from the address alone, and lists each address it fetched. */
function thumbnailing(): string[] {
  const fetched: string[] = [];
  w.thumbnails = {
    make: async (address, options) => {
      const key = thumbnailKey(address);
      const since = options?.since;
      if (since !== undefined && thumbnailMadeFrom(since) === key)
        return { ok: true, changed: false, key, uri: since };
      fetched.push(address);
      return {
        ok: true,
        changed: true,
        key,
        url: address,
        uri: await thumbnailFrom(address),
        mime_type: "image/jpeg",
        byte_length: 1,
        width: 64,
        height: 48,
      };
    },
  };
  return fetched;
}

const thumbnailOf = (id: string): string =>
  String(w.row("video", id).properties["thumbnail"]);

test("a row keeps the thumbnail made from its picture, and remakes it when the picture is another", async () => {
  const fetched = thumbnailing();
  w.youtube.liked("one");
  await w.once();
  const image = String(w.row("video", "one").properties["image_url"]);
  expect(fetched).toEqual([image]);
  expect(thumbnailMadeFrom(thumbnailOf("one"))).toBe(thumbnailKey(image));

  const before = w.picture();
  await w.once();
  expect(fetched).toEqual([image]);
  expect(w.picture()).toBe(before);

  w.row("video", "one").properties["thumbnail"] = await thumbnailFrom(
    "https://i.ytimg.com/vi/one/before.jpg",
  );
  await w.once();
  expect(fetched).toEqual([image, image]);
  expect(thumbnailMadeFrom(thumbnailOf("one"))).toBe(thumbnailKey(image));
});

test("a like past the window that is in a playlist gets its Liked videos connection when YouTube says it is liked", async () => {
  w.youtube.window = 1;
  w.youtube.liked("old");
  w.youtube.liked("new");
  w.youtube.video("never");
  w.youtube.playlist("PLmine", ["old", "never"]);
  await w.once();
  expect(Object.keys(w.problems)).toContain("youtube:window");
  expect(Object.keys(w.placesOf("old")).sort()).toEqual(["LL", "PLmine"]);
  expect(Object.keys(w.placesOf("never"))).toEqual(["PLmine"]);
});

test("a held channel keeps its handle on a run that does not ask YouTube for the channel", async () => {
  w.youtube.subscribe("UCwatched");
  await w.once();
  expect(w.row("channel", "UCwatched").properties["handle"]).toBe("@ucwatched");
  w.youtube.calls.length = 0;
  await w.once();
  expect(w.youtube.calls.some((call) => /channels\?.*&id=/.test(call))).toBe(
    false,
  );
  expect(w.row("channel", "UCwatched").properties["handle"]).toBe("@ucwatched");
});

test("a video is connected to its channel only while the person subscribes to it", async () => {
  w.youtube.liked("one", { channel: maker });
  await w.once();
  expect(Object.keys(w.placesOf("one"))).toEqual(["LL"]);

  w.youtube.subscribe(maker);
  w.youtube.subscribe("UCkept");
  await w.once();
  expect(Object.keys(w.placesOf("one")).sort()).toEqual(["LL", maker]);

  w.youtube.subscriptions.splice(0, 1);
  await w.once();
  expect(archived()).toEqual([maker]);
  expect(Object.keys(w.placesOf("one"))).toEqual(["LL"]);
});

test("an own playlist whose items fail for another reason than a 404 fails the run and changes nothing", async () => {
  w.youtube.liked("liked");
  w.youtube.video("one");
  w.youtube.playlist("PLmine", ["one"]);
  w.youtube.playlist("PLother", ["liked"]);
  await w.once();
  const before = w.picture();

  const mine = w.youtube.playlists.get("PLmine");
  if (mine === undefined) throw new Error("no playlist");
  mine.items.length = 0;
  w.youtube.unlike("liked");
  w.youtube.arm(
    /playlistItems\?(?=.*playlistId=PLmine)/,
    { kind: "down" },
    1_000,
  );
  expect(await w.once()).toBe(1);
  expect(w.picture()).toBe(before);
  expect(archived()).toEqual([]);

  w.youtube.disarm();
  await w.once();
  expect(archived()).toEqual(["one"]);
  expect(Object.keys(w.placesOf("liked"))).toEqual(["PLother"]);
});

test("a held video marked unavailable that no list reads is asked for again, and is available once YouTube shows it", async () => {
  w.youtube.liked("old");
  w.youtube.liked("new");
  await w.once();
  w.youtube.window = 1;
  const old = w.youtube.videos.get("old");
  if (old === undefined) throw new Error("no video");
  old.shown = "deleted";
  await w.once();
  expect(w.row("video", "old").properties["unavailable"]).toBe(true);

  w.youtube.calls.length = 0;
  await w.once();
  expect(w.youtube.calls.some((call) => /videos\?.*id=old/.test(call))).toBe(
    true,
  );
  expect(w.row("video", "old").properties["unavailable"]).toBe(true);

  old.shown = "available";
  await w.once();
  expect(w.row("video", "old")).toMatchObject({
    state: "active",
    properties: { unavailable: false, title: "Video old" },
  });
  expect(Object.keys(w.placesOf("old"))).toEqual(["LL"]);
  expect(await w.settled()).toBe(1);
});
