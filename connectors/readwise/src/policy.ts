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

// Readwise alone has the color of a highlight from Reader, and can give a new ID without it or with its own yellow.
function keptColor(
  { keepMine }: PolicyConfig,
  item: Item,
  { properties }: Entry,
): string[] {
  // A mapped type can hold only one of the two.
  const color = properties["readwise_color"] ?? properties["color"];
  const { color: held, readwise_color: other } = item.properties;
  const isMine =
    keepMine &&
    ((color === "yellow" && (held ?? other) !== undefined) ||
      putBack(item, properties).includes("color"));
  return color === undefined || isMine ? ["color", "readwise_color"] : [];
}

/** What a highlight from Reader keeps where Readwise gives it a new ID. */
function keptFromReader(
  config: PolicyConfig,
  item: Item,
  entry: Entry,
): string[] {
  const { properties, tags = [], favorite } = entry;
  const color = keptColor(config, item, entry);
  const kept = favorite === true ? color : [...color, "favorite"];
  if (!config.keepMine) return kept;
  const isNoteMine =
    !properties["note"] || putBack(item, properties).includes("note");
  return [
    ...kept,
    "text",
    ...(isNoteMine ? ["note"] : []),
    ...(tags.length === 0 ? ["tags"] : []),
  ];
}

const withBothColors = (fields: readonly string[]): string[] => [
  ...fields,
  ...(fields.includes("color") ? ["readwise_color"] : []),
];

function settling(
  config: PolicyConfig,
  item: Item,
  entry: Entry,
): Pick<RowPolicy, "adopt"> {
  const returned = entry.movedFrom !== undefined;
  const older = () => putBack(item, entry.properties);
  if (fromReader(item, entry)) {
    if (returned) return { adopt: keptFromReader(config, item, entry) };
    // Readwise passes a change on from Reader late, and until it has, its copy still holds what Marfa replaced.
    const at = entry.properties["readwise_updated_at"];
    const isUnchanged =
      at !== undefined && at === item.properties["readwise_updated_at"];
    return isUnchanged ? { adopt: withBothColors(older()) } : {};
  }
  if (returned)
    return {
      adopt: [...withBothColors(writableHighlightFields), "tags", "favorite"],
    };
  return { adopt: config.keepMine ? withBothColors(older()) : [] };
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
  // A conflicted copy holds what its original says of where it is from, and has no link until it is made.
  const isUnmade =
    entry === undefined && item?.properties["canonical_key"] === undefined;
  if (managed || incoming || (!isUnmade && fromReader(item, entry)))
    fields["text"] = "observe";
  if (!managed && !incoming)
    return { fields, ...(item && entry && settling(config, item, entry)) };
  const isRenewed =
    item?.properties["readwise_id"] !== undefined &&
    item.properties["readwise_id"] !== entry?.properties["readwise_id"];
  return {
    firstAgreement: "hold",
    ...(config.keepMine &&
      entry !== undefined &&
      isRenewed && { adopt: keptColor(config, item, entry) }),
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
