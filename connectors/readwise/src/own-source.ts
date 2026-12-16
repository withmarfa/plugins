import type { Item } from "@withmarfa/connector";
import type { Source } from "./export.js";
import { webUrl } from "./mapping.js";

/** The `source_type` of the sources Marfa makes, so a highlight from Marfa never lands in one another app made. */
export const ownSourceType = "marfa";

export interface SentSource {
  title: string;
  author?: string;
  source_url?: string;
  category?: string;
}

const categories = ["books", "articles", "tweets", "podcasts"];

/** A category Readwise takes for a source, read from its own name or from Reader's. */
export function readwiseCategory(value: unknown): string | undefined {
  return categories.find((one) => one === value || one === `${String(value)}s`);
}

/** The details a highlight made in Marfa names its source by, cut to what Readwise takes. */
export function sentSource({ properties: row }: Item): SentSource {
  const value = (name: string): string | undefined => {
    const held = row[name];
    return typeof held === "string" && held.trim() !== ""
      ? held.trim()
      : undefined;
  };
  const address = [value("source_url"), value("url")].find(
    (url) =>
      webUrl(url) !== undefined &&
      url !== row["readwise_url"] &&
      url !== row["reader_url"] &&
      (url?.length ?? 0) <= 2_047,
  );
  const author = value("author")?.slice(0, 1_024).trim();
  const category = readwiseCategory(row["category"]);
  return {
    title: (value("title") ?? "Untitled").slice(0, 511).trim(),
    ...(author !== undefined && { author }),
    ...(address !== undefined && { source_url: address }),
    ...(category !== undefined && { category }),
  };
}

/** Whether a source of Marfa's own was made from this one. */
export function madeFrom(own: Source, row: Item): boolean {
  const sent = sentSource(row);
  return (
    (own.title ?? "").trim() === sent.title &&
    (own.author ?? "").trim() === (sent.author ?? "") &&
    (own.source_url ?? "").trim() === (sent.source_url ?? "")
  );
}

/** What Readwise has no place for on a source, so Marfa alone holds it. */
export const marfaSourceFields = [
  "description",
  "notes",
  "language",
  "published_at",
  "image_url",
  "url",
  "source_url",
];

/** Whether a source was made in Marfa, so Readwise holds no more of it than was sent. */
export function madeInMarfa({ properties: row }: Item): boolean {
  return (
    row["readwise_source"] === ownSourceType ||
    (row["readwise_source"] === undefined && row["readwise_id"] === undefined)
  );
}

/** A source of Marfa's own as its row holds it, except where Readwise holds other than what was sent. */
export function ownSourceValues(
  own: Source,
  row: Item,
  read: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const held = row.properties;
  const category = readwiseCategory(held["category"]);
  const kept = [
    ...marfaSourceFields,
    ...(madeFrom(own, row) ? ["title", "author"] : []),
    ...(category === undefined || category === read["category"]
      ? ["category"]
      : []),
  ];
  return {
    ...read,
    ...Object.fromEntries(
      kept
        .filter((field) => held[field] !== undefined)
        .map((field) => [field, held[field]]),
    ),
  };
}
