import type { TypeDefinition } from "@withmarfa/connector";
import source from "./readwise.source.json" with { type: "json" };
import highlight from "./readwise.highlight.json" with { type: "json" };
export const sourceType = source as TypeDefinition;
export const highlightType = highlight as TypeDefinition;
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
  "language",
  "published_at",
  ...Object.keys(source.fields).filter(
    (field) => !retiredSourceFields.includes(field),
  ),
];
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
