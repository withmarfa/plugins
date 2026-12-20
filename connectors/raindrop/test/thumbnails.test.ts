import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  thumbnailFetcher,
  thumbnailKey,
  thumbnailMadeFrom,
} from "@withmarfa/connector/thumbnails";
import { png } from "../../../scripts/proof/raindrop-stub.js";
import { stubPictures } from "../../../scripts/proof/raindrop-pictures.js";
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

const rowOf = (id: number) => {
  const found = w.marfa.rows.find(
    (one) => one.source_id === `bookmark:${String(id)}`,
  );
  if (found === undefined) throw new Error(`no row for ${String(id)}`);
  return found;
};

const thumbnailOf = (id: number): unknown => rowOf(id).properties["thumbnail"];

function covered(
  title: string,
  name: string,
  cover: Parameters<typeof w.raindrop.covers.set>[1] = { body: png() },
) {
  w.raindrop.covers.set(name, cover);
  return w.raindrop.bookmark(title, { cover: w.raindrop.coverUrl(name) });
}

const day = 24 * 60 * 60 * 1000;

function refusals(): Record<string, unknown> {
  const kept = w.harness.kept() as {
    state?: { library?: { thumbs?: Record<string, unknown> } };
  };
  return kept.state?.library?.thumbs ?? {};
}

