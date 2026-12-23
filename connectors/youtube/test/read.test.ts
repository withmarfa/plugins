import { afterEach, beforeEach, expect, test } from "vitest";
import { World } from "./world.js";

let w: World;
beforeEach(async () => {
  w = await World.open();
});
afterEach(() => w.close());

const archived = (): string[] =>
  w.marfa.rows
    .filter((row) => row.state === "archived")
    .map((row) => String(row.source_id).split(":").slice(2).join(":"))
    .sort();

test("a first run reads likes, playlists and channels, with where each video sits", async () => {
  w.youtube.subscribe("UCwatched");
  w.youtube.liked("one", { channel: "UCwatched", duration: "PT1H2M3S" });
  w.youtube.liked("two");
  w.youtube.playlist("PLmine", ["one"], "Mine");
  expect(await w.once()).toBe(0);
  expect(w.row("video", "one").properties).toMatchObject({
    title: "Video one",
    video_id: "one",
    channel_id: "UCwatched",
    url: "https://www.youtube.com/watch?v=one",
    medium: "video",
    duration: 3723,
    unavailable: false,
  });
  expect(w.row("playlist", "PLmine").properties).toMatchObject({
    title: "Mine",
    playlist_type: "own",
  });
  expect(w.row("playlist", "LL").properties).toMatchObject({
    title: "Liked videos",
    playlist_type: "liked",
  });
  expect(Object.keys(w.placesOf("one")).sort()).toEqual([
    "LL",
    "PLmine",
    "UCwatched",
  ]);
  expect(w.placesOf("two")).toEqual({ LL: expect.any(Number) as number });
  // The newest like comes first in Liked videos.
  expect(w.placesOf("two")["LL"]).toBeLessThan(w.placesOf("one")["LL"] ?? 0);
  expect(w.problems).toEqual({});
});

test("likes made in the same second keep YouTube's order, and a later like moves neither", async () => {
  w.youtube.video("first");
  w.youtube.video("second");
  w.youtube.like("first", "2026-12-18T13:06:19Z");
  w.youtube.like("second", "2026-12-18T13:06:19Z");
  await w.once();
  const second = w.placesOf("second")["LL"] ?? 0;
  const first = w.placesOf("first")["LL"] ?? 0;
  expect(second).toBeLessThan(first);
  w.youtube.liked("third");
  w.later();
  await w.once();
  expect(w.placesOf("second")["LL"]).toBe(second);
  expect(w.placesOf("first")["LL"]).toBe(first);
});

test("a page that fails fails the run and leaves what Marfa holds as it was", async () => {
  for (let at = 0; at < 120; at += 1) w.youtube.liked(`v${String(at)}`);
  await w.once();
  const before = w.picture();
  w.youtube.unlike("v7");
  w.youtube.arm(
    /playlistItems\?(?=.*playlistId=LL)(?=.*pageToken=50)/,
    { kind: "down" },
    1_000,
  );
  expect(await w.once()).toBe(1);
  expect(w.picture()).toBe(before);
  expect(archived()).toEqual([]);
  w.youtube.disarm();
  w.later();
  await w.once();
  expect(archived()).toEqual(["v7"]);
});

test("an empty list of likes archives nothing while YouTube still says they are liked", async () => {
  w.youtube.liked("one");
  w.youtube.liked("two");
  w.youtube.playlist("PLmine", ["one"]);
  await w.once();
  const before = w.picture();
  w.youtube.window = 0;
  w.youtube.calls.length = 0;
  expect(await w.once()).toBe(0);
  expect(
    w.youtube.calls.some((call) => call.includes("videos/getRating")),
  ).toBe(true);
  expect(w.picture()).toBe(before);
  expect(archived()).toEqual([]);
  expect(Object.keys(w.placesOf("one")).sort()).toEqual(["LL", "PLmine"]);
  expect(Object.keys(w.problems)).toContain("youtube:window");
});

test("subscriptions past the 1,000 the list reaches stay while YouTube says they are held, and go when it says they are not", async () => {
  for (let at = 0; at < 1_100; at += 1)
    w.youtube.subscribe(`UC${String(at).padStart(4, "0")}`);
  w.youtube.reach = 5_000;
  await w.once();
  expect(
    w.marfa.rows.filter((row) => row.type.endsWith("channel")),
  ).toHaveLength(1_100);
  w.youtube.reach = 1_000;
  await w.once();
  expect(archived()).toEqual([]);
  w.youtube.subscriptions.splice(1_050, 1);
  await w.once();
  expect(archived()).toEqual(["UC1050"]);
});

