import type { Archiving, Entry, Item, RowPolicy } from "@withmarfa/connector";
import { exportPolicy } from "./managed.js";
import { readerPolicy } from "./reader/policy.js";
import {
  highlightFields,
  readerMutableHighlightFields,
  readerMutableSourceFields,
  sourceFields,
} from "./readwise.js";

export interface PolicyConfig {
  account: string;
  reader: boolean;
  inboundOnly: boolean;
}

// With Reader on, Reader owns its verified rows and explicit creates; the export writes the rest only while writing or archiving one, never carried to Reader.
// A row whose export entry came from Reader takes over: its editable fields keep a change made in Marfa.
export function rowPolicy(
  type: string,
  config: PolicyConfig | undefined,
  item: Item | undefined,
  entry?: Entry,
  archiving?: Archiving,
  fromReader?: ReadonlySet<string>,
): RowPolicy {
  if (config === undefined) return { owned: false };
  if (!config.reader) return exportPolicy(type, item, entry);
  const reader = readerPolicy(
    type,
    config.account,
    item,
    entry,
    config.inboundOnly,
  );
  if (reader.owned !== false) return reader;
  if (entry === undefined && archiving === undefined) return { owned: false };
  const policy = exportPolicy(type, item, entry);
  if (policy.owned === false || policy.fields !== undefined) return policy;
  const source = type === "readwise.source";
  const fields = source ? sourceFields : highlightFields;
  const kept: readonly string[] =
    entry !== undefined && fromReader?.has(entry.source_id) === true
      ? source
        ? readerMutableSourceFields
        : readerMutableHighlightFields
      : [];
  return {
    ...policy,
    fields: Object.fromEntries(
      fields.map((field) => [
        field,
        kept.includes(field) ? "observe" : "mirror",
      ]),
    ),
  };
}