describe("a bookmark's cover", () => {
  it("lands as the thumbnail, and the cover address stays as the image", async () => {
    const one = covered("One", "one.png");
    await ok();
    expect(thumbnailOf(one._id)).toEqual(
      expect.stringMatching(/^data:image\//),
    );
    expect(rowOf(one._id).properties["image_url"]).toBe(
      w.raindrop.coverUrl("one.png"),
    );
    expect(w.raindrop.coverRequests).toEqual(["one.png"]);
  });

  it("is not fetched again by a run, a sweep, an edit of the bookmark or a tag edit", async () => {
    const one = covered("One", "one.png");
    await ok();
    const made = thumbnailOf(one._id);
    await ok();
    w.raindrop.edit(one._id, { tags: ["a"], title: "Renamed" });
    await ok();
    w.harness.clock.advance(2 * day);
    await ok();
    expect(w.raindrop.coverRequests).toEqual(["one.png"]);
    expect(thumbnailOf(one._id)).toBe(made);
  });

  it("is made again when the cover address changes", async () => {
    const one = covered("One", "one.png");
    await ok();
    const first = thumbnailOf(one._id);
    w.raindrop.covers.set("two.png", { body: png(16, 8, 90) });
    w.raindrop.edit(one._id, { cover: w.raindrop.coverUrl("two.png") });
    await ok();
    expect(w.raindrop.coverRequests).toEqual(["one.png", "two.png"]);
    expect(thumbnailOf(one._id)).not.toBe(first);
    expect(thumbnailOf(one._id)).toEqual(
      expect.stringMatching(/^data:image\//),
    );
  });

  it("is made again, from the new cover, when a person changes the cover in Marfa", async () => {
    const one = covered("One", "one.png");
    await ok();
    w.raindrop.covers.set("two.png", { body: png(16, 8, 90) });
    const two = w.raindrop.coverUrl("two.png");
    w.marfa.edit(rowOf(one._id).id, { image_url: two });
    await ok();
    await ok();
    expect(w.raindrop.coverRequests).toEqual(["one.png", "two.png"]);
    expect(rowOf(one._id).properties["image_url"]).toBe(two);
    expect(thumbnailMadeFrom(String(thumbnailOf(one._id)))).toBe(
      thumbnailKey(two),
    );
  });

  it("does not put the old cover's picture on a bookmark whose cover a person changed while it was made", async () => {
    await w.close();
    const make = thumbnailFetcher(stubPictures());
    let during: (() => void) | undefined;
    w = await world({
      thumbnail: async (address, options) => {
        const made = await make(address, options);
        const edit = during;
        during = undefined;
        edit?.();
        return made;
      },
    });
    const one = covered("One", "one.png");
    w.raindrop.covers.set("two.png", { body: png(16, 8, 90) });
    const two = w.raindrop.coverUrl("two.png");
    during = () => {
      w.marfa.edit(rowOf(one._id).id, { image_url: two });
    };
    await ok();
    expect(rowOf(one._id).properties["image_url"]).toBe(two);
    expect(thumbnailOf(one._id)).toBeUndefined();
    await ok();
    await ok();
    expect(thumbnailMadeFrom(String(thumbnailOf(one._id)))).toBe(
      thumbnailKey(two),
    );
  });

  it("lands on every bookmark when their covers finish at the same moment", async () => {
    await w.close();
    const make = thumbnailFetcher(stubPictures());
    const names = ["one.png", "two.png", "three.png"];
    const held: (() => void)[] = [];
    w = await world({
      thumbnail: async (address, options) => {
        const made = await make(address, options);
        // Held until every cover is made, so their writes start in the same turn.
        await new Promise<void>((resolve) => {
          held.push(resolve);
          if (held.length === names.length) for (const go of held) go();
        });
        return made;
      },
    });
    const ones = names.map((name, at) =>
      covered(`Bookmark ${String(at)}`, name),
    );
    await ok();
    for (const one of ones) {
      expect(thumbnailOf(one._id)).toEqual(
        expect.stringMatching(/^data:image\//),
      );
    }
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });

  it("keeps the thumbnail of a bookmark in Trash and brings it back without a fetch", async () => {
    const one = covered("One", "one.png");
    await ok();
    const made = thumbnailOf(one._id);
    w.raindrop.toTrash(one._id);
    await ok();
    expect(thumbnailOf(one._id)).toBe(made);
    w.raindrop.move(one._id, 0);
    await ok();
    expect(thumbnailOf(one._id)).toBe(made);
    expect(w.raindrop.coverRequests).toEqual(["one.png"]);
  });

  it("leaves no thumbnail and no error where the cover is an SVG, and does not ask again", async () => {
    const one = covered("One", "one.svg", {
      type: "image/svg+xml",
      body: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    });
    await ok();
    expect(thumbnailOf(one._id)).toBeUndefined();
    await ok();
    w.raindrop.edit(one._id, { tags: ["a"] });
    await ok();
    expect(w.raindrop.coverRequests).toEqual(["one.svg"]);
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });

  it("leaves no thumbnail and no error where the cover is a 404, and asks again after a week", async () => {
    const one = covered("One", "gone.png", { status: 404 });
    await ok();
    expect(thumbnailOf(one._id)).toBeUndefined();
    await ok();
    expect(w.raindrop.coverRequests).toEqual(["gone.png"]);
    w.raindrop.covers.set("gone.png", { body: png() });
    w.harness.clock.advance(8 * day);
    await ok();
    expect(w.raindrop.coverRequests).toEqual(["gone.png", "gone.png"]);
    expect(thumbnailOf(one._id)).toEqual(
      expect.stringMatching(/^data:image\//),
    );
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });

  it("waits half an hour where the host failed, then asks again, and keeps the other bookmarks' thumbnails", async () => {
    const one = covered("One", "one.png", { status: 503 });
    const two = covered("Two", "two.png");
    await ok();
    expect(thumbnailOf(one._id)).toBeUndefined();
    expect(thumbnailOf(two._id)).toEqual(
      expect.stringMatching(/^data:image\//),
    );
    w.raindrop.covers.set("one.png", { body: png() });
    w.raindrop.edit(one._id, { tags: ["a"] });
    await ok();
    expect(thumbnailOf(one._id)).toBeUndefined();
    expect(
      w.raindrop.coverRequests.filter((name) => name === "one.png"),
    ).toHaveLength(1);
    w.harness.clock.advance(31 * 60 * 1000);
    w.raindrop.edit(one._id, { tags: ["b"] });
    await ok();
    expect(thumbnailOf(one._id)).toEqual(
      expect.stringMatching(/^data:image\//),
    );
    expect(
      w.raindrop.coverRequests.filter((name) => name === "two.png"),
    ).toHaveLength(1);
  });

  it("forgets a refused cover once a read of every bookmark no longer finds the bookmark", async () => {
    const one = covered("One", "one.svg", {
      type: "image/svg+xml",
      body: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    });
    const two = covered("Two", "two.svg", {
      type: "image/svg+xml",
      body: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    });
    await ok();
    expect(Object.keys(refusals()).sort()).toEqual(
      [String(one._id), String(two._id)].sort(),
    );
    w.raindrop.remove(one._id);
    w.harness.clock.advance(2 * day);
    await ok();
    expect(rowOf(one._id).state).toBe("archived");
    expect(Object.keys(refusals())).toEqual([String(two._id)]);
  });

  it("leaves no thumbnail and no error where the cover never answers", async () => {
    const one = covered("One", "slow.png", { hang: true });
    await ok();
    expect(thumbnailOf(one._id)).toBeUndefined();
    expect(rowOf(one._id).state).toBe("active");
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });

  it("stops asking a host that keeps failing, within the run", async () => {
    for (let at = 0; at < 8; at += 1) {
      covered(`Bookmark ${String(at)}`, `bad-${String(at)}.png`, {
        status: 500,
      });
    }
    await ok();
    expect(w.raindrop.coverRequests.length).toBeLessThan(8);
    expect(
      w.marfa.rows.filter((one) => one.type === "raindrop.bookmark"),
    ).toHaveLength(8);
  });

  it("is not fetched from an address that is not https and not this machine's", async () => {
    const one = w.raindrop.bookmark("One", {
      cover: "http://example.com/one.png",
    });
    await ok();
    expect(thumbnailOf(one._id)).toBeUndefined();
    expect(w.raindrop.coverRequests).toEqual([]);
    expect(Object.keys(w.harness.problems())).toEqual([]);
  });
});
