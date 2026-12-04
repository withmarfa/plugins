import type { Entry } from "@withmarfa/connector";
import {
  heldThumbnail,
  rowThumbnail,
  thumbnailRefused,
  thumbnailTurns,
  withHeldThumbnail,
  type thumbnailFromAddress,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";

const pool = 4;
// So a first read of a large library shares its time with the rest of the run.
export const coversPerRun = 500;
// Failures that may pass, from one host, before it is left alone this run.
const hostFailures = 3;

export interface Cover {
  readonly id: string;
  readonly entry: Entry;
  readonly trashed: boolean;
}

export interface Covers {
  readonly make: typeof thumbnailFromAddress;
  readonly signal: AbortSignal;
  readonly now: () => Date;
  readonly refusals: ThumbnailRefusals;
  cursor: string | undefined;
  readonly waiting: Map<string, { address: string; thumbnail?: string }>;
}

// An entry without `image_url` clears the thumbnail, so each entry carries the one its row holds.
export function heldThumbnails(
  covers: Covers,
  list: readonly Cover[],
  held: ReadonlyMap<string, string>,
): Entry[] {
  return list.map((cover) => {
    const row = held.get(cover.id);
    const address = cover.entry.properties["image_url"];
    if (typeof address === "string" && !cover.trashed) {
      if (heldThumbnail(address, row) !== undefined) {
        Reflect.deleteProperty(covers.refusals, cover.id);
        covers.waiting.delete(cover.id);
      } else {
        covers.waiting.set(cover.id, {
          address,
          ...(row !== undefined && { thumbnail: row }),
        });
      }
    } else {
      covers.waiting.delete(cover.id);
    }
    return withHeldThumbnail(cover.entry, row);
  });
}

export async function makeThumbnails(
  covers: Covers,
  write: (id: string, uri: string, address: string) => Promise<void>,
): Promise<{ made: number; left: number }> {
  const now = (): number => covers.now().getTime();
  const turns = thumbnailTurns(covers.waiting.keys(), covers.cursor);
  const failures = new Map<string, number>();
  let left = coversPerRun;
  let next = 0;
  const result = { made: 0, left: 0 };
  const worker = async (): Promise<void> => {
    for (;;) {
      covers.signal.throwIfAborted();
      const id = turns[next];
      next += 1;
      if (id === undefined) return;
      const cover = covers.waiting.get(id);
      if (cover === undefined) continue;
      const { address, thumbnail } = cover;
      if (thumbnailRefused(id, address, covers.refusals, now)) continue;
      const host = URL.parse(address)?.host ?? address;
      if (left <= 0 || (failures.get(host) ?? 0) >= hostFailures) {
        result.left += 1;
        continue;
      }
      left -= 1;
      covers.cursor = id;
      const got = await rowThumbnail(id, address, {
        thumbnail,
        refusals: covers.refusals,
        now,
        make: covers.make,
        picture: { signal: covers.signal },
      });
      if (got.state === "made" || got.state === "held") {
        await write(id, got.uri, address);
        result.made += 1;
      } else if (got.state === "failed") {
        failures.set(host, (failures.get(host) ?? 0) + 1);
      }
    }
  };
  await Promise.all(Array.from({ length: pool }, worker));
  covers.waiting.clear();
  return result;
}
