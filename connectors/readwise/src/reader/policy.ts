import type { Entry, Item, RowPolicy } from "@withmarfa/connector";
import {
  isReaderManaged,
  readerMutableSourceFields,
  sourceType,
} from "../readwise.js";
export function readerPolicy(
  account: string | undefined,
  item?: Item,
  entry?: Entry,
  inboundOnly = false,
): RowPolicy {
  if (
    account === undefined ||
    (item !== undefined && item.properties["account"] !== account)
  )
    return { owned: false };
  const incoming =
    entry !== undefined &&
    isReaderManaged(sourceType.id, entry.properties, account);
  const managed =
    item !== undefined &&
    isReaderManaged(sourceType.id, item.properties, account);
  const properties = item?.properties;
  const link = properties?.["canonical_key"];
  const explicit =
    properties?.["reader_create"] === true &&
    properties["account"] === account &&
    properties["reader_id"] == null &&
    (link == null ||
      (typeof link === "string" &&
        link.startsWith(`${account}:reader-document:`)));
  if (!incoming && !managed && !explicit) return { owned: false };
  return {
    owned: true,
    firstAgreement: "hold",
    // A row the export held keeps what was done to it then, such as an archive in Marfa, without carrying it to Reader.
    ...(incoming && item !== undefined && !managed && { adopt: true }),
    fields: {
      ...(inboundOnly &&
        Object.fromEntries(
          readerMutableSourceFields.map((field) => [field, "observe" as const]),
        )),
      // Reader does not take progress for a PDF.
      ...((entry ?? item)?.properties["category"] === "pdf" && {
        reader_reading_progress: "mirror" as const,
      }),
    },
  };
}
