import type {
  Entry,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import {
  forgetRefusals,
  heldThumbnail,
  rowThumbnail,
  thumbnailFromAddress,
  thumbnailRefused,
  thumbnailTurns,
  withHeldThumbnail,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import { sourceType } from "./types.js";

/** The source's field the thumbnail is kept in: the media type's own. */
export const thumbnailField = "thumbnail";

/** At most this many thumbnails are made in one run, so an account read for
 *  the first time fills in over a few runs. */
export const maxThumbnailsPerRun = 50;
/** No thumbnail is begun after the pass has run this long. A fetch that has
 *  begun may take up to 30 seconds more. */
export const maxThumbnailMs = 5 * 60 * 1000;

type Context = Pick<RunContext<SettingsDeclaration>, "derive" | "signal">;

export interface Thumbnailed {
  made: number;
  /** Sources whose image is refused, now or in an earlier run, for a reason
   *  that recurs. */
  refused: number;
  /** Sources still without a thumbnail that the run did not reach. */
  left: number;
  /** The refusals to keep for the next run, by the source's `source_id`. */
  refusals: ThumbnailRefusals;
  /** The `source_id` of the last source given a turn, to keep for the next
   *  run to start after; the last run's when this one gave none. */
  cursor?: string;
}

/** What a source row holds that a write of the source and the thumbnail pass
 *  read. */
export interface SourceRow {
  /** The row's `source_id`. */
  readonly id: string;
  readonly canonical?: string;
  readonly state: string;
  /** The `image_url` the row holds, and the thumbnail made from it. */
  readonly image?: string;
  readonly thumbnail?: string;
}

/**
 * The run's one read of the source rows, each under its `source_id` and its
 * `canonical_key`. `carrying` keeps it true for what the run writes and
 * archives, so nothing reads the rows again.
 */
export type SourceRows = Map<string, SourceRow>;

function keep(rows: SourceRows, row: SourceRow): void {
  rows.set(row.id, row);
  if (row.canonical !== undefined) rows.set(row.canonical, row);
}

function forget(rows: SourceRows, row: SourceRow): void {
  rows.delete(row.id);
  if (row.canonical !== undefined) rows.delete(row.canonical);
}

/** The source rows, as a write of a source and the thumbnail pass read them. */
export async function heldSources(
  context: Pick<RunContext<SettingsDeclaration>, "held">,
): Promise<SourceRows> {
  const rows: SourceRows = new Map();
  for (const row of await context.held(sourceType.id, { state: "any" })) {
    if (row.source_id === undefined) continue;
    const image = row.properties["image_url"];
    const thumbnail = row.properties[thumbnailField];
    const canonical = row.properties["canonical_key"];
    keep(rows, {
      id: row.source_id,
      state: row.state,
      ...(typeof canonical === "string" && { canonical }),
      ...(typeof image === "string" && { image }),
      ...(typeof thumbnail === "string" && { thumbnail }),
    });
  }
  return rows;
}

/**
 * Brings `rows` to what the sources hold after a write of `written`, the
 * entries as they were sent: a row has the image and thumbnail its entry
 * carried, since a write clears what it leaves out, and a row the entry takes
 * over from another key is held under the new one. A row in the bin stays
 * there; one archived is restored by a write of its entry.
 */
function wrote(rows: SourceRows, written: readonly Entry[]): void {
  for (const entry of written) {
    const canonical = entry.properties["canonical_key"];
    const keys = [
      entry.source_id,
      ...(typeof canonical === "string" ? [canonical] : []),
      ...[entry.movedFrom ?? []].flat(),
    ];
    const was = keys
      .map((key) => rows.get(key))
      .find((row) => row !== undefined);
    for (const key of keys) {
      const old = rows.get(key);
      if (old !== undefined) forget(rows, old);
    }
    const image = entry.properties["image_url"];
    const thumbnail = entry.properties[thumbnailField];
    keep(rows, {
      id: entry.source_id,
      state: was?.state === "trashed" ? "trashed" : "active",
      ...(typeof canonical === "string" && { canonical }),
      ...(typeof image === "string" && { image }),
      ...(typeof thumbnail === "string" && { thumbnail }),
    });
  }
}

/** Marks the rows an archive names, by either key, as archived. */
function archived(rows: SourceRows, keys: readonly string[]): void {
  for (const key of keys) {
    const row = rows.get(key);
    if (row?.state === "active") keep(rows, { ...row, state: "archived" });
  }
}

/**
 * The entry with the thumbnail its row holds, only while the entry's image is
 * the address it was made from. Another address, or none, leaves it out, so
 * the write clears it and the thumbnail pass makes a new one.
 */
export function withThumbnail<
  T extends { source_id?: string; properties: Record<string, unknown> },
>(entry: T, rows: SourceRows): T {
  const held = [entry.source_id, entry.properties["canonical_key"]]
    .map((key) => (typeof key === "string" ? rows.get(key) : undefined))
    .find((one) => one !== undefined);
  return withHeldThumbnail(
    entry,
    held?.image === undefined
      ? undefined
      : {
          image: held.image,
          ...(held.thumbnail !== undefined && { thumbnail: held.thumbnail }),
        },
  );
}

/**
 * The context, with every write of a source through any of its scopes
 * carrying the thumbnail its row holds, and `rows` kept true for each write
 * and archive of a source. Everything else is the context's own.
 */
export function carrying<
  C extends {
    forScope: (
      name: string,
      options?: never,
    ) => {
      upsert(type: string, entries: readonly Entry[]): Promise<void>;
      archive(type: string, keys: readonly string[]): Promise<void>;
    };
  },
>(context: C, rows: SourceRows): C {
  const forScope = ((name: string, options?: never) => {
    const scope = context.forScope(name, options);
    return {
      ...scope,
      upsert: async (type: string, entries: readonly Entry[]) => {
        if (type !== sourceType.id) {
          await scope.upsert(type, entries);
          return;
        }
        const sent = entries.map((entry) => withThumbnail(entry, rows));
        await scope.upsert(type, sent);
        wrote(rows, sent);
      },
      archive: async (type: string, keys: readonly string[]) => {
        await scope.archive(type, keys);
        if (type === sourceType.id) archived(rows, keys);
      },
    };
  }) as C["forScope"];
  return { ...context, forScope };
}

/**
 * Gives each active source that has an image and no thumbnail one made from
 * the image. `rows` is the run's read of the sources, as `heldSources` gives
 * it and `carrying` has kept it, so the pass reads no row again; each
 * thumbnail it makes is put in `rows`. A picture that cannot be fetched or
 * made leaves the source without one and raises no condition; a refusal that
 * will come again is kept in `refusals` until the source's image changes (or,
 * for a host's answer, for a week, and for a failure that may pass, for half
 * an hour). Pictures are fetched from public hosts only.
 */
export async function makeThumbnails(
  context: Context,
  options: {
    rows: SourceRows;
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
  // Each row is held under two keys.
  const byId = new Map<string, SourceRow>();
  for (const row of options.rows.values()) byId.set(row.id, row);
  // Each run starts after the source the last one ended on, so sources behind
  // many that are refused still have their turn.
  for (const id of thumbnailTurns(byId.keys(), options.cursor)) {
    const row = byId.get(id);
    if (row?.image === undefined) continue;
    const { image } = row;
    const held = {
      image,
      ...(row.thumbnail !== undefined && { thumbnail: row.thumbnail }),
    };
    // A row with its thumbnail has no refusal to keep.
    if (heldThumbnail(image, held) !== undefined) continue;
    seen.add(id);
    // A refusal is kept for a source in the bin or archived too, which
    // brings no new look when it comes back.
    if (thumbnailRefused(id, image, refusals, now)) {
      result.refused += 1;
      continue;
    }
    if (row.state !== "active") continue;
    if (attempted >= maxThumbnailsPerRun || now() - started >= maxThumbnailMs) {
      result.left += 1;
      continue;
    }
    attempted += 1;
    result.cursor = id;
    context.signal.throwIfAborted();
    const got = await rowThumbnail(id, image, {
      held,
      refusals,
      now,
      ...(options.make !== undefined && { make: options.make }),
      picture: { privateHosts: new Set(), signal: context.signal },
    });
    if (got.state === "refused") result.refused += 1;
    if (got.state !== "made") continue;
    await context.derive(sourceType.id, [id], { [thumbnailField]: got.uri });
    keep(options.rows, { ...row, thumbnail: got.uri });
    result.made += 1;
  }
  forgetRefusals(refusals, seen);
  return result;
}
