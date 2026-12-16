import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Refused, Unreachable } from "@withmarfa/connector";
import {
  readwiseVendor,
  type Fault,
} from "../../../scripts/proof/readwise-vendor.js";
import { HighlightsClient } from "../src/highlights-client.js";
import { ReaderWriteClient } from "../src/reader/reader-write-client.js";

let vendor: Awaited<ReturnType<typeof readwiseVendor>>;
let client: HighlightsClient;
let reader: ReaderWriteClient;

beforeEach(async () => {
  const token = randomUUID();
  vendor = await readwiseVendor({ token });
  const signal = new AbortController().signal;
  client = new HighlightsClient(`${vendor.base}/v2/`, token, signal);
  reader = new ReaderWriteClient(`${vendor.base}/v3/`, token, signal);
  vendor.sources.push({
    user_book_id: 2,
    source: "kindle",
    title: "Book",
    author: "Author",
    highlights: [{ id: 21, text: "Passage" }],
  });
  vendor.documents.set("doc-1", { id: "doc-1", category: "article" });
});
afterEach(() => vendor.close());

const book = {
  title: "Book",
  author: "Author",
  source_type: "marfa",
  category: "books",
};

describe("the Highlights client", () => {
  it("puts a highlight in a source of its own, and makes nothing for one already there", async () => {
    const first = await client.create({ ...book, text: "New" });
    expect(first.sourceId).not.toBe(2);
    expect(first.made).toBeDefined();
    expect(await client.create({ ...book, text: "New" })).toEqual({
      sourceId: first.sourceId,
      made: undefined,
    });
    expect(await client.highlight(first.made ?? 0)).toMatchObject({
      book_id: first.sourceId,
      text: "New",
      note: "",
    });
  });

  it("answers an edit with what Readwise then holds", async () => {
    expect(
      await client.update(21, { text: " Edited ", note: "Note", color: "" }),
    ).toMatchObject({ text: "Edited", note: "Note", color: "" });
  });

  it.each([
    ["highlights", 21],
    ["books", 2],
  ] as const)(
    "adds, lists and removes a tag of %s, each safe to repeat",
    async (of, id) => {
      await client.addTag(of, id, "One");
      await client.addTag(of, id, "One");
      const [tag, ...rest] = await client.tags(of, id);
      expect(rest).toEqual([]);
      expect(tag?.name).toBe("One");
      await client.removeTag(of, id, tag?.id ?? 0);
      await client.removeTag(of, id, tag?.id ?? 0);
      expect(await client.tags(of, id)).toEqual([]);
    },
  );

  it("takes a highlight already gone as removed", async () => {
    await client.remove(21);
    await client.remove(21);
    expect(await client.highlight(21)).toBeUndefined();
  });
});

const writes: [string, string, () => Promise<unknown>][] = [
  [
    "a create",
    "POST /v2/highlights/",
    () => client.create({ ...book, text: "New" }),
  ],
  [
    "an edit",
    "PATCH /v2/highlights/",
    () => client.update(21, { note: "Note" }),
  ],
  [
    "a tag",
    "POST /v2/highlights/21/tags/",
    () => client.addTag("highlights", 21, "One"),
  ],
  ["a delete", "DELETE /v2/highlights/", () => client.remove(21)],
  [
    "a source edit",
    "PATCH /v2/books/",
    () => client.updateSource(2, { title_override: "New" }),
  ],
  [
    "a Reader edit",
    "PATCH /v3/update/",
    () => reader.update("doc-1", { notes: "Note" }),
  ],
];

describe.each(writes)("%s", (_, line, send) => {
  it.each([
    ["lost", { retryAt: undefined, requestNotApplied: undefined }],
    ["down", { retryAt: undefined, requestNotApplied: undefined }],
    ["forbidden", { scope: line.includes("/v3/") ? "Reader" : "Readwise" }],
    ["throttled", { requestNotApplied: true }],
  ] as const satisfies [Fault, object][])(
    "that is %s waits for another run",
    async (how, told) => {
      vendor.fail(how, new RegExp(`^${line}`));
      const error: unknown = await send().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(Unreachable);
      expect(error).toMatchObject(told);
    },
  );
});

it("reports what Readwise refuses as refused", async () => {
  await expect(
    client.update(21, { text: "x".repeat(8_192) }),
  ).rejects.toBeInstanceOf(Refused);
  await expect(
    client.addTag("highlights", 21, "x".repeat(128)),
  ).rejects.toBeInstanceOf(Refused);
});
