import { afterEach, beforeEach, expect, it } from "vitest";
import { png, scene } from "../../../kit/test/picture-fixtures.js";
import type { StubAlbum } from "../../../scripts/proof/apple-music-stub.js";
import { maxThumbnailsPerRun } from "../src/albums.js";
import { albumRow, ok, world, type World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(async () => {
  await w.close();
});

/** An album the library serves, since it holds a song. */
function album(title: string, artwork: Uint8Array): StubAlbum {
  const made = w.bridge.album(title, { artwork });
  w.bridge.song(`A song on ${title}`, made);
  return made;
}

const thumbnailed = (): number =>
  w.marfa.rows.filter((one) => typeof one.properties["thumbnail"] === "string")
    .length;

it("makes a limited number of thumbnails a run, and reads no artwork twice", async () => {
  const artwork = png(scene(16, 16));
  for (let at = 0; at < maxThumbnailsPerRun + 10; at += 1)
    album(`Album ${String(at)}`, artwork);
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
  const held = album("Changing", png(scene(16, 16)));
  await ok(w);
  const first = albumRow(w, held.id).properties;
  expect(first["artwork_key"]).toMatch(sha256);
  held.artwork = png(scene(24, 24));
  await ok(w);
  const second = albumRow(w, held.id).properties;
  expect(second["artwork_key"]).toMatch(sha256);
  expect(second["artwork_key"]).not.toBe(first["artwork_key"]);
  expect(second["thumbnail"]).not.toBe(first["thumbnail"]);
  expect(w.bridge.artworkReads).toBe(2);
});

it("reads no artwork whose thumbnail Marfa holds, after the connector restarts", async () => {
  const held = album("Held", png(scene(16, 16)));
  await ok(w);
  const made = albumRow(w, held.id).properties["thumbnail"];
  expect(made).toMatch(/^data:image\//);
  w.memory.albums = undefined;
  w.memory.albumsToken = undefined;
  await ok(w);
  expect(albumRow(w, held.id).properties["thumbnail"]).toBe(made);
  expect(w.bridge.artworkReads).toBe(1);
});

it("tries artwork the bridge can't load now again later, or at once when it changes", async () => {
  const held = album("Missing", png(scene(16, 16)));
  w.bridge.missingArtwork.add(held.id);
  await ok(w);
  await ok(w);
  expect(w.bridge.artworkReads).toBe(0);
  expect(w.bridge.artworkMisses).toBe(1);
  expect(albumRow(w, held.id).properties["thumbnail"]).toBeUndefined();
  w.bridge.missingArtwork.clear();
  held.artwork = png(scene(20, 20));
  await ok(w);
  expect(albumRow(w, held.id).properties["thumbnail"]).toMatch(/^data:image\//);
});
