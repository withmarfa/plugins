import type { RunContext, SettingsDeclaration } from "@withmarfa/connector";
import {
  forgetRefusals,
  heldThumbnail,
  rowThumbnail,
  thumbnailFromAddress,
  thumbnailRefused,
  thumbnailTurns,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { privateHostsFor, type Kept } from "./pictures.js";
import rssEntry from "./rss.entry.json" with { type: "json" };

/** At most this many thumbnails are made in one run, so a feed read for the
 *  first time fills in over a few runs. */
export const maxThumbnailsPerRun = 50;
/** No thumbnail is begun after the pass has run this long. A fetch that has
 *  begun may take up to 30 seconds more. */
export const maxThumbnailMs = 5 * 60 * 1000;

type Context = Pick<RunContext<SettingsDeclaration>, "derive" | "signal">;

export interface Thumbnailed {
  made: number;
  /** Entries whose image is refused, now or in an earlier run, for a reason
   *  that recurs. */
  refused: number;
  /** Entries still without a thumbnail that the run did not reach. */
  left: number;
  /** The refusals to keep for the next run, by the entry's `source_id`. */
  refusals: ThumbnailRefusals;
  /** The `source_id` of the last entry given a turn, to keep for the next
   *  run to start after; the last run's when this one gave none. */
  cursor?: string;
}

/**
 * Gives each active entry that has an image and no thumbnail one made from
 * the image. `rows` is the run's read of the entries, as `keptBy` gives it
 * and `wrote` has kept it, so the pass reads no row again. Each thumbnail it
 * makes is put in `rows`, and written only to an entry that still holds the
 * image it was made from. A thumbnail is kept while the image's address is
 * the one it was made from, since each write of an entry carries it only
 * then. A picture
 * that cannot be fetched or made leaves the entry without one and raises no
 * condition; a refusal that will come again is kept in `refusals` until the
 * entry's image changes (or, for a host's answer, for a week).
 */
export async function makeThumbnails(
  context: Context,
  options: {
    privateHosts: ReadonlySet<string>;
    rows: Map<string, Kept>;
    /** The refusals kept by the last run. */
    refusals: Readonly<ThumbnailRefusals>;
    /** The cursor kept by the last run, if any. */
    cursor?: unknown;
    /** The clock the pass is timed by, in milliseconds; for tests. */
    now?: () => number;
    /** The thumbnail step; for tests. */
    make?: typeof thumbnailFromAddress;
  },
): Promise<Thumbnailed> {
  const now = options.now ?? Date.now;
  const started = now();
  const refusals: ThumbnailRefusals = { ...options.refusals };
  const result: Thumbnailed = { made: 0, refused: 0, left: 0, refusals };
  if (typeof options.cursor === "string") result.cursor = options.cursor;
  const seen = new Set<string>();
  let attempted = 0;
  // Each run starts after the entry the last one ended on, so entries behind
  // many that are refused still have their turn.
  for (const id of thumbnailTurns(options.rows.keys(), options.cursor)) {
    const held = options.rows.get(id);
    const image = held?.image;
    if (held === undefined || image === undefined) continue;
    // A row with its thumbnail has no refusal to keep.
    if (heldThumbnail(image, held.thumbnail) !== undefined) continue;
    seen.add(id);
    // A refusal is kept for an entry in the bin or archived too, which
    // brings no new look when it comes back.
    if (thumbnailRefused(id, image, refusals, now)) {
      result.refused += 1;
      continue;
    }
    if (held.state !== "active") continue;
    if (attempted >= maxThumbnailsPerRun || now() - started >= maxThumbnailMs) {
      result.left += 1;
      continue;
    }
    attempted += 1;
    result.cursor = id;
    context.signal.throwIfAborted();
    const got = await rowThumbnail(id, image, {
      thumbnail: held.thumbnail,
      refusals,
      now,
      ...(options.make !== undefined && { make: options.make }),
      picture: {
        privateHosts: privateHostsFor(options.privateHosts, held.origin, image),
        signal: context.signal,
      },
    });
    if (got.state === "refused") result.refused += 1;
    if (got.state !== "made") continue;
    // A person may have changed the image while the picture was fetched.
    await context.derive(
      rssEntry.id,
      [id],
      { thumbnail: got.uri },
      { when: { image_url: image } },
    );
    options.rows.set(id, { ...held, thumbnail: got.uri });
    result.made += 1;
  }
  forgetRefusals(refusals, seen);
  return result;
}
