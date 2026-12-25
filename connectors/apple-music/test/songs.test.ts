import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ok,
  problem,
  problems,
  songRow,
  songType,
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

const tagsOf = (id: string): string[] => w.marfa.tags.get(id) ?? [];

describe("a song's love, dislike and rating", () => {
  it("carries a love, a dislike and a rating to Music, and reads Music's back", async () => {
    const song = w.bridge.song("Carried", null);
    const other = w.bridge.song("Disliked", null, { favorite: true });
    await ok(w);
    const row = songRow(w, song.id);
    w.marfa.setTags(row.id, ["favorite"]);
    w.marfa.edit(row.id, { rating: 3 });
    w.marfa.edit(songRow(w, other.id).id, { disliked: true });
    await ok(w);
    expect(w.bridge.songs.get(song.id)).toMatchObject({
      favorite: true,
      rating: 60,
    });
    // Music clears a love when the song is disliked.
    expect(w.bridge.songs.get(other.id)).toMatchObject({
      favorite: false,
      disliked: true,
    });
    // A favorite is a tag, which the kit takes from the next read, not from an answer.
    await ok(w);
    expect(tagsOf(songRow(w, other.id).id)).not.toContain("favorite");
    expect(writes(w, /\/songs\//)).toHaveLength(3);
    expect(problems(w)).toEqual({});

    song.favorite = false;
    song.rating = 100;
    await ok(w);
    expect(tagsOf(row.id)).not.toContain("favorite");
    expect(songRow(w, song.id).properties["rating"]).toBe(5);
    expect(writes(w, /\/songs\//)).toHaveLength(3);
  });

  it("carries a rating given just before an archive, and one given just after its restore", async () => {
    const song = w.bridge.song("Shelved", null);
    await ok(w);
    const { id } = songRow(w, song.id);
    const rated = async (rating: number, state: "archived" | "active") => {
      w.marfa.edit(id, { rating });
      w.marfa.transition(id, state);
      await ok(w);
      await ok(w);
      expect(song.rating).toBe(rating * 20);
      expect(w.marfa.byId(id)).toMatchObject({ state, properties: { rating } });
    };
    await rated(3, "archived");
    await rated(5, "active");
    expect(writes(w, /\/songs\//)).toHaveLength(2);
    expect(problems(w)).toEqual({});
  });

  it.each(["the archive", "the bin"])(
    "keeps a rating given beside a restore from %s of one that left Music, and archives it again",
    async (from) => {
      const album = w.bridge.album("Held");
      w.bridge.song("Stays", album);
      const song = w.bridge.song("Gone", album, { rating: 20 });
      await ok(w);
      const { id } = songRow(w, song.id);
      if (from === "the bin") w.marfa.trash(id);
      w.bridge.songs.delete(song.id);
      await ok(w);
      if (from === "the bin") w.marfa.restore(id);
      else w.marfa.transition(id, "active");
      w.marfa.edit(id, { rating: 4 });
      await ok(w);
      expect(problems(w)).toEqual(
        from === "the bin"
          ? { [`apple-music-declined:${id}`]: expect.any(String) as string }
          : {},
      );
      await ok(w);
      expect(w.marfa.byId(id)).toMatchObject({
        state: "archived",
        properties: { rating: 4 },
      });
      expect(problems(w)).toEqual({});
    },
  );

  it.each(["just before its archive", "once it is archived"])(
    "says nothing of a rating given %s where the song has left Music",
    async (when) => {
      const album = w.bridge.album("Held");
      w.bridge.song("Stays", album);
      const song = w.bridge.song("Gone", album);
      await ok(w);
      const { id } = songRow(w, song.id);
      if (when === "once it is archived") {
        w.marfa.transition(id, "archived");
        await ok(w);
        w.marfa.edit(id, { rating: 4 });
      } else {
        w.marfa.edit(id, { rating: 4 });
        w.marfa.transition(id, "archived");
      }
      w.bridge.songs.delete(song.id);
      for (let run = 0; run < 2; run += 1) {
        await ok(w);
        expect(problems(w)).toEqual({});
      }
      expect(w.marfa.byId(id)).toMatchObject({
        state: "archived",
        properties: { rating: 4 },
      });
    },
  );

  it("takes back the dislike Music clears when Marfa loves the song", async () => {
    const song = w.bridge.song("Forgiven", null, { disliked: true });
    await ok(w);
    const row = songRow(w, song.id);
    expect(row.properties["disliked"]).toBe(true);
    w.marfa.setTags(row.id, ["favorite"]);
    await ok(w);
    expect(w.bridge.songs.get(song.id)).toMatchObject({
      favorite: true,
      disliked: false,
    });
    const bodies = writes(w, /\/songs\//).map((one) => one.body);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("disliked");
    expect(w.marfa.byId(row.id).properties["disliked"]).toBe(false);
    expect(tagsOf(row.id)).toContain("favorite");
    expect(problems(w)).toEqual({});
  });

  it("sends love and dislike apart, so the later one stands on both sides", async () => {
    const song = w.bridge.song("Torn", null);
    await ok(w);
    const row = songRow(w, song.id);
    w.marfa.setTags(row.id, ["favorite"]);
    w.marfa.edit(row.id, { disliked: true });
    await ok(w);
    const sent = writes(w, /\/songs\//).map((one) => one.body);
    expect(sent).toEqual([
      expect.objectContaining({ disliked: true }),
      expect.objectContaining({ favorite: true }),
    ]);
    for (const body of sent)
      expect("favorite" in body && "disliked" in body).toBe(false);
    expect(w.bridge.songs.get(song.id)).toMatchObject({
      favorite: true,
      disliked: false,
    });
    expect(w.marfa.byId(row.id).properties["disliked"]).toBe(false);
    expect(tagsOf(row.id)).toContain("favorite");
    await ok(w);
    expect(writes(w, /\/songs\//)).toHaveLength(2);
    expect(problems(w)).toEqual({});
  });

  it("clears a rating in Music when Marfa's is cleared", async () => {
    const song = w.bridge.song("Rated", null, { rating: 40 });
    await ok(w);
    w.marfa.edit(songRow(w, song.id).id, { rating: null });
    await ok(w);
    expect(writes(w, /\/songs\//).map((one) => one.body["rating"])).toEqual([
      0,
    ]);
    expect(w.bridge.songs.get(song.id)?.rating).toBeNull();
  });

  it("puts back a change to a song Music holds only in a playlist", async () => {
    const song = w.bridge.song("Borrowed", null, { inLibrary: false });
    w.bridge.playlist("Holds it", [song]);
    await ok(w);
    const row = songRow(w, song.id);
    w.marfa.edit(row.id, { rating: 5 });
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.marfa.byId(row.id).properties["rating"]).toBeUndefined();
    expect(problem(w, "declined:")).toContain("isn't in your library");
  });

  it("puts back a change to a field Music keeps", async () => {
    const song = w.bridge.song("Named in Music", null);
    await ok(w);
    const row = songRow(w, song.id);
    w.marfa.edit(row.id, { title: "Renamed in Marfa" });
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.marfa.byId(row.id).properties["title"]).toBe("Named in Music");
  });
});

describe("what Marfa can't do to a song", () => {
  it("declines a song trashed in Marfa and leaves it in Music", async () => {
    const song = w.bridge.song("Kept in Music", null);
    await ok(w);
    w.marfa.trash(songRow(w, song.id).id);
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.songs.has(song.id)).toBe(true);
    expect(problem(w, "declined:")).toContain("never deletes");
  });

  it("declines a song made in Marfa", async () => {
    w.bridge.song("Already here", null);
    await ok(w);
    w.marfa.insert(undefined, { title: "Made in Marfa" }, songType, "person");
    await ok(w);
    expect(writes(w)).toEqual([]);
    expect(problem(w, "declined:")).toContain(
      "songs come from the Music library",
    );
  });
});

describe("guards", () => {
  it("changes nothing while the bridge answers 503", async () => {
    const song = w.bridge.song("Waiting", null);
    await ok(w);
    w.marfa.edit(songRow(w, song.id).id, { rating: 4 });
    w.bridge.unavailable = "music_automation";
    expect(await w.once()).not.toBe(0);
    expect(writes(w)).toEqual([]);
    expect(w.bridge.songs.get(song.id)?.rating).toBeNull();
    expect(songRow(w, song.id).properties["rating"]).toBe(4);
    w.bridge.unavailable = undefined;
    await ok(w);
    expect(w.bridge.songs.get(song.id)?.rating).toBe(80);
  });

  it("waits while the bridge finishes a change it started, then carries", async () => {
    const song = w.bridge.song("Waited for", null);
    await ok(w);
    w.marfa.edit(songRow(w, song.id).id, { rating: 4 });
    w.bridge.unavailable = "music_writing";
    w.bridge.unavailableAnswers = 1;
    // The connector sets its deadline by the real clock, which the kit's must match.
    w.harness.clock.advance(Date.now() - w.harness.clock.now().getTime());
    const run = w.once();
    // The run's heartbeat sleeps a minute; the connector's wait is the other sleep.
    const heartbeatMs = 60_000;
    let waitMs: number | undefined;
    while (waitMs === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
      waitMs = w.harness.clock.requested.find((ms) => ms !== heartbeatMs);
    }
    await w.harness.clock.wake(waitMs);
    expect(await run).toBe(0);
    expect(w.bridge.songs.get(song.id)?.rating).toBe(80);
    expect(problems(w)).toEqual({});
  });

  it("carries nothing while read only, and Music's value stands", async () => {
    const song = w.bridge.song("Held back", null);
    await ok(w);
    w.marfa.edit(songRow(w, song.id).id, { rating: 2 });
    await ok(w, { apple_music_read_only: true });
    expect(writes(w)).toEqual([]);
    expect(w.bridge.songs.get(song.id)?.rating).toBeNull();
    expect(songRow(w, song.id).properties["rating"]).toBeUndefined();
  });

  it("carries nothing once Music answers for another Apple Account", async () => {
    const song = w.bridge.song("Theirs now", null);
    await ok(w);
    w.marfa.edit(songRow(w, song.id).id, { rating: 2 });
    w.bridge.account = "account-hash-2";
    expect(await w.once()).not.toBe(0);
    expect(writes(w)).toEqual([]);
  });

  it("puts nothing back when Music changed the song since the read", async () => {
    const song = w.bridge.song("Raced", null);
    await ok(w);
    w.marfa.edit(songRow(w, song.id).id, { rating: 2 });
    w.bridge.refusals.push({
      target: /\/songs\//,
      status: 409,
      body: { error: "conflict", message: "The song changed." },
    });
    await ok(w);
    expect(songRow(w, song.id).properties["rating"]).toBe(2);
    await ok(w);
    expect(w.bridge.songs.get(song.id)?.rating).toBe(40);
  });
});
