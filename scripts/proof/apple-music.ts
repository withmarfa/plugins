import assert from "node:assert/strict";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { stubKey } from "./apple-bridge-stub.js";
import { MusicStub, type StubPlaylist } from "./apple-music-stub.js";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  edit,
  hostMintedKey,
  item,
  registration,
  restore,
  rowsOf,
  setTags,
  tagsOf,
  trash,
  type Item,
} from "./connector.js";
import { png } from "./raindrop-stub.js";

const plugin = "apple-music";
const songType = "apple.music.song";
const albumType = "apple.music.album";
const playlistType = "apple.music.playlist";
const folderType = "apple.music.folder";
const inCollection = "in-collection";
const parentOf = "parent-of";

export async function proveAppleMusic(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const bridge = await new MusicStub().start();
  try {
    const key = await hostMintedKey(url, plugin);
    const own = createClient({ baseUrl: url, credential: key.key });
    const connector = new ConnectorUnderProof(plugin, url, key.key, {
      apple_bridge_key: stubKey,
      MARFA_APPLE_BRIDGE_PORT: bridge.port,
    });
    const problems = async (): Promise<Record<string, string>> =>
      (await registration(own, key.id)).problems;
    const run = async (): Promise<void> => {
      const { code, output } = await connector.once();
      assert.equal(code, 0, output);
    };

    const rows = async (type: string): Promise<Item[]> => [
      ...(await rowsOf(marfa, type)).values(),
    ];
    const rowOf = async (
      type: string,
      link: string,
      id: string,
    ): Promise<Item> => {
      const [only, ...more] = (await rows(type)).filter(
        (row) => row.properties[link] === id,
      );
      assert.ok(only !== undefined && more.length === 0, `the rows of ${id}`);
      return only;
    };
    const byId = async (type: string, id: string): Promise<Item> => {
      const row = (await rows(type)).find((one) => one.id === id);
      assert.ok(row, `the row ${id}`);
      return row;
    };
    const songRow = (id: string) => rowOf(songType, "song_id", id);
    const playlistRow = (id: string) => rowOf(playlistType, "playlist_id", id);
    const folderRow = (id: string) => rowOf(folderType, "folder_id", id);
    const titled = async (title: string): Promise<Item[]> =>
      (await rows(playlistType)).filter(
        (row) => row.properties["title"] === title,
      );

    const edgesTo = async (id: string, type: string) => {
      const { data, error } = await marfa.GET("/items/{id}/backrefs", {
        params: { path: { id }, query: { edge_type: type } },
      });
      assert.ok(data, JSON.stringify(error));
      return data.data;
    };
    const members = async (id: string): Promise<string[]> => {
      const names = new Map(
        (await rows(songType)).map((row) => [
          row.id,
          `${row.state === "active" ? "" : `${row.state} `}${String(row.properties["title"])}`,
        ]),
      );
      return (await edgesTo(id, inCollection))
        .sort(
          (a, b) =>
            Number(a.properties["position"]) - Number(b.properties["position"]),
        )
        .map(
          (edge) =>
            `${String(edge.properties["position"])} ${names.get(edge.from_id) ?? edge.from_id}`,
        );
    };
    const connect = async (
      from: Item,
      to: Item,
      type: string,
      position?: number,
    ): Promise<void> => {
      const { error, response } = await marfa.POST("/edges", {
        body: {
          from_id: from.id,
          to_id: to.id,
          edge_type: type,
          ...(position !== undefined && { properties: { position } }),
        },
      });
      assert.ok(response.ok, JSON.stringify(error));
    };
    const edgeOf = async (song: Item, playlist: Item) => {
      const edge = (await edgesTo(playlist.id, inCollection)).find(
        (one) => one.from_id === song.id,
      );
      assert.ok(edge, "the song is in the playlist");
      return edge;
    };

    const picture = async (): Promise<string[]> => {
      const all = [
        ...(await rows(folderType)),
        ...(await rows(playlistType)),
        ...(await rows(albumType)),
        ...(await rows(songType)),
      ];
      const shown = [];
      for (const { id, version, state } of all) {
        shown.push(`${id} ${String(version)} ${state}`);
        for (const type of [inCollection, parentOf])
          for (const edge of await edgesTo(id, type))
            shown.push(`${edge.id} ${String(edge.version)}`);
      }
      return shown.sort();
    };
    const settled = async (): Promise<void> => {
      await run();
      await run();
      const before = [await picture(), bridge.writes.length];
      await run();
      assert.deepEqual([await picture(), bridge.writes.length], before);
    };
    const sentSince = (from: number): string[] =>
      bridge.writes
        .slice(from)
        .map((one) => one.target.replace(/[0-9A-F]{16}/, "<id>"));
    const inMusic = (name: string): StubPlaylist[] =>
      [...bridge.playlists.values()].filter((one) => one.name === name);
    const onlyInMusic = (name: string): StubPlaylist => {
      const [only, ...more] = inMusic(name);
      assert.ok(
        only !== undefined && more.length === 0,
        `Music holds ${String(inMusic(name).length)} playlists named ${name}`,
      );
      return only;
    };

    const trips = bridge.folder("Trips");
    const album = bridge.album("Blue Hours", {
      discCount: 2,
      artwork: png(32, 32),
    });
    const opening = bridge.song("Opening", album, {
      trackNumber: 1,
      favorite: true,
      rating: 80,
      released: "2019-05-17T00:00:00.000Z",
      lastPlayed: "2026-11-20T18:30:00.000Z",
      playCount: 12,
    });
    const second = bridge.song("Second", album, { trackNumber: 2 });
    const sideB = bridge.song("Side B", album, {
      trackNumber: 1,
      discNumber: 2,
    });
    const single = bridge.song("Single", null, {
      trackNumber: null,
      discNumber: null,
      duration: 187,
    });
    const borrowed = bridge.song("Borrowed", null, { inLibrary: false });
    const drive = bridge.playlist("Drive", [sideB, opening, borrowed], {
      description: "For the road",
      folder: trips.id,
    });
    const mix = bridge.playlist("Mix", [opening, second, sideB]);
    const smart = bridge.playlist("Top 25", [opening], { kind: "smart" });

    await check(
      "apple-music: the first run reads the library's songs, album with its thumbnail, playlists in Music's order and folder, and a second changes nothing",
      async () => {
        await run();
        const song = await songRow(opening.id);
        const {
          title,
          author,
          duration,
          rating,
          published_at,
          play_count,
          in_library,
        } = song.properties;
        assert.deepEqual(
          [title, author, duration, rating, play_count, in_library],
          ["Opening", "An Artist", 201.5, 4, 12, true],
        );
        assert.equal(Date.parse(String(published_at)), Date.UTC(2019, 4, 17));
        assert.deepEqual(await tagsOf(marfa, song.id), ["favorite"]);
        const albumRow = await rowOf(albumType, "album_id", album.id);
        assert.match(String(albumRow.properties["thumbnail"]), /^data:image\//);
        assert.deepEqual(await members(albumRow.id), [
          "1001 Opening",
          "1002 Second",
          "2001 Side B",
        ]);
        const row = await playlistRow(drive.id);
        assert.deepEqual(
          [row.properties["description"], row.properties["song_count"]],
          ["For the road", 3],
        );
        assert.deepEqual(await members(row.id), [
          "1 Side B",
          "2 Opening",
          "3 Borrowed",
        ]);
        assert.deepEqual(
          (await edgesTo(row.id, parentOf)).map((edge) => edge.from_id),
          [(await folderRow(trips.id)).id],
        );
        assert.match(
          (await playlistRow(smart.id)).read_only_reason ?? "",
          /Smart Playlist/,
        );
        assert.match(
          (await songRow(borrowed.id)).read_only_reason ?? "",
          /not in your library/,
        );
        await settled();
        assert.deepEqual(bridge.writes, []);
        assert.deepEqual(await problems(), {});
        return "5 songs, 3 playlists and a folder, and nothing written on the runs after";
      },
    );

    await check(
      "apple-music: a playlist renamed, described and reordered in Marfa, with a song added and one removed, and a song's rating, love and dislike, each reach Music once",
      async () => {
        const from = bridge.writes.length;
        const row = await playlistRow(mix.id);
        await edit(marfa, row, { title: "Night mix", description: "Quiet" });
        const { data, error } = await marfa.DELETE("/edges/{id}", {
          params: {
            path: { id: (await edgeOf(await songRow(second.id), row)).id },
          },
        });
        assert.equal(error, undefined, JSON.stringify(data));
        const last = await edgeOf(await songRow(sideB.id), row);
        const placed = await marfa.PATCH("/edges/{id}", {
          params: { path: { id: last.id } },
          body: { version: last.version, properties: { position: 0.5 } },
        });
        assert.ok(placed.data, JSON.stringify(placed.error));
        await connect(await songRow(single.id), row, inCollection, 0.75);
        await edit(marfa, await songRow(second.id), { disliked: true });
        const rated = await songRow(single.id);
        await edit(marfa, rated, { rating: 3 });
        await setTags(marfa, rated.id, ["favorite"]);
        await settled();
        const held = onlyInMusic("Night mix");
        assert.deepEqual(
          [held.id, held.description, bridge.titles(held)],
          [mix.id, "Quiet", ["Side B", "Single", "Opening"]],
        );
        const songs = [
          bridge.songs.get(single.id),
          bridge.songs.get(second.id),
        ];
        assert.deepEqual(
          songs.map((one) => [one?.rating, one?.favorite, one?.disliked]),
          [
            [60, true, false],
            [null, false, true],
          ],
        );
        assert.deepEqual(await members(row.id), [
          "1 Side B",
          "2 Single",
          "3 Opening",
        ]);
        assert.deepEqual(await problems(), {});
        const sent = sentSince(from);
        assert.deepEqual(sent.sort(), [
          ...Array<string>(3).fill("/v1/music/playlists/<id>/change"),
          ...Array<string>(3).fill("/v1/music/songs/<id>/change"),
        ]);
        return "3 changes to the playlist and 3 to songs";
      },
    );

    await check(
      "apple-music: a playlist made in Marfa is made once in Music, in its folder, with its songs in Marfa's order, on the same row, though Music's library lists it only later",
      async () => {
        const from = bridge.writes.length;
        const made = await create(marfa, playlistType, {
          title: "Packing",
          description: "Upbeat",
        });
        await connect(await folderRow(trips.id), made, parentOf);
        await connect(await songRow(sideB.id), made, inCollection, 2);
        await connect(await songRow(single.id), made, inCollection, 1);
        bridge.listsNew = false;
        await run();
        await run();
        assert.equal((await byId(playlistType, made.id)).state, "active");
        assert.deepEqual(await members(made.id), ["1 Single", "2 Side B"]);
        assert.deepEqual(sentSince(from), ["/v1/music/playlists"]);
        bridge.listsNew = true;
        bridge.unlisted.clear();
        await settled();
        const held = onlyInMusic("Packing");
        assert.deepEqual(
          [held.description, held.folder, bridge.titles(held)],
          ["Upbeat", trips.id, ["Single", "Side B"]],
        );
        assert.equal((await playlistRow(held.id)).id, made.id);
        assert.equal((await titled("Packing")).length, 1);
        assert.deepEqual(await members(made.id), ["1 Single", "2 Side B"]);
        assert.deepEqual(sentSince(from), [
          "/v1/music/playlists",
          "/v1/music/playlists/<id>/change",
        ]);
        assert.deepEqual(await problems(), {});
        return "one create and one change";
      },
    );

    await check(
      "apple-music: a playlist put in Marfa's bin is deleted in Music, and a restore makes it again from the bridge's copy on the same row, naming how many songs could not come back",
      async () => {
        const from = bridge.writes.length;
        const { id } = await playlistRow(drive.id);
        await trash(marfa, id);
        await settled();
        assert.deepEqual(inMusic("Drive"), []);
        assert.equal((await byId(playlistType, id)).state, "trashed");
        assert.equal((await songRow(borrowed.id)).state, "archived");
        await restore(marfa, id);
        await run();
        const said = (await problems())[`apple-music-not-added:${id}`] ?? "";
        assert.match(
          said,
          /without 1 of its songs, which isn't in your library or which Music didn't add/,
        );
        await settled();
        const held = onlyInMusic("Drive");
        assert.notEqual(held.id, drive.id);
        assert.deepEqual(
          [held.description, held.folder, bridge.titles(held)],
          ["For the road", trips.id, ["Side B", "Opening"]],
        );
        const row = await playlistRow(held.id);
        assert.deepEqual([row.id, row.state], [id, "active"]);
        assert.equal((await titled("Drive")).length, 1);
        assert.deepEqual(await members(id), [
          "1 Side B",
          "2 Opening",
          "3 archived Borrowed",
        ]);
        assert.deepEqual(sentSince(from), [
          "/v1/music/playlists/<id>/delete",
          "/v1/music/playlists/<id>/restore",
        ]);
        return said;
      },
    );

    await check(
      "apple-music: a create whose answer was lost makes one playlist and one row",
      async () => {
        const from = bridge.writes.length;
        const made = await create(marfa, playlistType, { title: "Lost" });
        await connect(await songRow(opening.id), made, inCollection, 1);
        bridge.lostAnswers.push(/^\/v1\/music\/playlists$/);
        await run();
        assert.equal(onlyInMusic("Lost").entries.length, 0);
        assert.equal(
          (await byId(playlistType, made.id)).properties["playlist_id"],
          undefined,
        );
        assert.equal((await titled("Lost")).length, 1);
        await settled();
        const held = onlyInMusic("Lost");
        assert.deepEqual(bridge.titles(held), ["Opening"]);
        assert.equal((await playlistRow(held.id)).id, made.id);
        assert.equal((await titled("Lost")).length, 1);
        assert.deepEqual(sentSince(from), [
          "/v1/music/playlists",
          "/v1/music/playlists",
          "/v1/music/playlists/<id>/change",
        ]);
        const [first, again] = bridge.writes.slice(from);
        assert.equal(again?.body["request"], first?.body["request"]);
        assert.deepEqual(await problems(), {});
        return "asked twice with one request, made once";
      },
    );

    await check(
      "apple-music: what the bridge can't do is not sent: a song made in Marfa, a song or a Smart Playlist put in the bin, and an edit to a song's title or a Smart Playlist's, and the owner is told why",
      async () => {
        const from = bridge.writes.length;
        const count = bridge.songs.size;
        const made = await create(marfa, songType, { title: "Made in Marfa" });
        const kept = await songRow(second.id);
        await trash(marfa, kept.id);
        const smartRow = await playlistRow(smart.id);
        await edit(marfa, smartRow, { title: "Mine now" });
        await edit(marfa, await songRow(single.id), { title: "Renamed" });
        await run();
        const said = await problems();
        assert.match(
          said[`declined:${made.id}`] ?? "",
          /can't add "Made in Marfa" to Music/,
        );
        assert.match(
          said[`declined:${kept.id}`] ?? "",
          /never deletes "Second" from the Music library/,
        );
        assert.match(said[`declined:${smartRow.id}`] ?? "", /Smart Playlist/);
        const title = async (id: string) =>
          (await item(marfa, id)).properties["title"];
        assert.deepEqual(
          [
            await title(smartRow.id),
            await title((await songRow(single.id)).id),
          ],
          ["Top 25", "Single"],
        );
        await settled();
        assert.equal((await byId(songType, kept.id)).state, "trashed");
        assert.equal((await byId(songType, made.id)).state, "active");

        await restore(marfa, kept.id);
        await trash(marfa, smartRow.id);
        await run();
        assert.match(
          (await problems())[`declined:${smartRow.id}`] ?? "",
          /Smart Playlist/,
        );
        await settled();
        assert.equal((await songRow(second.id)).state, "active");
        assert.equal((await byId(playlistType, smartRow.id)).state, "trashed");
        assert.deepEqual(
          [bridge.playlists.has(smart.id), bridge.songs.size],
          [true, count],
        );
        assert.deepEqual(sentSince(from), []);
        return `nothing sent, and ${String(Object.keys(said).length)} conditions`;
      },
    );

    await check(
      "apple-music: a run while Music is signed out fails, says so and archives nothing",
      async () => {
        const before = await picture();
        bridge.unavailable = "music_signed_out";
        const { code } = await connector.once();
        bridge.unavailable = undefined;
        assert.equal(code, 1);
        const { last_run } = await registration(own, key.id);
        assert.match(
          last_run?.error ?? "",
          /^Music isn't signed in to an Apple Account/,
        );
        assert.deepEqual(await picture(), before);
        return last_run?.error ?? "";
      },
    );
  } finally {
    await bridge.close();
  }
}
