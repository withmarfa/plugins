import { expect, it } from "vitest";
import { parseConfig } from "../../src/reader/config.js";

const values = (maximum = 268435456) => ({
  readwise_account: "sample",
  readwise_access_token: "fixture",
  readwise_api_url: "https://readwise.io/api/v2/",
  readwise_reader_api_url: "https://readwise.io/api/v3/",
  readwise_books: false,
  readwise_books_api_url: "https://readwise.io/books/api/v1/",
  readwise_reader_include_feed: false,
  readwise_reader_inbound_only: false,
  readwise_reader_propagate_purge: false,
  readwise_returned_highlights: "Keep mine",
  readwise_confirm_deletes: undefined,
  readwise_confirm_archives: undefined,
  readwise_content_max_bytes: maximum,
  readwise_reader: false,
});

it.each([1, 143307926, 1073741824])(
  "uses the configured resource byte limit %s",
  (input) => {
    expect(parseConfig(values(input))).toMatchObject({
      contentMaxBytes: input,
    });
  },
);
it.each([0, -1, 1.5, Number.NaN, Infinity, 1073741825, 9007199254740992])(
  "rejects invalid resource byte limit %s",
  (input) => {
    expect(() => parseConfig(values(input))).toThrow(
      "readwise_content_max_bytes",
    );
  },
);
