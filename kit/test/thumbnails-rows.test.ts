import { describe, expect, it } from "vitest";
import type { Picture } from "../src/pictures.js";
import {
  forgetRefusals,
  heldThumbnail,
  maxThumbnailRefusals,
  makeThumbnail,
  rowThumbnail,
  thumbnailFetcher,
  thumbnailKey,
  thumbnailFailureRetryMs,
  thumbnailRefusalHolds,
  thumbnailRefused,
  thumbnailRetryAfterMs,
  thumbnailTurns,
  withHeldThumbnail,
  type ThumbnailRefusals,
} from "../src/thumbnails.js";
import { jpeg, scene } from "./picture-fixtures.js";

const address = "https://img.example/a.jpg";
const source = jpeg(scene(800, 600));

async function thumbnail(): Promise<string> {
  const result = await makeThumbnail(source);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.uri;
}

/** A thumbnail step that answers with the next of `answers` and counts its
 *  fetches. */
function fetching(
  ...answers: (Picture | { reason: string; status?: number })[]
) {
  const seen: string[] = [];
  const make = thumbnailFetcher((asked) => {
    const answer = answers[Math.min(seen.length, answers.length - 1)];
    seen.push(asked);
    if (answer === undefined) throw new Error("no answer");
    return Promise.resolve(
      "ok" in answer
        ? answer
        : ({ ok: false, ...answer } as unknown as Picture),
    );
  });
  return { make, seen };
}

const picture = (url = address): Picture => ({
  ok: true,
  bytes: source,
  mime_type: "image/jpeg",
  width: 800,
  height: 600,
  url,
});

describe("which refusals hold, and for how long", () => {
  it.each([
    ["svg", undefined, "address"],
    ["unsupported_type", undefined, "address"],
    ["undecodable", undefined, "address"],
    ["too_large_dimensions", undefined, "address"],
    ["not_a_picture", undefined, "address"],
    ["one_pixel", undefined, "address"],
    ["does_not_fit", undefined, "address"],
    ["invalid_address", undefined, "address"],
    ["not_https", undefined, "address"],
    ["tracker", undefined, "address"],
    ["private_address", undefined, "later"],
    ["too_many_redirects", undefined, "later"],
    ["too_large", undefined, "later"],
    ["bad_status", 404, "later"],
    ["bad_status", 410, "later"],
    ["bad_status", 403, "later"],
    ["bad_status", 408, "soon"],
    ["bad_status", 425, "soon"],
    ["bad_status", 429, "soon"],
    ["bad_status", 500, "soon"],
    ["bad_status", 503, "soon"],
    ["bad_status", undefined, "soon"],
    ["timed_out", undefined, "soon"],
    ["fetch_failed", undefined, "soon"],
  ] as const)("%s (status %s) holds %s", (reason, status, holds) => {
    expect(thumbnailRefusalHolds(reason, status)).toBe(holds);
  });
});

describe("the thumbnail a row holds, for an entry of the row", () => {
  it("is the row's own while the entry's image is the address it was made from", async () => {
    const uri = await thumbnail();
    const held = { image: address, thumbnail: uri };
    expect(heldThumbnail(address, held)).toBe(uri);
    const entry = { properties: { image_url: address, title: "A" } };
    expect(withHeldThumbnail(entry, held)).toEqual({
      properties: { image_url: address, title: "A", thumbnail: uri },
    });
  });

  it("is left out for another address, for no address, for a row with none, and for one Marfa would refuse", async () => {
    const uri = await thumbnail();
    const held = { image: address, thumbnail: uri };
    const other = { properties: { image_url: "https://img.example/b.jpg" } };
    expect(withHeldThumbnail(other, held)).toBe(other);
    const none = { properties: { title: "A" } };
    expect(withHeldThumbnail(none, held)).toBe(none);
    const entry = { properties: { image_url: address } };
    expect(withHeldThumbnail(entry, undefined)).toBe(entry);
    expect(withHeldThumbnail(entry, { image: address })).toBe(entry);
    expect(withHeldThumbnail(entry, { thumbnail: uri })).toBe(entry);
    expect(
      withHeldThumbnail(entry, {
        image: address,
        thumbnail: "https://img.example/t.jpg",
      }),
    ).toBe(entry);
  });
});