test("older likes past the window stay, with their place in Liked videos, even when the video is in a playlist too", async () => {
  for (const id of ["a", "b", "c", "d", "e"]) w.youtube.liked(id);
  w.youtube.playlist("PLmine", ["a"]);
  await w.once();
  const place = w.placesOf("a")["LL"];
  w.youtube.window = 3;
  await w.once();
  expect(archived()).toEqual([]);
  expect(Object.keys(w.placesOf("a")).sort()).toEqual(["LL", "PLmine"]);
  expect(w.placesOf("a")["LL"]).toBe(place);
  expect(Object.keys(w.placesOf("b"))).toEqual(["LL"]);
  expect(w.row("video", "a").properties["liked_at"]).toBeDefined();
  expect(Object.keys(w.problems)).toContain("youtube:window");
  expect(await w.settled()).toBe(1);
});

test("a video deleted after it was liked stays, unavailable, with its title", async () => {
  w.youtube.liked("one");
  await w.once();
  const video = w.youtube.videos.get("one");
  if (video === undefined) throw new Error("no video");
  video.shown = "deleted";
  await w.once();
  expect(w.row("video", "one")).toMatchObject({
    state: "active",
    properties: { title: "Video one", unavailable: true },
  });
  expect(Object.keys(w.placesOf("one"))).toContain("LL");
  expect(await w.settled()).toBe(1);
});

test("a like past the window whose video was deleted is not taken for an unlike", async () => {
  w.youtube.liked("old");
  w.youtube.liked("new");
  await w.once();
  w.youtube.window = 1;
  const old = w.youtube.videos.get("old");
  if (old === undefined) throw new Error("no video");
  old.shown = "deleted";
  await w.once();
  expect(w.row("video", "old")).toMatchObject({
    state: "active",
    properties: { unavailable: true },
  });
  expect(Object.keys(w.placesOf("old"))).toEqual(["LL"]);
});

/** A video that is in one playlist only, and the playlist the person deletes as it is read. */
async function vanishing(): Promise<void> {
  w.youtube.liked("other");
  w.youtube.video("one");
  w.youtube.playlist("PLgone", ["one"]);
  w.youtube.playlist("PLstays", []);
  await w.once();
  w.youtube.onCall = (call) => {
    const playlist = w.youtube.playlists.get("PLgone");
    if (
      playlist !== undefined &&
      /playlistItems\?.*playlistId=PLgone/.test(call)
    )
      playlist.gone = true;
  };
}

test("a playlist deleted between the list and its items is skipped: its edges stay and nothing is archived", async () => {
  await vanishing();
  expect(await w.once()).toBe(0);
  expect(archived()).toEqual([]);
  expect(Object.keys(w.placesOf("one"))).toEqual(["PLgone"]);
  expect(w.row("playlist", "PLgone").state).toBe("active");
});

test("a video whose only playlist was skipped is not archived, and goes once the playlist is gone", async () => {
  await vanishing();
  await w.once();
  expect(w.row("video", "one").state).toBe("active");
  w.youtube.onCall = undefined;
  await w.once();
  expect(archived()).toEqual(["PLgone", "one"]);
});

test("an unlike YouTube confirms removes the Liked edge and archives only a video in no list", async () => {
  w.youtube.liked("kept");
  w.youtube.liked("lost");
  w.youtube.playlist("PLmine", ["kept"]);
  await w.once();
  w.youtube.unlike("kept");
  w.youtube.unlike("lost");
  w.youtube.calls.length = 0;
  await w.once();
  expect(
    w.youtube.calls.some((call) => call.includes("videos/getRating")),
  ).toBe(true);
  expect(archived()).toEqual(["lost"]);
  expect(Object.keys(w.placesOf("kept"))).toEqual(["PLmine"]);
  expect(w.row("video", "kept").properties["liked_at"]).toBeUndefined();
});

test("an account with no channel changes nothing and says so", async () => {
  w.youtube.liked("one");
  await w.once();
  const before = w.picture();
  w.youtube.channel = undefined;
  expect(await w.once()).toBe(0);
  expect(w.picture()).toBe(before);
  expect(Object.keys(w.problems)).toEqual(["youtube:no-channel"]);
  w.youtube.channel = { id: "UCback", title: "Back" };
  await w.once();
  expect(w.problems).toEqual({});
});

test("a held batch of archives waits for the owner to confirm it", async () => {
  for (let at = 0; at < 80; at += 1) w.youtube.liked(`v${String(at)}`);
  await w.once();
  for (let at = 0; at < 80; at += 1) w.youtube.unlike(`v${String(at)}`);
  await w.once();
  expect(archived()).toEqual([]);
  await w.once({ youtube_confirm_archives: w.confirmation() });
  expect(archived()).toHaveLength(80);
});

test("playlists mapped onto a collection keep their videos, run after run", async () => {
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["playlist"] = {
    enabled: true,
    target_type: "core.collection",
    tier: "feed",
  };
  w.marfa.saveMapping();
  w.youtube.liked("one");
  w.youtube.playlist("PLmine", ["one"], "Mine");
  for (let runs = 0; runs < 3; runs += 1) expect(await w.once()).toBe(0);
  expect(w.row("playlist", "PLmine").type).toBe("core.collection");
  expect(Object.keys(w.placesOf("one")).sort()).toEqual(["LL", "PLmine"]);
  expect(w.problems).toEqual({});
});

