import { describe, expect, it } from "vitest";
import type { Log } from "@withmarfa/connector";
import {
  endpoint,
  type RaindropBookmark,
  type RaindropClient,
} from "../src/client.js";
import { Files, maxQueued } from "../src/files.js";
import { progressOf, type Progress } from "../src/progress.js";
import { maxCandidates } from "../src/read.js";
import { pack } from "../src/seen.js";

// The kit's cap on a connector's state.
const stateCap = 512 * 1024;

const silent = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  condition: () => undefined,
  unreached: () => undefined,
} as unknown as Log;

// `count` distinct ids spread over Raindrop's range, the worst case for packing.
function spread(count: number): number[] {
  const ids = new Set<number>();
  let seed = 7;
  while (ids.size < count) {
    seed = (seed * 48271) % 2147483647;
    ids.add(1_000_000_000 + (seed % 1_000_000_000));
  }
  return [...ids];
}

describe("the state at 100,000 bookmarks", () => {
  it("stays well under the kit's cap with every list full", async () => {
    const library = spread(100_000);
    const files = new Files({
      client: {} as unknown as RaindropClient,
      account: "1",
      now: () => new Date("2026-12-01T00:00:00Z"),
      api: endpoint("https://api.raindrop.io/rest/v1/"),
      max: 1024 ** 3,
      pro: true,
      copies: true,
      uploads: true,
      kept: undefined,
    });
    const bookmarks: RaindropBookmark[] = library.map((id) => ({
      _id: id,
      title: `Bookmark ${String(id)}`,
      collection: { $id: 1 },
      cache: { status: "ready", size: 1000, created: "2026-01-01T00:00:00Z" },
      file: { name: `${String(id)}.pdf`, size: 1000, type: "application/pdf" },
    }));
    await files.offer(
      {
        log: silent,
        inspect: () => Promise.resolve({ items: [], tombstones: [] }),
      },
      bookmarks,
    );
    const queued = files.state();
    expect(queued?.more).toBe(true);
    const retries = Object.fromEntries(
      library
        .slice(0, 500)
        .map((id) => [
          `copy:${String(id)}`,
          { n: 9, due: "2026-12-02T00:00:00.000Z" },
        ]),
    );
    const thumbs = Object.fromEntries(
      library.slice(0, 1000).map((id) => [
        String(id),
        {
          key: "thumb1:0123456789abcdef:refusal1",
          until: "2026-12-02T00:00:00.000Z",
        },
      ]),
    );
    const progress: Progress = {
      account: "1234567",
      read: {
        at: "2026-12-01T00:00:00.000Z",
        all: 100_000,
        trash: 5_000,
        changed: "2026-12-01T00:00:00.000Z",
      },
      swept: "2026-12-01T00:00:00.000Z",
      sweep: {
        started: {
          at: "2026-12-01T00:00:00.000Z",
          all: 100_000,
          trash: 5_000,
          changed: "2026-12-01T00:00:00.000Z",
        },
        space: 0,
        page: 1999,
        pass: 2,
        listed: [99_950, 0],
        cursor: Date.parse("2026-11-30T00:00:00.000Z"),
        candidates: pack(new Set(library.slice(0, maxCandidates))) ?? "",
        more: true,
      },
      mark: "x".repeat(2000),
      ...(queued !== undefined && {
        files: { ...queued, retries },
      }),
      thumbs,
    };
    const size = JSON.stringify({ library: progress }).length;
    expect(size).toBeLessThan(stateCap / 2);
    const read = progressOf(JSON.parse(JSON.stringify(progress)));
    expect(read.sweep?.candidates).toBe(progress.sweep?.candidates);
    expect(read.files?.copies).toBe(queued?.copies);
    expect(read.thumbs).toEqual(thumbs);
    expect(maxQueued).toBe(5000);
  });
});
