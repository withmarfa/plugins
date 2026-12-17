import { afterEach, beforeEach, expect, it } from "vitest";
import { png, scene } from "../../../kit/test/picture-fixtures.js";
import { maxThumbnailsPerRun } from "../src/albums.js";
import { albumRow, ok, world, type World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(async () => {
  await w.close();
});

const thumbnailed = (): number =>
  w.marfa.rows.filter(
    (one) => typeof one.properties["thumbnail"] === "string",
  ).length;

it("makes a limited number of thumbnails a run, and reads no artwork twice", async () => {
  const artwork = png(scene(16, 16));
  for (let at = 0; at < maxThumbnailsPerRun + 10; at += 1)
    w.bridge.album(`Album ${String(at)}`, { artwork });
  await ok(w);
  expect(thumbnailed()).toBe(maxThumbnailsPerRun);
  await ok(w);
  expect(thumbnailed()).toBe(maxThumbnailsPerRun + 10);
  expect(w.bridge.artworkReads).toBe(maxThumbnailsPerRun + 10);
  await ok(w);
  expect(w.bridge.artworkReads).toBe(maxThumbnailsPerRun + 10);
});

it("makes the thumbnail again when the album's artwork comes from another song", async () => {
  const album = w.bridge.album("Changing", { artwork: png(scene(16, 16)) });
  await ok(w);
  const first = albumRow(w, album.id).properties["thumbnail"];
  album.artwork = png(scene(24, 24));
  await ok(w);
  expect(albumRow(w, album.id).properties["thumbnail"]).toBe(first);
  album.artworkSong = "00000000000000AA";
  await ok(w);
  expect(albumRow(w, album.id).properties).toMatchObject({
    artwork_key: "00000000000000AA",
  });
  expect(albumRow(w, album.id).properties["thumbnail"]).not.toBe(first);
  expect(w.bridge.artworkReads).toBe(2);
});

it("tries no artwork the bridge doesn't have again until it changes", async () => {
  const album = w.bridge.album("Missing", { artwork: png(scene(16, 16)) });
  w.bridge.missingArtwork.add(album.id);
  await ok(w);
  await ok(w);
  expect(w.bridge.artworkReads).toBe(0);
  expect(w.bridge.artworkMisses).toBe(1);
  expect(albumRow(w, album.id).properties["thumbnail"]).toBeUndefined();
  w.bridge.missingArtwork.clear();
  album.artworkSong = "00000000000000BB";
  await ok(w);
  expect(albumRow(w, album.id).properties["thumbnail"]).toMatch(
    /^data:image\//,
  );
});