/** Playlists or channels on a type that holds nothing, so no video is connected to either. */
function mapOntoNothing(kind: "playlist" | "channel"): void {
  const type = `user.${kind}`;
  w.marfa.types.set(type, { id: type, fields: { title: { type: "string" } } });
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds[kind] = {
    enabled: true,
    target_type: type,
    tier: "feed",
  };
  w.marfa.saveMapping();
}

const mappingProblem = "mapping-connection:video:in-collection";

test.each(["playlist", "channel"] as const)(
  "with each %s on a type that holds nothing, quiet runs archive nothing, and only an unlike YouTube confirms does",
  async (kind) => {
    mapOntoNothing(kind);
    w.youtube.subscribe("UCwatched");
    for (const id of ["old", "unliked", "deleted", "one"])
      w.youtube.liked(id, { channel: "UCwatched" });
    w.youtube.video("listed");
    w.youtube.playlist("PLmine", ["one", "listed"], "Mine");
    for (let runs = 0; runs < 3; runs += 1) expect(await w.once()).toBe(0);
    expect(w.row(kind, kind === "playlist" ? "PLmine" : "UCwatched").type).toBe(
      `user.${kind}`,
    );
    expect(w.placesOf("one")).toEqual({});
    expect(Object.keys(w.problems)).toEqual([mappingProblem]);

    // The list reaches only the newest like, so the rest are asked for.
    w.youtube.window = 1;
    w.youtube.unlike("unliked");
    const gone = w.youtube.videos.get("deleted");
    if (gone === undefined) throw new Error("no video");
    gone.shown = "deleted";
    w.youtube.playlist("PLmine", ["one"], "Mine");
    expect(await w.once()).toBe(0);
    expect(archived()).toEqual(["listed", "unliked"]);
    expect(w.row("video", "old").properties["liked_at"]).toBeDefined();
    expect(await w.once()).toBe(0);
    expect(archived()).toEqual(["listed", "unliked"]);
  },
);

test("with playlists on a type that holds nothing, a playlist deleted as it is read archives no video until the next run", async () => {
  mapOntoNothing("playlist");
  await vanishing();
  expect(await w.once()).toBe(0);
  expect(archived()).toEqual([]);
  w.youtube.onCall = undefined;
  await w.once();
  expect(archived()).toEqual(["PLgone", "one"]);
});

test("with playlists on a type that holds nothing and likes undated, a like past the list stays", async () => {
  mapOntoNothing("playlist");
  w.marfa.mapping.kinds["video"] = {
    enabled: true,
    target_type: "youtube.video",
    tier: "feed",
    fields: { title: { from: "title" }, video_id: { from: "video_id" } },
  };
  w.marfa.saveMapping();
  for (const id of ["old", "unliked", "new"]) w.youtube.liked(id);
  await w.once();
  expect(w.row("video", "old").properties["liked_at"]).toBeUndefined();
  w.youtube.window = 1;
  w.youtube.unlike("unliked");
  expect(await w.once()).toBe(0);
  expect(archived()).toEqual(["unliked"]);
});

function turnPlaylistsOff(): void {
  w.marfa.mapping.version = 1;
  w.marfa.mapping.kinds["playlist"] = { enabled: false };
  w.marfa.saveMapping();
}

test.each([
  [
    "on a type that holds nothing",
    () => {
      mapOntoNothing("playlist");
    },
  ],
  ["turned off", turnPlaylistsOff],
])(
  "with playlists %s, a like past the list stays, dated or brought in by a playlist, until YouTube says it is gone",
  async (_, choose) => {
    choose();
    for (const id of ["listed", "unliked", "dated", "new"]) w.youtube.liked(id);
    w.youtube.playlist("PLmine", ["listed", "unliked"], "Mine");
    w.youtube.window = 2;
    expect(await w.once()).toBe(0);
    expect(w.row("video", "listed").properties["liked_at"]).toBeUndefined();
    w.youtube.window = 1;
    w.youtube.playlist("PLmine", [], "Mine");
    w.youtube.unlike("unliked");
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await w.once()).toBe(0);
      expect(archived()).toEqual(["unliked"]);
    }
  },
);

test("a like that came in while playlists were off stays past the list once they are on again", async () => {
  turnPlaylistsOff();
  for (const id of ["old", "unliked", "new"]) w.youtube.liked(id);
  await w.once();
  w.marfa.mapping.version += 1;
  w.marfa.mapping.kinds = {};
  w.marfa.saveMapping();
  w.youtube.window = 1;
  w.youtube.unlike("unliked");
  expect(await w.once()).toBe(0);
  expect(archived()).toEqual(["unliked"]);
  expect(Object.keys(w.placesOf("old"))).toEqual(["LL"]);
});