describe("a row's thumbnail", () => {
  it("is the row's own, fetching nothing, while the address is the one it was made from", async () => {
    const uri = await thumbnail();
    const { make, seen } = fetching(picture());
    const refusals: ThumbnailRefusals = {};
    expect(
      await rowThumbnail("row", address, {
        held: { image: address, thumbnail: uri },
        refusals,
        make,
      }),
    ).toEqual({ state: "held", uri });
    expect(seen).toEqual([]);
  });

  it("is made when the row holds none or the address has changed, and the row's refusal ends", async () => {
    const { make, seen } = fetching(picture());
    const refusals: ThumbnailRefusals = {
      row: { key: thumbnailKey("https://img.example/old.jpg") },
    };
    const uri = await thumbnail();
    const first = await rowThumbnail("row", address, { refusals, make });
    expect(first.state).toBe("made");
    const second = await rowThumbnail("row", address, {
      held: { image: "https://img.example/old.jpg", thumbnail: uri },
      refusals,
      make,
    });
    expect(second.state).toBe("made");
    expect(seen).toEqual([address, address]);
    expect(refusals).toEqual({});
  });

  it("passes the picture options on", async () => {
    let seen: unknown;
    const make = thumbnailFetcher((_asked, options) => {
      seen = options;
      return Promise.resolve(picture());
    });
    const signal = new AbortController().signal;
    await rowThumbnail("row", address, {
      refusals: {},
      picture: { signal },
      make,
    });
    expect(seen).toEqual({ signal });
  });

  it("remembers a refusal that comes again for the address, and fetches nothing the next time", async () => {
    const { make, seen } = fetching({ reason: "svg" });
    const refusals: ThumbnailRefusals = {};
    expect(await rowThumbnail("row", address, { refusals, make })).toEqual({
      state: "refused",
    });
    expect(refusals).toEqual({
      row: { key: thumbnailKey(address), at: expect.any(String) as string },
    });
    expect(thumbnailRefused("row", address, refusals)).toBe(true);
    expect(await rowThumbnail("row", address, { refusals, make })).toEqual({
      state: "refused",
    });
    expect(seen).toEqual([address]);
  });

  it("tries a new address for a row whose old one was refused, and forgets the refusal when it is made", async () => {
    const { make, seen } = fetching({ reason: "svg" }, picture());
    const refusals: ThumbnailRefusals = {};
    await rowThumbnail("row", address, { refusals, make });
    const next = "https://img.example/b.jpg";
    expect(thumbnailRefused("row", next, refusals)).toBe(false);
    expect((await rowThumbnail("row", next, { refusals, make })).state).toBe(
      "made",
    );
    expect(seen).toEqual([address, next]);
    expect(refusals).toEqual({});
  });

  it("keeps a host's answer about the picture for a week, and asks again after", async () => {
    let now = Date.parse("2026-12-01T00:00:00Z");
    const { make, seen } = fetching({ reason: "bad_status", status: 404 });
    const refusals: ThumbnailRefusals = {};
    const ask = () =>
      rowThumbnail("row", address, { refusals, make, now: () => now });
    expect(await ask()).toEqual({ state: "refused" });
    expect(refusals["row"]?.until).toBe("2026-12-08T00:00:00.000Z");
    now += thumbnailRetryAfterMs - 1;
    expect(await ask()).toEqual({ state: "refused" });
    expect(seen).toHaveLength(1);
    now += 1;
    expect(thumbnailRefused("row", address, refusals, () => now)).toBe(false);
    expect(await ask()).toEqual({ state: "refused" });
    expect(seen).toHaveLength(2);
    expect(refusals["row"]?.until).toBe("2026-12-15T00:00:00.000Z");
  });

  it.each([
    [{ reason: "bad_status", status: 503 }],
    [{ reason: "bad_status", status: 429 }],
    [{ reason: "timed_out" }],
    [{ reason: "fetch_failed" }],
  ])(
    "waits a short while after a failure that may pass (%o), then asks again",
    async (answer) => {
      let now = Date.parse("2026-12-01T00:00:00Z");
      const { make, seen } = fetching(answer);
      const refusals: ThumbnailRefusals = {};
      const ask = () =>
        rowThumbnail("row", address, { refusals, make, now: () => now });
      expect(await ask()).toEqual({ state: "failed", ...answer });
      expect(refusals["row"]?.until).toBe("2026-12-01T00:30:00.000Z");
      now += thumbnailFailureRetryMs - 1;
      expect(await ask()).toEqual({ state: "refused" });
      expect(seen).toHaveLength(1);
      now += 1;
      expect(await ask()).toEqual({ state: "failed", ...answer });
      expect(seen).toHaveLength(2);
    },
  );

  it("asks again at once for a failed row whose address changed", async () => {
    const { make, seen } = fetching({ reason: "timed_out" }, picture());
    const refusals: ThumbnailRefusals = {};
    await rowThumbnail("row", address, { refusals, make });
    const next = "https://img.example/b.jpg";
    expect((await rowThumbnail("row", next, { refusals, make })).state).toBe(
      "made",
    );
    expect(seen).toEqual([address, next]);
    expect(refusals).toEqual({});
  });

  it("makes the thumbnail again when the one the row holds is not one Marfa takes", async () => {
    const { make, seen } = fetching(picture());
    const result = await rowThumbnail("row", address, {
      held: { image: address, thumbnail: "https://img.example/t.jpg" },
      refusals: {},
      make,
    });
    expect(result.state).toBe("made");
    expect(seen).toEqual([address]);
  });
});

