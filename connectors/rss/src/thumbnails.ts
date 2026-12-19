import type { RunContext, SettingsDeclaration } from "@withmarfa/connector";
import type { PrivateHosts } from "@withmarfa/connector/network";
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

export const maxThumbnailsPerRun = 50;
// A fetch that has begun may take up to 30 seconds more.
export const maxThumbnailMs = 5 * 60 * 1000;

type Context = Pick<RunContext<SettingsDeclaration>, "derive" | "signal">;

export interface Thumbnailed {
  made: number;
  refused: number;
  left: number;
  refusals: ThumbnailRefusals;
  cursor?: string;
}

// A thumbnail is kept while the image's address is the one it was made from, since each write of an entry carries it only then.
export async function makeThumbnails(
  context: Context,
  options: {
    privateHosts: PrivateHosts;
    rows: Map<string, Kept>;
    refusals: Readonly<ThumbnailRefusals>;
    cursor?: unknown;
    now?: () => number;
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
  // Each run starts after the entry the last one ended on, so entries behind many refused still have their turn.
  for (const id of thumbnailTurns(options.rows.keys(), options.cursor)) {
    const held = options.rows.get(id);
    const image = held?.image;
    if (held === undefined || image === undefined) continue;
    if (heldThumbnail(image, held.thumbnail) !== undefined) continue;
    seen.add(id);
    // A refusal is kept for an entry in the bin or archived too, which brings no new look when it comes back.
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
