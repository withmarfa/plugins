import { describe, expect, it } from "vitest";
import { fixture, readerOn } from "./support.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;

function tagsOf(marfa: Fixture["marfa"], sourceId: string): string[] {
  return [...(marfa.tags.get(marfa.row(sourceId).id) ?? [])].sort();
}

function raised(marfa: Fixture["marfa"], prefix: string): string[] {
  return Object.keys(marfa.problems.get("readwise") ?? {}).filter((key) =>
    key.startsWith(prefix),
  );
}

function readerBook(vendor: Fixture["vendor"]) {
  const [book] = vendor.sources;
  const [highlight] = book?.highlights ?? [];
  if (book === undefined || highlight === undefined)
    throw new Error("fixture source missing");
  return { book, highlight };
}

describe("tags and favorites from the export", () => {
  it("lands a source's and a highlight's tags, and a favorite, as Marfa tags", async () => {
    const { marfa, vendor, once, rows } = await fixture();
    const { book, highlight } = readerBook(vendor);
    book.book_tags = [{ name: "Reading" }, { name: " Reading " }];
    highlight.tags = [{ name: "quote" }, { name: "Quote" }];
    highlight.is_favorite = true;
    const other = vendor.sources[1]?.highlights[0];
    if (other !== undefined) other.is_favorite = false;
    await once();
    expect(tagsOf(marfa, "primary:source:1")).toEqual(["Reading"]);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual([
      "Quote",
      "favorite",
      "quote",
    ]);
    expect(tagsOf(marfa, "primary:highlight:21")).toEqual([]);
    for (const row of [
      ...rows("readwise.source"),
      ...rows("readwise.highlight"),
    ]) {
      expect(row.properties).not.toHaveProperty("tags");
      expect(row.properties).not.toHaveProperty("is_favorite");
    }
  });

  it("keeps tags at Readwise when they land in a field named tags on another type", async () => {
    const run = await fixture();
    run.vendor.sources.splice(0, Infinity, {
      user_book_id: 2,
      source: "kindle",
      title: "Book",
      highlights: [
        {
          id: 21,
          text: "Kindle passage",
          tags: [{ name: "a" }, { name: "b" }],
        },
      ],
    });
    run.vendor.documents.clear();
    run.marfa.types.set("my.highlight", {
      id: "my.highlight",
      fields: {
        text: { type: "string" },
        tags: { type: "array", items_type: "string" },
      },
    });
    run.marfa.mapping.version = 1;
    run.marfa.mapping.kinds["highlight"] = {
      enabled: true,
      target_type: "my.highlight",
      tier: "feed",
      tags: { field: "tags" },
    };
    run.marfa.saveMapping();
    await run.once();
    await run.once();
    expect(run.vendor.writes).toEqual([]);
    expect(run.marfa.row("primary:highlight:21").properties["tags"]).toEqual([
      "a",
      "b",
    ]);
  });

  it("follows the vendor as it adds, removes and unflags", async () => {
    const { marfa, vendor, once } = await fixture();
    const { highlight } = readerBook(vendor);
    highlight.tags = [{ name: "a" }, { name: "b" }];
    highlight.is_favorite = true;
    await once();
    highlight.tags = [{ name: "b" }, { name: "c" }];
    highlight.is_favorite = false;
    await once();
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual(["b", "c"]);
  });

  it("clears what an earlier release wrote as properties, and keeps the tags as Marfa tags", async () => {
    const { marfa, vendor, once, rows } = await fixture();
    const { book, highlight } = readerBook(vendor);
    await once();
    book.book_tags = [{ name: "kept" }];
    highlight.tags = [{ name: "kept" }];
    highlight.is_favorite = true;
    marfa.row("primary:source:1").properties["tags"] = ["kept"];
    marfa.row("primary:highlight:11").properties["tags"] = ["kept"];
    marfa.row("primary:highlight:11").properties["is_favorite"] = true;
    await once();
    expect(tagsOf(marfa, "primary:source:1")).toEqual(["kept"]);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual(["favorite", "kept"]);
    for (const row of rows("readwise.highlight")) {
      expect(row.properties).not.toHaveProperty("tags");
      expect(row.properties).not.toHaveProperty("is_favorite");
    }
    expect(marfa.row("primary:source:1").properties).not.toHaveProperty("tags");
    expect(vendor.writes).toEqual([]);
  });

  it("keeps a tag set in Marfa while nothing may be sent", async () => {
    const { marfa, vendor, once } = await fixture({
      readwise_reader_inbound_only: true,
    });
    const { highlight } = readerBook(vendor);
    highlight.tags = [{ name: "a" }];
    await once();
    marfa.setTags(marfa.row("primary:highlight:11").id, ["a", "mine"]);
    await once();
    expect(vendor.writes).toEqual([]);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual(["a", "mine"]);
    highlight.tags = [{ name: "b" }];
    await once();
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual(["b", "mine"]);
  });
});

