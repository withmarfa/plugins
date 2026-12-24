import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { CheckpointState, Item } from "@withmarfa/connector";
import type { ExportClient, Query, Source } from "../../src/readwise.js";
import {
  exportIdOf,
  ReaderIdentities,
  type IdentityContext,
} from "../../src/reader/identity.js";
import { fixture as connected, readerOn } from "../support.js";
import { rowOf } from "../carrying.js";

// As random as the last 16 of a Reader ID's 26 characters.
const readerId = (n: number) =>
  `01hq${createHash("sha256").update(String(n)).digest("base64url").toLowerCase().slice(0, 22)}`;

interface Shape {
  documents: number;
  each: number;
}
/** A library as the export lists it, with the rows and tombstones a test gives Marfa. */
function library({ documents, each }: Shape) {
  const sources = Array.from({ length: documents }, (_, at): Source => ({
    user_book_id: 20_000_000 + at,
    source: "reader",
    external_id: readerId(at),
    is_deleted: false,
    highlights: Array.from({ length: each }, (_one, n) => ({
      id: 400_000_000 + at * each + n,
      external_id: readerId(1_000_000 + at * each + n),
      text: "A passage",
      is_deleted: false,
    })),
  }));
  const rows: Item[] = [];
  const purged = new Set<string>();
  const saved = new Map<string, unknown>();
  const asked: Query[] = [];
  let heldReads = 0;
  const client: ExportClient = {
    page: (query) => {
      asked.push(query);
      const results =
        query.sourceId !== undefined
          ? sources.filter((one) => one.user_book_id === query.sourceId)
          : query.updatedAfter === undefined
            ? sources
            : [];
      return Promise.resolve({
        count: results.length,
        results,
        nextPageCursor: null,
      });
    },
    sourceForHighlight: () => Promise.resolve(undefined),
  };
  const context: IdentityContext = {
    held: (type) => {
      heldReads += 1;
      return Promise.resolve({
        rows: rows.filter((row) => row.type === type),
        waiting: [],
      });
    },
    inspect: (type, query) => {
      const keys = new Set("links" in query ? query.links : query.source_ids);
      return Promise.resolve({
        items: rows.filter(
          (row) =>
            row.type === type &&
            keys.has(
              "links" in query
                ? String(row.properties["canonical_key"])
                : (row.source_id ?? ""),
            ),
        ),
        tombstones: [...keys]
          .filter((key) => purged.has(key))
          .map((key) => ({ key, purged_at: "", settled_at: "" })),
      });
    },
    pendingOutbound: () => [],
    waiting: () => [],
    log: {
      info: () => undefined,
      warn: () => undefined,
      condition: () => undefined,
      unreached: () => undefined,
    },
  };
  const state: CheckpointState = {
    get: (key) => structuredClone(saved.get(key)),
    checkpoint: (key, value) => {
      saved.set(key, structuredClone(value));
      return Promise.resolve({ committed: true });
    },
  };
  const row = (
    type: "source" | "highlight",
    link: string,
    properties: Record<string, unknown>,
  ) =>
    rows.push(
      rowOf(
        type,
        { account: "one", canonical_key: link, ...properties },
        { id: link, source_id: link },
      ),
    );
  return {
    sources,
    rows,
    purged,
    saved,
    asked,
    client,
    heldReads: () => heldReads,
    size: () => JSON.stringify(saved.get("identities")).length,
    /** Holds a row of each source and highlight, as Reader's listing writes them. */
    holdAll: () => {
      for (const { user_book_id: id, external_id, highlights } of sources) {
        row("source", `one:reader-document:${String(external_id)}`, {
          readwise_id: String(id),
        });
        for (const one of highlights)
          row("highlight", `one:reader-highlight:${String(one.external_id)}`, {
            readwise_id: String(one.id),
            readwise_source_id: String(id),
          });
      }
    },
    /** Holds a row of each highlight alone, as the export writes it. */
    holdHighlights: () => {
      for (const { user_book_id: id, highlights } of sources)
        for (const one of highlights)
          row("highlight", `one:highlight:${String(one.id)}`, {
            readwise_id: String(one.id),
            readwise_source_id: String(id),
            readwise_source: "reader",
            external_id: one.external_id,
          });
    },
    load: () =>
      ReaderIdentities.load("one", "https://example.com", context, state),
    context,
  };
}
const passage = (at: number, of: number) => ({
  id: readerId(1_000_000 + at),
  category: "highlight",
  parent_id: readerId(of),
  content: "A passage",
});

