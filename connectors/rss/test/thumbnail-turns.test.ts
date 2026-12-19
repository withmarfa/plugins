import {
  thumbnailKey,
  thumbnailRefusalKey,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { describe, expect, it } from "vitest";
import { thumbnailFrom } from "../../../kit/test/picture-fixtures.js";
import { privateHosts } from "../src/feeds.js";
import { carrying, type Kept } from "../src/pictures.js";
import { makeThumbnails, maxThumbnailsPerRun } from "../src/thumbnails.js";

type Make = NonNullable<Parameters<typeof makeThumbnails>[1]["make"]>;

const uri = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")}`;

const good = "https://img.example/good.jpg";

const make: Make = (address) =>
  Promise.resolve(
    address === good
      ? {
          ok: true,
          changed: true as const,
          key: thumbnailKey(address),
          url: address,
          uri,
          mime_type: "image/jpeg",
          byte_length: 4,
          width: 4,
          height: 3,
        }
      : { ok: false, reason: "svg" },
  );

describe("the turns of the thumbnail pass", () => {
  it.each([1_100, 1_500, 2_500])(
    "reach a picture that can be made behind %i entries whose pictures are refused, run after run",
    async (refused) => {
      const rows = new Map<string, Kept>();
      for (let n = 0; n < refused; n += 1)
        rows.set(`entry-${String(n)}`, {
          image: `https://img.example/${String(n)}.svg`,
          state: "active",
        });
      rows.set("entry-good", { image: good, state: "active" });
      const derived: string[] = [];
      const context = {
        derive: (_type: string, keys: readonly string[]) => {
          derived.push(...keys);
          return Promise.resolve();
        },
        signal: new AbortController().signal,
      };
      let state: { refusals: ThumbnailRefusals; cursor?: string } = {
        refusals: {},
      };
      let clock = Date.parse("2026-12-01T00:00:00Z");
      const runs = Math.ceil((refused + 1) / maxThumbnailsPerRun) + 2;
      let made = 0;
      for (let run = 0; run < runs && made === 0; run += 1) {
        clock += 60_000;
        const now = clock;
        const done = await makeThumbnails(context, {
          privateHosts: privateHosts(undefined),
          rows,
          refusals: state.refusals,
          cursor: state.cursor,
          now: () => now,
          make,
        });
        made += done.made;
        state = {
          refusals: done.refusals,
          ...(done.cursor !== undefined && { cursor: done.cursor }),
        };
        expect(Object.keys(done.refusals).length).toBeLessThanOrEqual(1024);
      }
      expect(derived).toEqual(["entry-good"]);
      expect(rows.get("entry-good")?.thumbnail).toBe(uri);
      expect(state.cursor).toMatch(/^entry-/);
    },
    60_000,
  );
});

describe("a thumbnail and the picture it was made from", () => {
  const old = "https://img.example/old.jpg";

  it("is written only to an entry that still holds the address it was made from", async () => {
    const asked: unknown[] = [];
    const context = {
      derive: (
        _type: string,
        _keys: readonly string[],
        _values: unknown,
        options?: unknown,
      ) => {
        asked.push(options);
        return Promise.resolve();
      },
      signal: new AbortController().signal,
    };
    await makeThumbnails(context, {
      privateHosts: privateHosts(undefined),
      rows: new Map([["entry", { image: good, state: "active" }]]),
      refusals: {},
      make,
    });
    expect(asked).toEqual([{ when: { image_url: good } }]);
  });

  it("is not carried by an entry whose image is not the one it was made from, whatever the row holds", async () => {
    const stale = await thumbnailFrom(old);
    const kept = new Map<string, Kept>([
      ["entry", { image: good, thumbnail: stale, state: "active" }],
    ]);
    const [entry] = carrying(
      [{ source_id: "entry", properties: { image_url: good } }],
      kept,
      true,
    );
    expect(entry?.properties["thumbnail"]).toBeUndefined();
    const fresh = await thumbnailFrom(good);
    kept.set("entry", { image: good, thumbnail: fresh, state: "active" });
    const [again] = carrying(
      [{ source_id: "entry", properties: { image_url: good } }],
      kept,
      true,
    );
    expect(again?.properties["thumbnail"]).toBe(fresh);
  });
});

describe("a refusal kept by an earlier release", () => {
  const rowsOf = (count: number): Map<string, Kept> =>
    new Map(
      Array.from({ length: count }, (_, n) => [
        `entry-${String(n).padStart(3, "0")}`,
        { image: `https://img.example/${String(n)}.svg`, state: "active" },
      ]),
    );
  const context = {
    derive: () => Promise.resolve(),
    signal: new AbortController().signal,
  };

  it("is tried again within the run's limit, and held under the new key once refused again", async () => {
    const rows = rowsOf(maxThumbnailsPerRun + 5);
    const old: ThumbnailRefusals = Object.fromEntries(
      [...rows].map(([id, kept]) => [
        id,
        { key: thumbnailKey(kept.image ?? "") },
      ]),
    );
    const asked: string[] = [];
    const counting: Make = (address) => {
      asked.push(address);
      return make(address);
    };
    const first = await makeThumbnails(context, {
      privateHosts: privateHosts(undefined),
      rows,
      refusals: old,
      make: counting,
    });
    expect(asked).toHaveLength(maxThumbnailsPerRun);
    expect(first).toMatchObject({ made: 0, left: 5 });
    expect(Object.keys(first.refusals)).toHaveLength(rows.size);
    const retried = Object.entries(first.refusals).filter(
      ([id, one]) => one.key === thumbnailRefusalKey(rows.get(id)?.image ?? ""),
    );
    expect(retried).toHaveLength(maxThumbnailsPerRun);

    // The rest take the next run, and nothing already refused again is asked.
    asked.length = 0;
    const second = await makeThumbnails(context, {
      privateHosts: privateHosts(undefined),
      rows,
      refusals: first.refusals,
      cursor: first.cursor,
      make: counting,
    });
    expect(asked).toHaveLength(5);
    expect(second.left).toBe(0);
    asked.length = 0;
    await makeThumbnails(context, {
      privateHosts: privateHosts(undefined),
      rows,
      refusals: second.refusals,
      make: counting,
    });
    expect(asked).toEqual([]);
  });

  it("leaves a row whose thumbnail was made from its address alone", async () => {
    const address = "https://img.example/kept.jpg";
    const thumbnail = await thumbnailFrom(address);
    const asked: string[] = [];
    const derived: string[] = [];
    const done = await makeThumbnails(
      {
        derive: (_type: string, keys: readonly string[]) => {
          derived.push(...keys);
          return Promise.resolve();
        },
        signal: new AbortController().signal,
      },
      {
        privateHosts: privateHosts(undefined),
        rows: new Map<string, Kept>([
          ["entry", { image: address, thumbnail, state: "active" }],
        ]),
        refusals: { entry: { key: thumbnailKey(address) } },
        make: (picked) => {
          asked.push(picked);
          return make(picked);
        },
      },
    );
    expect(asked).toEqual([]);
    expect(derived).toEqual([]);
    expect(done).toMatchObject({ made: 0, refused: 0, left: 0 });
  });
});
