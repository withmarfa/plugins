import type {
  Archiving,
  Entry,
  FieldPolicy,
  Item,
  RowPolicy,
} from "@withmarfa/connector";
import { exportPolicy } from "./managed.js";
import { ofAnotherAccount } from "./mapping.js";
import { madeInMarfa, marfaSourceFields } from "./own-source.js";
import { readerPolicy } from "./reader/policy.js";
import {
  isReaderManaged,
  readerMutableSourceFields,
  sourceType,
  writableHighlightFields,
  writableSourceFields,
} from "./readwise.js";

export interface PolicyConfig {
  account: string;
  reader: boolean;
  inboundOnly: boolean;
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

function fromReader(item: Item | undefined, entry: Entry | undefined): boolean {
  return (entry ?? item)?.properties["readwise_source"] === "reader";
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
  if (!managed && !incoming) return { fields };
  return {
    firstAgreement: "hold",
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
        ...each(
          readerMutableSourceFields,
          config.reader ? "observe" : "mirror",
        ),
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
