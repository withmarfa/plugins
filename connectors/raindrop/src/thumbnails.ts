import type { Entry } from "@withmarfa/connector";
import {
  heldThumbnail,
  rowThumbnail,
  thumbnailRefused,
  thumbnailTurns,
  withHeldThumbnail,
  type HeldThumbnail,
  type thumbnailFromAddress,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";

/** Covers fetched at once. */
const pool = 4;
/** The most covers a run asks for, so a first read of a large library shares
 *  its time with the rest of the run. */
export const coversPerRun = 500;
/** Failures that may pass, from one host, before it is left alone this run. */
const hostFailures = 3;

export interface Cover {
  readonly id: string;
  readonly entry: Entry;
  /** In Trash: a thumbnail is kept, never made. */
  readonly trashed: boolean;
}

/** What one run keeps of the covers: the refusals, the cursor of the turns,
 *  and the covers it listed that are still to be made. */
export interface Covers {
  readonly make: typeof thumbnailFromAddress;
  readonly signal: AbortSignal;
  readonly now: () => Date;
  readonly refusals: ThumbnailRefusals;
  /** The bookmark the last turn was given to, kept for the next run. */
  cursor: string | undefined;
  /** By bookmark: the cover's address and what the row holds. */
  readonly waiting: Map<string, { address: string; held?: HeldThumbnail }>;
}

/**
 * Puts in each bookmark's entry the thumbnail its row holds while its
 * `image_url` is the cover's address, since an entry without one clears it,
 * and keeps each cover without a thumbnail to be made after the read.
 */
export function heldThumbnails(
  covers: Covers,
  list: readonly Cover[],
  held: ReadonlyMap<string, HeldThumbnail>,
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
          ...(row !== undefined && { held: row }),
        });
      }
    } else {
      covers.waiting.delete(cover.id);
    }
    return withHeldThumbnail(cover.entry, row);
  });
}

/**
 * Makes the thumbnails of the covers the read kept waiting, in the kit's
 * turns from the cursor, so covers behind many that are refused still have
 * their turn, and hands each one made to `write`. A cover is not fetched
 * where a refusal is kept for its address, or the run's budget, or its
 * host's, is spent. One that cannot give a thumbnail raises no condition.
 */
export async function makeThumbnails(
  covers: Covers,
  write: (id: string, uri: string) => Promise<void>,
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
      const { address, held } = cover;
      if (thumbnailRefused(id, address, covers.refusals, now)) continue;
      const host = URL.parse(address)?.host ?? address;
      if (left <= 0 || (failures.get(host) ?? 0) >= hostFailures) {
        result.left += 1;
        continue;
      }
      left -= 1;
      covers.cursor = id;
      const got = await rowThumbnail(id, address, {
        held,
        refusals: covers.refusals,
        now,
        make: covers.make,
        picture: { signal: covers.signal },
      });
      if (got.state === "made" || got.state === "held") {
        await write(id, got.uri);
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