describe("the claims of a large library", () => {
  it("are kept only for what no row says, and ask Marfa for no row where the export has nothing new", async () => {
    const f = library({ documents: 1_000, each: 5 });
    f.holdAll();
    const first = await f.load();
    expect(await first.prepare(f.client, 1)).toBe(true);
    expect(f.size()).toBeLessThan(1_000);
    const reads = f.heldReads();
    const next = await f.load();
    expect(await next.prepare(f.client, 1)).toBe(true);
    expect(f.heldReads()).toBe(reads);
    f.asked.length = 0;
    expect(
      (await next.resolve(passage(7, 1))).enrichment.properties,
    ).toMatchObject({
      readwise_id: "400000007",
      readwise_source_id: "20000001",
    });
    expect(f.asked).toEqual([{ sourceId: 20_000_001 }]);
  });

  it("that a full record from before still holds load, and give way to the rows at the next save", async () => {
    const f = library({ documents: 2_000, each: 5 });
    f.holdAll();
    const aliases: Record<string, unknown> = Object.fromEntries(
      f.sources.flatMap<[string, unknown]>(
        ({ user_book_id: id, external_id, highlights }) => [
          [
            `one:reader-document:${String(external_id)}`,
            [{ natural: `one:source:${String(id)}`, readwiseId: String(id) }],
          ],
          ...highlights.map((one): [string, unknown] => [
            `one:reader-highlight:${String(one.external_id)}`,
            [
              {
                natural: `one:highlight:${String(one.id)}`,
                readwiseId: String(one.id),
                observed: "a".repeat(32),
                sourceId: id,
                parent: external_id,
                active: true,
              },
            ],
          ]),
        ],
      ),
    );
    const start = new Date().toISOString();
    f.saved.set("lifecycle-ready", "reader-claims-with-walk-evidence");
    f.saved.set("identities", {
      account: "one",
      endpoint: "https://example.com",
      aliases: {
        encoding: "deflate-base64",
        data: deflateSync(JSON.stringify(aliases)).toString("base64"),
      },
      cursor: null,
      seen: [],
      complete: true,
      start,
      walk: "a".repeat(32),
    });
    expect(f.size()).toBeGreaterThan(200_000);
    const identities = await f.load();
    expect(await identities.prepare(f.client, 1)).toBe(true);
    expect(f.size()).toBeLessThan(1_000);
    expect(f.asked.every(({ updatedAfter }) => updatedAfter === start)).toBe(
      true,
    );
  });

  it("that have no row and no room are asked for with the source of the document read, and a purged highlight stays purged", async () => {
    const f = library({ documents: 1_600, each: 10 });
    const first = await f.load();
    expect(await first.prepare(f.client, 1)).toBe(true);
    expect(f.size()).toBeLessThan(100 * 1024);
    f.purged.add("one:highlight:400015999");
    const next = await f.load();
    expect(await next.prepare(f.client, 1)).toBe(true);
    f.asked.length = 0;
    expect(await next.resolve(passage(15_998, 1_599))).toMatchObject({
      purged: false,
      enrichment: {
        properties: {
          readwise_id: "400015998",
          readwise_source_id: "20001599",
          readwise_text: "A passage",
        },
      },
    });
    expect(await next.resolve(passage(15_999, 1_599))).toMatchObject({
      purged: true,
    });
    expect(f.asked).toEqual([{ sourceId: 20_001_599 }]);
  });

  it("read the export once more where even the documents have no room, so that a purged one stays purged", async () => {
    const f = library({ documents: 8_000, each: 1 });
    const first = await f.load();
    expect(await first.prepare(f.client, 1)).toBe(true);
    expect(f.size()).toBeLessThan(100 * 1024);
    for (const at of [0, 7_998, 7_999])
      f.purged.add(`one:source:${String(20_000_000 + at)}`);
    const next = await f.load();
    expect(await next.prepare(f.client, 1)).toBe(true);
    f.asked.length = 0;
    for (const at of [0, 7_998, 7_999])
      expect(
        await next.resolve({ id: readerId(at), category: "article" }),
      ).toMatchObject({ purged: true });
    expect(
      await next.resolve({ id: "reader-only", category: "article" }),
    ).toMatchObject({ purged: false });
    expect(f.asked).toEqual([{}]);
  });

  it("of a kind that is turned off are not kept", async () => {
    const f = library({ documents: 1_600, each: 10 });
    const off = "readwise.highlight";
    const writes = (written: (type: string) => string[]) =>
      Object.assign(f.context, { written });
    writes((type) => (type === off ? [] : ["title"]));
    const identities = await f.load();
    await identities.prepare(f.client, 1);
    const saved = JSON.stringify(f.saved.get("identities"));
    expect(saved).not.toContain("leftOut");
    writes(() => ["title"]);
    await identities.prepare(f.client, 1, true);
    expect(JSON.stringify(f.saved.get("identities"))).toContain(
      '"leftOut":"highlights"',
    );
  });

  it("are said by the highlights alone where sources are turned off, before Reader lists them and after", async () => {
    const f = library({ documents: 500, each: 5 });
    Object.assign(f.context, {
      written: (type: string) =>
        type === "readwise.source" ? [] : ["readwise_id"],
    });
    f.holdHighlights();
    const first = await f.load();
    await first.prepare(f.client, 1);
    expect(f.size()).toBeLessThan(1_000);
    const next = await f.load();
    await next.prepare(f.client, 1);
    expect(await next.resolve(passage(7, 1))).toMatchObject({
      enrichment: {
        sourceId: "one:highlight:400000007",
        properties: {
          readwise_source_id: "20000001",
          readwise_text: "A passage",
        },
      },
    });
  });

  it("are kept for a row whose agreement had no room for its IDs", async () => {
    const f = library({ documents: 1, each: 1 });
    f.holdAll();
    const [, highlight] = f.rows;
    if (highlight === undefined) throw new Error("no highlight");
    const { account, canonical_key } = highlight.properties;
    highlight.properties = { account, canonical_key };
    await (await f.load()).prepare(f.client, 1);
    expect(
      await exportIdOf(highlight, {
        state: { get: (key: string) => f.saved.get(key) },
        inspect: f.context.inspect,
        written: () => ["text"],
      } as unknown as Parameters<typeof exportIdOf>[1]),
    ).toBe(400_000_000);
  });

  it("are kept where a second export ID claims one highlight, though a row says the first", async () => {
    const f = library({ documents: 3, each: 2 });
    f.holdAll();
    const [, second] = f.sources;
    if (second === undefined) throw new Error("no source");
    second.highlights.push({
      id: 500_000_000,
      external_id: readerId(1_000_000),
      text: "An earlier passage",
      is_deleted: true,
    });
    await (await f.load()).prepare(f.client, 1);
    const stored = (link: string) =>
      exportIdOf(rowOf("highlight", { account: "one", canonical_key: link }), {
        state: { get: (key: string) => f.saved.get(key) },
        inspect: f.context.inspect,
        written: () => ["text"],
      } as unknown as Parameters<typeof exportIdOf>[1]);
    expect(await stored(`one:reader-highlight:${readerId(1_000_000)}`)).toBe(
      400_000_000,
    );
    f.saved.delete("identities");
    expect(
      await stored(`one:reader-highlight:${readerId(1_000_000)}`),
    ).toBeUndefined();
  });
});

