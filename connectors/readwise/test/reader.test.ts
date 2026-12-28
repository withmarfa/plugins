import { describe, expect, it } from "vitest";
import {
  parseReaderPage,
  readerContentRevision,
  mapReaderSource,
  mapReaderHighlight,
  highlightType,
} from "../src/readwise.js";

const document = {
  id: "doc",
  category: "podcast",
  title: "Title",
  location: "unknown",
  tags: { 日本語: { name: "日本語" } },
  notes: "",
  reading_progress: 0.3,
};
describe("shared Reader mapping", () => {
  it("keeps unknown metadata, empty clears and Reader-only identities without fabricated export IDs", () => {
    const parsed = parseReaderPage({
      count: 1,
      nextPageCursor: null,
      results: [document],
    });
    const mapped = mapReaderSource("one", parsed.results[0] ?? document);
    expect(mapped.entry.source_id).toBe("one:reader-document:doc");
    expect(mapped.entry.properties).toMatchObject({
      canonical_key: "one:reader-document:doc",
      reader_managed: true,
      category: "podcast",
      reader_location: "unknown",
      reader_reading_progress: 0.3,
      notes: "",
    });
    expect(mapped.entry.properties).not.toHaveProperty("tags");
    expect(mapped.entry.tags).toEqual(["日本語"]);
    expect(mapped.entry.properties["readwise_id"]).toBeUndefined();
    expect(highlightType.fields["readwise_id"]?.required).not.toBe(true);
  });
  it("uses Reader passage and keeps differing export passage with the old natural key", () => {
    const mapped = mapReaderHighlight(
      "one",
      {
        id: "hi",
        category: "highlight",
        parent_id: "doc",
        content: "Reader text",
        notes: "",
        tags: null,
      },
      {
        sourceId: "one:highlight:42",
        properties: {
          readwise_id: "42",
          text: "Export text",
          readwise_source_id: "7",
        },
      },
    );
    expect(mapped.entry.source_id).toBe("one:highlight:42");
    expect(mapped.entry.properties).toMatchObject({
      text: "Export text",
      readwise_text: "Export text",
      readwise_id: "42",
      note: "",
    });
    expect(mapped.entry.connections).toEqual({
      "excerpt-of": [
        { type: "readwise.source", id: "one:reader-document:doc" },
      ],
      references: [],
    });
  });
  it("takes from a row what the export alone gives and what Marfa replaced, and nothing else", () => {
    const highlight = { id: "hi", category: "highlight", content: "Text" };
    const theirs = { rating: 4, shelf_mark: "QA 76" };
    const replaced = { readwise_replaced: ["color:0123456789ab"] };
    const { entry } = mapReaderHighlight("one", highlight, {
      properties: { ...theirs, ...replaced, location: 7, asin: "theirs" },
    });
    expect(entry.properties).toMatchObject({ ...replaced, location: 7 });
    for (const field of [...Object.keys(theirs), "asin"])
      expect(entry.properties).not.toHaveProperty(field);
    const source = mapReaderSource("one", document, {
      properties: { ...theirs, asin: "B0EXAMPLE", location: "theirs" },
    });
    expect(source.entry.properties).toMatchObject({ asin: "B0EXAMPLE" });
    for (const field of [...Object.keys(theirs), "location"])
      expect(source.entry.properties).not.toHaveProperty(field);
  });
  it("preserves over-limit text through explicit file plans and keeps orphans", () => {
    const text = "漢".repeat(100_001);
    const mapped = mapReaderHighlight("one", {
      id: "hi",
      category: "highlight",
      content: text,
      parent_id: null,
    });
    expect(mapped.textFiles[0]?.text).toBe(text);
    expect(mapped.entry.properties["reader_text_files"]).toContain(
      mapped.textFiles[0]?.key,
    );
    expect(mapped.conditions).toContain("unresolved-parent");
    expect(mapped.entry.connections).toEqual({
      "excerpt-of": [],
      references: [],
    });
  });
  it("rejects malformed pages without converting failure to emptiness", () => {
    for (const value of [
      {},
      { count: 1, nextPageCursor: null, results: [null] },
      { count: 1, nextPageCursor: null, results: [{ ...document, tags: 3 }] },
      {
        count: 1,
        nextPageCursor: null,
        results: [{ id: "hi", category: "highlight" }],
      },
    ])
      expect(() => parseReaderPage(value)).toThrow();
  });
  it("leaves out a document whose ID is not valid and still counts it", () => {
    const parsed = parseReaderPage({
      count: 3,
      nextPageCursor: null,
      results: [document, { id: "" }, { category: "article" }],
    });
    expect(parsed.results).toEqual([document]);
    expect(parsed.leftOut).toHaveLength(2);
    expect(parseReaderPage(parsed).leftOut).toHaveLength(2);
    for (const id of [document.id, "bad\u0001id"])
      expect(() =>
        parseReaderPage({
          count: 2,
          nextPageCursor: null,
          results: [
            { ...document, id },
            { ...document, id },
          ],
        }),
      ).toThrow("duplicate");
  });
});

it("shares content revisions across omitted notes and refreshed fetch options", () => {
  const revision = readerContentRevision(document);
  expect(
    readerContentRevision(
      {
        ...document,
        html_content: "Fetched HTML",
        raw_source_url: "https://example.com/?signature=temporary",
      },
      [],
    ),
  ).toBe(revision);
  expect(
    readerContentRevision({ ...document, updated_at: "2026-10-15T12:00:00Z" }),
  ).not.toBe(revision);
});
it("keeps retained note identities when content work supplies no verified notes", () => {
  const notes = { n: { content: "Retained annotation", parent_id: "hi" } };
  const mapped = mapReaderHighlight(
    "one",
    { id: "hi", category: "highlight", content: "Long passage", notes: "" },
    { notes: [], properties: { reader_notes: notes } },
  );
  expect(mapped.entry.properties["reader_notes"]).toEqual(notes);
  expect(mapped.entry.properties["note"]).toBe("");
});
