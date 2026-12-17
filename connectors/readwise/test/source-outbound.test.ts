import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Refused, Unreachable, type Change } from "@withmarfa/connector";
import {
  carrying,
  changeOf,
  pastTheLimit,
  rowOf,
  type Carrying,
} from "./carrying.js";

let run: Carrying;
beforeEach(async () => {
  run = await carrying();
  run.vendor.sources.push({
    user_book_id: 2,
    source: "kindle",
    title: "A Book",
    author: "Author",
    category: "books",
    book_tags: [
      { id: 1, name: "old" },
      { id: 2, name: "theirs" },
    ],
    highlights: [],
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await run.vendor.close();
});

const tags = { added: ["new"], removed: ["old"] };
function edit(
  fields: Record<string, unknown>,
  more: Partial<Change> = {},
): Change {
  return changeOf(
    "updated",
    rowOf(
      "source",
      {
        canonical_key: "primary:source:2",
        readwise_id: "2",
        readwise_source: "kindle",
        title: "A Book",
        author: "Author",
        category: "books",
        ...fields,
      },
      { source_id: "primary:source:2" },
    ),
    { changed: new Set(Object.keys(fields)), ...more },
  );
}

describe("a source outside Reader", () => {
  it.each([
    [{ title: "Mine" }, { title_override: "Mine" }, { title: "Mine" }],
    [{ author: "Mine" }, { author_override: "Mine" }, { author: "Mine" }],
    [
      { category: "article" },
      { category: "articles" },
      { category: "articles" },
    ],
    // Cleared, so the answer is what the source came with.
    [{ title: undefined }, { title_override: "" }, { title: "A Book" }],
    [{ author: "" }, { author_override: "" }, { author: "Author" }],
  ])("sends %o as %o", async (fields, sent, answered) => {
    const answer = await run.change(edit(fields));
    expect(run.vendor.writes).toMatchObject([
      { method: "PATCH", path: "/v2/books/2/", body: sent },
    ]);
    expect(answer).toMatchObject({
      source_id: "primary:source:2",
      properties: answered,
    });
  });

  it("adds and removes the tags changed in Marfa and keeps the rest", async () => {
    const answer = await run.change(edit({}, { tags }));
    expect(run.sent()).toEqual([
      "DELETE /v2/books/2/tags/1/",
      'POST /v2/books/2/tags/ {"name":"new"}',
    ]);
    expect(answer?.tags).toEqual(["theirs", "new"]);
  });

  it.each([/PATCH/, /DELETE/, /POST/])(
    "goes through once where %s loses its answer or is throttled",
    async (on) => {
      for (const how of ["lost", "throttled"] as const) {
        run.vendor.fail(how, on);
        const title = `By ${how}`;
        const change = edit({ title }, { tags });
        run.vendor.sources[0]?.book_tags?.push({ id: 1, name: "old" });
        await expect(run.change(change)).rejects.toBeInstanceOf(Unreachable);
        if (how === "throttled") pastTheLimit();
        const answer = await run.change(change);
        expect(answer).toMatchObject({
          properties: { title },
          tags: ["theirs", "new"],
        });
        vi.useRealTimers();
        Object.assign(run.vendor.sources[0] ?? {}, {
          book_tags: [
            { id: 1, name: "old" },
            { id: 2, name: "theirs" },
          ],
        });
      }
    },
  );

  it("refuses a category Readwise has no place for, and a tag too long", async () => {
    await expect(
      run.change(edit({ category: "supplementals" })),
    ).rejects.toThrow("books, articles, tweets or podcasts");
    await expect(
      run.change(edit({}, { tags: { added: ["x".repeat(128)], removed: [] } })),
    ).rejects.toBeInstanceOf(Refused);
    expect(run.vendor.requests).toEqual([]);
  });

  it("is never deleted from Readwise, which has no way to", async () => {
    const { item } = edit({});
    for (const kind of ["trashed", "purged"] as const) {
      await run.change(changeOf(kind, item));
      await run.preflight({ [`${kind.slice(0, 5)}s`]: [changeOf(kind, item)] });
    }
    expect(
      await run.remake(changeOf("restored", item, { was: "trashed" })),
    ).toBe(false);
    expect(run.held).toEqual([]);
    expect(run.vendor.requests).toEqual([]);
  });
});

it("is linked by a name of the connector's own until its first highlight, which its tags and edits wait for", async () => {
  const made = rowOf("source", { title: "My Book" }, { id: "mine" });
  const link = "primary:unsent-source:mine";
  expect(
    await run.change(
      changeOf("created", made, { tags: { added: ["new"], removed: [] } }),
    ),
  ).toMatchObject({
    properties: { title: "My Book", account: "primary", canonical_key: link },
    tags: [],
  });
  expect([...run.links]).toEqual([[link, "mine"]]);
  await expect(
    run.change(
      changeOf("updated", made, { changed: new Set(["title"]), tags }),
    ),
  ).rejects.toMatchObject({ name: "Declined", leave: true });
  expect(run.vendor.requests).toEqual([]);
});
