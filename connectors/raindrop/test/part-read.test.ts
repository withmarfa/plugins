import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultLookMs } from "../../../kit/dist/schedule.js";
import type { Row } from "../../../kit/test/scripted-server.js";
import type { StubBookmark } from "../../../scripts/proof/raindrop-stub.js";
import { editedPerRun, maxChangedPasses, maxPasses } from "../src/read.js";
import { world, type World } from "./world.js";

let w: World;
let all: StubBookmark[];
const day = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

async function ok(): Promise<void> {
  const code = await w.once();
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

const at = (index: number): StubBookmark => {
  const found = all[index];
  if (found === undefined) throw new Error(`no bookmark ${String(index)}`);
  return found;
};

const rowOf = (one: StubBookmark): Row => {
  const found = w.marfa.rows.find(
    (row) =>
      row.type !== "raindrop.highlight" &&
      row.properties["raindrop_id"] === String(one._id) &&
      !copies().includes(row),
  );
  if (found === undefined) throw new Error(`no row of ${String(one._id)}`);
  return found;
};

function copies(): Row[] {
  return w.marfa.rows.filter((row) =>
    (w.marfa.tags.get(row.id) ?? []).includes("conflicted-copy"),
  );
}

function theirs(one: StubBookmark, note: string): void {
  w.harness.clock.advance(120_000);
  w.raindrop.edit(one._id, { note });
}

const asked = (from = 0): string[] =>
  w.raindrop.requests
    .slice(from)
    .filter(
      ({ method, path }) => method === "GET" && /^raindrop\/\d/.test(path),
    )
    .map(({ path }) => path.slice("raindrop/".length));

/** A library whose daily sweep stopped at its third page, so the next run reads from the second on. */
async function stoppedSweep(size = 130): Promise<void> {
  all = Array.from({ length: size }, (_, n) =>
    w.raindrop.bookmark(`Bookmark ${String(n)}`, { note: "First" }),
  );
  await ok();
  await stopSweep();
}

async function stopSweep(): Promise<void> {
  w.harness.clock.advance(day + 1000);
  const reached = w.raindrop.hold(/^raindrops\/0\?.*page=2/);
  const running = w.begin();
  await reached;
  w.harness.stop();
  await running;
}

describe("a sweep taken up where an earlier run stopped", () => {
  it("keeps Raindrop's later note over one made in Marfa, which stays as a conflicted copy", async () => {
    await stoppedSweep();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    theirs(at(0), "Theirs");
    await ok();
    expect(w.raindrop.writes()).toEqual([]);
    expect(rowOf(at(0)).properties["notes"]).toBe("Theirs");
    expect(copies().map((copy) => copy.properties["notes"])).toEqual(["Mine"]);
  });

  it("sends an edit of a bookmark that Raindrop left alone in the same run, and asks for no other", async () => {
    await stoppedSweep();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    w.marfa.edit(rowOf(at(129)).id, { notes: "On a page it reads" });
    const before = w.raindrop.requests.length;
    await ok();
    expect(w.raindrop.bookmarks.get(at(0)._id)?.note).toBe("Mine");
    expect(w.raindrop.bookmarks.get(at(129)._id)?.note).toBe(
      "On a page it reads",
    );
    const [first] = asked(before);
    expect(first).toBe(String(at(0)._id));
    expect(w.harness.kept()).toMatchObject({
      state: { "edited-asked": String(at(0)._id) },
    });
  });

  it("keeps a highlight's later note at Raindrop", async () => {
    all = [];
    const one = w.raindrop.bookmark("Marked");
    const mark = w.raindrop.highlight(one._id, "Passage");
    await stoppedSweep(129);
    const row = w.marfa.row(`highlight:${mark._id}`);
    w.marfa.edit(row.id, { note: "Mine" });
    w.harness.clock.advance(120_000);
    w.raindrop.edit(one._id, {
      highlights: one.highlights.map((held) => ({ ...held, note: "Theirs" })),
    });
    await ok();
    expect(w.raindrop.writes()).toEqual([]);
    expect(w.marfa.byId(row.id).properties["note"]).toBe("Theirs");
  });

  it("keeps Raindrop's later note where the mapping puts bookmarks on another type", async () => {
    w.marfa.mapping.version = 1;
    w.marfa.mapping.kinds["bookmark"] = {
      enabled: true,
      target_type: "core.bookmark",
      tier: "library",
    };
    await stoppedSweep();
    const mapped = w.marfa.row(`bookmark:${String(at(0)._id)}`);
    expect(mapped.type).toBe("core.bookmark");
    w.marfa.edit(mapped.id, { notes: "Mine" });
    theirs(at(0), "Theirs");
    await ok();
    expect(w.raindrop.writes()).toEqual([]);
    expect(w.marfa.byId(mapped.id).properties["notes"]).toBe("Theirs");
  });

  it("archives a bookmark that Raindrop no longer has", async () => {
    await stoppedSweep();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    w.raindrop.remove(at(0)._id);
    await ok();
    expect(rowOf(at(0)).state).toBe("archived");
    expect(w.raindrop.writes()).toEqual([]);
  });

  it("holds the edit of a bookmark that Raindrop refuses to show, and sends the others", async () => {
    await stoppedSweep();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    w.marfa.edit(rowOf(at(1)).id, { notes: "Mine too" });
    w.raindrop.refuse(new RegExp(`^raindrop/${String(at(0)._id)}$`), 403);
    await ok();
    expect(w.raindrop.bookmarks.get(at(0)._id)?.note).toBe("First");
    expect(w.raindrop.bookmarks.get(at(1)._id)?.note).toBe("Mine too");
    const key = `unreadable:bookmark:${String(at(0)._id)}`;
    expect(w.harness.problems()).toHaveProperty(key);
    await ok();
    expect(w.harness.problems()).toEqual({});
    expect(w.raindrop.bookmarks.get(at(0)._id)?.note).toBe("Mine");
  });

  it("names a bookmark that Raindrop refuses to show no longer than its edit waits", async () => {
    await stoppedSweep();
    const keys = [0, 1].map((n) => {
      w.marfa.edit(rowOf(at(n)).id, { notes: "Mine" });
      const id = String(at(n)._id);
      w.raindrop.refuse(new RegExp(`^raindrop/${id}$`), 403, undefined, 100);
      return `unreadable:bookmark:${id}`;
    });
    await ok();
    expect(Object.keys(w.harness.problems()).sort()).toEqual(keys.sort());
    w.marfa.edit(rowOf(at(0)).id, { notes: "First" });
    await stopSweep();
    await ok();
    expect(Object.keys(w.harness.problems())).toEqual([
      `unreadable:bookmark:${String(at(1)._id)}`,
    ]);
  });

  it("goes on past a bookmark that Raindrop fails to answer for, and keeps what it read before", async () => {
    await stoppedSweep();
    for (const n of [0, 1, 2])
      w.marfa.edit(rowOf(at(n)).id, { notes: `Mine ${String(n)}` });
    theirs(at(0), "Theirs");
    w.raindrop.refuse(new RegExp(`^raindrop/${String(at(1)._id)}$`), 500);
    await ok();
    expect(rowOf(at(0)).properties["notes"]).toBe("Theirs");
    expect(w.raindrop.writes()).toEqual([]);
  });

  it("ends the run where Raindrop refuses the token", async () => {
    await stoppedSweep();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    w.raindrop.refuse(new RegExp(`^raindrop/${String(at(0)._id)}$`), 401);
    expect(await w.once()).toBe(4);
    expect(w.raindrop.writes()).toEqual([]);
  });
});

/** Raindrop changes under every pass of the read, so it never settles. */
function restless(): void {
  w.raindrop.beforePage = (space, page) => {
    if (space === 0 && page === 0) w.raindrop.bookmark("Another");
  };
}

describe("a read that Raindrop changes under each time", () => {
  it("keeps Raindrop's later note on a bookmark that a sweep which gave up left out", async () => {
    all = Array.from({ length: 3 }, (_, n) =>
      w.raindrop.bookmark(`Bookmark ${String(n)}`, { note: "First" }),
    );
    await ok();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    theirs(at(0), "Theirs");
    w.raindrop.hidden = new Set([at(0)._id]);
    // Refused to each pass of the sweep, which asks about it itself, and answered after.
    w.raindrop.refuse(
      new RegExp(`^raindrop/${String(at(0)._id)}$`),
      403,
      undefined,
      maxPasses,
    );
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(w.harness.problems()).toHaveProperty("sweep-unsettled");
    expect(w.raindrop.writes()).toEqual([]);
    expect(rowOf(at(0)).properties["notes"]).toBe("Theirs");
  });

  it("keeps Raindrop's later note on a bookmark that a read of what changed left out", async () => {
    all = Array.from({ length: 3 }, (_, n) =>
      w.raindrop.bookmark(`Bookmark ${String(n)}`, { note: "First" }),
    );
    await ok();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    theirs(at(0), "Theirs");
    w.raindrop.hidden = new Set([at(0)._id]);
    restless();
    const pages = w.raindrop.pages().length;
    await ok();
    expect(
      w.raindrop
        .pages()
        .slice(pages)
        .filter((page) => page === "0:0"),
    ).toHaveLength(maxChangedPasses);
    expect(w.raindrop.writes()).toEqual([]);
    expect(rowOf(at(0)).properties["notes"]).toBe("Theirs");
  });
});

describe("a complete read", () => {
  it("asks for no bookmark by ID for an edit it sends", async () => {
    all = [w.raindrop.bookmark("One", { note: "First" })];
    await ok();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    const quiet = w.raindrop.requests.length;
    await ok();
    // What the write itself reads first.
    expect(asked(quiet)).toEqual([String(at(0)._id)]);
    expect(w.raindrop.bookmarks.get(at(0)._id)?.note).toBe("Mine");
    expect(w.harness.kept()["state"]).not.toHaveProperty("edited-asked");
  });

  it("holds the edit of a bookmark that it asked for and Raindrop refused to show", async () => {
    all = Array.from({ length: 3 }, (_, n) =>
      w.raindrop.bookmark(`Bookmark ${String(n)}`, { note: "First" }),
    );
    await ok();
    w.marfa.edit(rowOf(at(0)).id, { notes: "Mine" });
    // Left out of the listing and the count alike, and back once it's asked for.
    const path = `raindrop/${String(at(0)._id)}`;
    w.raindrop.remove(at(0)._id);
    w.raindrop.beforeRequest = (_, asked) => {
      if (asked === path) w.raindrop.bookmarks.set(at(0)._id, at(0));
    };
    w.raindrop.refuse(new RegExp(`^${path}$`), 403);
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(w.raindrop.writes()).toEqual([]);
    expect(w.harness.problems()).toHaveProperty(
      `unreadable:bookmark:${String(at(0)._id)}`,
    );
  });
});

it("holds the edit of a collection that Raindrop neither lists nor shows", async () => {
  const collection = w.raindrop.collection("First");
  await ok();
  w.marfa.edit(w.marfa.row(`collection:${String(collection._id)}`).id, {
    title: "Mine",
  });
  w.raindrop.unlisted = new Set([collection._id]);
  w.raindrop.refuse(
    new RegExp(`^collection/${String(collection._id)}$`),
    403,
    undefined,
    2,
  );
  const key = `unreadable:collection:${String(collection._id)}`;
  for (let runs = 0; runs < 2; runs += 1) {
    await ok();
    expect(w.raindrop.writes()).toEqual([]);
    expect(w.harness.problems()).toHaveProperty(key);
  }
  w.raindrop.unlisted = new Set();
  await ok();
  expect(collection.title).toBe("Mine");
  expect(w.harness.problems()).toEqual({});
});

it("raises nothing for a collection that Raindrop refuses to show and nobody edited", async () => {
  const collection = w.raindrop.collection("First");
  await ok();
  w.raindrop.unlisted = new Set([collection._id]);
  w.raindrop.refuse(new RegExp(`^collection/${String(collection._id)}$`), 403);
  await ok();
  expect(w.harness.problems()).toEqual({});
});

it("keeps what a run for a change in Marfa read before Raindrop failed to answer", async () => {
  all = ["One", "Two"].map((title) => w.raindrop.bookmark(title));
  await ok();
  const running = w.begin({}, ["--every", "1h"]);
  await w.harness.clock.sleeping(defaultLookMs);
  for (const one of all) {
    w.marfa.edit(rowOf(one).id, { notes: "Mine" });
    w.raindrop.edit(one._id, { excerpt: "Theirs" });
  }
  w.raindrop.refuse(new RegExp(`^raindrop/${String(at(1)._id)}$`), 500);
  const runs = w.marfa.runs.length;
  await w.harness.clock.wake(defaultLookMs);
  await vi.waitFor(() => {
    expect(w.marfa.runs.at(runs)?.outcome).toBe("failed");
  });
  w.harness.stop();
  await running;
  expect(rowOf(at(0)).properties["description"]).toBe("Theirs");
  expect(w.raindrop.writes()).toEqual([]);
});

it("reaches every edit past the limit in later runs, though the first are always refused", async () => {
  all = Array.from({ length: editedPerRun + 30 }, (_, n) =>
    w.raindrop.bookmark(`Bookmark ${String(n)}`, { note: "First" }),
  );
  await ok();
  for (const one of all) w.marfa.edit(rowOf(one).id, { notes: "Mine" });
  w.raindrop.hidden = new Set(all.map((one) => one._id));
  const refused = all.slice(0, editedPerRun);
  w.raindrop.refuse(
    new RegExp(`^raindrop/(${refused.map((one) => one._id).join("|")})$`),
    403,
    undefined,
    Infinity,
  );
  restless();
  w.raindrop.bookmark("Changed");
  const before = w.raindrop.requests.length;
  await ok();
  expect(asked(before)).toEqual(refused.map((one) => String(one._id)));
  expect(w.raindrop.writes()).toEqual([]);
  const named = () =>
    Object.keys(w.harness.problems()).filter((key) =>
      key.startsWith("unreadable:"),
    );
  expect(named()).toHaveLength(editedPerRun);
  await ok();
  // One not asked about again keeps its condition.
  expect(named()).toHaveLength(editedPerRun);
  expect(all.map((one) => w.raindrop.bookmarks.get(one._id)?.note)).toEqual(
    all.map((_, n) => (n < editedPerRun ? "First" : "Mine")),
  );
}, 60_000);