describe("tags and favorites of rows Reader manages", () => {
  async function managed() {
    const made = await fixture();
    const { vendor } = made;
    const { highlight } = readerBook(vendor);
    highlight.is_favorite = true;
    vendor.documents.set("doc-1", {
      ...vendor.documents.get("doc-1"),
      id: "doc-1",
      category: "article",
      tags: { read: { name: "read" } },
    });
    vendor.documents.set("hi-1", {
      ...vendor.documents.get("hi-1"),
      id: "hi-1",
      category: "highlight",
      tags: { retained: { name: "retained" } },
    });
    await made.once();
    await made.once(readerOn);
    await made.once(readerOn);
    return made;
  }

  it("takes Reader's tags, and the export's favorite, once Reader manages the rows", async () => {
    const { marfa, rows } = await managed();
    expect(marfa.row("primary:highlight:11").properties["reader_id"]).toBe(
      "hi-1",
    );
    expect(tagsOf(marfa, "primary:source:1")).toEqual(["read"]);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual([
      "favorite",
      "retained",
    ]);
    for (const row of [
      ...rows("readwise.source"),
      ...rows("readwise.highlight"),
    ]) {
      expect(row.properties).not.toHaveProperty("tags");
      expect(row.properties).not.toHaveProperty("is_favorite");
    }
  });

  it("adds a tag set in Marfa to Reader's own list, leaving what only Reader holds", async () => {
    const { marfa, vendor, once } = await managed();
    const document = vendor.documents.get("hi-1");
    if (document !== undefined)
      document.tags = {
        retained: { name: "retained" },
        "reader-only": { name: "reader-only" },
      };
    marfa.setTags(marfa.row("primary:highlight:11").id, [
      "favorite",
      "retained",
      "mine",
    ]);
    await once(readerOn);
    expect(vendor.writes).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/hi-1/",
        body: { tags: ["retained", "reader-only", "mine"] },
      },
    ]);
    expect(
      Object.keys(vendor.documents.get("hi-1")?.tags ?? {}).sort(),
    ).toEqual(["mine", "reader-only", "retained"]);
    await once(readerOn);
    expect(vendor.writes).toHaveLength(1);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual([
      "favorite",
      "mine",
      "reader-only",
      "retained",
    ]);
  });

  it("removes only the tag taken away in Marfa, and a source's the same way", async () => {
    const { marfa, vendor, once } = await managed();
    marfa.setTags(marfa.row("primary:highlight:11").id, ["favorite"]);
    marfa.setTags(marfa.row("primary:source:1").id, ["read", "new"]);
    await once(readerOn);
    expect(
      [...vendor.writes].sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      {
        method: "PATCH",
        path: "/v3/update/doc-1/",
        body: { tags: ["read", "new"] },
      },
      { method: "PATCH", path: "/v3/update/hi-1/", body: { tags: [] } },
    ]);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual(["favorite"]);
  });

  it("sends nothing for a tag Reader already holds", async () => {
    const { marfa, vendor, once } = await managed();
    // Reader added the tag itself, as Marfa was adding it.
    const document = vendor.documents.get("hi-1");
    if (document !== undefined)
      document.tags = {
        retained: { name: "retained" },
        same: { name: "same" },
      };
    marfa.setTags(marfa.row("primary:highlight:11").id, [
      "favorite",
      "retained",
      "same",
    ]);
    await once(readerOn);
    expect(vendor.writes).toEqual([]);
    expect(raised(marfa, "tags-")).toEqual([]);
  });

  it("keeps a favorite set in Marfa, since Reader has none, says so, and does not send it again", async () => {
    const { marfa, vendor, once } = await managed();
    const passage = marfa.row("primary:highlight:11");
    marfa.setTags(passage.id, ["retained"]);
    await once(readerOn);
    expect(vendor.writes).toEqual([]);
    expect(raised(marfa, "tags-untaken:")).toHaveLength(1);
    marfa.setTags(passage.id, ["retained", "favorite"]);
    await once(readerOn);
    await once(readerOn);
    expect(vendor.writes).toEqual([]);
    expect(tagsOf(marfa, "primary:highlight:11")).toEqual([
      "favorite",
      "retained",
    ]);
  });

  it("still lands the export's tags and favorite on a row only the export holds", async () => {
    const { marfa, vendor, once } = await managed();
    const other = vendor.sources[1]?.highlights[0];
    if (other === undefined) throw new Error("fixture highlight missing");
    other.tags = [{ name: "from-export" }];
    other.is_favorite = true;
    await once(readerOn);
    expect(tagsOf(marfa, "primary:highlight:21")).toEqual([
      "favorite",
      "from-export",
    ]);
  });

  it("sends a tag set on a row the export alone holds once", async () => {
    const { marfa, vendor, once } = await managed();
    marfa.setTags(marfa.row("primary:highlight:21").id, ["mine"]);
    marfa.setTags(marfa.row("primary:source:2").id, ["mine"]);
    await once(readerOn);
    await once(readerOn);
    expect(vendor.writes.map(({ path, body }) => [path, body]).sort()).toEqual([
      ["/v2/books/2/tags/", { name: "mine" }],
      ["/v2/highlights/21/tags/", { name: "mine" }],
    ]);
    expect(raised(marfa, "tags-")).toEqual([]);
    expect(tagsOf(marfa, "primary:highlight:21")).toEqual(["mine"]);
  });
});
