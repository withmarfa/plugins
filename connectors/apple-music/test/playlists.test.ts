import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import type { StubSong } from "./bridge.js";
import {
  albumRow,
  edgeBetween,
  folderRow,
  members,
  ok,
  parentOf,
  playlistRow,
  playlistType,
  problem,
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

const songs = (...titles: string[]): StubSong[] =>
  titles.map((title) => w.bridge.song(title, null));

function made(title: string): Row {
  return w.marfa.insert(undefined, { title }, playlistType, "person");
}

function join(song: StubSong, playlist: Row, position: number): void {
  w.marfa.drawEdge(songRow(w, song.id).id, playlist.id, "in-collection", {
    position,
  });
}

function move(song: StubSong, playlist: Row, position: number): void {
  w.marfa.updateEdge(edgeBetween(w, songRow(w, song.id), playlist), {
    properties: { position },
  });
}

function leave(song: StubSong, playlist: Row): void {
  w.marfa.removeEdge(edgeBetween(w, songRow(w, song.id), playlist));
}

describe("a playlist made or changed in Marfa", () => {
  it("makes it in Music, in its folder, and links the row", async () => {
    const folder = w.bridge.folder("Trips");
    const [a, b] = songs("Alpha", "Bravo");
    await ok(w);
    const row = made("Road trip");
    w.marfa.drawEdge(folderRow(w, folder.id).id, row.id, "parent-of");
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["playlist_id"]);
    expect(w.bridge.playlists.get(link)).toMatchObject({
      name: "Road trip",
      folder: folder.id,
      entries: [],
    });
    if (a === undefined || b === undefined) throw new Error("no songs");
    join(b, row, 1);
    join(a, row, 2);
    await ok(w);
    expect(w.bridge.titles(link)).toEqual(["Bravo", "Alpha"]);
    await ok(w);
    expect(
      w.marfa.rows.filter((one) => one.type === playlistType),
    ).toHaveLength(1);
    expect(writes(w, /^\/v1\/music\/playlists$/)).toHaveLength(1);
    expect(problems(w)).toEqual({});
  });

  it("renames it, describes it and moves it between folders", async () => {
    const from = w.bridge.folder("Old");
    const to = w.bridge.folder("New");
    const list = w.bridge.playlist("Before", [], { folder: from.id });
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.edit(row.id, { title: "After", description: "Now with words" });
    const edge = w.marfa.edges.find(
      (one) => one.to_id === row.id && one.edge_type === "parent-of",
    );
    if (edge === undefined) throw new Error("no folder edge");
    w.marfa.updateEdge(edge.id, { from_id: folderRow(w, to.id).id });
    await ok(w);
    expect(w.bridge.playlists.get(list.id)).toMatchObject({
      name: "After",
      description: "Now with words",
      folder: to.id,
    });
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("declines moving it out of a folder and still takes a rename", async () => {
    const folder = w.bridge.folder("Box");
    const list = w.bridge.playlist("Before", [], { folder: folder.id });
    await ok(w);
    const row = playlistRow(w, list.id);
    const edge = w.marfa.edges.find(
      (one) => one.to_id === row.id && one.edge_type === "parent-of",
    );
    if (edge === undefined) throw new Error("no folder edge");
    w.marfa.removeEdge(edge.id);
    w.marfa.edit(row.id, { title: "After" });
    await ok(w);
    expect(w.bridge.playlists.get(list.id)).toMatchObject({
      name: "After",
      folder: folder.id,
    });
    expect(writes(w, /\/change$/)).toHaveLength(1);
    expect(problem(w, "apple-music-declined:")).toContain("out of a folder");
    await ok(w);
    expect(parentOf(w, playlistRow(w, list.id))).toBe(
      folderRow(w, folder.id).id,
    );
    const sent = writes(w).length;
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
    const again = w.marfa.edges.find(
      (one) => one.to_id === row.id && one.edge_type === "parent-of",
    );
    if (again === undefined) throw new Error("no folder edge");
    w.marfa.removeEdge(again.id);
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
    expect(problem(w, "declined:")).toContain("out of a folder");
  });

  it("adds, removes and reorders songs in one run", async () => {
    const [a, b, c, d] = songs("A", "B", "C", "D");
    const [x] = songs("X");
    if (!a || !b || !c || !d || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Order", [a, b, c, d]);
    await ok(w);
    const row = playlistRow(w, list.id);
    leave(b, row);
    join(x, row, 3.5);
    move(d, row, 0.5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["D", "A", "C", "X"]);
    await ok(w);
    expect(members(w, row).map((one) => one.position)).toEqual([1, 2, 3, 4]);
    const sent = writes(w).length;
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
  });

  it("never removes a song Music holds that Marfa doesn't show", async () => {
    const [a, b, c, d] = songs("A", "B", "C", "D");
    if (!a || !b || !c || !d) throw new Error("no songs");
    const list = w.bridge.playlist("Kept", [a, b, c]);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.trash(songRow(w, b.id).id);
    join(d, row, 1.5);
    await ok(w);
    // B keeps its slot; D goes between A and C, as Marfa orders them.
    expect(w.bridge.titles(list)).toEqual(["A", "B", "D", "C"]);
    expect(writes(w, /\/change$/).some((one) => one.body["remove"])).toBe(
      false,
    );
  });

  it("keeps a song Music holds and Marfa doesn't in its slot as the others move", async () => {
    const [a, b, c, d] = songs("A", "B", "C", "D");
    if (!a || !b || !c || !d) throw new Error("no songs");
    const list = w.bridge.playlist("Slots", [a, b, c, d]);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.trash(songRow(w, b.id).id);
    move(d, row, 0.5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["D", "B", "A", "C"]);
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("takes an agent's renumbering of the whole playlist as Marfa's order, in one change", async () => {
    const all = songs("A", "B", "C", "D", "E");
    const list = w.bridge.playlist("Renumbered", all);
    await ok(w);
    const row = playlistRow(w, list.id);
    // B keeps its number, 2, but now follows E rather than A.
    const wanted = ["E", "B", "D", "A", "C"];
    for (const one of all) move(one, row, wanted.indexOf(one.title) + 1);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(wanted);
    expect(writes(w, /\/change$/)).toHaveLength(1);
    expect(problems(w)).toEqual({});
    await ok(w);
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("sends a batch of moves in one playlist as one change", async () => {
    const all = songs(
      ...Array.from({ length: 12 }, (_, at) => `Song ${String(at + 1)}`),
    );
    const list = w.bridge.playlist("Reversed", all);
    await ok(w);
    const row = playlistRow(w, list.id);
    all.forEach((one, at) => {
      move(one, row, all.length - at);
    });
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(
      [...all].reverse().map((one) => one.title),
    );
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("puts Marfa's order back when Music doesn't keep it", async () => {
    const [a, b, c] = songs("A", "B", "C");
    if (!a || !b || !c) throw new Error("no songs");
    const list = w.bridge.playlist("Undone", [a, b, c]);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.bridge.undone.push(/\/change$/);
    move(c, row, 0.5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "B", "C"]);
    expect(problem(w, "declined:")).toContain("didn't keep");
    await ok(w);
    expect(members(w, row).map((one) => one.song)).toEqual([a.id, b.id, c.id]);
    const sent = writes(w).length;
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
  });

  it("names a playlist that holds what isn't a song from Music, and carries the rest", async () => {
    const [a, b] = songs("A", "B");
    if (!a || !b) throw new Error("no songs");
    const album = w.bridge.album("An album");
    w.bridge.song("On the album", album);
    const list = w.bridge.playlist("Mixed bag", [a, b]);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.drawEdge(albumRow(w, album.id).id, row.id, "in-collection", {
      position: 1.5,
    });
    move(b, row, 0.5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["B", "A"]);
    expect(problem(w, "apple-music-not-carried:")).toContain('"Mixed bag"');
    expect(problem(w, "apple-music-not-carried:")).toContain('"An album"');
  });

  it("refuses to reorder a playlist that holds a song twice, but adds to it", async () => {
    const [a, b, c, x] = songs("A", "B", "C", "X");
    if (!a || !b || !c || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Twice", [a, b, a, c]);
    await ok(w);
    const row = playlistRow(w, list.id);
    move(c, row, 0.5);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(problem(w, "declined:")).toContain("more than once");
    expect(members(w, row).map((one) => one.position)).toEqual([1, 2, 4]);
    join(x, row, 1.5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "B", "A", "C", "X"]);
  });

  it("removes a song, and says what Music wouldn't add", async () => {
    const [a, b, gone] = songs("A", "B", "Gone");
    if (!a || !b || !gone) throw new Error("no songs");
    const list = w.bridge.playlist("Mixed", [a, b]);
    await ok(w);
    const row = playlistRow(w, list.id);
    leave(a, row);
    w.bridge.refuseToAdd.add(gone.id);
    join(gone, row, 3);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["B"]);
    expect(problem(w, "declined:")).toContain("didn't add it");
    expect(members(w, row).map((one) => one.song)).toEqual([b.id]);
  });
});

describe("a write whose answer is lost", () => {
  it("asks again with the same request, and links what the first one made", async () => {
    await ok(w);
    const row = made("Lost answer");
    w.bridge.lostAnswers.push(/^\/v1\/music\/playlists$/);
    await ok(w);
    expect(w.marfa.byId(row.id).properties["playlist_id"]).toBeUndefined();
    expect(
      [...w.bridge.playlists.values()].filter(
        (one) => one.name === "Lost answer",
      ),
    ).toHaveLength(1);
    expect(
      w.marfa.rows.filter((one) => one.type === playlistType),
    ).toHaveLength(1);
    await ok(w);
    const sent = writes(w, /^\/v1\/music\/playlists$/);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body["request"]).toBe(sent[0]?.body["request"]);
    const link = String(w.marfa.byId(row.id).properties["playlist_id"]);
    expect(w.bridge.playlists.get(link)?.name).toBe("Lost answer");
    expect(
      [...w.bridge.playlists.values()].filter(
        (one) => one.name === "Lost answer",
      ),
    ).toHaveLength(1);
    await ok(w);
    expect(
      w.marfa.rows.filter((one) => one.type === playlistType),
    ).toHaveLength(1);
  });
});

describe("a create Music didn't keep whole", () => {
  it("links what it made, says so, and doesn't ask again", async () => {
    await ok(w);
    const row = made("Half made");
    w.bridge.lostAnswers.push(/^\/v1\/music\/playlists$/);
    await ok(w);
    const [list] = [...w.bridge.playlists.values()];
    if (list === undefined) throw new Error("no playlist");
    list.name = "Renamed in Music";
    await ok(w);
    expect(w.marfa.byId(row.id).properties["playlist_id"]).toBe(list.id);
    expect(problem(w, "apple-music-not-kept:")).toContain('"Half made"');
    await ok(w);
    await ok(w);
    expect(writes(w, /^\/v1\/music\/playlists$/)).toHaveLength(2);
    expect(w.marfa.byId(row.id).properties["title"]).toBe("Half made");
    expect(
      w.marfa.rows.filter((one) => one.type === playlistType),
    ).toHaveLength(1);
  });
});

describe("read-only playlists", () => {
  it("declines a rename of a Smart Playlist and puts it back", async () => {
    const smart = w.bridge.playlist("Recently Played", [], {
      kind: "smart",
      readOnly: "smart",
    });
    await ok(w);
    const row = playlistRow(w, smart.id);
    w.marfa.edit(row.id, { title: "Mine now" });
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.marfa.byId(row.id).properties["title"]).toBe("Recently Played");
    expect(problem(w, "declined:")).toContain("Smart Playlist");
  });

  it("carries a song's rating but declines its place in a published playlist", async () => {
    const [a, b] = songs("A", "B");
    if (!a || !b) throw new Error("no songs");
    const shared = w.bridge.playlist("Shared", [a], {
      published: true,
      readOnly: "published",
    });
    await ok(w);
    const row = playlistRow(w, shared.id);
    join(b, row, 2);
    w.marfa.edit(songRow(w, b.id).id, { rating: 5 });
    await ok(w);
    expect(w.bridge.songs.get(b.id)?.rating).toBe(100);
    expect(w.bridge.titles(shared)).toEqual(["A"]);
    expect(members(w, row).map((one) => one.song)).toEqual([a.id]);
    expect(problem(w, "apple-music-declined:")).toContain("published");
  });

  it("sends nothing for a folder trashed in Marfa", async () => {
    const folder = w.bridge.folder("Box");
    const inside = w.bridge.playlist("Inside", [], { folder: folder.id });
    w.bridge.playlist("Outside", []);
    await ok(w);
    w.marfa.trash(folderRow(w, folder.id).id);
    expect(playlistRow(w, inside.id).state).toBe("trashed");
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.playlists.has(inside.id)).toBe(true);
  });
});

describe("deleting and restoring a playlist", () => {
  it("waits for the owner to confirm, then deletes it, and a restore brings it back", async () => {
    const [a, b] = songs("A", "B");
    if (!a || !b) throw new Error("no songs");
    const borrowed = w.bridge.song("Borrowed", null, { inLibrary: false });
    const list = w.bridge.playlist("Going", [b, a, borrowed]);
    w.bridge.playlist("Staying", []);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.trash(row.id);
    await ok(w);
    expect(writes(w)).toEqual([]);
    const waiting = problems(w)["deletes-waiting"] ?? "";
    expect(waiting).toContain(
      "\"Going\", which holds 3 songs (1 isn't in your library, so a restore can't bring it back), from",
    );
    const value = /apple_music_confirm_deletes=(\S+?)\.?(\s|$)/.exec(
      waiting,
    )?.[1];
    if (value === undefined) throw new Error(`no value: ${waiting}`);
    await ok(w, { apple_music_confirm_deletes: value });
    expect(w.bridge.playlists.has(list.id)).toBe(false);
    expect(writes(w, /\/delete$/)).toHaveLength(1);

    w.marfa.restore(row.id);
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["playlist_id"]);
    expect(link).not.toBe(list.id);
    expect(w.bridge.titles(link)).toEqual(["B", "A"]);
    expect(writes(w, /\/restore$/)).toHaveLength(1);
    await ok(w);
    expect(members(w, w.marfa.byId(row.id)).map((one) => one.song)).toEqual([
      b.id,
      a.id,
    ]);
    expect(
      w.marfa.rows.filter(
        (one) => one.type === playlistType && one.state === "active",
      ),
    ).toHaveLength(2);
  });

  it("makes a restored playlist again, empty, where the bridge kept no copy", async () => {
    const [a, b] = songs("A", "B");
    if (!a || !b) throw new Error("no songs");
    const list = w.bridge.playlist("Going", [b, a]);
    w.bridge.playlist("Staying", []);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.trash(row.id);
    await ok(w);
    const value = /apple_music_confirm_deletes=(\S+?)\.?(\s|$)/.exec(
      problems(w)["deletes-waiting"] ?? "",
    )?.[1];
    await ok(w, { apple_music_confirm_deletes: value });
    w.bridge.deleted.clear();
    w.marfa.restore(row.id);
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["playlist_id"]);
    expect(link).not.toBe(list.id);
    expect(w.bridge.playlists.get(link)).toMatchObject({
      name: "Going",
      entries: [],
    });
    expect(writes(w, /\/restore$/)).toHaveLength(1);
    expect(writes(w, /^\/v1\/music\/playlists$/)).toHaveLength(1);
    expect(problem(w, "apple-music-remade:")).toContain(
      "made it again in Music, empty",
    );
  });

  it("declines deleting a Smart Playlist", async () => {
    const smart = w.bridge.playlist("Top 25", [], {
      kind: "smart",
      readOnly: "smart",
    });
    w.bridge.playlist("Mine", []);
    await ok(w);
    w.marfa.trash(playlistRow(w, smart.id).id);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.playlists.has(smart.id)).toBe(true);
    expect(problem(w, "declined:")).toContain("Smart Playlist");
  });
});

describe("removing many songs", () => {
  it("holds removing most of a playlist until the owner confirms it", async () => {
    const all = songs(
      ...Array.from({ length: 30 }, (_, at) => `Song ${String(at)}`),
    );
    const list = w.bridge.playlist("Big", all);
    await ok(w);
    const row = playlistRow(w, list.id);
    for (const one of all.slice(0, 25)) leave(one, row);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.playlists.get(list.id)?.entries).toHaveLength(30);
    const [key, held] =
      Object.entries(problems(w)).find(([, message]) =>
        message.includes("apple_music_confirm_removals="),
      ) ?? [];
    expect(key).toBeDefined();
    const value = /apple_music_confirm_removals=(\S+) for one run/.exec(
      held ?? "",
    )?.[1];
    await ok(w, { apple_music_confirm_removals: value });
    expect(w.bridge.playlists.get(list.id)?.entries).toHaveLength(5);
  });
});
