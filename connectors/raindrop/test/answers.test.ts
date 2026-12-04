import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Row } from "../../../kit/test/scripted-server.js";
import type { StubBookmark } from "../../../scripts/proof/raindrop-stub.js";
import { world, type World } from "./world.js";

let w: World;

beforeEach(async () => {
  w = await world();
});

afterEach(async () => {
  await w.close();
});

async function ok(settings?: Record<string, unknown>): Promise<void> {
  const code = await w.once(settings);
  expect(code, JSON.stringify(w.harness.lastRun())).toBe(0);
}

const rowOf = (key: string): Row => {
  const found = w.marfa.rows.find((one) => one.source_id === key);
  if (found === undefined) throw new Error(`no row ${key}`);
  return found;
};

const bookmarkRow = (one: StubBookmark): Row =>
  rowOf(`bookmark:${String(one._id)}`);

const day = 24 * 60 * 60 * 1000;

describe("what proves that Raindrop has no such thing", () => {
  it("is not a 200 that names no collection", async () => {
    const odd = w.raindrop.collection("Odd");
    await ok();
    w.raindrop.unlisted.add(odd._id);
    w.raindrop.refuse(
      new RegExp(`^collection/${String(odd._id)}$`),
      200,
      undefined,
      1,
      { result: true },
    );
    expect(await w.once()).not.toBe(0);
    expect(rowOf(`collection:${String(odd._id)}`).state).toBe("active");
    await ok();
    expect(rowOf(`collection:${String(odd._id)}`).state).toBe("active");
  });

  it("is not a 200 that names no bookmark, nor one that only says 404 in its body", async () => {
    const [a, b] = [w.raindrop.bookmark("A"), w.raindrop.bookmark("B")];
    w.raindrop.bookmark("C");
    await ok();
    w.raindrop.remove(a._id);
    w.raindrop.remove(b._id);
    w.raindrop.refuse(
      new RegExp(`^raindrop/${String(a._id)}$`),
      200,
      undefined,
      1,
      { result: true },
    );
    w.raindrop.refuse(
      new RegExp(`^raindrop/${String(b._id)}$`),
      200,
      undefined,
      1,
      { result: false, status: 404 },
    );
    w.harness.clock.advance(day + 1000);
    expect(await w.once()).not.toBe(0);
    expect(bookmarkRow(a).state).toBe("active");
    expect(bookmarkRow(b).state).toBe("active");
    expect(await w.once()).not.toBe(0);
    expect([bookmarkRow(a).state, bookmarkRow(b).state]).toContain("active");
    await ok();
    expect(bookmarkRow(a).state).toBe("archived");
    expect(bookmarkRow(b).state).toBe("archived");
  });

  it("is not a page of bookmarks that holds no list", async () => {
    w.raindrop.bookmark("A");
    w.raindrop.refuse(/^raindrops\/0\?/, 200, undefined, 1, { result: true });
    expect(await w.once()).not.toBe(0);
    await ok();
    expect(
      w.marfa.rows.filter((one) => one.type === "raindrop.bookmark"),
    ).toHaveLength(1);
  });

  it("is not a page that holds no list while a collection is emptied, which is then not deleted", async () => {
    const top = w.raindrop.collection("Top");
    const inside = w.raindrop.bookmark("Inside", {
      collection: { $id: top._id },
    });
    await ok();
    w.raindrop.stuck.add(inside._id);
    w.raindrop.refuse(
      new RegExp(`^raindrops/${String(top._id)}\\?`),
      200,
      undefined,
      1,
      { result: true },
    );
    w.marfa.trash(rowOf(`collection:${String(top._id)}`).id);
    await w.once();
    expect(w.raindrop.writes()).not.toContain(
      `DELETE collection/${String(top._id)}`,
    );
    expect(w.raindrop.collections.has(top._id)).toBe(true);
  });
});

describe("a 403", () => {
  it("on one bookmark's edit refuses that edit alone, and the run sends the next", async () => {
    const [one, two] = [w.raindrop.bookmark("One"), w.raindrop.bookmark("Two")];
    await ok();
    w.raindrop.refuse(new RegExp(`^PUT raindrop/${String(one._id)}$`), 403);
    w.marfa.edit(bookmarkRow(one).id, { title: "One, renamed" });
    w.marfa.edit(bookmarkRow(two).id, { title: "Two, renamed" });
    const code = await w.once();
    expect(code).not.toBe(4);
    expect(w.raindrop.bookmarks.get(two._id)?.title).toBe("Two, renamed");
    expect(w.raindrop.bookmarks.get(one._id)?.title).toBe("One");
    expect(JSON.stringify(w.harness.problems())).toContain("403");
  });

  it("on one bookmark a sweep asks about keeps that bookmark, and the run archives the next", async () => {
    const [a, b] = [w.raindrop.bookmark("A"), w.raindrop.bookmark("B")];
    w.raindrop.bookmark("C");
    await ok();
    w.raindrop.remove(a._id);
    w.raindrop.remove(b._id);
    w.raindrop.refuse(new RegExp(`^raindrop/${String(a._id)}$`), 403);
    w.harness.clock.advance(day + 1000);
    await ok();
    expect(bookmarkRow(a).state).toBe("active");
    expect(bookmarkRow(b).state).toBe("archived");
  });

  it("on the account stops the run with exit 4", async () => {
    w.raindrop.bookmark("One");
    w.raindrop.refuse(/^user$/, 403);
    expect(await w.once()).toBe(4);
    expect(w.marfa.rows).toEqual([]);
  });
});
