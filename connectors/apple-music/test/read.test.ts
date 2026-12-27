import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { portVariable } from "@withmarfa/apple-bridge/port";
import { start } from "../../../kit/dist/main.js";
import { png, scene } from "../../../kit/test/picture-fixtures.js";
import {
  BridgeRelay,
  stubKey,
} from "../../../scripts/proof/apple-bridge-stub.js";
import { connectorWith } from "../src/definition.js";
import {
  albumRow,
  albumType,
  folderRow,
  members,
  ok,
  parentOf,
  playlistRow,
  problems,
  songRow,
  world,
  writes,
  type World,
} from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

describe("reading the library", () => {
  it("reads songs, albums, playlists and folders, with album and playlist order", async () => {
    const album = w.bridge.album("Blue Hours", {
      discCount: 2,
      artwork: png(scene(64, 64)),
    });
    const one = w.bridge.song("Opening", album, {
      trackNumber: 1,
      discNumber: 1,
    });
    const two = w.bridge.song("Second", album, {
      trackNumber: 2,
      discNumber: 1,
    });
    const three = w.bridge.song("Side B", album, {
      trackNumber: 1,
      discNumber: 2,
    });
    const loved = w.bridge.song("Loved", null, {
      favorite: true,
      rating: 80,
      trackNumber: null,
      discNumber: null,
    });
    const elsewhere = w.bridge.song("Only in a playlist", null, {
      inLibrary: false,
    });
    const folder = w.bridge.folder("Moods");
    const inner = w.bridge.folder("Evenings", folder);
    const mix = w.bridge.playlist("Mix", [three, loved, one, loved, two], {
      folder: inner.id,
      description: "For the drive",
    });
    const smart = w.bridge.playlist("Recently Added", [elsewhere], {
      kind: "smart",
      published: null,
    });
    await ok(w);

    const albumItem = albumRow(w, album.id);
    expect(albumItem.properties).toMatchObject({
      title: "Blue Hours",
      disc_count: 2,
      artwork_key: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });
    expect(albumItem.properties["thumbnail"]).toMatch(/^data:image\//);
    expect(members(w, albumItem)).toEqual([
      { song: one.id, position: 1001 },
      { song: two.id, position: 1002 },
      { song: three.id, position: 2001 },
    ]);

    const mixItem = playlistRow(w, mix.id);
    expect(mixItem.properties).toMatchObject({
      title: "Mix",
      description: "For the drive",
      playlist_kind: "playlist",
      published: false,
      song_count: 5,
    });
    // A song Music holds twice is in Marfa once, at its first place.
    expect(members(w, mixItem)).toEqual([
      { song: three.id, position: 1 },
      { song: loved.id, position: 2 },
      { song: one.id, position: 3 },
      { song: two.id, position: 5 },
    ]);
    expect(parentOf(w, mixItem)).toBe(folderRow(w, inner.id).id);
    expect(parentOf(w, folderRow(w, inner.id))).toBe(
      folderRow(w, folder.id).id,
    );
    expect(parentOf(w, folderRow(w, folder.id))).toBeUndefined();

    expect(songRow(w, loved.id).properties).toMatchObject({
      title: "Loved",
      rating: 4,
      in_library: true,
      disliked: false,
    });
    expect(w.marfa.tags.get(songRow(w, loved.id).id)).toContain("favorite");
    expect(songRow(w, elsewhere.id).properties["in_library"]).toBe(false);
    expect(members(w, playlistRow(w, smart.id))).toEqual([
      { song: elsewhere.id, position: 1 },
    ]);
    expect(w.marfa.rows.every((one) => one.tier === "feed")).toBe(true);
    expect(writes(w)).toEqual([]);
    expect(problems(w)).toEqual({});
  });

  it("counts every song Music holds in a playlist, those the library doesn't serve included", async () => {
    const [a, b] = [w.bridge.song("A", null), w.bridge.song("B", null)];
    const list = w.bridge.playlist("Shared with me", [a, b]);
    list.entries.push("00000000000000AB");
    await ok(w);
    const row = playlistRow(w, list.id);
    expect(row.properties["song_count"]).toBe(3);
    expect(members(w, row)).toHaveLength(2);
  });

  it("sends no album again after a run a change in Marfa started", async () => {
    const album = w.bridge.album("Kept", { artwork: png(scene(16, 16)) });
    const song = w.bridge.song("Rated", album);
    const albumEntries = (): number =>
      w.marfa
        .requestsTo("POST", "/items/bulk")
        .flatMap((one) => (one.body as { items: { type: string }[] }).items)
        .filter((one) => one.type === albumType).length;
    const exit = w.running();
    await w.harness.clock.sleeping(10_000);
    const sent = albumEntries();
    expect(sent).toBe(1);
    w.marfa.edit(songRow(w, song.id).id, { rating: 2 });
    await w.harness.clock.wake(10_000);
    await w.harness.clock.sleeping(10_000);
    w.harness.stop();
    expect(await exit).toBe(0);
    expect(w.marfa.runs).toHaveLength(2);
    await ok(w);
    expect(albumEntries()).toBe(sent);
    expect(w.bridge.artworkReads).toBe(1);
  });

  it("reads a library over many pages, with a kind running across pages", async () => {
    w.bridge.pageSize = 3;
    const album = w.bridge.album("Long Player");
    const songs = Array.from({ length: 7 }, (_, at) =>
      w.bridge.song(`Track ${String(at + 1)}`, album, { trackNumber: at + 1 }),
    );
    w.bridge.folder("A folder");
    const list = w.bridge.playlist("Everything", [...songs].reverse());
    await ok(w);
    expect(members(w, playlistRow(w, list.id)).map((one) => one.song)).toEqual(
      [...songs].reverse().map((one) => one.id),
    );
    expect(members(w, albumRow(w, album.id))).toHaveLength(7);
  });

  it("archives what Music no longer holds", async () => {
    const song = w.bridge.song("Leaving", null);
    const list = w.bridge.playlist("Short lived", [song]);
    w.bridge.playlist("Staying", []);
    for (let at = 0; at < 4; at += 1)
      w.bridge.song(`Staying ${String(at)}`, null);
    await ok(w);
    w.bridge.songs.delete(song.id);
    w.bridge.playlists.delete(list.id);
    await ok(w);
    expect(songRow(w, song.id).state).toBe("archived");
    expect(playlistRow(w, list.id).state).toBe("archived");
    expect(writes(w)).toEqual([]);
  });

  it("takes songs Music has again out of a held batch in a run that hands over none of them", async () => {
    const songs = Array.from({ length: 30 }, (_, at) =>
      w.bridge.song(`Song ${String(at)}`, null),
    );
    await ok(w);
    for (const one of songs.slice(0, 25)) w.bridge.songs.delete(one.id);
    await ok(w);
    expect(w.harness.kept()["gathered"]).toBeDefined();
    for (const one of songs) w.bridge.songs.set(one.id, one);
    const built = connectorWith(w.memory)();
    const code = await start(
      () => ({
        ...built,
        run: (context) => built.run({ ...context, hints: new Map() }),
      }),
      w.harness.runtime(["--once"], {
        apple_bridge_key: stubKey,
      }),
    );
    expect(code).toBe(0);
    expect(w.harness.kept()["gathered"]).toBeUndefined();
  });

  it("lets go of a song Marfa refused once Music no longer holds it", async () => {
    w.bridge.song("Staying", null);
    const song = w.bridge.song("Refused", null);
    w.marfa.beforeAnswer = ({ path, body }) => {
      const { items = [] } = (body ?? {}) as {
        items?: { source_id: string; properties: { title?: string } }[];
      };
      if (path !== "/items/bulk") return;
      for (const { source_id: id, properties } of items)
        if (properties.title === "Refused")
          w.marfa.entryRefusals.set(id, {
            status: 400,
            code: "invalid_properties",
            message: "title is too long",
          });
    };
    await ok(w);
    expect(Object.keys(problems(w))).toHaveLength(1);
    w.bridge.songs.delete(song.id);
    await ok(w);
    expect(problems(w)).toEqual({});
    expect(w.marfa.connectorState).not.toHaveProperty("waitingRows");
  });

  it("reads Music as unavailable, never as an empty library", async () => {
    const song = w.bridge.song("Kept", null);
    await ok(w);
    w.bridge.unavailable = "music_signed_out";
    expect(await w.once()).not.toBe(0);
    expect(songRow(w, song.id).state).toBe("active");
  });

  it("archives nothing from a library that shrank, and says how to accept it", async () => {
    const song = w.bridge.song("Still mine", null);
    await ok(w);
    w.bridge.unavailable = "music_library_shrank";
    expect(await w.once()).not.toBe(0);
    expect(songRow(w, song.id).state).toBe("active");
    expect(w.marfa.runs.at(-1)?.error).toContain("apple-bridge accept music");
  });

  it("holds a run when Music answers for another Apple Account", async () => {
    const song = w.bridge.song("Mine", null);
    await ok(w);
    w.bridge.account = "account-hash-2";
    w.bridge.songs.delete(song.id);
    w.bridge.song("Theirs", null);
    expect(await w.once()).not.toBe(0);
    expect(songRow(w, song.id).state).toBe("active");
    expect(
      w.marfa.rows.some((one) => one.properties["title"] === "Theirs"),
    ).toBe(false);
  });
});

it("reads only from the bridge's own port, whatever port a stored setting names", async () => {
  w.bridge.song("Opening", null);
  const relay = await new BridgeRelay(w.bridge.port).start();
  try {
    await ok(w, { apple_bridge_port: relay.port });
    expect(relay.answers).toEqual([]);
    // The relay would have been taken for the bridge.
    process.env[portVariable] = String(relay.port);
    await ok(w);
    expect(relay.answers).not.toEqual([]);
  } finally {
    await relay.close();
  }
});
