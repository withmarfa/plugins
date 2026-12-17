import type { TypeDefinition } from "@withmarfa/connector";
import source from "./readwise.source.json" with { type: "json" };
import highlight from "./readwise.highlight.json" with { type: "json" };
import book from "./readwise.book.json" with { type: "json" };
import list from "./readwise.list.json" with { type: "json" };
export const sourceType = source as TypeDefinition;
export const highlightType = highlight as TypeDefinition;
export const bookType = book as TypeDefinition;
export const listType = list as TypeDefinition;
export const highlightsIn = "readwise.highlights-in";
// A published plugin never narrows, so the types still declare fields the connector no longer writes; `retired` clears them from existing rows.
export const retiredSourceFields = ["tags"];
export const retiredHighlightFields = ["tags", "is_favorite", "title", "body"];
export const sourceFields = [
  "title",
  "author",
  "description",
  "language",
  "published_at",
  "notes",
  "url",
  "image_url",
  "progress",
  ...Object.keys(source.fields).filter(
    (field) => !retiredSourceFields.includes(field),
  ),
];
/** What Readwise takes for a source outside Reader. */
export const writableSourceFields = ["title", "author", "category"] as const;
export const writableHighlightFields = ["text", "note", "color"] as const;
export const highlightFields = [
  "text",
  "note",
  "color",
  "locator_type",
  "start_location",
  "end_location",
  ...Object.keys(highlight.fields).filter(
    (field) => !retiredHighlightFields.includes(field),
  ),
];
/** What Readwise Books takes for a book, besides its lists. */
export const writableBookFields = [
  "shelf",
  "progress",
  "started_reading_at",
  "finished_reading_at",
  "readwise_rating",
  "rating",
  "review",
  "manual_total_pages",
  "manual_total_seconds",
] as const;
export const bookFields = [
  "title",
  "author",
  "description",
  "published_at",
  "url",
  "image_url",
  "language",
  "isbn",
  "page_count",
  "progress",
  "rating",
  "notes",
  ...Object.keys(book.fields),
];
export const writableListFields = ["title", "description"] as const;
export const listFields = ["title", "description", ...Object.keys(list.fields)];
