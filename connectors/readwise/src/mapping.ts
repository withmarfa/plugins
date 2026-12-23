import type { Entry, Item } from "@withmarfa/connector";
import type { Highlight, Source, Tag } from "./export.js";
import { fitKinds, kindsOf } from "./kinds.js";
import { highlightType, sourceType } from "./types.js";

export const sourceKinds = kindsOf(sourceType, {
  url: "url",
  image_url: "url",
  published_at: "datetime",
});
export const highlightKinds = kindsOf(highlightType);
export function sourceTitle(source: Source): string | undefined {
  return source.title?.trim()
    ? source.title
    : source.readable_title?.trim()
      ? source.readable_title
      : undefined;
}

export function identity(
  account: string,
  kind: "source" | "highlight" | "book",
  id: number,
): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(account))
    throw new Error(
      "readwise_account must be a stable label of 1–64 letters, digits, dots, underscores or hyphens, starting with a letter or digit",
    );
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error("Readwise ID must be a positive safe integer");
  return `${account}:${kind}:${String(id)}`;
}
/** The account a row names, in its link where its type holds no account. */
export function accountOf({
  properties: { account, canonical_key: link },
}: Pick<Item, "properties">): unknown {
  if (account !== undefined && account !== null && account !== "")
    return account;
  return typeof link === "string"
    ? /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):[a-z-]+:./.exec(link)?.[1]
    : undefined;
}
/** Whether a row names another account; one that names none, as a row made by hand may, is this connector's own. */
export function ofAnotherAccount(
  item: Pick<Item, "properties">,
  account: string | undefined,
): boolean {
  const held = accountOf(item);
  return held !== undefined && held !== account;
}
export function normalizedTags(tags: Tag[] | undefined): string[] {
  return [
    ...new Set(
      (tags ?? [])
        .map((tag) => (typeof tag === "string" ? tag : tag.name).trim())
        .filter(Boolean),
    ),
  ];
}
export function properties(
  values: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) => value !== undefined && value !== null,
    ),
  );
}
export function webUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? value : undefined;
  } catch {
    return undefined;
  }
}
// Readwise's stock cover for a source with none, matched by file name: the host also serves real covers.
export const stockCover = {
  host: "d34adp677peecb.cloudfront.net",
  path: String.raw`^/static/images/article\d+\.[0-9a-f]+\.png$`,
};
const stockCoverPath = new RegExp(stockCover.path);
function isStockCover(value: string | null | undefined): boolean {
  const url = value ? URL.parse(value) : null;
  return (
    url !== null &&
    url.host === stockCover.host &&
    stockCoverPath.test(url.pathname)
  );
}
export function date(value: string | null | undefined): string | undefined {
  return value &&
    /^\d{4}-\d\d-\d\dT/.test(value) &&
    Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}
export function mapSource(account: string, source: Source): Entry {
  if (source.is_deleted === true)
    throw new Error("Readwise source tombstones must be archived, not mapped");
  const values: Record<string, unknown> = {
    canonical_key: identity(account, "source", source.user_book_id),
    readwise_id: String(source.user_book_id),
    account,
    title:
      sourceTitle(source) ?? `Readwise source ${String(source.user_book_id)}`,
    readable_title: source.readable_title,
    author: source.author,
    description: source.summary,
    notes: source.document_note,
    url: webUrl(source.source_url) ?? webUrl(source.readwise_url),
    image_url: isStockCover(source.cover_image_url)
      ? undefined
      : webUrl(source.cover_image_url),
    category: source.category,
    readwise_source: source.source,
    source_url: source.source_url,
    cover_image_url: source.cover_image_url,
    unique_url: source.unique_url,
    readwise_url: source.readwise_url,
    external_id: source.external_id,
    asin: source.asin,
  };
  fitKinds(values, sourceKinds);
  return {
    source_id: identity(account, "source", source.user_book_id),
    properties: properties(values),
    tags: normalizedTags(source.book_tags),
  };
}
const colors = new Set(["yellow", "blue", "green", "pink", "orange", "purple"]);
/** Readwise's color as the two fields that hold it; `color` takes only what core.highlight can. */
export function colorFields(color: string | null | undefined): {
  color: string | undefined;
  readwise_color: string | undefined;
} {
  return {
    color: color && colors.has(color) ? color : undefined,
    readwise_color: color === "" ? undefined : (color ?? undefined),
  };
}
const locators = new Map([
  ["offset", "offset"],
  ["page", "page"],
  ["time_offset", "time"],
  ["order", "order"],
  ["none", "none"],
  ["cfi", "cfi"],
]);
export function mapHighlight(
  account: string,
  sourceId: number,
  highlight: Highlight,
  service?: string | null,
): Entry {
  if (highlight.is_deleted === true || typeof highlight.text !== "string")
    throw new Error(
      "Readwise highlight tombstones must be archived, not mapped",
    );
  const values: Record<string, unknown> = {
    canonical_key: identity(account, "highlight", highlight.id),
    readwise_id: String(highlight.id),
    account,
    readwise_source_id: String(sourceId),
    readwise_source: service,
    text: highlight.text,
    note: highlight.note,
    ...colorFields(highlight.color),
    locator_type: highlight.location_type
      ? locators.get(highlight.location_type)
      : undefined,
    start_location:
      highlight.location == null ? undefined : String(highlight.location),
    end_location:
      highlight.end_location == null
        ? undefined
        : String(highlight.end_location),
    location: highlight.location,
    location_type: highlight.location_type,
    highlighted_at: highlight.highlighted_at,
    readwise_created_at: highlight.created_at,
    readwise_updated_at: highlight.updated_at,
    external_id: highlight.external_id,
    url: highlight.url,
    readwise_url: highlight.readwise_url,
    is_discard: highlight.is_discard,
  };
  fitKinds(values, highlightKinds);
  return {
    source_id: identity(account, "highlight", highlight.id),
    occurred_at: date(highlight.highlighted_at),
    changed_at: date(highlight.updated_at),
    properties: properties(values),
    tags: normalizedTags(highlight.tags),
    favorite: highlight.is_favorite === true,
    connections: {
      "excerpt-of": [
        { type: "readwise.source", id: identity(account, "source", sourceId) },
      ],
      references: [],
    },
  };
}
