import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import type { StubSong } from "../../../scripts/proof/apple-music-stub.js";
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
  vi.useRealTimers();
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

  it("renames one just before an archive, and one just after its restore", async () => {
    const playlist = w.bridge.playlist("Mix");
    await ok(w);
    const { id } = playlistRow(w, playlist.id);
    const renamed = async (title: string, state: "archived" | "active") => {
      w.marfa.edit(id, { title });
      w.marfa.transition(id, state);
      await ok(w);
      await ok(w);
      expect(w.bridge.playlists.get(playlist.id)?.name).toBe(title);
      expect(w.marfa.byId(id)).toMatchObject({ state, properties: { title } });
    };
    await renamed("Before", "archived");
    await renamed("After", "active");
    expect(problems(w)).toEqual({});
  });

  it.each(["just before its archive", "once it is archived"])(
    "says nothing of a rename made %s of one deleted in Music",
    async (when) => {
      const playlist = w.bridge.playlist("Before");
      w.bridge.playlist("Stays");
      await ok(w);
      const { id } = playlistRow(w, playlist.id);
      if (when === "once it is archived") {
        w.marfa.transition(id, "archived");
        await ok(w);
        w.marfa.edit(id, { title: "After" });
      } else {
        w.marfa.edit(id, { title: "After" });
        w.marfa.transition(id, "archived");
      }
      w.bridge.playlists.delete(playlist.id);
      for (let run = 0; run < 2; run += 1) {
        await ok(w);
        expect(problems(w)).toEqual({});
      }
      expect(w.marfa.byId(id)).toMatchObject({
        state: "archived",
        properties: { title: "After" },
      });
    },
  );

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

  it.each([0, 1])(
    "takes a song out of the one of two playlists that took it, where playlist %i couldn't",
    async (failing) => {
      const [song] = songs("Added");
      if (song === undefined) throw new Error("no song");
      const lists = ["One", "Two"].map((name) => w.bridge.playlist(name, []));
      await ok(w);
      const rows = lists.map(({ id }) => playlistRow(w, id));
      for (const row of rows) join(song, row, 1);
      w.bridge.refusals.push({
        target: new RegExp(`${String(lists[failing]?.id)}/change$`),
        status: 503,
        body: {
          error: "unavailable",
          message: "The bridge can't reach Music.",
          reason: "music_not_running",
          retry: false,
        },
      });
      await ok(w);
      const took = lists.findIndex(
        ({ id }) => w.bridge.playlists.get(id)?.entries.length === 1,
      );
      const row = rows[took];
      if (row === undefined) throw new Error("neither playlist took it");
      leave(song, row);
      await ok(w);
      const held = lists.map(
        ({ id }) => w.bridge.playlists.get(id)?.entries.length,
      );
      expect(held[took]).toBe(0);
      expect(held[failing]).toBe(1);
      expect(rows.map((row) => members(w, row).length)).toEqual(held);
    },
  );

  it("never removes a song Music holds that Marfa doesn't show", async () => {
    const [a, b, c, d] = songs("A", "B", "C", "D");
    if (!a || !b || !c || !d) throw new Error("no songs");
    const list = w.bridge.playlist("Kept", [a, b, c]);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.trash(songRow(w, b.id).id);
    join(d, row, 1.5);
    await ok(w);
    // B keeps its slot; D goes after A, as Marfa orders them.
    expect(w.bridge.titles(list)).toEqual(["A", "D", "B", "C"]);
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
    expect(w.bridge.titles(list)).toEqual(["D", "A", "B", "C"]);
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("takes an agent's renumbering of the whole playlist as Marfa's order", async () => {
    const all = songs("A", "B", "C", "D", "E");
    const list = w.bridge.playlist("Renumbered", all);
    await ok(w);
    const row = playlistRow(w, list.id);
    // B keeps its number, 2, but now follows E rather than A.
    const wanted = ["E", "B", "D", "A", "C"];
    for (const one of all) move(one, row, wanted.indexOf(one.title) + 1);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(wanted);
    expect(problems(w)).toEqual({});
    const sent = writes(w).length;
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
  });

  it("places only the songs an agent moved when it renumbers the playlist", async () => {
    const [a, b, c, d, x] = songs("A", "B", "C", "D", "X");
    if (!a || !b || !c || !d || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Agreed", [a, b, c, d, x]);
    await ok(w);
    const row = playlistRow(w, list.id);
    // A1 B2 C3 D4 X5 becomes A1 B2 X3 D4 C5: X and C moved, D kept its number.
    move(x, row, 3);
    move(c, row, 5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "B", "X", "D", "C"]);
  });

  it("keeps an order changed in Music when Marfa adds a song", async () => {
    const [a, b, c, d, x] = songs("A", "B", "C", "D", "X");
    if (!a || !b || !c || !d || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Reordered", [a, b, c, d]);
    await ok(w);
    const row = playlistRow(w, list.id);
    list.entries = [d.id, a.id, b.id, c.id];
    join(x, row, 5);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["D", "A", "B", "C", "X"]);
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("works out the change again from Music when it changed since the read", async () => {
    const [a, b, c, d, x] = songs("A", "B", "C", "D", "X");
    if (!a || !b || !c || !d || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Raced", [a, b, c, d]);
    await ok(w);
    const row = playlistRow(w, list.id);
    join(x, row, 5);
    w.bridge.meanwhile.push({
      target: /\/change$/,
      then: () => {
        list.entries = [d.id, a.id, b.id, c.id];
      },
    });
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["D", "A", "B", "C", "X"]);
    expect(writes(w, /\/change$/)).toHaveLength(2);
    expect(problems(w)).toEqual({});
  });

  it("adds every song a run adds to a playlist in one change", async () => {
    const [first, ...added] = songs("A", "B", "C", "D", "E", "F", "G");
    if (first === undefined) throw new Error("no songs");
    const list = w.bridge.playlist("Grown", [first]);
    await ok(w);
    const row = playlistRow(w, list.id);
    added.forEach((one, at) => {
      join(one, row, at + 2);
    });
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
    expect(writes(w, /\/change$/)).toHaveLength(1);
    expect(problems(w)).toEqual({});
    const sent = writes(w).length;
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
  });

  it("reads the library once on a run that deletes nothing", async () => {
    const [a, x] = songs("A", "X");
    if (!a || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Read once", [a]);
    await ok(w);
    join(x, playlistRow(w, list.id), 2);
    const before = w.bridge.libraryReads;
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "X"]);
    expect(w.bridge.libraryReads - before).toBe(1);
  });

  it("makes a playlist and adds its songs in one change", async () => {
    const all = songs("A", "B", "C", "D", "E", "F");
    await ok(w);
    const row = made("Fresh");
    all.forEach((one, at) => {
      join(one, row, at + 1);
    });
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["playlist_id"]);
    expect(w.bridge.titles(link)).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(writes(w, /^\/v1\/music\/playlists$/)).toHaveLength(1);
    expect(writes(w, /\/change$/)).toHaveLength(1);
  });

  it("reverses a playlist whose every song Marfa moved", async () => {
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
    const sent = writes(w).length;
    await ok(w);
    expect(writes(w)).toHaveLength(sent);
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

  it("refuses to reorder a playlist that holds a song twice, and adds to its end", async () => {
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
    expect(problem(w, "apple-music-declined:")).toContain(
      "holds a song more than once, so Music put it at the end",
    );
  });

  it("adds back no song Music took out as Marfa adds another", async () => {
    const [a, y, x] = songs("A", "Y", "X");
    if (!a || !y || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Both sides", [a, y]);
    await ok(w);
    list.entries = [a.id];
    join(x, playlistRow(w, list.id), 3);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "X"]);
  });

  it("adds back no song Music took out when a change in Marfa starts the run", async () => {
    const [a, y, x] = songs("A", "Y", "X");
    if (!a || !y || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Looked at", [a, y]);
    const exit = w.running();
    await w.harness.clock.sleeping(10_000);
    const row = playlistRow(w, list.id);
    list.entries = [a.id];
    join(x, row, 3);
    await w.harness.clock.wake(10_000);
    await w.harness.clock.sleeping(10_000);
    w.harness.stop();
    expect(await exit).toBe(0);
    expect(w.marfa.runs).toHaveLength(2);
    expect(w.bridge.titles(list)).toEqual(["A", "X"]);
  });

  it("adds back no song Music took out after the run read it, when Music changed the playlist since", async () => {
    const [a, b, y, c, x] = songs("A", "B", "Y", "C", "X");
    if (!a || !b || !y || !c || !x) throw new Error("no songs");
    const list = w.bridge.playlist("Trimmed", [a, b, y, c]);
    await ok(w);
    join(x, playlistRow(w, list.id), 5);
    w.bridge.meanwhile.push({
      target: /\/change$/,
      then: () => {
        list.entries = [a.id, b.id, c.id];
      },
    });
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["A", "B", "C", "X"]);
    expect(writes(w, /\/change$/)).toHaveLength(2);
  });

  it("keeps a removal made in Music during the run in every playlist the run reads again", async () => {
    const [a, y, x, d, z, v] = songs("A", "Y", "X", "D", "Z", "V");
    if (!a || !y || !x || !d || !z || !v) throw new Error("no songs");
    const first = w.bridge.playlist("First", [a, y]);
    const second = w.bridge.playlist("Second", [d, z]);
    await ok(w);
    join(x, playlistRow(w, first.id), 3);
    join(v, playlistRow(w, second.id), 3);
    w.bridge.meanwhile.push({
      target: /\/change$/,
      then: () => {
        first.entries = [a.id];
        second.entries = [d.id];
      },
    });
    await ok(w);
    expect(w.bridge.titles(first)).toEqual(["A", "X"]);
    expect(w.bridge.titles(second)).toEqual(["D", "V"]);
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

describe("a playlist made in Marfa that Music's library doesn't list yet", () => {
  async function unlisted(): Promise<{ row: Row; link: string }> {
    const [a, b] = songs("A", "B");
    if (!a || !b) throw new Error("no songs");
    await ok(w);
    const row = made("New");
    join(b, row, 1);
    join(a, row, 2);
    w.bridge.listsNew = false;
    await ok(w);
    return {
      row,
      link: String(w.marfa.byId(row.id).properties["playlist_id"]),
    };
  }

  it("keeps the row and its songs, and sends them with an edit once it's listed", async () => {
    const { row, link } = await unlisted();
    w.marfa.edit(row.id, { title: "Renamed" });
    await ok(w);
    expect(members(w, row)).toHaveLength(2);
    expect(problems(w)["archives-held"]).toBeUndefined();
    expect(problem(w, "unreachable-in:")).toContain("doesn't list");
    w.bridge.unlisted.clear();
    await ok(w);
    expect(w.bridge.playlists.get(link)?.name).toBe("Renamed");
    expect(w.bridge.titles(link)).toEqual(["B", "A"]);
    expect(w.bridge.playlists.size).toBe(1);
    expect(problems(w)).toEqual({});
  });

  it("deletes it once it's listed where its row went to the bin, and makes no other when the row comes back first", async () => {
    const { row, link } = await unlisted();
    w.marfa.trash(row.id);
    await ok(w);
    w.marfa.restore(row.id);
    await ok(w);
    expect(w.bridge.playlists.size).toBe(1);
    w.marfa.trash(row.id);
    await ok(w);
    w.bridge.unlisted.clear();
    await ok(w);
    expect(w.bridge.playlists.has(link)).toBe(false);
  });

  it("archives the row where the library never lists it, as one deleted at once", async () => {
    w.bridge.playlist("Other", []);
    const { row } = await unlisted();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60_000 });
    await ok(w);
    expect(w.marfa.byId(row.id).state).toBe("archived");
  });
});

describe("a write whose answer is lost", () => {
  it("leaves a playlist's songs as the person has changed them since", async () => {
    const [a, b, c] = songs("Alpha", "Bravo", "Charlie");
    if (!a || !b || !c) throw new Error("no songs");
    const list = w.bridge.playlist("Trip", [a, b]);
    await ok(w);
    const row = playlistRow(w, list.id);
    leave(a, row);
    join(c, row, 3);
    w.bridge.lostAnswers.push(/\/change$/);
    await ok(w);
    // Which song goes first varies, and only the one that left takes both.
    expect(w.bridge.titles(list)).toContain("Charlie");
    leave(c, row);
    join(a, row, 1);
    await ok(w);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["Alpha", "Bravo"]);
    expect(members(w, row).map(({ song }) => song)).toEqual([a.id, b.id]);
  });

  it("puts back a song that the person puts back, with albums off, and asks Marfa no more after", async () => {
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["album"] = {
      enabled: false,
      target_type: "apple_music.album",
      tier: "feed",
    };
    w.marfa.saveMapping();
    const album = w.bridge.album("The album");
    const a = w.bridge.song("Alpha", album);
    const b = w.bridge.song("Bravo", album);
    const list = w.bridge.playlist("Trip", [a, b]);
    const asked = async (): Promise<number> => {
      const before = w.marfa.requests.length;
      await ok(w);
      return w.marfa.requests.length - before;
    };
    await ok(w);
    await ok(w);
    const quiet = await asked();
    const row = playlistRow(w, list.id);
    leave(a, row);
    w.bridge.lostAnswers.push(/\/change$/);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["Bravo"]);
    join(a, row, 1);
    await ok(w);
    await ok(w);
    expect(w.bridge.titles(list)).toEqual(["Alpha", "Bravo"]);
    expect(members(w, row).map(({ song }) => song)).toEqual([a.id, b.id]);
    expect(await asked()).toBeLessThanOrEqual(quiet);
  });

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

  it.each([
    ["Music", "Marfa"],
    ["Marfa", "Music"],
  ])(
    "says that both sides set a description since, in %s and then in %s, of which Music gives no time",
    async (...order) => {
      await ok(w);
      const { id } = made("Road trip");
      w.bridge.lostAnswers.push(/^\/v1\/music\/playlists$/);
      await ok(w);
      const [list] = [...w.bridge.playlists.values()];
      if (list === undefined) throw new Error("no playlist");
      for (const side of order) {
        w.marfa.advance(3_600_000);
        w.harness.clock.advance(3_600_000);
        if (side === "Marfa") w.marfa.edit(id, { description: "Mine" });
        else list.description = "Theirs";
      }
      await ok(w);
      expect(problems(w)).toHaveProperty(`conflict-kept:${id}`);
      await ok(w);
      expect(list.description).toBe("Mine");
      expect(w.marfa.byId(id).properties["description"]).toBe("Mine");
    },
  );
});

describe("a write kept for an answer that was lost", () => {
  it("sends nothing once Music answers for another Apple Account", async () => {
    await ok(w);
    made("Kept");
    w.bridge.lostAnswers.push(/^\/v1\/music\/playlists$/);
    await ok(w);
    expect(writes(w)).toHaveLength(1);
    w.bridge.account = "account-hash-2";
    expect(await w.once()).not.toBe(0);
    expect(writes(w)).toHaveLength(1);
    expect(w.marfa.runs.at(-1)?.error).toContain(
      "apple_music_confirm_accounts",
    );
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
  it("deletes it at the next run, and a restore brings it back", async () => {
    const [a, b] = songs("A", "B");
    if (!a || !b) throw new Error("no songs");
    const borrowed = w.bridge.song("Borrowed", null, { inLibrary: false });
    const list = w.bridge.playlist("Going", [b, a, borrowed]);
    w.bridge.playlist("Staying", []);
    await ok(w);
    const row = playlistRow(w, list.id);
    w.marfa.trash(row.id);
    await ok(w);
    expect(w.bridge.playlists.has(list.id)).toBe(false);
    expect(writes(w, /\/delete$/)).toHaveLength(1);

    w.marfa.restore(row.id);
    await ok(w);
    const link = String(w.marfa.byId(row.id).properties["playlist_id"]);
    expect(link).not.toBe(list.id);
    expect(w.bridge.titles(link)).toEqual(["B", "A"]);
    expect(writes(w, /\/restore$/)).toHaveLength(1);
    expect(problem(w, "apple-music-not-added:")).toContain(
      "without 1 of its songs, which isn't in your library or which Music didn't add",
    );
    // Music holds a song outside the library only while a playlist does.
    expect(songRow(w, borrowed.id).state).toBe("archived");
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

  it("brings back one whose delete got no answer before its row was restored", async () => {
    const [a] = songs("A");
    if (!a) throw new Error("no songs");
    const list = w.bridge.playlist("Going", [a]);
    w.bridge.playlist("Staying", []);
    await ok(w);
    const { id } = playlistRow(w, list.id);
    w.marfa.trash(id);
    w.bridge.lostAnswers.push(/\/delete$/);
    await ok(w);
    expect(w.bridge.playlists.has(list.id)).toBe(false);
    w.marfa.restore(id);
    await ok(w);
    await ok(w);
    expect(w.marfa.byId(id).state).toBe("active");
    const link = String(w.marfa.byId(id).properties["playlist_id"]);
    expect(w.bridge.titles(link)).toEqual(["A"]);
    expect(problems(w)).toEqual({});
  });

  it("makes a restored playlist again with the name Music gave it just before the bin, which no run had read, on its row too", async () => {
    const list = w.bridge.playlist("Old", []);
    w.bridge.playlist("Staying", []);
    await ok(w);
    const { id } = playlistRow(w, list.id);
    list.name = "Named in Music";
    w.marfa.trash(id);
    await ok(w);
    w.bridge.deleted.clear();
    w.marfa.restore(id);
    await ok(w);
    await ok(w);
    const row = w.marfa.byId(id);
    expect(row.properties["title"]).toBe("Named in Music");
    expect(
      w.bridge.playlists.get(String(row.properties["playlist_id"]))?.name,
    ).toBe("Named in Music");
  });

  it("makes a restored playlist again in the folder that Music moved it to just before the bin, which no run had read", async () => {
    const [from, to] = [w.bridge.folder("Old"), w.bridge.folder("New")];
    const list = w.bridge.playlist("Going", [], { folder: from.id });
    w.bridge.playlist("Staying", []);
    await ok(w);
    const { id } = playlistRow(w, list.id);
    list.folder = to.id;
    w.marfa.trash(id);
    await ok(w);
    w.bridge.deleted.clear();
    w.marfa.restore(id);
    await ok(w);
    await ok(w);
    const link = String(w.marfa.byId(id).properties["playlist_id"]);
    expect(w.bridge.playlists.get(link)?.folder).toBe(to.id);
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

  it.each([
    ["the restore", /\/restore$/],
    ["the create after it", /^\/v1\/music\/playlists$/],
  ])(
    "makes a playlist deleted in Music again where Music was closed as %s was first tried",
    async (_, target) => {
      const list = w.bridge.playlist("Going", []);
      w.bridge.playlist("Staying", []);
      await ok(w);
      const { id } = playlistRow(w, list.id);
      w.bridge.playlists.delete(list.id);
      await ok(w);
      expect(w.marfa.byId(id).state).toBe("archived");
      w.marfa.transition(id, "active");
      w.bridge.refusals.push({
        target,
        status: 503,
        body: {
          error: "unavailable",
          message: "The bridge can't reach Music.",
          reason: "music_not_running",
          retry: false,
        },
      });
      await ok(w);
      expect(problem(w, "unreachable-in:")).toContain("can't reach Music");
      await ok(w);
      const link = String(w.marfa.byId(id).properties["playlist_id"]);
      expect(w.bridge.playlists.get(link)?.name).toBe("Going");
      expect(problem(w, "apple-music-remade:")).toContain(
        "made it again in Music, empty",
      );
      await ok(w);
      expect(w.marfa.byId(id).state).toBe("active");
      expect(w.bridge.playlists.size).toBe(2);
      expect(problems(w)).toEqual({});
    },
  );

  it("declines deleting a Smart Playlist", async () => {
    const smart = w.bridge.playlist("Top 25", [], {
      kind: "smart",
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

describe("deleting many playlists", () => {
  it("holds deleting most of the library's playlists until the owner confirms it, naming the songs a restore can't bring back", async () => {
    const [a] = songs("A");
    if (!a) throw new Error("no songs");
    const borrowed = w.bridge.song("Borrowed", null, { inLibrary: false });
    const lists = Array.from({ length: 25 }, (_, at) =>
      w.bridge.playlist(`List ${String(at)}`, at === 0 ? [a, borrowed] : [a]),
    );
    await ok(w);
    for (const one of lists.slice(0, 22))
      w.marfa.trash(playlistRow(w, one.id).id);
    expect(await w.once()).not.toBe(0);
    expect(writes(w)).toEqual([]);
    const held = problems(w)["deletes-held"] ?? "";
    expect(held).toContain("22 of the 25 playlists");
    expect(held).toContain('1 in "List 0"');
    const value = /apple_music_confirm_deletes=(\S+) for one run/.exec(
      held,
    )?.[1];
    if (value === undefined) throw new Error(`no value: ${held}`);
    await ok(w, { apple_music_confirm_deletes: value });
    expect(writes(w, /\/delete$/)).toHaveLength(22);
    expect(w.bridge.playlists.size).toBe(3);
  });
});

describe("removing many songs", () => {
  const removals = "apple_music_confirm_removals";
  const asked = (): string | undefined =>
    /apple_music_confirm_removals=(\S+) for one run/.exec(
      Object.values(problems(w)).join(),
    )?.[1];

  async function playlistOf(size: number) {
    const all = songs(
      ...Array.from({ length: size }, (_, at) => `Song ${String(at)}`),
    );
    const list = w.bridge.playlist("Big", all);
    await ok(w);
    const row = playlistRow(w, list.id);
    return {
      row,
      inMusic: () => w.bridge.playlists.get(list.id)?.entries.length,
      leave: (from: number, to: number) => {
        for (const one of all.slice(from, to)) leave(one, row);
      },
      putBack: (from: number, to: number) => {
        for (const [at, one] of all.entries())
          if (at >= from && at < to) join(one, row, at + 1);
      },
    };
  }

  it("holds removing most of a playlist until the owner confirms it", async () => {
    const list = await playlistOf(30);
    list.leave(0, 25);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(list.inMusic()).toBe(30);
    await ok(w, { [removals]: asked() });
    expect(list.inMusic()).toBe(5);
  });

  it("holds the last of them, however few are left, until a value names them", async () => {
    const list = await playlistOf(40);
    list.leave(0, 25);
    await ok(w);
    const first = asked();
    list.putBack(0, 10);
    await ok(w, { [removals]: first });
    list.putBack(10, 24);
    await ok(w, { [removals]: first });
    expect(writes(w, /\/change$/)).toEqual([]);
    expect(asked()).toMatch(/^1:/);
    await ok(w, { [removals]: asked() });
    expect(list.inMusic()).toBe(39);
    list.leave(0, 2);
    await ok(w);
    expect(list.inMusic()).toBe(37);
  });

  it("ends the hold once every song is back, and spends a value set for it", async () => {
    const list = await playlistOf(40);
    list.leave(0, 25);
    await ok(w);
    const first = asked();
    list.putBack(0, 25);
    await ok(w, { [removals]: first });
    list.leave(0, 25);
    await ok(w, { [removals]: first });
    expect(list.inMusic()).toBe(40);
    expect(asked()).not.toBe(first);
    list.putBack(0, 25);
    await ok(w);
    list.leave(0, 2);
    await ok(w);
    expect(list.inMusic()).toBe(38);
  });

  it("doesn't count the songs a run puts in among those it takes out", async () => {
    const all = songs(
      ...Array.from({ length: 70 }, (_, at) => `Song ${String(at)}`),
    );
    const list = w.bridge.playlist("Mixed", all.slice(0, 30));
    w.bridge.playlist("Other", all.slice(30));
    await ok(w);
    const row = playlistRow(w, list.id);
    for (const one of all.slice(0, 1)) leave(one, row);
    for (const [at, one] of all.slice(30).entries()) join(one, row, 31 + at);
    await ok(w);
    expect(asked()).toBeUndefined();
    expect(w.bridge.playlists.get(list.id)?.entries).toHaveLength(69);
  });

  describe("while many are put in there in Music", () => {
    const begin = async () => {
      const all = songs(
        ...Array.from({ length: 100 }, (_, at) => `Song ${String(at)}`),
      );
      const list = w.bridge.playlist("Big", all.slice(0, 60));
      const exit = w.running();
      await w.harness.clock.sleeping(10_000);
      return {
        all,
        row: playlistRow(w, list.id),
        inMusic: () => w.bridge.playlists.get(list.id)?.entries.length,
        fill: () => {
          list.entries = all.map((one) => one.id);
        },
        looks: async (times: number) => {
          for (let at = 0; at < times; at += 1) {
            await w.harness.clock.wake(10_000);
            await w.harness.clock.sleeping(10_000);
          }
        },
        end: async () => {
          w.harness.stop();
          expect(await exit).toBe(0);
        },
      };
    };

    it.each([
      ["", 0],
      [", some with another change waiting in Marfa", 100],
    ])("removes the one taken out in Marfa%s", async (_what, rated) => {
      const { all, row, inMusic, fill, looks, end } = await begin();
      fill();
      for (const one of all.slice(0, 1)) leave(one, row);
      for (const one of all.slice(60, rated))
        w.marfa.edit(songRow(w, one.id).id, { rating: 4 });
      await looks(1);
      expect(inMusic()).toBe(99);
      await looks(1);
      expect(problems(w)).toEqual({});
      await end();
    });

    it("holds as many as are taken out in Marfa, over two looks", async () => {
      const { all, row, inMusic, fill, looks, end } = await begin();
      fill();
      for (const one of all.slice(0, 20)) leave(one, row);
      w.bridge.refusals.push({
        target: /\/change$/,
        status: 503,
        body: {
          error: "unavailable",
          message: "The bridge can't reach Music.",
          reason: "music_not_running",
          retry: false,
        },
      });
      await looks(1);
      for (const one of all.slice(20, 60)) leave(one, row);
      await looks(1);
      expect(inMusic()).toBe(100);
      expect(asked()).toMatch(/^60:/);
      await end();
    });

    it("doesn't count those that Music gains in a playlist the run reads again", async () => {
      const all = songs(
        ...Array.from({ length: 100 }, (_, at) => `Song ${String(at)}`),
      );
      const [first, second] = ["One", "Two"].map((name) =>
        w.bridge.playlist(name, all.slice(0, 60)),
      );
      if (!first || !second) throw new Error("no playlists");
      await ok(w);
      for (const one of all.slice(0, 1)) leave(one, playlistRow(w, first.id));
      for (const one of all.slice(1, 2)) leave(one, playlistRow(w, second.id));
      w.bridge.meanwhile.push({
        target: /\/change$/,
        then: () => {
          for (const list of [first, second])
            list.entries = all.map(({ id }) => id);
        },
      });
      await ok(w);
      expect(asked()).toBeUndefined();
      expect([first, second].map(({ entries }) => entries.length)).toEqual([
        99, 99,
      ]);
    });
  });

  // The same 25 of 30 songs taken out of two playlists.
  async function sharedBy() {
    const all = songs(
      ...Array.from({ length: 30 }, (_, at) => `Song ${String(at)}`),
    );
    const lists = ["One", "Two"].map((name) => w.bridge.playlist(name, all));
    await ok(w);
    for (const { id } of lists)
      for (const one of all.slice(0, 25)) leave(one, playlistRow(w, id));
    await ok(w);
    const sizes = () =>
      lists.map(({ id }) => w.bridge.playlists.get(id)?.entries.length);
    return { all, lists, sizes };
  }

  it("removes the same songs from two playlists, each once its own value is given", async () => {
    const { sizes } = await sharedBy();
    await ok(w, { [removals]: asked() });
    expect(sizes().sort()).toEqual([30, 5]);
    await ok(w, { [removals]: asked() });
    expect(sizes()).toEqual([5, 5]);
  });

  it("puts a song back in one playlist while another holds its removal", async () => {
    const { all, lists, sizes } = await sharedBy();
    await ok(w, { [removals]: asked() });
    const gone = lists[sizes().indexOf(5)];
    if (gone === undefined) throw new Error("no playlist lost its songs");
    const row = playlistRow(w, gone.id);
    for (const [at, one] of all.slice(0, 2).entries()) join(one, row, at + 1);
    await ok(w);
    expect(members(w, row)).toHaveLength(7);
    expect(sizes().sort()).toEqual([30, 7]);
    await ok(w, { [removals]: asked() });
    expect(sizes().sort()).toEqual([5, 7]);
  });

  it("keeps a value for its songs over a run in which Music takes none out", async () => {
    const list = await playlistOf(30);
    list.leave(0, 25);
    await ok(w);
    const first = asked();
    w.bridge.refusals.push({
      target: /\/change$/,
      status: 503,
      body: {
        error: "unavailable",
        message: "The bridge can't reach Music.",
        reason: "music_not_running",
        retry: false,
      },
    });
    await ok(w, { [removals]: first });
    expect(list.inMusic()).toBe(30);
    await ok(w);
    expect(asked()).toBe(first);
    await ok(w, { [removals]: first });
    expect(list.inMusic()).toBe(5);
  });
});

it("with playlists on a type that holds nothing, runs quietly, and still renames and archives one", async () => {
  w.marfa.types.set("owner.playlist", {
    id: "owner.playlist",
    fields: { title: { type: "string" } },
  });
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["playlist"] = {
    enabled: true,
    target_type: "owner.playlist",
    tier: "feed",
  };
  const all = songs("A");
  const kept = w.bridge.playlist("Kept", all);
  const gone = w.bridge.playlist("Gone", all);
  for (let runs = 0; runs < 3; runs += 1) await ok(w);
  expect(writes(w)).toEqual([]);
  expect(w.marfa.edges).toEqual([]);
  const row = (title: string) => {
    const found = w.marfa.rows.find((one) => one.properties["title"] === title);
    if (found === undefined) throw new Error(`no row ${title}`);
    return found;
  };
  w.marfa.edit(row("Kept").id, { ...row("Kept").properties, title: "Mine" });
  w.bridge.playlists.delete(gone.id);
  await ok(w);
  expect(w.bridge.playlists.get(kept.id)).toMatchObject({
    name: "Mine",
    entries: all.map((one) => one.id),
  });
  expect(row("Gone").state).toBe("archived");
});