describe("the refusals kept", () => {
  it("are capped, the oldest going first, whether they are refusals or failures", async () => {
    let now = Date.parse("2026-12-01T00:00:00Z");
    const { make } = fetching({ reason: "svg" });
    const refusals: ThumbnailRefusals = {};
    for (let n = 0; n < maxThumbnailRefusals + 5; n += 1) {
      now += 1000;
      await rowThumbnail(
        `row-${String(n)}`,
        `https://img.example/${String(n)}`,
        {
          refusals,
          make,
          now: () => now,
        },
      );
    }
    const kept = Object.keys(refusals);
    expect(kept).toHaveLength(maxThumbnailRefusals);
    expect(kept).not.toContain("row-0");
    expect(kept).not.toContain("row-4");
    expect(kept).toContain("row-5");
    expect(kept).toContain(`row-${String(maxThumbnailRefusals + 4)}`);
  });

  it("drop the oldest by when they were kept, not by their order or their names", async () => {
    let now = Date.parse("2026-12-01T00:00:00Z");
    const { make } = fetching({ reason: "svg" });
    // Whole-number names sort first in any object, whenever they came.
    const refusals: ThumbnailRefusals = {};
    for (let n = 0; n < maxThumbnailRefusals; n += 1)
      refusals[String(n)] = {
        key: "k",
        at: new Date(now + (maxThumbnailRefusals - n) * 1000).toISOString(),
      };
    now += (maxThumbnailRefusals + 10) * 1000;
    await rowThumbnail("new", "https://img.example/new", {
      refusals,
      make,
      now: () => now,
    });
    expect(Object.keys(refusals)).toHaveLength(maxThumbnailRefusals);
    expect(refusals).toHaveProperty("new");
    // The oldest was the last whole number, kept first.
    expect(refusals).not.toHaveProperty(String(maxThumbnailRefusals - 1));
    expect(refusals).toHaveProperty("0");
  });

  it("are cut to the cap when rows are forgotten, for a record kept before", () => {
    const refusals: ThumbnailRefusals = {};
    const keep = new Set<string>();
    for (let n = 0; n < maxThumbnailRefusals + 3; n += 1) {
      refusals[`row-${String(n)}`] = {
        key: "k",
        at: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString(),
      };
      keep.add(`row-${String(n)}`);
    }
    forgetRefusals(refusals, keep);
    expect(Object.keys(refusals)).toHaveLength(maxThumbnailRefusals);
    expect(refusals).not.toHaveProperty("row-0");
    expect(refusals).toHaveProperty("row-3");
  });
});

describe("the refusals kept for the rows held", () => {
  it("forget the rows that are not", () => {
    const refusals: ThumbnailRefusals = {
      a: { key: "k" },
      b: { key: "k" },
      c: { key: "k", until: "2026-12-01T00:00:00.000Z" },
    };
    forgetRefusals(refusals, new Set(["b"]));
    expect(Object.keys(refusals)).toEqual(["b"]);
  });
});

describe("whose turn a row has", () => {
  const ids = ["d", "a", "c", "b"];

  it("starts at the first row in the order of the keys when there is no cursor", () => {
    expect(thumbnailTurns(ids, undefined)).toEqual(["a", "b", "c", "d"]);
  });

  it("starts after the cursor and wraps round to the rows before it", () => {
    expect(thumbnailTurns(ids, "b")).toEqual(["c", "d", "a", "b"]);
    expect(thumbnailTurns(ids, "d")).toEqual(["a", "b", "c", "d"]);
  });

  it("starts after the place of a cursor whose row has gone", () => {
    expect(thumbnailTurns(ids, "bb")).toEqual(["c", "d", "a", "b"]);
    expect(thumbnailTurns(ids, "z")).toEqual(["a", "b", "c", "d"]);
  });

  it("takes a cursor that is not a key as none, and gives each row once", () => {
    expect(thumbnailTurns(ids, 7)).toEqual(["a", "b", "c", "d"]);
    expect(thumbnailTurns(["a", "a", "b"], "a")).toEqual(["b", "a"]);
  });

  it("reaches every row within as many runs as the turns divide the rows into", () => {
    const rows = Array.from({ length: 23 }, (_, n) => `row-${String(n)}`);
    const reached = new Set<string>();
    let cursor: string | undefined;
    for (let run = 0; run < Math.ceil(rows.length / 5); run += 1) {
      const turn = thumbnailTurns(rows, cursor).slice(0, 5);
      for (const id of turn) reached.add(id);
      cursor = turn.at(-1);
    }
    expect(reached.size).toBe(rows.length);
  });
});
