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

export interface Made {
  made: number;
  left: number;
  unwritten: number;
  error?: string;
}

export async function makeThumbnails(
  covers: Covers,
  write: (id: string, uri: string, address: string) => Promise<void>,
): Promise<Made> {
  const now = (): number => covers.now().getTime();
  const turns = thumbnailTurns(covers.waiting.keys(), covers.cursor);
  const failures = new Map<string, number>();
  let left = coversPerRun;
  let next = 0;
  const result: Made = { made: 0, left: 0, unwritten: 0 };
  let writing: Promise<unknown> = Promise.resolve();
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
        // The kit refuses a scoped write while another is in flight, so writes take turns while pictures are made in parallel.
        const turn = writing.then(() => write(id, got.uri, address));
        writing = turn.catch(() => undefined);
        try {
          await turn;
          result.made += 1;
        } catch (error) {
          covers.signal.throwIfAborted();
          result.unwritten += 1;
          result.error ??=
            error instanceof Error ? error.message : String(error);
        }
      } else if (got.state === "failed") {
        failures.set(host, (failures.get(host) ?? 0) + 1);
      }
    }
  };
  // Every worker, and so every write, ends before the pass, whose scope closes after it.
  const workers = await Promise.allSettled(
    Array.from({ length: pool }, worker),
  );
  const thrown = workers.find((one) => one.status === "rejected");
  if (thrown !== undefined) throw thrown.reason;
  covers.waiting.clear();
  return result;
}