it("asks Reader for no document it lists anyway when the export is read whole each day, and for one the export has changed", async () => {
  const run = await connected(readerOn);
  const { vendor, marfa } = run;
  const [source] = vendor.sources;
  const [exported] = source?.highlights ?? [];
  if (source === undefined || exported === undefined)
    throw new Error("no highlight");
  Object.assign(source, {
    readable_title: "Readable",
    asin: "B000",
    source_url: "private address",
    unique_url: "https://example.com/unique",
    readwise_url: "https://readwise.io/bookreview/1",
    cover_image_url: "https://example.com/cover.png",
    summary: "Exported summary",
    document_note: "Exported note",
    book_tags: [{ name: "exported" }],
  });
  Object.assign(exported, {
    color: "yellow",
    location: 12,
    location_type: "offset",
    end_location: null,
    is_discard: false,
    highlighted_at: "2026-08-01T09:00:00Z",
    created_at: "2026-08-01T09:00:00Z",
    updated_at: "2026-08-01T09:00:00Z",
    url: "https://read.readwise.io/read/hi-1",
    readwise_url: "https://readwise.io/open/11",
    tags: [{ name: "exported" }],
  });
  await run.once();
  await run.once();
  const saved = () =>
    (marfa.connectorState?.["state"] as Record<string, Record<string, string>>)[
      "export"
    ];
  const nextDay = async (): Promise<string[]> => {
    const progress = saved();
    if (progress === undefined) throw new Error("no progress");
    progress["fullAt"] = "2026-01-01T00:00:00.000Z";
    const from = vendor.requests.length;
    await run.once();
    return vendor.requests
      .slice(from)
      .flatMap((one) => /\/v3\/list\/\?id=([^&]+)$/.exec(one)?.[1] ?? []);
  };
  expect(await nextDay()).toEqual([]);
  exported.color = "blue";
  expect(await nextDay()).toEqual(["hi-1"]);
  expect(
    marfa.rows.find(
      ({ properties }) =>
        properties["canonical_key"] === "primary:reader-highlight:hi-1",
    )?.properties["color"],
  ).toBe("blue");
  Object.assign(source, { unique_url: "https://example.com/moved" });
  expect(await nextDay()).toEqual(["doc-1"]);
  marfa.edit(marfa.row("primary:highlight:11").id, { text: "My own words" });
  await run.once();
  expect(await nextDay()).toEqual([]);
});
