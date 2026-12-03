import {
  thumbnailKey,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { describe, expect, it } from "vitest";
import type { Kept } from "../src/pictures.js";
import { makeThumbnails, maxThumbnailsPerRun } from "../src/thumbnails.js";

type Make = NonNullable<Parameters<typeof makeThumbnails>[1]["make"]>;

/** A thumbnail Marfa takes: a JPEG data URI of canonical base64. */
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
      // New entries land at the end.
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
          privateHosts: new Set(),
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
      // What the cursor adds to the state is one key.
      expect(state.cursor).toMatch(/^entry-/);
    },
    60_000,
  );
});
