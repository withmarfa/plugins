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

export const thumbnailField = "thumbnail";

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

export interface SourceRow {
  readonly id: string;
  readonly canonical?: string;
  readonly state: string;
  readonly image?: string;
  readonly thumbnail?: string;
}

export type SourceRows = Map<string, SourceRow>;

function keep(rows: SourceRows, row: SourceRow): void {
  rows.set(row.id, row);
  if (row.canonical !== undefined) rows.set(row.canonical, row);
}

function forget(rows: SourceRows, row: SourceRow): void {
  rows.delete(row.id);
  if (row.canonical !== undefined) rows.delete(row.canonical);
}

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

// A write clears what it leaves out, so a row has the image and thumbnail its entry carried. A row in the bin stays there; one archived is restored by a write of its entry.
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

function archived(rows: SourceRows, keys: readonly string[]): void {
  for (const key of keys) {
    const row = rows.get(key);
    if (row?.state === "active") keep(rows, { ...row, state: "archived" });
  }
}

// Another address, or none, leaves it out, so the write clears it and the pass makes a new one.
export function withThumbnail<
  T extends { source_id?: string; properties: Record<string, unknown> },
>(entry: T, rows: SourceRows): T {
  const held = [entry.source_id, entry.properties["canonical_key"]]
    .map((key) => (typeof key === "string" ? rows.get(key) : undefined))
    .find((one) => one !== undefined);
  return withHeldThumbnail(entry, held?.thumbnail);
}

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

// A refusal that will come again is kept until the source's image changes (a host's answer a week, a failure that may pass half an hour). Pictures are fetched from public hosts only.
export async function makeThumbnails(
  context: Context,
  options: {
    rows: SourceRows;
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
  // Each row is held under two keys.
  const byId = new Map<string, SourceRow>();
  for (const row of options.rows.values()) byId.set(row.id, row);
  // Each run starts after the source the last one ended on, so sources behind many refused still have their turn.
  for (const id of thumbnailTurns(byId.keys(), options.cursor)) {
    const row = byId.get(id);
    if (row?.image === undefined) continue;
    const { image, thumbnail } = row;
    if (heldThumbnail(image, thumbnail) !== undefined) continue;
    seen.add(id);
    // A refusal is kept for a source in the bin or archived too, which brings no new look when it comes back.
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
      thumbnail,
      refusals,
      now,
      ...(options.make !== undefined && { make: options.make }),
      picture: { privateHosts: new Set(), signal: context.signal },
    });
    if (got.state === "refused") result.refused += 1;
    if (got.state !== "made") continue;
    // A person may have changed the image while the picture was fetched.
    await context.derive(
      sourceType.id,
      [id],
      { [thumbnailField]: got.uri },
      { when: { image_url: image } },
    );
    keep(options.rows, { ...row, thumbnail: got.uri });
    result.made += 1;
  }
  forgetRefusals(refusals, seen);
  return result;
}
