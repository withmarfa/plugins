import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StubBookmark } from "../../../scripts/proof/raindrop-stub.js";
import { unsettledAsks } from "../src/read.js";
import { world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

function row(key: string) {
  const found = w.marfa.rows.find((one) => one.source_id === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
}

const bookmarkRow = (bookmark: StubBookmark) =>
  row(`bookmark:${String(bookmark._id)}`);

function bookmarks() {
  return w.marfa.rows.filter((one) => one.type === "raindrop.bookmark");
}

function collectionOf(bookmark: StubBookmark): string[] {
  return w.marfa
    .targetsOf(bookmarkRow(bookmark).id, "in-collection")
    .map((id) => String(w.marfa.byId(id).properties["collection_id"]));
}

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

function library(size: number): StubBookmark[] {
  return Array.from({ length: size }, (_, at) =>
    w.raindrop.bookmark(`Bookmark ${String(at)}`),
  );
}

const hour = 60 * 60 * 1000;
const day = 24 * hour;

function listings(from: number) {
  return w.raindrop.requests
    .slice(from)
    .filter((one) => one.method === "GET" && one.path.startsWith("raindrops/"));
}

describe("the first import", () => {
  it("writes collections nested as Raindrop nests them, bookmarks in them, Unsorted and Trash, and highlights", async () => {
    const reading = w.raindrop.collection("Reading", { color: "#ff0000" });
    const papers = w.raindrop.collection("Papers", {
      parent: { $id: reading._id },
      sort: 3,
    });
    const blank = w.raindrop.collection("");
    const lost = w.raindrop.collection("Lost child", {
      parent: { $id: 99_999 },
    });
    w.raindrop.groups = [
      { title: "Work", collections: [blank._id] },
      { title: "Home", collections: [reading._id] },
    ];
    const article = w.raindrop.bookmark("An article", {
      collection: { $id: papers._id },
      excerpt: "Its summary",
      note: "My note",
      cover: "https://example.com/cover.png",
      cache: { status: "ready" },
      reminder: { date: "2026-12-24T09:00:00.000Z" },
    });
    const loose = w.raindrop.bookmark("Loose");
    const binned = w.raindrop.bookmark("Binned", {
      collection: { $id: -99 },
    });
    const broken = w.raindrop.bookmark("Broken link", {
      link: "http://exa mple.com/",
    });
    const shared = w.raindrop.bookmark("Saved by a friend", {
      creatorRef: { _id: 77, fullName: "A Friend" },
    });
    const yellow = w.raindrop.highlight(article._id, "A passage", "yellow");
    const teal = w.raindrop.highlight(article._id, "Another", "teal");

    await ok();

    expect(row(`collection:${String(reading._id)}`).properties).toMatchObject({
      title: "Reading",
      collection_id: String(reading._id),
      raindrop_account: String(w.raindrop.account),
      color: "#ff0000",
      position: 0,
      group: "Home",
      public: false,
      shared: false,
      access_level: 4,
    });
    const papersRow = row(`collection:${String(papers._id)}`);
    expect(papersRow.properties["position"]).toBe(3);
    expect(papersRow.properties["group"]).toBeUndefined();
    expect(
      w.marfa.targetsOf(
        row(`collection:${String(reading._id)}`).id,
        "parent-of",
      ),
    ).toEqual([papersRow.id]);
    expect(row(`collection:${String(blank._id)}`).properties).toMatchObject({
      title: "Untitled collection",
      original_values: { title: "" },
      group: "Work",
    });
    expect(w.harness.problems()).toHaveProperty(
      `collection-parent-missing:${String(lost._id)}`,
    );

    expect(bookmarkRow(article).properties).toMatchObject({
      raindrop_id: String(article._id),
      url: article.link,
      title: "An article",
      description: "Its summary",
      notes: "My note",
      image_url: "https://example.com/cover.png",
      raindrop_type: "link",
      copy_status: "ready",
      reminder_at: "2026-12-24T09:00:00.000Z",
      broken: false,
      domain: "example.com",
      in_trash: false,
    });
    expect(bookmarkRow(article).properties["saved_by"]).toBeUndefined();
    expect(collectionOf(article)).toEqual([String(papers._id)]);
    expect(collectionOf(loose)).toEqual([]);
    expect(bookmarkRow(loose).state).toBe("active");

    expect(bookmarkRow(binned).state).toBe("archived");
    expect(bookmarkRow(binned).properties["in_trash"]).toBe(true);

    expect(bookmarkRow(broken).state).toBe("active");
    expect(bookmarkRow(broken).properties["url"]).toBeUndefined();
    expect(bookmarkRow(broken).properties["original_values"]).toEqual({
      url: "http://exa mple.com/",
    });
    expect(bookmarkRow(shared).properties["saved_by"]).toBe("A Friend");

    const yellowRow = row(`highlight:${yellow._id}`);
    expect(yellowRow.properties).toMatchObject({
      text: "A passage",
      color: "yellow",
      raindrop_color: "yellow",
      highlight_id: yellow._id,
    });
    expect(w.marfa.targetsOf(yellowRow.id, "excerpt-of")).toEqual([
      bookmarkRow(article).id,
    ]);
    const tealRow = row(`highlight:${teal._id}`);
    expect(tealRow.properties["color"]).toBeUndefined();
    expect(tealRow.properties["raindrop_color"]).toBe("teal");
  });

  it("reads nothing more on a run where Raindrop says nothing changed", async () => {
    library(3);
    await ok();
    const before = w.raindrop.requests.length;
    await ok();
    const asked = w.raindrop.requests.slice(before).map((one) => one.path);
    expect(asked).not.toContain("raindrops/0");
    expect(asked).toContain("user/stats");
  });
});

describe("a read of what changed", () => {
  it("carries an edit, a move, a move to Trash and a return from it", async () => {
    const box = w.raindrop.collection("Box");
    const [a, b, c] = library(3) as [StubBookmark, StubBookmark, StubBookmark];
    w.raindrop.move(c._id, -99);
    await ok();
    expect(bookmarkRow(c).state).toBe("archived");

    w.raindrop.edit(a._id, { title: "A, renamed" });
    w.raindrop.move(b._id, box._id);
    w.raindrop.move(c._id, box._id);
    await ok();
    expect(bookmarkRow(a).properties["title"]).toBe("A, renamed");
    expect(collectionOf(b)).toEqual([String(box._id)]);
    expect(bookmarkRow(c).state).toBe("active");
    expect(bookmarkRow(c).properties["in_trash"]).toBe(false);
    expect(collectionOf(c)).toEqual([String(box._id)]);

    w.raindrop.toTrash(b._id);
    await ok();
    expect(bookmarkRow(b).state).toBe("archived");
    expect(bookmarkRow(b).properties["in_trash"]).toBe(true);
    // Raindrop no longer names the collection of a bookmark in Trash, so the row keeps it.
    expect(collectionOf(b)).toEqual([String(box._id)]);
    const before = w.raindrop.requests.length;
    w.raindrop.edit(a._id, { title: "A, again" });
    await ok();
    expect(bookmarkRow(a).properties["title"]).toBe("A, again");
    const pages = listings(before);
    expect(pages.map((one) => one.path)).toEqual([
      "raindrops/0",
      "raindrops/-99",
    ]);
    for (const one of pages) {
      expect(one.query["sort"]).toBe("-lastUpdate");
      expect(one.query["search"]).toBeUndefined();
    }
  });

  it("reads a bookmark made a moment ago, which Raindrop's search does not find yet", async () => {
    library(3);
    await ok();
    w.raindrop.indexSearch();
    const made = w.raindrop.bookmark("Just made");
    const before = w.raindrop.requests.length;
    await ok();
    expect(bookmarkRow(made).state).toBe("active");
    expect(bookmarkRow(made).properties["title"]).toBe("Just made");
    for (const one of listings(before)) {
      expect(one.query["search"]).toBeUndefined();
    }
  });

  it("reads a move to Trash from the front of Trash, newest first", async () => {
    const [a] = library(3) as [StubBookmark];
    await ok();
    w.raindrop.indexSearch();
    const before = w.raindrop.requests.length;
    w.raindrop.toTrash(a._id);
    await ok();
    const trashPages = listings(before).filter(
      (one) => one.path === "raindrops/-99",
    );
    expect(trashPages.map((one) => one.query["sort"])).toEqual(["-lastUpdate"]);
    expect(bookmarkRow(a).state).toBe("archived");
    expect(bookmarkRow(a).properties["in_trash"]).toBe(true);
  });

  it("reads back only to the bookmarks older than the last read, less the overlap", async () => {
    const now = w.harness.clock.now().getTime();
    w.raindrop.setClock(new Date(now - 6 * hour).toISOString());
    const all = library(200);
    await ok();
    w.raindrop.setClock(new Date(now).toISOString());
    const [old] = all as [StubBookmark];
    w.raindrop.edit(old._id, { title: "Edited" });
    const read = w.raindrop.pages().length;
    await ok();
    expect(w.raindrop.pages().slice(read)).toEqual(["0:0", "-99:0"]);
    expect(bookmarkRow(old).properties["title"]).toBe("Edited");
  });

  it("reads again what pages that moved during the read left out", async () => {
    const now = w.harness.clock.now().getTime();
    w.raindrop.setClock(new Date(now - 6 * hour).toISOString());
    const all = library(120);
    await ok();
    w.raindrop.setClock(new Date(now).toISOString());
    const made = Array.from({ length: 60 }, (_, at) =>
      w.raindrop.bookmark(`Made ${String(at)}`),
    );
    // Before the second page, two deletions shift it by one and an edit moves an old bookmark to the front.
    const [old] = all as [StubBookmark];
    const [shifted, newest, next] = [made[9], made[59], made[58]] as [
      StubBookmark,
      StubBookmark,
      StubBookmark,
    ];
    let changed = false;
    w.raindrop.beforePage = (space, page) => {
      if (changed || space !== 0 || page !== 1) return;
      changed = true;
      w.raindrop.remove(newest._id);
      w.raindrop.remove(next._id);
      w.raindrop.edit(old._id, { title: "Edited during the read" });
    };
    const read = w.raindrop.pages().length;
    await ok();
    expect(changed).toBe(true);
    expect(bookmarkRow(old).properties["title"]).toBe("Edited during the read");
    expect(bookmarkRow(shifted).state).toBe("active");
    expect(w.raindrop.pages().slice(read)).toEqual([
      "0:0",
      "0:1",
      "-99:0",
      "0:0",
      "0:1",
      "-99:0",
    ]);
  });

  it("stops reading again after three reads Raindrop changed under, sends no change over what it missed, and reads from the same point on the next run", async () => {
    const now = w.harness.clock.now().getTime();
    w.raindrop.setClock(new Date(now - 2 * day).toISOString());
    const [quiet] = library(1) as [StubBookmark];
    w.raindrop.setClock(new Date(now - 6 * hour).toISOString());
    library(10);
    await ok();
    w.raindrop.setClock(new Date(now).toISOString());
    const [edited] = library(1) as [StubBookmark];
    w.marfa.edit(bookmarkRow(quiet).id, { title: "Marfa" });
    const added: StubBookmark[] = [];
    w.raindrop.beforePage = (space, page) => {
      if (space === -99 && page === 0) {
        added.push(w.raindrop.bookmark(`Added ${String(added.length)}`));
      }
    };
    const read = w.raindrop.pages().length;
    await ok();
    expect(w.raindrop.pages().slice(read)).toEqual([
      "0:0",
      "-99:0",
      "0:0",
      "-99:0",
      "0:0",
      "-99:0",
    ]);
    expect(w.harness.lines.join("\n")).toContain(
      "Raindrop changed during each of 3 reads of what changed",
    );
    expect(quiet.title).toBe("Bookmark 0");
    w.raindrop.beforePage = undefined;
    w.raindrop.setClock(new Date(now + 2 * hour).toISOString());
    w.raindrop.edit(edited._id, { title: "Edited later" });
    w.harness.clock.advance(hour);
    await ok();
    expect(quiet.title).toBe("Marfa");
    expect(bookmarkRow(edited).properties["title"]).toBe("Edited later");
    expect(added.map((one) => bookmarkRow(one).state)).toEqual([
      "active",
      "active",
      "active",
    ]);
  });

  it("reads a backlog of 3,000 changed bookmarks in pages of 50", async () => {
    const now = w.harness.clock.now().getTime();
    w.raindrop.setClock(new Date(now - 5 * day).toISOString());
    const all = library(3000);
    await ok();
    for (const one of all) w.raindrop.edit(one._id, { title: "Changed" });
    const before = w.raindrop.requests.length;
    await ok();
    const asked = w.raindrop.requests.slice(before);
    const pages = listings(before);
    expect(pages.filter((one) => one.path === "raindrops/0")).toHaveLength(61);
    expect(pages.every((one) => one.query["perpage"] === "50")).toBe(true);
    expect(asked.filter((one) => one.path.startsWith("raindrop/"))).toEqual([]);
    expect(asked.length).toBeLessThanOrEqual(70);
    expect(
      bookmarks().filter((one) => one.properties["title"] === "Changed"),
    ).toHaveLength(3000);
  }, 120_000);

  it("archives a highlight removed from its bookmark, and keeps one Raindrop still lists", async () => {
    const [a] = library(1) as [StubBookmark];
    const kept = w.raindrop.highlight(a._id, "Kept");
    const dropped = w.raindrop.highlight(a._id, "Dropped");
    await ok();
    w.raindrop.edit(a._id, {
      highlights: a.highlights.filter((one) => one._id !== dropped._id),
    });
    await ok();
    expect(row(`highlight:${dropped._id}`).state).toBe("archived");
    expect(row(`highlight:${kept._id}`).state).toBe("active");
  });

  it("archives a collection Raindrop deleted, with those nested in it, and their bookmarks as in Trash", async () => {
    const parent = w.raindrop.collection("Parent");
    const child = w.raindrop.collection("Child", {
      parent: { $id: parent._id },
    });
    const keep = w.raindrop.collection("Keep");
    const inside = w.raindrop.bookmark("Inside", {
      collection: { $id: child._id },
    });
    await ok();
    w.raindrop.removeCollection(parent._id);
    await ok();
    expect(row(`collection:${String(parent._id)}`).state).toBe("archived");
    expect(row(`collection:${String(child._id)}`).state).toBe("archived");
    expect(row(`collection:${String(keep._id)}`).state).toBe("active");
    expect(bookmarkRow(inside).state).toBe("archived");
    expect(bookmarkRow(inside).properties["in_trash"]).toBe(true);
  });

  it("leaves a collection both listings leave out while Raindrop still answers for it", async () => {
    const odd = w.raindrop.collection("Odd");
    w.raindrop.collection("Other");
    await ok();
    w.raindrop.unlisted.add(odd._id);
    await ok();
    expect(row(`collection:${String(odd._id)}`).state).toBe("active");
    expect(w.raindrop.requests.map((one) => one.path)).toContain(
      `collection/${String(odd._id)}`,
    );
    w.raindrop.collections.delete(odd._id);
    await ok();
    expect(row(`collection:${String(odd._id)}`).state).toBe("archived");
  });
});

describe("the sweep", () => {
  it("archives a bookmark deleted for good, with its highlights, on the run after", async () => {
    const [a, b] = library(2) as [StubBookmark, StubBookmark];
    const mark = w.raindrop.highlight(a._id, "Gone with it");
    w.raindrop.highlight(b._id, "Stays");
    await ok();
    w.raindrop.remove(a._id);
    await ok();
    expect(bookmarkRow(a).state).toBe("archived");
    expect(row(`highlight:${mark._id}`).state).toBe("archived");
    expect(bookmarkRow(b).state).toBe("active");
  });

  it("runs once a day, reading every bookmark", async () => {
    library(2);
    await ok();
    w.harness.clock.advance(day + 1000);
    const before = w.raindrop.requests.length;
    await ok();
    const listed = w.raindrop.requests
      .slice(before)
      .filter((one) => one.path.startsWith("raindrops/"));
    expect(listed.map((one) => one.query["search"])).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("keeps every bookmark of a listing shorter than Raindrop's count, and says so", async () => {
    const all = library(4);
    await ok();
    w.raindrop.hidden = new Set(all.map((one) => one._id));
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(bookmarks().every((one) => one.state === "active")).toBe(true);
    expect(w.harness.problems()).toHaveProperty("sweep-unsettled");
    w.raindrop.hidden = new Set();
    await ok();
    expect(w.harness.problems()).not.toHaveProperty("sweep-unsettled");
  });

  it("archives what Raindrop says is gone and keeps what it fails to answer, then archives it on the next run", async () => {
    const [a, b, c] = library(3) as [StubBookmark, StubBookmark, StubBookmark];
    await ok();
    w.raindrop.remove(a._id);
    w.raindrop.remove(b._id);
    w.raindrop.refuse(new RegExp(`^raindrop/${String(b._id)}$`), 503);
    expect(await w.once()).not.toBe(0);
    expect(bookmarkRow(a).state).toBe("archived");
    expect(bookmarkRow(b).state).toBe("active");
    await ok();
    expect(bookmarkRow(b).state).toBe("archived");
    expect(bookmarkRow(c).state).toBe("active");
  });

  it("archives a highlight removed on a page the sweep read before it stopped", async () => {
    const [first] = library(130) as [StubBookmark];
    const dropped = w.raindrop.highlight(first._id, "Dropped");
    const kept = w.raindrop.highlight(first._id, "Kept");
    await ok();
    w.raindrop.edit(first._id, {
      highlights: first.highlights.filter((one) => one._id !== dropped._id),
    });
    w.harness.clock.advance(day + 1000);
    const reached = w.raindrop.hold(/^raindrops\/0\?.*page=2/);
    const running = w.begin();
    await reached;
    w.harness.stop();
    await running;
    await ok();
    expect(row(`highlight:${dropped._id}`).state).toBe("archived");
    expect(row(`highlight:${kept._id}`).state).toBe("active");
  });

  it("archives the highlights of a bookmark in Trash once Trash is emptied", async () => {
    const [a, b] = library(3) as [StubBookmark, StubBookmark];
    const mark = w.raindrop.highlight(a._id, "Marked");
    w.raindrop.highlight(b._id, "Stays");
    w.raindrop.toTrash(a._id);
    await ok();
    expect(bookmarkRow(a).state).toBe("archived");
    expect(row(`highlight:${mark._id}`).state).toBe("active");
    w.raindrop.remove(a._id);
    await ok();
    expect(row(`highlight:${mark._id}`).state).toBe("archived");
  });

  it("takes up a stopped sweep a page early, and ends with every bookmark once", async () => {
    const all = library(130);
    const reached = w.raindrop.hold(/^raindrops\/0\?.*page=2/);
    const running = w.begin();
    await reached;
    w.harness.stop();
    await running;
    const read = w.raindrop.pages();
    expect(read).toEqual(["0:0", "0:1", "0:2"]);
    expect(bookmarks()).toHaveLength(100);

    await ok();
    expect(w.raindrop.pages().slice(read.length)).toEqual([
      "0:1",
      "0:2",
      "-99:0",
    ]);
    expect(bookmarks()).toHaveLength(130);
    expect(new Set(bookmarks().map((one) => one.source_id)).size).toBe(130);
    expect(bookmarks().every((one) => one.state === "active")).toBe(true);
    expect(all).toHaveLength(130);
  });

  it("ends a sweep during which bookmarks are added, deleted and moved to Trash with each once and none archived wrongly", async () => {
    const all = library(120);
    await ok();
    // all[3] is deleted after the first page and all[60] before its page, so later pages shift.
    const [early, later, binned, late] = [
      all[3],
      all[60],
      all[10],
      all[110],
    ] as [StubBookmark, StubBookmark, StubBookmark, StubBookmark];
    let added: StubBookmark[] = [];
    w.raindrop.beforePage = (space, page) => {
      if (space !== 0 || page !== 1 || added.length > 0) return;
      w.raindrop.remove(early._id);
      w.raindrop.remove(later._id);
      w.raindrop.toTrash(binned._id);
      w.raindrop.toTrash(late._id);
      added = [w.raindrop.bookmark("New one"), w.raindrop.bookmark("New two")];
    };
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(bookmarkRow(later).state).toBe("archived");
    for (const one of [binned, late]) {
      expect(bookmarkRow(one).state).toBe("archived");
      expect(bookmarkRow(one).properties["in_trash"]).toBe(true);
    }
    for (const one of added) expect(bookmarkRow(one).state).toBe("active");
    const wrongly = bookmarks().filter((one) => {
      const held = w.raindrop.bookmarks.get(
        Number(one.properties["raindrop_id"]),
      );
      return (
        one.state !== "active" &&
        held !== undefined &&
        held.collection.$id !== -99
      );
    });
    expect(wrongly).toEqual([]);
    expect(bookmarks()).toHaveLength(122);
    expect(new Set(bookmarks().map((one) => one.source_id)).size).toBe(122);
    // Listed before it was deleted: the pass is read again, since Raindrop changed during it.
    expect(bookmarkRow(early).state).toBe("archived");
    expect(bookmarks().filter((one) => one.state === "active")).toHaveLength(
      118,
    );
  });

  it("reads a sweep again when a bookmark it listed is deleted and another added, though the counts match", async () => {
    const [, , gone] = library(102) as [
      StubBookmark,
      StubBookmark,
      StubBookmark,
    ];
    await ok();
    const added: StubBookmark[] = [];
    w.raindrop.beforePage = (space, page) => {
      if (space !== 0 || page !== 1 || added.length > 0) return;
      w.raindrop.remove(gone._id);
      added.push(w.raindrop.bookmark("Added"));
    };
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(bookmarkRow(gone).state).toBe("archived");
    expect(added.map((one) => bookmarkRow(one).state)).toEqual(["active"]);
    expect(bookmarks().filter((one) => one.state === "active")).toHaveLength(
      102,
    );
  });

  it("archives what Raindrop answers 404 for though Raindrop changes during every pass", async () => {
    const [first] = library(60) as [StubBookmark];
    await ok();
    w.raindrop.remove(first._id);
    let n = 0;
    w.raindrop.beforePage = (space, page) => {
      if (space === 0 && page === 1) {
        n += 1;
        w.raindrop.bookmark(`Added ${String(n)}`);
      }
    };
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(n).toBe(3);
    expect(w.harness.problems()).toHaveProperty("sweep-unsettled");
    expect(bookmarkRow(first).state).toBe("archived");
    expect(bookmarks().filter((one) => one.state === "active")).toHaveLength(
      62,
    );
  });

  it("archives what is gone in a 20-page library that changes during each pass", async () => {
    const all = library(20 * 50);
    await ok();
    const [gone] = all.slice(500) as [StubBookmark];
    w.raindrop.remove(gone._id);
    // During each pass, a bookmark on a page it already read is deleted for good, which moves every later bookmark back a place.
    const deleted: StubBookmark[] = [];
    w.raindrop.beforePage = (space, page) => {
      if (space !== 0 || page !== 10) return;
      const one = all[100 + deleted.length];
      if (one === undefined) return;
      deleted.push(one);
      w.raindrop.remove(one._id);
    };
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(deleted).toHaveLength(3);
    expect(w.harness.problems()).toHaveProperty("sweep-unsettled");
    expect(bookmarkRow(gone).state).toBe("archived");
    // Each was listed before it was deleted, and passed by the next pass.
    expect(deleted.slice(0, 2).map((one) => bookmarkRow(one).state)).toEqual([
      "archived",
      "archived",
    ]);
    const wrongly = bookmarks().filter(
      (one) =>
        one.state !== "active" &&
        w.raindrop.bookmarks.has(Number(one.properties["raindrop_id"])),
    );
    expect(wrongly).toEqual([]);
    w.raindrop.beforePage = undefined;
    await ok();
    const [, , last] = deleted as [StubBookmark, StubBookmark, StubBookmark];
    expect(bookmarkRow(last).state).toBe("archived");
    expect(w.harness.problems()).not.toHaveProperty("sweep-unsettled");
  }, 120_000);

  it("asks about a bounded number of bookmarks after a pass that does not add up", async () => {
    const all = library(400);
    await ok();
    w.raindrop.hidden = new Set(all.map((one) => one._id));
    w.harness.clock.advance(day + 1000);
    await ok();
    const asked = w.raindrop.requests.filter((one) =>
      one.path.startsWith("raindrop/"),
    );
    expect(asked).toHaveLength(unsettledAsks);
    expect(bookmarks().every((one) => one.state === "active")).toBe(true);
  });

  it("settles a sweep taken up after Raindrop changed while it was stopped", async () => {
    const all = library(130);
    await ok();
    w.harness.clock.advance(day + 1000);
    const reached = w.raindrop.hold(/^raindrops\/0\?.*page=2/);
    const running = w.begin();
    await reached;
    w.harness.stop();
    await running;
    const [first] = all as [StubBookmark];
    w.raindrop.edit(first._id, { title: "Edited" });
    const read = w.raindrop.pages().length;
    await ok();
    expect(w.raindrop.pages().slice(read)).toEqual(["0:1", "0:2", "-99:0"]);
    expect(w.harness.problems()).not.toHaveProperty("sweep-unsettled");
  });
});

describe("the account and the token", () => {
  it("stops with exit 4 and writes nothing for a token of another account", async () => {
    library(2);
    await ok();
    const before = structuredClone(w.marfa.rows);
    w.raindrop.userId = 999;
    w.raindrop.bookmark("Theirs");
    expect(await w.once()).toBe(4);
    expect(w.marfa.rows).toEqual(before);
  });

  it("stops with exit 4 on a token Raindrop refuses, and never names it", async () => {
    expect(await w.once({ raindrop_token: "wrong-token-value" })).toBe(4);
    expect(w.harness.lines.join("\n")).not.toContain("wrong-token-value");
    expect(w.marfa.rows).toEqual([]);
  });

  it.each([
    [
      "an address that is not https",
      { raindrop_api_url: "http://example.com/" },
    ],
    ["a pace of zero", { raindrop_requests_per_minute: 0 }],
  ])("stops with exit 4 on %s", async (_, settings) => {
    expect(await w.once(settings)).toBe(4);
    expect(w.raindrop.requests).toEqual([]);
  });
});

describe("Raindrop's rate limit", () => {
  it("waits as Retry-After says, then goes on", async () => {
    library(1);
    w.raindrop.refuse(/^user\/stats/, 429, { "Retry-After": "7" });
    const running = w.begin();
    await w.harness.clock.wake(7000);
    expect(await running).toBe(0);
    expect(bookmarks()).toHaveLength(1);
  });

  it("waits until x-ratelimit-reset where there is no Retry-After", async () => {
    library(1);
    const reset = Math.floor(w.harness.clock.now().getTime() / 1000) + 30;
    w.raindrop.refuse(/^collections\/childrens/, 429, {
      "x-ratelimit-reset": String(reset),
    });
    const running = w.begin();
    await w.harness.clock.wake(30_000);
    expect(await running).toBe(0);
    expect(bookmarks()).toHaveLength(1);
  });
});
