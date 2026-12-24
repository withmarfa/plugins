import { createHash } from "node:crypto";
import type { Entry } from "@withmarfa/connector";
import { highlightPassage, readwisePassageLimit } from "./display.js";
import { fitKinds } from "./kinds.js";
import {
  colorFields,
  date,
  highlightKinds,
  identity,
  properties,
  sourceKinds,
  webUrl,
} from "./mapping.js";

export interface ReaderDocument {
  id: string;
  category: string;
  title?: string | null;
  author?: string | null;
  content?: string | null;
  notes?: string | null;
  parent_id?: string | null;
  tags?: Record<string, unknown> | null;
  url?: string | null;
  source_url?: string | null;
  image_url?: string | null;
  summary?: string | null;
  language?: string | null;
  location?: string | null;
  source?: string | null;
  site_name?: string | null;
  word_count?: number | null;
  reading_time?: string | null;
  listening_time?: string | null;
  published_date?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  first_opened_at?: string | null;
  last_opened_at?: string | null;
  saved_at?: string | null;
  last_moved_at?: string | null;
  highlight_offset?: number | null;
  highlight_location?: string | null;
  reading_progress?: number | null;
  html_content?: string | null;
  raw_source_url?: string | null;
}
// A document kept out by an ID that is not valid: its own, or for a note its
// highlight's. Both IDs are as Reader gave them.
export interface LeftOut {
  id: unknown;
  parent_id?: unknown;
}
export interface ReaderPage {
  count: number;
  nextPageCursor: string | null;
  results: ReaderDocument[];
  // Documents in `count` that `results` lacks.
  leftOut?: LeftOut[];
}
const stringFields = [
  "title",
  "author",
  "content",
  "notes",
  "parent_id",
  "url",
  "source_url",
  "image_url",
  "summary",
  "language",
  "location",
  "source",
  "site_name",
  "reading_time",
  "listening_time",
  "published_date",
  "created_at",
  "updated_at",
  "first_opened_at",
  "last_opened_at",
  "saved_at",
  "last_moved_at",
  "highlight_location",
  "html_content",
  "raw_source_url",
] as const;
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function validId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512)
    return false;
  // Marfa refuses a whole request that holds half a surrogate pair.
  if (/\p{Surrogate}/u.test(value)) return false;
  for (let index = 0; index < value.length; index++)
    if (value.charCodeAt(index) < 32 || value.charCodeAt(index) === 127)
      return false;
  return true;
}
export const invalidId =
  "is empty or not text, is over 512 characters or holds a control or broken character";
