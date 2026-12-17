import type { Entry, Item } from "@withmarfa/connector";
import { heldThumbnail } from "@withmarfa/connector/thumbnails";

// What a run needs of a held show or episode, so the rest of the row is not kept.
export interface Row {
  readonly state: string;
  readonly title?: string;
  readonly published?: string;
  readonly image?: string;
  readonly thumbnail?: string;
  readonly origin?: string;
  readonly hash?: string;
  readonly guid?: string;
  readonly chaptersUrl?: string;
  readonly chapters?: unknown;
  readonly id?: string;
  readonly tier?: string;
  // Held only for an episode in the library, which is the one whose audio may be saved.
  readonly media?: string;
  readonly mime?: string;
  readonly duration?: number;
  readonly transcript?: string;
  readonly language?: string;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export function rowOf(
  properties: Readonly<Record<string, unknown>>,
  state: string,
  item?: { id?: string | undefined; tier?: string | undefined },
): Row {
  const image = text(properties["image_url"]);
  const chapters = properties["chapters"];
  const thumbnail = text(properties["thumbnail"]);
  const optional = {
    title: text(properties["title"]),
    published: text(properties["published_at"]),
    image,
    thumbnail,
    origin: text(properties["feed_origin"]),
    hash: text(properties["feed_hash"]),
    guid: text(properties["show_guid"]),
    chaptersUrl: text(properties["chapters_url"]),
    chapters: Array.isArray(chapters) ? chapters : undefined,
    id: item?.id,
    tier: item?.tier,
    media: item?.tier === "library" ? text(properties["media_url"]) : undefined,
    mime: item?.tier === "library" ? text(properties["mime_type"]) : undefined,
    duration:
      typeof properties["duration"] === "number"
        ? properties["duration"]
        : undefined,
    transcript: text(properties["transcript_url"]),
    language: text(properties["language"]),
  };
  return {
    state,
    ...Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ),
  };
}

// Episodes mostly hold their show's thumbnail, so one copy is kept for all.
export function rowsOf(items: readonly Item[]): Map<string, Row> {
  const rows = new Map<string, Row>();
  const thumbnails = new Map<string, string>();
  for (const item of items) {
    if (item.source_id === undefined) continue;
    const row = rowOf(item.properties, item.state, item);
    if (row.thumbnail !== undefined) {
      const one = thumbnails.get(row.thumbnail) ?? row.thumbnail;
      thumbnails.set(one, one);
      rows.set(item.source_id, { ...row, thumbnail: one });
    } else rows.set(item.source_id, row);
  }
  return rows;
}

// The thumbnail and chapters a row holds, carried while the addresses they came from stay.
export function carried(
  entry: Entry,
  row: Row | undefined,
  show: Row | undefined,
  { thumbnails, chapters }: { thumbnails: boolean; chapters: boolean },
): Entry {
  const properties: Record<string, unknown> = { ...entry.properties };
  const image = text(properties["image_url"]);
  if (thumbnails && image !== undefined) {
    const thumbnail =
      heldThumbnail(image, row?.thumbnail) ??
      (image === show?.image
        ? heldThumbnail(image, show.thumbnail)
        : undefined);
    if (thumbnail !== undefined) properties["thumbnail"] = thumbnail;
  }
  const address = text(properties["chapters_url"]);
  if (
    chapters &&
    properties["chapters"] === undefined &&
    address !== undefined &&
    address === row?.chaptersUrl &&
    row.chapters !== undefined
  ) {
    properties["chapters"] = row.chapters;
  }
  return { ...entry, properties };
}
