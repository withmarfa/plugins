import { contentMaxBytes, endpoint, identity } from "../readwise.js";
import type { SettingValues } from "@withmarfa/connector";
import type { settings } from "../settings.js";
export interface ReaderConfig {
  account: string;
  reader: boolean;
  readerBase: string;
  exportBase: string;
  books: boolean;
  booksBase: string;
  includeFeed: boolean;
  inboundOnly: boolean;
  keepMine: boolean;
  propagatePurge: boolean;
  contentMaxBytes: number;
}
/** How many rows that a full listing left out are asked for by ID. The next one finds the rest. */
export const missingLimit = 3_000;

export function parseConfig(
  values: SettingValues<typeof settings>,
): ReaderConfig {
  identity(values.readwise_account, "source", 1);
  return {
    account: values.readwise_account,
    reader: values.readwise_reader,
    contentMaxBytes: contentMaxBytes(values.readwise_content_max_bytes),
    readerBase: endpoint(
      values.readwise_reader_api_url,
      "readwise_reader_api_url",
    ),
    exportBase: endpoint(values.readwise_api_url, "readwise_api_url"),
    books: values.readwise_books,
    booksBase: endpoint(
      values.readwise_books_api_url,
      "readwise_books_api_url",
    ),
    includeFeed: values.readwise_reader_include_feed,
    inboundOnly: values.readwise_reader_inbound_only,
    keepMine: values.readwise_returned_highlights === "Keep mine",
    propagatePurge: values.readwise_reader_propagate_purge,
  };
}
