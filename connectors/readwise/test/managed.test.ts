import { describe, expect, it } from "vitest";
import type { Item, Entry } from "@withmarfa/connector";
import {
  highlightFields,
  mapReaderHighlight,
  mapSource,
  sourceFields,
  readerIdentity,
  type ReaderReader,
  type ContentJob,
  type Highlight,
  type Source,
} from "../src/readwise.js";
import {
  PreservationQueueFull,
  SharedRows,
  type Prepared,
  type SharedContext,
} from "../src/managed.js";
import { exportPolicy } from "../src/policy.js";
const row = (sourceId = "one:source:7"): Item => ({
  id: "held",
  source_id: sourceId,
  source: "readwise",
  type: "readwise.source",
  state: "active",
  version: 1,
  fingerprint: null,
  read_only_reason: null,
  schema_version: 1,
  occurred_at: "2026-01-01T00:00:00Z",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  last_activity_at: "2026-01-01T00:00:00Z",
  trashed_at: null,
  restored_at: null,
  read_only: false,
  web_url: "http://localhost:8600/i/item",
  app_url: "marfa://instance/item",
  properties: {
    account: "one",
    canonical_key: readerIdentity("one", "document", "doc"),
    reader_id: "doc",
    reader_managed: true,
    title: "Local pending",
    notes: "Local note",
  },
});
function setup(
  items: Item[] = [],
  preserve?: (job: ContentJob) => Promise<void>,
) {
  const writes: { type: string; entries: readonly Entry[] }[] = [];
  const reader: ReaderReader = {
    page: () =>
      Promise.resolve({ count: 0, nextPageCursor: null, results: [] }),
    document: () =>
      Promise.resolve({
        id: "doc",
        category: "article",
        title: "Reader title",
        notes: "Reader note",
      }),
  };
  const context = {
    inspect: (
      _type: string,
      query: { links?: readonly string[]; source_ids?: readonly string[] },
    ) =>
      Promise.resolve({
        items: items.filter(
          (item) =>
            (query.links?.includes(String(item.properties["canonical_key"])) ??
              false) ||
            query.source_ids?.includes(item.source_id ?? ""),
        ),
        tombstones: [],
      }),
    held: (type: string) =>
      Promise.resolve({
        rows: items.filter((item) => item.type === type),
        waiting: [],
      }),
    written: (type: string) =>
      type === "readwise.highlight" ? highlightFields : sourceFields,
    unread: (() => undefined) as SharedContext["unread"],
    stillThere: (() => undefined) as SharedContext["stillThere"],
    log: { condition: () => undefined },
  };
  const shared = new SharedRows("one", context, reader, preserve);
  const made = (entry: Prepared | undefined) =>
    typeof entry === "function" ? entry() : entry;
  return {
    shared,
    source: async (source: Source) =>
      made(shared.source(source, await shared.findSources([source]))),
    highlight: async (source: Source, highlight: Highlight) =>
      made(
        shared.highlight(
          source,
          highlight,
          await shared.findHighlights([{ ...source, highlights: [highlight] }]),
        ),
      ),
    context,
    reader,
    writes,
    scope: {
      upsert: (type: string, entries: readonly Entry[]) => {
        writes.push({ type, entries });
        return Promise.resolve();
      },
    },
  };
}
describe("export rows Reader manages", () => {
  it("replays an earlier missing row after a later capacity stop and restart", async () => {
    const items = Array.from({ length: 21 }, (_, index) => {
      const id = String(index).padStart(4, "0");
      const canonical = readerIdentity("one", "document", id);
      return {
        ...row(canonical),
        id: canonical,
        properties: {
          ...row().properties,
          canonical_key: canonical,
          reader_id: id,
        },
      };
    });
    let full = true;
    const preserve = (job: ContentJob) => {
      if (full && job.id === "0002")
        throw new PreservationQueueFull("queue is full");
      return Promise.resolve();
    };
    const f = setup(items, preserve);
    const there = new Set<string>();
    f.context.stillThere = (_, keys) => {
      for (const key of keys) there.add(key);
    };
    const documents = items.map((item) => ({
      id: item.properties.reader_id,
      category: "article",
      title: "Current Reader title",
    }));
    f.reader.page = () =>
      Promise.resolve({
        count: 20,
        nextPageCursor: null,
        results: documents.slice(1),
      });
    const kept = new Map<string, unknown>();
    const scope = {
      ...f.scope,
      state: {
        get: (key: string) => kept.get(key),
        checkpoint: (key: string, value: unknown) => {
          kept.set(key, value);
          return Promise.resolve({ committed: true });
        },
      },
    };
    expect(await f.shared.refresh(scope)).toBe(false);
    // Reader listed these, though the full queue kept most of them from being written.
    expect([...there].sort()).toEqual(items.slice(1).map(({ id }) => id));
    const interruptedCursor = kept.get("cursor");
    full = false;
    const restarted = new SharedRows("one", f.context, f.reader, preserve);
    expect(await restarted.refresh(scope)).toBe(false);
    expect(interruptedCursor).toBeUndefined();
    expect(
      f.writes
        .flatMap(({ entries }) => entries)
        .some((entry) => entry.source_id === "one:reader-document:0020"),
    ).toBe(true);
    expect(
      f.writes
        .flatMap(({ entries }) => entries)
        .some((entry) => entry.source_id === "one:reader-document:0000"),
    ).toBe(false);
    f.reader.page = () =>
      Promise.resolve({ count: 21, nextPageCursor: null, results: documents });
    expect(
      await new SharedRows("one", f.context, f.reader, preserve).refresh(scope),
    ).toBe(true);
    expect(
      f.writes
        .flatMap(({ entries }) => entries)
        .some((entry) => entry.source_id === "one:reader-document:0000"),
    ).toBe(true);
  });
  it("leaves the rows before the cursor unread in one call", async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      ...row(readerIdentity("one", "document", `doc-${String(index)}`)),
      id: `row-${String(index).padStart(2, "0")}`,
    }));
    const f = setup(items);
    const calls: number[] = [];
    f.context.unread = (_, keys) => {
      if (typeof keys === "function") throw new Error("not the IDs");
      calls.push([...(keys ?? [])].length);
    };
    await f.shared.refresh({
      ...f.scope,
      state: {
        get: () => "row-11",
        checkpoint: () => Promise.resolve({ committed: true }),
      },
    });
    expect(calls).toEqual([12]);
  });
  it.each([false, true])(
    "refreshes a cleared annotation when its old record is absent: %s",
    async (present) => {
      const held = row("one:reader-highlight:hi");
      held.type = "readwise.highlight";
      held.properties = {
        account: "one",
        canonical_key: readerIdentity("one", "highlight", "hi"),
        reader_id: "hi",
        reader_managed: true,
        text: "Passage",
        note: "Old note",
        reader_notes: { note: { content: "Old note" } },
      };
      const f = setup([held]);
      f.reader.document = (id) =>
        Promise.resolve(
          id === "hi"
            ? {
                id: "hi",
                category: "highlight",
                parent_id: "doc",
                content: "Passage",
                notes: "",
              }
            : present
              ? {
                  id: "note",
                  category: "note",
                  parent_id: "hi",
                  content: "Old note",
                }
              : undefined,
        );
      await f.shared.refresh(f.scope);
      expect(f.writes).toHaveLength(1);
      expect(f.writes[0]?.entries[0]?.properties["note"]).toBe("");
      if (!present)
        expect(f.writes[0]?.entries[0]?.properties["reader_notes"]).toEqual(
          held.properties["reader_notes"],
        );
    },
  );
  it("copies what the row holds when it is written, not when its page was looked up", async () => {
    const held = row();
    const f = setup([held]);
    const source: Source = {
      user_book_id: 7,
      source: "reader",
      external_id: "doc",
      highlights: [],
    };
    const prepared = f.shared.source(
      source,
      await f.shared.findSources([source]),
    );
    held.properties = { ...held.properties, progress: 0.5 };
    if (typeof prepared !== "function") throw new Error("Reader manages it");
    expect((await prepared()).properties["progress"]).toBe(0.5);
  });
  it("keeps standalone export mapping without asking Reader", async () => {
    const f = setup();
    f.reader.document = () =>
      Promise.reject(new Error("Unexpected Reader call"));
    const source = {
      user_book_id: 7,
      title: "Export title",
      external_id: "doc",
      source: "reader",
      highlights: [],
    };
    const result = await f.source(source);
    expect(result).toEqual(mapSource("one", source));
  });
  it("enriches Reader-first rows without changing their natural key or reading stale export text", async () => {
    const f = setup([row("one:reader-document:doc")]);
    const result = await f.source({
      user_book_id: 7,
      title: "Stale export",
      external_id: "doc",
      source: "reader",
      highlights: [],
    });
    expect(result?.source_id).toBe("one:reader-document:doc");
    expect(result?.properties).toMatchObject({
      readwise_id: "7",
      title: "Reader title",
      notes: "Reader note",
      reader_managed: true,
    });
  });
  it("refreshes managed Reader-only rows even without any export changes", async () => {
    const f = setup([row("one:reader-document:doc")]);
    await f.shared.refresh(f.scope);
    expect(f.writes[0]?.entries[0]?.properties["title"]).toBe("Reader title");
  });
  it("never falls back to stale export values after Reader failure", async () => {
    const f = setup([row()]);
    f.reader.document = () => Promise.reject(new Error("Reader unavailable"));
    await expect(
      f.source({
        user_book_id: 7,
        title: "Stale",
        source: "reader",
        external_id: "doc",
        highlights: [],
      }),
    ).rejects.toThrow("Reader unavailable");
  });
  it("durably queues oversized Reader text before returning refreshed metadata", async () => {
    const jobs: ContentJob[] = [];
    const f = setup([row()], (job) => {
      jobs.push(job);
      return Promise.resolve();
    });
    f.reader.document = () =>
      Promise.resolve({
        id: "doc",
        category: "article",
        title: "Reader title",
        notes: "n".repeat(100001),
      });
    const result = await f.source({
      user_book_id: 7,
      title: "Export",
      source: "reader",
      external_id: "doc",
      highlights: [],
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: "doc",
      canonical: "one:reader-document:doc",
      type: "readwise.source",
    });
    expect(result?.properties["notes"]).toBe("Local note");
  });
  it("blocks stale export admission after adoption and observes pending shared edits", () => {
    const held = row();
    expect(
      exportPolicy("readwise.source", held, {
        source_id: "one:source:7",
        properties: { title: "Stale" },
      }).owned,
    ).toBe(false);
    expect(
      exportPolicy("readwise.source", held, {
        source_id: held.source_id ?? "",
        properties: held.properties,
      }).fields?.["notes"],
    ).toBe("observe");
  });
  describe("a Reader-managed picture highlight", () => {
    const picture =
      "![](https://readwise-assets.s3.amazonaws.com/media/picture.png)";
    const document = {
      id: "hi",
      category: "highlight",
      parent_id: "doc",
      content: "",
      notes: "",
    };
    function managedRow(properties: Record<string, unknown> = {}): Item {
      return {
        ...row("one:reader-highlight:hi"),
        type: "readwise.highlight",
        properties: {
          account: "one",
          canonical_key: readerIdentity("one", "highlight", "hi"),
          reader_id: "hi",
          reader_managed: true,
          reader_parent_id: "doc",
          category: "highlight",
          text: "",
          note: "",
          readwise_id: "42",
          readwise_source_id: "7",
          readwise_text: picture,
          external_id: "hi",
          ...properties,
        },
      };
    }
    function runs(exportTitle: string | undefined) {
      const held = managedRow();
      const f = setup([held]);
      f.reader.document = (id) =>
        Promise.resolve(id === "hi" ? document : undefined);
      return {
        reader() {
          held.properties = mapReaderHighlight("one", document, {
            properties: held.properties,
            sourceId: held.source_id ?? "",
          }).entry.properties;
          return held.properties;
        },
        async highlights() {
          const entry = await f.highlight(
            {
              user_book_id: 7,
              ...(exportTitle !== undefined && { title: exportTitle }),
              external_id: "doc",
              source: "reader",
              highlights: [],
            },
            { id: 42, text: picture, external_id: "hi" },
          );
          if (entry === undefined) throw new Error("No entry");
          held.properties = entry.properties;
          return held.properties;
        },
      };
    }
    it.each(["Export Title", undefined])(
      "holds the passage in text and no title or body in either order, export title %s",
      async (exportTitle) => {
        const run = runs(exportTitle);
        const written = { ...run.reader() };
        expect(written["text"]).toBe(picture);
        expect(written).not.toHaveProperty("title");
        expect(written).not.toHaveProperty("body");
        expect(await run.highlights()).toEqual(written);
        expect(run.reader()).toEqual(written);
        const other = runs(exportTitle);
        const exported = { ...(await other.highlights()) };
        expect(exported["text"]).toBe(picture);
        expect(exported).not.toHaveProperty("title");
        expect(exported).not.toHaveProperty("body");
        expect(other.reader()).toEqual(exported);
      },
    );
    it("takes a date the export refuses out of the field it held", async () => {
      const held = managedRow({ highlighted_at: "2025-01-01T00:00:00Z" });
      const f = setup([held]);
      f.reader.document = (id) =>
        Promise.resolve(id === "hi" ? document : undefined);
      const entry = await f.highlight(
        {
          user_book_id: 7,
          external_id: "doc",
          source: "reader",
          highlights: [],
        },
        { id: 42, text: picture, external_id: "hi", highlighted_at: "soon" },
      );
      expect(entry?.properties["highlighted_at"]).toBeUndefined();
      expect(entry?.properties["original_values"]).toEqual({
        highlighted_at: "soon",
      });
    });
  });
});