export function parseReaderPage(value: unknown): ReaderPage {
  if (
    !record(value) ||
    !Number.isSafeInteger(value["count"]) ||
    (value["count"] as number) < 0 ||
    !(value["nextPageCursor"] === null || validId(value["nextPageCursor"])) ||
    !Array.isArray(value["results"])
  )
    throw new Error("Reader returned an invalid page");
  const seen = new Set<string>();
  const results: Record<string, unknown>[] = [];
  const leftOut: LeftOut[] = Array.isArray(value["leftOut"])
    ? [...(value["leftOut"] as LeftOut[])]
    : [];
  for (const row of value["results"]) {
    const id: unknown = record(row) ? row["id"] : undefined;
    if (!record(row) || (typeof id === "string" && id !== "" && seen.has(id)))
      throw new Error("Reader returned an invalid or duplicate document");
    if (typeof id === "string") seen.add(id);
    const parent_id: unknown = row["parent_id"];
    if (!validId(id)) {
      leftOut.push({ id, parent_id });
      continue;
    }
    if (typeof row["category"] !== "string" || row["category"] === "")
      throw new Error("Reader returned an invalid or duplicate document");
    for (const field of stringFields)
      if (row[field] != null && typeof row[field] !== "string")
        throw new Error(`Reader returned invalid ${field}`);
    // Only a document left out has such an ID, so a highlight under it has no
    // parent here, and a note under it is nothing without its highlight.
    const orphan = parent_id != null && !validId(parent_id);
    if (orphan && parent_id !== "" && row["category"] === "note") {
      leftOut.push({ id, parent_id });
      continue;
    }
    results.push(orphan ? { ...row, parent_id: null } : row);
    for (const field of ["word_count", "highlight_offset"])
      if (row[field] != null && !Number.isSafeInteger(row[field]))
        throw new Error(`Reader returned invalid ${field}`);
    if (
      row["reading_progress"] != null &&
      (typeof row["reading_progress"] !== "number" ||
        !Number.isFinite(row["reading_progress"]))
    )
      throw new Error("Reader returned invalid reading_progress");
    if (row["tags"] != null && !record(row["tags"]))
      throw new Error("Reader returned invalid tags");
    if (
      ["highlight", "note"].includes(row["category"]) &&
      typeof row["content"] !== "string"
    )
      throw new Error("Reader returned a child without content");
  }
  return {
    ...(value as unknown as ReaderPage),
    results: results as unknown as ReaderDocument[],
    ...(leftOut.length > 0 && { leftOut }),
  };
}
export function readerIdentity(
  account: string,
  kind: "document" | "highlight",
  id: string,
): string {
  identity(account, "source", 1);
  if (!validId(id))
    throw new Error(
      "Reader ID must be a nonempty bounded string without control characters",
    );
  return `${account}:reader-${kind}:${id}`;
}
// What the export alone says of a row Reader manages.
export const exportedFields = {
  source: [
    "readwise_id",
    "external_id",
    "asin",
    "readable_title",
    "readwise_source",
    "source_url",
    "cover_image_url",
    "unique_url",
    "readwise_url",
  ],
  highlight: [
    "readwise_id",
    "readwise_source_id",
    "external_id",
    "readwise_source",
    "readwise_color",
    "location",
    "location_type",
    "highlighted_at",
    "readwise_created_at",
    "readwise_updated_at",
    "is_discard",
    "readwise_url",
  ],
} as const;
/** Of these fields, those that a row holding `properties` says nothing of, since its type has no place for them. */
export function unsaidFields(
  kind: keyof typeof exportedFields,
  properties: Readonly<Record<string, unknown>>,
  written: readonly string[],
): string[] {
  return exportedFields[kind].filter(
    (field) => properties[field] === undefined && !written.includes(field),
  );
}
export interface ReaderEnrichment {
  sourceId?: string;
  properties?: Readonly<Record<string, unknown>>;
  notes?: readonly ReaderDocument[];
  // The fields the row's type has a place for, where `properties` hold no more than the row does.
  written?: readonly string[];
}
export interface TextFilePlan {
  key: string;
  field: string;
  text: string;
}
export interface ReaderMapping {
  entry: Entry;
  textFiles: TextFilePlan[];
  conditions: string[];
}
const metadataFields = [
  "location",
  "source",
  "site_name",
  "word_count",
  "reading_time",
  "listening_time",
  "published_date",
  "created_at",
  "updated_at",
  "first_opened_at",
  "last_opened_at",
  "saved_at",
  "last_moved_at",
  "highlight_offset",
  "highlight_location",
  "reading_progress",
  "url",
  "source_url",
  "image_url",
  "language",
] as const;
export const readerMutableSourceFields = [
  "title",
  "author",
  "description",
  "notes",
  "reader_location",
  "category",
  "language",
  "published_at",
  "image_url",
  "reader_reading_progress",
  "progress",
] as const;
const managedKinds: Record<string, string> = {
  "readwise.source": "document",
  "readwise.highlight": "highlight",
};
/** The Reader ID of a row Reader manages, read from its link: a type the owner's mapping chose can lack every other field that says so. */
export function readerIdOf(
  type: string,
  { canonical_key: link }: Readonly<Record<string, unknown>>,
  account?: string,
): string | undefined {
  if (typeof link !== "string") return undefined;
  const [, of, kind, id] =
    /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):reader-(document|highlight):(.+)$/.exec(
      link,
    ) ?? [];
  return kind !== undefined &&
    kind === managedKinds[type] &&
    (account === undefined || of === account) &&
    validId(id)
    ? id
    : undefined;
}
export function isReaderManaged(
  type: string,
  value: Readonly<Record<string, unknown>>,
  account?: string,
): boolean {
  return readerIdOf(type, value, account) !== undefined;
}
export function foldReaderNotes(
  highlight: ReaderDocument,
  notes: readonly ReaderDocument[],
): {
  note: string | null | undefined;
  records: Record<string, ReaderDocument>;
  differs: boolean;
} {
  const records: Record<string, ReaderDocument> = Object.create(null) as Record<
    string,
    ReaderDocument
  >;
  for (const note of notes) {
    if (note.category !== "note" || note.parent_id !== highlight.id)
      throw new Error("Reader note does not belong to its highlight");
    records[note.id] = Object.fromEntries(
      Object.entries(note).filter(
        ([key]) => !["raw_source_url", "html_content"].includes(key),
      ),
    ) as unknown as ReaderDocument;
  }
  const latest = [...notes].sort((a, b) =>
    (a.updated_at ?? "").localeCompare(b.updated_at ?? ""),
  );
  const fallback = latest.at(-1)?.content;
  return {
    note: highlight.notes !== undefined ? highlight.notes : fallback,
    records,
    differs:
      highlight.notes !== undefined &&
      fallback !== undefined &&
      highlight.notes !== fallback,
  };
}
/** How far a fraction read is: none of it, some, or all but the last of it. */
export function readingStatus(
  fraction: unknown,
): "started" | "finished" | undefined {
  if (typeof fraction !== "number" || fraction <= 0) return undefined;
  return fraction >= 0.95 ? "finished" : "started";
}
// A status a person set, such as `abandoned`, stands until the document is read on into another part of the way.
function progressOf(
  row: ReaderDocument,
  old: Readonly<Record<string, unknown>>,
): unknown {
  const status = readingStatus(row.reading_progress);
  const before = old["reader_metadata"] as
    Readonly<Record<string, unknown>> | undefined;
  if (before?.["progress"] === undefined) return old["progress"] ?? status;
  return readingStatus(before["reading_progress"]) === status
    ? before["progress"]
    : status;
}
/** Whether a row came in from Reader's feed, and wasn't in Marfa before it was moved there. */
export function fromFeed(
  properties: Readonly<Record<string, unknown>>,
): boolean {
  const said = properties["reader_metadata"] as
    Readonly<Record<string, unknown>> | undefined;
  return (
    properties["reader_location"] === "feed" && said?.["moved_to_feed"] !== true
  );
}
function mapped(
  account: string,
  row: ReaderDocument,
  kind: "document" | "highlight",
  enrichment: ReaderEnrichment,
): ReaderMapping {
  const canonical = readerIdentity(account, kind, row.id);
  // Export-only fields survive Reader refreshes; Reader's own fields are replaced below.
  const old = enrichment.properties ?? {};
  const kept = Object.fromEntries(
    Object.entries(old).filter(
      ([key]) =>
        !key.startsWith("reader_") &&
        // The kit's own marks on a mapped row, which say that an entry holds no word of the vendor's.
        !key.startsWith("@") &&
        !(kind === "highlight" && key === "body") &&
        ![
          "canonical_key",
          "text",
          "note",
          "title",
          "author",
          "description",
          "notes",
          "tags",
          "is_favorite",
          "url",
          "image_url",
          "category",
          "language",
          "published_at",
          "locator_type",
          "start_location",
          "end_location",
        ].includes(key),
    ),
  );
  // On a type without a place for it, a row says nothing of where its document was.
  const listed =
    kind === "document"
      ? typeof old["reader_location"] === "string"
      : old["canonical_key"] === canonical;
  const moved = row.location === "feed" && listed && !fromFeed(old);
  const values: Record<string, unknown> = {
    ...kept,
    account,
    canonical_key: canonical,
    reader_id: row.id,
    reader_managed: true,
    reader_parent_id: row.parent_id,
    category: row.category,
    reader_metadata: Object.fromEntries(
      Object.entries({
        title: row.title,
        author: row.author,
        summary: row.summary,
        notes: row.notes,
        tags: row.tags ?? null,
        moved_to_feed: moved || undefined,
      }).filter(([, value]) => value !== undefined),
    ),
  };
  for (const field of metadataFields) values[`reader_${field}`] = row[field];
  if (kind === "document") {
    const progress = progressOf(row, old) ?? null;
    Object.assign(values, {
      progress,
      reader_metadata: {
        ...(values["reader_metadata"] as Record<string, unknown>),
        reading_progress: row.reading_progress ?? null,
        progress,
      },
    });
  }
  const result: ReaderMapping = {
    entry: {
      source_id: enrichment.sourceId ?? canonical,
      properties: values,
      changed_at: date(row.updated_at),
      // A row that took another ID keeps its first key, so its link can be another.
      ...(enrichment.sourceId !== undefined &&
        enrichment.sourceId !== canonical &&
        typeof old["canonical_key"] === "string" &&
        old["canonical_key"] !== canonical && {
          movedFrom: old["canonical_key"],
        }),
    },
    textFiles: [],
    conditions: [],
  };
  result.entry.tags = Object.keys(row.tags ?? {});
  if (kind === "document")
    Object.assign(values, {
      title: row.title?.trim() ? row.title : `Reader document ${row.id}`,
      author: row.author,
      description: row.summary,
      notes: row.notes,
      url: webUrl(row.source_url) ?? webUrl(row.url),
      image_url: webUrl(row.image_url),
      language:
        row.language &&
        /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(row.language)
          ? row.language
          : undefined,
      published_at: date(row.published_date),
    });
  else {
    if (typeof row.content !== "string")
      throw new Error("Reader highlight has no passage");
    const folded = foldReaderNotes(row, enrichment.notes ?? []);
    Object.assign(values, {
      text: row.content,
      note: folded.note,
      readwise_source: "reader",
      ...colorFields(old["readwise_color"] as string | undefined),
      reader_notes: Object.keys(folded.records).length
        ? folded.records
        : old["reader_notes"],
      readwise_text:
        typeof old["readwise_text"] === "string"
          ? old["readwise_text"]
          : !isReaderManaged("readwise.highlight", old) &&
              typeof old["text"] === "string"
            ? old["text"]
            : undefined,
    });
    if (values["readwise_text"] === row.content) delete values["readwise_text"];
    values["text"] = highlightPassage(row.content, values["readwise_text"]);
    if (
      row.content.trim() !== "" &&
      row.content !== (old["text"] ?? values["text"]) &&
      row.content.length <= readwisePassageLimit
    )
      values["reader_passage"] = row.content;
    if (folded.differs) result.conditions.push("note-snapshot-differs");
    if (row.highlight_offset != null)
      Object.assign(values, {
        locator_type: "offset",
        start_location: String(row.highlight_offset),
      });
    result.entry.occurred_at = date(row.created_at);
    result.entry.connections = {
      "excerpt-of": row.parent_id
        ? [
            {
              type: "readwise.source",
              id: readerIdentity(account, "document", row.parent_id),
            },
          ]
        : [],
      references: [],
    };
    if (!row.parent_id) result.conditions.push("unresolved-parent");
  }
  const originals = old["original_values"];
  if (typeof originals === "object" && originals !== null)
    values["original_values"] = Object.fromEntries(
      Object.entries(originals).filter(([key]) => !key.startsWith("reader_")),
    );
  fitKinds(values, kind === "document" ? sourceKinds : highlightKinds);
  for (const [field, value] of Object.entries(values)) {
    const text =
      typeof value === "string"
        ? value
        : typeof value === "object" && value !== null
          ? JSON.stringify(value)
          : undefined;
    if (text === undefined || text.length <= 100_000) continue;
    const digest = createHash("sha256").update(text).digest("hex");
    const key = `${canonical}:text:${field}:${digest}`;
    result.textFiles.push({ key, field, text });
    values[field] =
      field === "text" || field === "title"
        ? `Complete ${field} is preserved in the attached text file.`
        : undefined;
  }
  if (result.textFiles.length)
    values["reader_text_files"] = result.textFiles.map(({ key }) => key);
  result.entry.properties = properties(values);
  const unsaid =
    enrichment.written === undefined
      ? []
      : unsaidFields(
          kind === "document" ? "source" : kind,
          old,
          enrichment.written,
        ).filter((field) => values[field] === undefined);
  if (unsaid.length > 0)
    result.entry.keep = unsaid.includes("readwise_color")
      ? [...unsaid, "color"]
      : unsaid;
  return result;
}
export function mapReaderSource(
  account: string,
  row: ReaderDocument,
  enrichment: ReaderEnrichment = {},
): ReaderMapping {
  if (["highlight", "note"].includes(row.category))
    throw new Error("Reader child cannot be mapped as a source");
  return mapped(account, row, "document", enrichment);
}
export function mapReaderHighlight(
  account: string,
  row: ReaderDocument,
  enrichment: ReaderEnrichment = {},
): ReaderMapping {
  if (row.category !== "highlight")
    throw new Error("Reader document is not a highlight");
  return mapped(account, row, "highlight", enrichment);
}

// Both connectors fingerprint the same content work, independent of fetch options.
export function readerContentRevision(
  document: ReaderDocument,
  notes: readonly ReaderDocument[] = [],
  textFiles: readonly TextFilePlan[] = [],
): string {
  const metadata = (row: ReaderDocument) =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([key]) => !["raw_source_url", "html_content"].includes(key),
      ),
    );
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, stable(item)]),
          )
        : value;
  return createHash("sha256")
    .update(
      JSON.stringify(
        stable([
          metadata(document),
          [...notes].sort((a, b) => a.id.localeCompare(b.id)).map(metadata),
          [...textFiles].sort((a, b) => a.key.localeCompare(b.key)),
        ]),
      ),
    )
    .digest("hex");
}
