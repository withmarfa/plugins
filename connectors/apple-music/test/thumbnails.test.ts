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
  w.marfa.rows.filter((one) => typeof one.properties["thumbnail"] === "string")
    .length;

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

const sha256 = /^[0-9a-f]{64}$/;

it("makes the thumbnail again when the album's artwork changes", async () => {
  const album = w.bridge.album("Changing", { artwork: png(scene(16, 16)) });
  await ok(w);
  const first = albumRow(w, album.id).properties;
  expect(first["artwork_key"]).toMatch(sha256);
  album.artwork = png(scene(24, 24));
  await ok(w);
  const second = albumRow(w, album.id).properties;
  expect(second["artwork_key"]).toMatch(sha256);
  expect(second["artwork_key"]).not.toBe(first["artwork_key"]);
  expect(second["thumbnail"]).not.toBe(first["thumbnail"]);
  expect(w.bridge.artworkReads).toBe(2);
});

it("reads no artwork whose thumbnail Marfa holds, after the connector restarts", async () => {
  const album = w.bridge.album("Held", { artwork: png(scene(16, 16)) });
  await ok(w);
  const made = albumRow(w, album.id).properties["thumbnail"];
  expect(made).toMatch(/^data:image\//);
  w.memory.albums = undefined;
  w.memory.albumsToken = undefined;
  await ok(w);
  expect(albumRow(w, album.id).properties["thumbnail"]).toBe(made);
  expect(w.bridge.artworkReads).toBe(1);
});

it("tries artwork the bridge can't load now again later, or at once when it changes", async () => {
  const album = w.bridge.album("Missing", { artwork: png(scene(16, 16)) });
  w.bridge.missingArtwork.add(album.id);
  await ok(w);
  await ok(w);
  expect(w.bridge.artworkReads).toBe(0);
  expect(w.bridge.artworkMisses).toBe(1);
  expect(albumRow(w, album.id).properties["thumbnail"]).toBeUndefined();
  w.bridge.missingArtwork.clear();
  album.artwork = png(scene(20, 20));
  await ok(w);
  expect(albumRow(w, album.id).properties["thumbnail"]).toMatch(
    /^data:image\//,
  );
});
