import type { Entry } from "@withmarfa/connector";
import {
  forgetRefusals,
  heldThumbnail,
  rowThumbnail,
  thumbnailFromAddress,
  thumbnailRefused,
  thumbnailTurns,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";

export const maxThumbnailsPerRun = 50;

export interface Picture {
  readonly type: string;
  readonly key: string;
  readonly image: string;
  /** The thumbnail the entry carries, made from this address. */
  readonly thumbnail: string | undefined;
  /** What the row held, which `rowThumbnail` may keep. */
  readonly held: string | undefined;
}

/** The pictures the entries name, with the thumbnail each already carries. */
export function picturesOf(
  type: string,
  entries: readonly Entry[],
  held: ReadonlyMap<
    string,
    { readonly properties: Readonly<Record<string, unknown>> }
  >,
): Picture[] {
  return entries.flatMap((entry) => {
    const image = entry.properties["image_url"];
    if (typeof image !== "string") return [];
    const thumbnail = entry.properties["thumbnail"];
    const was = held.get(entry.source_id)?.properties["thumbnail"];
    return [
      {
        type,
        key: entry.source_id,
        image,
        thumbnail:
          typeof thumbnail === "string"
            ? heldThumbnail(image, thumbnail)
            : undefined,
        held: typeof was === "string" ? was : undefined,
      },
    ];
  });
}

export interface Options {
  readonly now?: () => number;
  readonly make?: typeof thumbnailFromAddress;
}

export interface Tally {
  made: number;
  refused: number;
  left: number;
}

/**
 * Makes the thumbnails the rows lack, a few a run in turn, as Podcasts does:
 * the ones the first run could not reach, or that were refused, wait for later.
 */
export async function makeThumbnails(
  context: {
    readonly signal: AbortSignal;
    readonly derive: (
      type: string,
      keys: readonly string[],
      values: Readonly<Record<string, unknown>>,
      options?: { readonly when?: Readonly<Record<string, unknown>> },
    ) => Promise<void>;
  },
  pictures: readonly Picture[],
  kept: { refusals: ThumbnailRefusals; cursor: unknown },
  options: Options = {},
): Promise<Tally & { cursor: string | undefined }> {
  const now = options.now ?? Date.now;
  const tally: Tally = { made: 0, refused: 0, left: 0 };
  const byKey = new Map(pictures.map((one) => [one.key, one]));
  forgetRefusals(kept.refusals, new Set(byKey.keys()));
  const waiting = pictures.filter((one) => one.thumbnail === undefined);
  let fetched = 0;
  let cursor: string | undefined;
  for (const key of thumbnailTurns(
    waiting.map((one) => one.key),
    kept.cursor,
  )) {
    const one = byKey.get(key);
    if (one === undefined) continue;
    if (thumbnailRefused(key, one.image, kept.refusals, now)) {
      tally.refused += 1;
      continue;
    }
    if (fetched >= maxThumbnailsPerRun) {
      tally.left += 1;
      continue;
    }
    fetched += 1;
    cursor = key;
    context.signal.throwIfAborted();
    const got = await rowThumbnail(key, one.image, {
      ...(one.held !== undefined && { thumbnail: one.held }),
      refusals: kept.refusals,
      now,
      ...(options.make !== undefined && { make: options.make }),
      picture: { signal: context.signal },
    });
    if (got.state === "refused") tally.refused += 1;
    if (got.state === "made") {
      await context.derive(
        one.type,
        [key],
        { thumbnail: got.uri },
        { when: { image_url: one.image } },
      );
      tally.made += 1;
    }
  }
  return { ...tally, cursor: tally.left > 0 ? cursor : undefined };
}
