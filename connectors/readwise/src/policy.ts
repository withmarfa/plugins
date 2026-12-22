import type {
  Archiving,
  Entry,
  FieldPolicy,
  Item,
  RowPolicy,
} from "@withmarfa/connector";
import { ofAnotherAccount } from "./mapping.js";
import { madeInMarfa, marfaSourceFields } from "./own-source.js";
import { readerPolicy } from "./reader/policy.js";
import { putBack } from "./replaced.js";
import {
  isReaderManaged,
  readerMutableSourceFields,
  highlightFields,
  sourceFields,
  sourceType,
  writableHighlightFields,
  writableSourceFields,
} from "./readwise.js";
import {
  bookType,
  listType,
  writableBookFields,
  writableListFields,
} from "./types.js";

export function exportPolicy(
  type: string,
  item: Item | undefined,
  entry?: Entry,
): {
  owned?: boolean;
  fields?: Readonly<Record<string, "observe" | "mirror">>;
  firstAgreement?: "preserve";
} {
  const managed = item !== undefined && isReaderManaged(type, item.properties);
  const incoming =
    entry !== undefined && isReaderManaged(type, entry.properties);
  if (managed && (entry === undefined || !incoming)) return { owned: false };
  if (!managed && !incoming) return {};
  const fields = type === "readwise.source" ? sourceFields : highlightFields;
  const exportFields = new Set([
    "readwise_id",
    "readwise_source_id",
    "readwise_text",
    "readwise_color",
    "location",
    "location_type",
    "highlighted_at",
    "readwise_created_at",
    "readwise_updated_at",
    "is_discard",
    "external_id",
    "asin",
    "readwise_url",
    "unique_url",
    "readable_title",
    "readwise_source",
    "cover_image_url",
  ]);
  return {
    firstAgreement: "preserve",
    fields: Object.fromEntries(
      fields.map((field) => [
        field,
        exportFields.has(field) ||
        ["canonical_key", "account", "reader_id", "reader_managed"].includes(
          field,
        )
          ? "mirror"
          : "observe",
      ]),
    ),
  };
}

export interface PolicyConfig {
  account: string;
  reader: boolean;
  books: boolean;
  inboundOnly: boolean;
  keepMine: boolean;
}

export function rowPolicy(
  type: string,
  config: PolicyConfig | undefined,
  item: Item | undefined,
  entry?: Entry,
  archiving?: Archiving,
): RowPolicy {
  if (
    config === undefined ||
    // One made by hand reaches its create, which says what it names.
    (item?.properties["canonical_key"] !== undefined &&
      ofAnotherAccount(item, config.account))
  )
    return { owned: false };
  if (type === bookType.id || type === listType.id)
    return booksPolicy(type, config);
  return type === sourceType.id
    ? sourcePolicy(config, item, entry, archiving)
    : highlightPolicy(type, config, item, entry);
}

function each(
  fields: readonly string[],
  policy: FieldPolicy,
): Record<string, FieldPolicy> {
  return Object.fromEntries(fields.map((field) => [field, policy]));
}

// Readwise takes no change to the private note, so an edit to it stays in Marfa and is never put back.
function booksPolicy(
  type: string,
  { books, inboundOnly }: PolicyConfig,
): RowPolicy {
  if (!books) return { owned: false };
  const carried = inboundOnly ? "observe" : "sync";
  return {
    fields:
      type === bookType.id
        ? { ...each(writableBookFields, carried), notes: "observe" }
        : each(writableListFields, carried),
  };
}

function fromReader(item: Item | undefined, entry: Entry | undefined): boolean {
  return (entry ?? item)?.properties["readwise_source"] === "reader";
}

function settling(
  { keepMine }: PolicyConfig,
  item: Item,
  entry: Entry,
): Pick<RowPolicy, "adopt"> {
  const returned = entry.movedFrom !== undefined;
  const fields: readonly string[] = returned
    ? writableHighlightFields
    : keepMine
      ? putBack(item, entry.properties)
      : [];
  return {
    adopt: [
      ...fields,
      ...(fields.includes("color") ? ["readwise_color"] : []),
      ...(returned ? ["tags", "favorite"] : []),
    ],
  };
}

// No API changes the text of a highlight from Reader, so an edit to it stays in Marfa and is never put back.
function highlightPolicy(
  type: string,
  config: PolicyConfig,
  item: Item | undefined,
  entry: Entry | undefined,
): RowPolicy {
  const managed = item !== undefined && isReaderManaged(type, item.properties);
  const incoming =
    entry !== undefined && isReaderManaged(type, entry.properties);
  if (managed && entry !== undefined && !incoming) return { owned: false };
  const fields = each(
    writableHighlightFields,
    config.inboundOnly ? "observe" : "sync",
  );
  if (managed || incoming || fromReader(item, entry))
    fields["text"] = "observe";
  if (!managed && !incoming)
    return { fields, ...(item && entry && settling(config, item, entry)) };
  // With Reader off, a row is read from Reader alone, which never says the color, and a mapped type can lack the field that keeps the export's.
  const colorUnsaid =
    !config.reader &&
    entry !== undefined &&
    entry.properties["color"] === undefined &&
    entry.properties["readwise_color"] === undefined &&
    item?.properties["readwise_color"] === undefined;
  return {
    firstAgreement: "hold",
    ...(colorUnsaid && { adopt: ["color"] }),
    fields: config.reader
      ? fields
      : { ...exportPolicy(type, item, entry).fields, ...fields },
  };
}

// With Reader on, Reader owns its verified documents and explicit creates; the export writes a document of Reader's only until then.
function sourcePolicy(
  config: PolicyConfig,
  item: Item | undefined,
  entry: Entry | undefined,
  archiving: Archiving | undefined,
): RowPolicy {
  const type = sourceType.id;
  if (config.reader) {
    const reader = readerPolicy(
      config.account,
      item,
      entry,
      config.inboundOnly,
    );
    if (reader.owned !== false) return reader;
  }
  const policy = exportPolicy(type, item, entry);
  if (policy.owned === false || policy.fields !== undefined) return policy;
  if (fromReader(item, entry)) {
    if (entry === undefined && archiving === undefined) return { owned: false };
    return {
      fields: {
        ...each(readerMutableSourceFields, "observe"),
        progress: "observe",
      },
    };
  }
  return {
    fields: {
      ...each(readerMutableSourceFields, "mirror"),
      ...(item !== undefined &&
        madeInMarfa(item) &&
        each(marfaSourceFields, "observe")),
      ...each(writableSourceFields, config.inboundOnly ? "observe" : "sync"),
      progress: "observe",
    },
  };
}
