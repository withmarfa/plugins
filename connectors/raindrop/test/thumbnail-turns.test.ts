import {
  thumbnailKey,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { describe, expect, it } from "vitest";
import {
  coversPerRun,
  makeThumbnails,
  type Covers,
} from "../src/thumbnails.js";

/** A thumbnail Marfa takes: a JPEG data URI of canonical base64. */
const uri = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")}`;

const good = "https://good.example/cover.jpg";

const make: Covers["make"] = (address) =>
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

describe("the turns of the cover pass", () => {
  it.each([1_100, 1_500, 2_500])(
    "reach a cover that can be made behind %i bookmarks whose covers are refused, run after run",
    async (refused) => {
      const waiting = (): Covers["waiting"] => {
        const map: Covers["waiting"] = new Map();
        // Each refused cover has a host of its own, so no host is left alone.
        for (let n = 0; n < refused; n += 1)
          map.set(String(1_000_000 + n), {
            address: `https://h${String(n)}.example/cover.svg`,
          });
        // The newest bookmark has the largest id.
        map.set("9999999", { address: good });
        return map;
      };
      const made: string[] = [];
      let kept: { refusals: ThumbnailRefusals; cursor: string | undefined } = {
        refusals: {},
        cursor: undefined,
      };
      let clock = Date.parse("2026-12-01T00:00:00Z");
      const runs = Math.ceil((refused + 1) / coversPerRun) + 2;
      for (let run = 0; run < runs && made.length === 0; run += 1) {
        clock += 60_000;
        const at = clock;
        const covers: Covers = {
          make,
          signal: new AbortController().signal,
          now: () => new Date(at),
          refusals: { ...kept.refusals },
          cursor: kept.cursor,
          waiting: waiting(),
        };
        await makeThumbnails(covers, (id) => {
          made.push(id);
          return Promise.resolve();
        });
        kept = { refusals: covers.refusals, cursor: covers.cursor };
        expect(Object.keys(covers.refusals).length).toBeLessThanOrEqual(1024);
      }
      expect(made).toEqual(["9999999"]);
      expect(kept.cursor).toMatch(/^\d+$/);
    },
    60_000,
  );
});
