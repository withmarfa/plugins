import assert from "node:assert/strict";
import { createClient, type MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  create,
  purge,
  registration,
  restore,
  rowsOf,
  setTags,
  tagsOf,
  trash,
  type Item,
} from "./connector.js";
import { enrichmentPollMs, type ProofServer } from "./server.js";
import { freshConnectorKey, type ConnectorKey } from "./host.js";
import { installerKeyAt } from "./install.js";
import { readwiseVendor } from "./readwise-vendor.js";

// The sweep writes extracted text onto a file row some time after the connector wrote it, and its timing is not the proof's to fix, so the wait ends on what it leaves behind: every row of text or HTML has its `extracted_text`.
// The sweep may also read a picture's size, so after that no file row may change for three sweep intervals; a version that still moves afterward is the connector's own write.
async function settledFiles(admin: MarfaClient): Promise<Map<string, Item>> {
  const key = (rows: Map<string, Item>) =>
    JSON.stringify([...rows].map(([id, row]) => [id, row.version]));
  const waiting = (rows: Map<string, Item>) =>
    [...rows.values()].some(
      (row) =>
        typeof row.properties["blob_ref"] === "string" &&
        (row.properties["resource_kind"] === "html" ||
          row.properties["resource_kind"] === "text") &&
        typeof row.properties["extracted_text"] !== "string",
    );
  const quiet = 3 * enrichmentPollMs;
  const deadline = Date.now() + 30_000;
  let rows = await rowsOf(admin, "readwise.file", "readwise");
  let seen = key(rows);
  let since = Date.now();
  while (waiting(rows) || Date.now() - since < quiet) {
    if (Date.now() > deadline)
      throw new Error("file rows were still changing after enrichment");
    await new Promise((done) => setTimeout(done, enrichmentPollMs / 4));
    rows = await rowsOf(admin, "readwise.file", "readwise");
    const now = key(rows);
    if (now !== seen || waiting(rows)) {
      seen = now;
      since = Date.now();
    }
  }
  return rows;
}

export async function proveReadwiseWithReader(
  admin: MarfaClient,
  url: string,
  mint: ProofServer["mintKey"],
): Promise<void> {
  const vendor = await readwiseVendor();
  const failures: unknown[] = [];
  const verify = async (name: string, observe: () => Promise<string>) => {
    try {
      await check(name, observe);
    } catch (error) {
      failures.push(error);
    }
  };
  try {
    let current: ConnectorKey | undefined;
    const key = async (): Promise<ConnectorKey> => {
      current = await freshConnectorKey(url, "readwise");
      return current;
    };
    const readerKey = await key();
    const options = (account: string, reader = true) => ({
      readwise_account: account,
      readwise_access_token: "reader-fixture-token",
      readwise_api_url: `${vendor.base}/v2/`,
      readwise_reader_api_url: `${vendor.base}/v3/`,
      readwise_reader: reader,
    });
    const exportOnly = new ConnectorUnderProof(
      "readwise",
      url,
      readerKey.key,
      options("adoption", false),
    );
    const reader = new ConnectorUnderProof(
      "readwise",
      url,
      readerKey.key,
      options("adoption"),
    );
    const once = async (runner: ConnectorUnderProof) => {
      const result = await runner.once();
      if (result.code !== 0) {
        const client = createClient({
          baseUrl: url,
          credential: current?.key ?? "",
        });
        const found = await registration(client, current?.id ?? "");
        const snapshot = await client.GET("/connectors/{id}/state", {
          params: { path: { id: found.id } },
        });
        console.error(
          "fixture failure conditions",
          JSON.stringify(snapshot.data?.problems),
        );
      }
      assert.equal(result.code, 0, result.output);
    };
    const all = async () =>
      new Map([
        ...(await rowsOf(admin, "readwise.source", "readwise")),
        ...(await rowsOf(admin, "readwise.highlight", "readwise")),
      ]);
    const row = async (natural: string): Promise<Item> => {
      const value = (await all()).get(natural);
      assert.ok(value, `Missing ${natural}`);
      return value;
    };
    const patch = async (item: Item, properties: Record<string, unknown>) => {
      const result = await admin.PATCH("/items/{id}", {
        params: { path: { id: item.id } },
        body: { version: item.version, properties },
      });
      assert.ok(result.data, JSON.stringify(result.error));
      return result.data;
    };
    const transition = async (
      item: Item,
      state: "active" | "archived" | "trashed",
    ) => {
      const result = await admin.POST("/items/{id}/transition", {
        params: { path: { id: item.id } },
        body: { state },
      });
      assert.ok(result.data, JSON.stringify(result.error));
    };
    const sourcesOf = async (id: string) => {
      const edges = await admin.GET("/items/{id}/edges", {
        params: { path: { id } },
      });
      return edges.data?.data
        .filter((one) => one.edge_type === "excerpt-of")
        .map((one) => one.to_id);
    };
    const stamp = new Date().toISOString();
    for (let index = 1; index <= 4; index++) {
      vendor.sources.push({
        user_book_id: index,
        source: "reader",
        external_id: `doc-${String(index)}`,
        title: `Export title ${String(index)}`,
        highlights: [
          {
            id: index + 10,
            external_id: `hi-${String(index)}`,
            text: `Export passage ${String(index)}`,
            note: "Export annotation",
          },
        ],
      });
      vendor.documents.set(`doc-${String(index)}`, {
        id: `doc-${String(index)}`,
        category: "article",
        title: `Reader title ${String(index)}`,
        location: "new",
        html_content: `<article><p>Full retained HTML ${String(index)} 漢字</p></article>`,
        updated_at: stamp,
      });
      vendor.documents.set(`hi-${String(index)}`, {
        id: `hi-${String(index)}`,
        category: "highlight",
        parent_id: `doc-${String(index)}`,
        content: `Reader passage ${String(index)}`,
        notes: "Reader annotation",
        tags: { retained: { name: "retained" } },
        updated_at: stamp,
      });
    }
    let before = new Map<string, Item>();
    await verify(
      "reader fixture: turning Reader on adopts the export's rows, keeping natural IDs in every state and respecting purged aliases",
      async () => {
        await once(exportOnly);
        before = await all();
        assert.equal(before.size, 8);
        await transition(await row("adoption:source:2"), "archived");
        await transition(await row("adoption:source:3"), "trashed");
        await transition(await row("adoption:highlight:14"), "trashed");
        const purged = await admin.POST("/items/{id}/purge", {
          params: { path: { id: (await row("adoption:highlight:14")).id } },
        });
        assert.ok(purged.response.ok, JSON.stringify(purged.error));
        await once(reader);
        for (const [natural, item] of await all())
          assert.equal(item.id, before.get(natural)?.id);
        assert.equal(
          (await row("adoption:source:1")).properties["canonical_key"],
          "adoption:reader-document:doc-1",
        );
        assert.equal(
          (await row("adoption:highlight:11")).properties["text"],
          "Export passage 1",
        );
        assert.equal(
          (await row("adoption:highlight:11")).properties["readwise_text"],
          "Export passage 1",
        );
        assert.equal((await row("adoption:source:2")).state, "archived");
        assert.equal((await row("adoption:source:3")).state, "trashed");
        assert.equal((await all()).has("adoption:highlight:14"), false);
        assert.equal(
          [...(await all()).values()].some(
            (item) => item.properties["reader_id"] === "hi-4",
          ),
          false,
        );
        assert.deepEqual(vendor.writes, [
          { method: "DELETE", path: "/v3/delete/hi-4/", body: {} },
        ]);
        return "same row IDs, preserved archived/trash states, no resurrection; only the highlight binned in Marfa deleted in Reader";
      },
    );
    await verify(
      "reader fixture: unchanged runs preserve row, file and edge versions",
      async () => {
        await once(reader);
        await once(reader);
        const snapshot = async () => {
          const files = await settledFiles(admin);
          const items = [...(await all()).values(), ...files.values()].sort(
            (a, b) => a.id.localeCompare(b.id),
          );
          const edges = [];
          for (const item of items) {
            const result = await admin.GET("/items/{id}/edges", {
              params: { path: { id: item.id } },
            });
            assert.ok(result.data, JSON.stringify(result.error));
            edges.push(result.data);
          }
          return { items, edges };
        };
        const stable = await snapshot();
        await once(reader);
        assert.deepEqual(await snapshot(), stable);
        return "complete item and edge snapshots unchanged after repeated runs";
      },
    );
    await verify(
      "reader fixture: oversized differing export text and folded annotations are retained as exact blob bytes",
      async () => {
        const source = vendor.sources[0];
        assert.ok(source?.highlights[0]);
        const passage = "Different export passage 漢字\n".repeat(5000);
        const note = "Long annotation 漢字\n".repeat(6000);
        source.highlights[0].text = passage;
        vendor.documents.set("large-note", {
          id: "large-note",
          category: "note",
          parent_id: "hi-1",
          content: note,
        });
        await once(reader);
        const files = [
          ...(await rowsOf(admin, "readwise.file", "readwise")).values(),
        ];
        for (const [field, expected] of [
          ["readwise_text", passage],
          ["reader_notes", note],
        ] as const) {
          const file = files.find((item) =>
            item.source_id?.startsWith(
              `adoption:reader-highlight:hi-1:text:${field}:`,
            ),
          );
          assert.ok(file, `Missing retained ${field} file`);
          const result = await admin.GET("/blobs/{hash}", {
            params: { path: { hash: String(file.properties["blob_ref"]) } },
            parseAs: "arrayBuffer",
          });
          assert.ok(result.data, JSON.stringify(result.error));
          const text = Buffer.from(result.data).toString();
          if (field === "readwise_text") assert.equal(text, expected);
          else assert.ok(text.includes(JSON.stringify(expected).slice(1, -1)));
        }
        assert.equal(
          (await row("adoption:highlight:11")).properties["text"],
          "Reader passage 1",
        );
        assert.ok(
          Array.isArray(
            (await row("adoption:highlight:11")).properties[
              "reader_text_files"
            ],
          ),
        );
        return "Reader passage is the text when Readwise cut the export; full export and note metadata bytes are downloadable files";
      },
    );
    await verify(
      "reader fixture: with Reader off, the export keeps refreshing managed Reader fields, and an edit made then stays in Marfa only",
      async () => {
        const writesBefore = vendor.writes.length;
        const document = vendor.documents.get("doc-1");
        assert.ok(document);
        document.title = "Remote title while Reader stopped";
        await once(exportOnly);
        assert.equal(
          (await row("adoption:source:1")).properties["title"],
          document.title,
        );
        await patch(await row("adoption:source:1"), {
          title: "Pending local title",
        });
        document.title = "New remote title";
        await once(exportOnly);
        assert.equal(
          (await row("adoption:source:1")).properties["title"],
          "Pending local title",
        );
        assert.equal(
          vendor.writes.length,
          writesBefore,
          JSON.stringify(vendor.writes),
        );
        await once(reader);
        assert.equal(document.title, "New remote title");
        assert.equal(vendor.writes.length, writesBefore);
        const held = (await row("adoption:source:1")).properties;
        assert.equal(held["title"], "Pending local title");
        assert.equal(held["canonical_key"], "adoption:reader-document:doc-1");
        return "Reader read with Reader off, the title kept in Marfa and not sent once Reader is on";
      },
    );
    await verify(
      "reader fixture: clearing annotations reaches Reader and uncertain updates reconcile without duplicate writes",
      async () => {
        const highlight = await row("adoption:highlight:11");
        await patch(highlight, { note: "" });
        await setTags(admin, highlight.id, []);
        await once(reader);
        assert.equal(vendor.documents.get("hi-1")?.notes, "");
        assert.deepEqual(vendor.documents.get("hi-1")?.tags, {});
        const document = vendor.documents.get("doc-1");
        assert.ok(document);
        await patch(await row("adoption:source:1"), {
          title: "Uncertain acknowledged title",
        });
        vendor.uncertain();
        await reader.once();
        const count = vendor.writes.length;
        assert.equal(document.title, "Uncertain acknowledged title");
        await once(reader);
        assert.equal(vendor.writes.length, count);
        assert.equal(
          (await row("adoption:source:1")).properties["title"],
          document.title,
        );
        return "explicit empty annotation and committed-response-loss recovered by GET, no second write";
      },
    );
    await verify(
      "reader fixture: a tag added in Marfa reaches Reader for a row Reader manages, and is a Marfa tag only",
      async () => {
        const highlight = await row("adoption:highlight:11");
        await setTags(admin, highlight.id, ["added-in-marfa"]);
        await once(reader);
        assert.deepEqual(
          Object.keys(vendor.documents.get("hi-1")?.tags ?? {}),
          ["added-in-marfa"],
        );
        const held = await row("adoption:highlight:11");
        assert.deepEqual(await tagsOf(admin, held.id), ["added-in-marfa"]);
        assert.ok(!("tags" in held.properties));
        return "the tag is on the Reader highlight and on the Marfa row, and the row has no tags property";
      },
    );
    await verify(
      "reader fixture: retained HTML survives upstream disappearance, archive and housekeeping",
      async () => {
        const files = [
          ...(await rowsOf(admin, "readwise.file", "readwise")).values(),
        ];
        const html = files.find(
          (item) =>
            item.properties["document_key"] ===
              "adoption:reader-document:doc-1" &&
            item.properties["resource_kind"] === "html",
        );
        assert.ok(html);
        const hash = html.properties["blob_ref"];
        assert.equal(typeof hash, "string");
        const bytes = async () => {
          const result = await admin.GET("/blobs/{hash}", {
            params: { path: { hash: String(hash) } },
            parseAs: "arrayBuffer",
          });
          assert.ok(result.data, JSON.stringify(result.error));
          return Buffer.from(result.data);
        };
        const content = await bytes();
        assert.equal(
          content.toString(),
          "<article><p>Full retained HTML 1 漢字</p></article>",
        );
        vendor.documents.delete("doc-1");
        vendor.documents.delete("hi-1");
        const reconciliationKey = await key();
        await once(
          new ConnectorUnderProof(
            "readwise",
            url,
            reconciliationKey.key,
            options("adoption"),
          ),
        );
        assert.equal((await row("adoption:source:1")).state, "archived");
        assert.equal((await row("adoption:highlight:11")).state, "archived");
        const maintenance = await mint({
          label: "Reader proof maintenance",
          source: "reader-proof-maintenance",
          permissions: ["instance.maintain"],
          type_permissions: {},
          edge_permissions: {},
          metadata_permissions: {},
          extension_permissions: {},
          profile_permissions: {},
        });
        const maintainer = createClient({
          baseUrl: url,
          credential: maintenance.key,
        });
        for (const name of [
          "version-thinning",
          "blob-orphans",
          "blob-orphans",
        ]) {
          const result = await maintainer.POST("/housekeeping/{name}/run", {
            params: { path: { name } },
          });
          assert.ok(result.data, JSON.stringify(result.error));
          assert.notEqual(
            result.data.outcome,
            "failed",
            JSON.stringify(result.data),
          );
        }
        assert.deepEqual(await bytes(), content);
        return "actual blob bytes remain downloadable after complete/direct absence reconciliation and blob jobs";
      },
    );
    await verify(
      "reader fixture: Reader-alone import and later export IDs preserve Reader-first identity",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        vendor.documents.set("solo", {
          id: "solo",
          category: "article",
          title: "Reader only",
          location: "new",
          html_content: "<p>Reader alone</p>",
        });
        vendor.documents.set("solo-highlight", {
          id: "solo-highlight",
          category: "highlight",
          parent_id: "solo",
          content: "Reader-only passage",
        });
        const firstKey = await key();
        const first = new ConnectorUnderProof(
          "readwise",
          url,
          firstKey.key,
          options("reader-first"),
        );
        const later = new ConnectorUnderProof(
          "readwise",
          url,
          firstKey.key,
          options("reader-first"),
        );
        await once(first);
        const source = await row("reader-first:reader-document:solo");
        const highlight = await row(
          "reader-first:reader-highlight:solo-highlight",
        );
        assert.equal(source.properties["readwise_id"], undefined);
        assert.equal(highlight.properties["readwise_id"], undefined);
        vendor.sources.push({
          user_book_id: 90,
          source: "reader",
          external_id: "solo",
          title: "Export title",
          highlights: [
            {
              id: 91,
              external_id: "solo-highlight",
              text: "Different export text",
            },
          ],
        });
        await once(later);
        assert.equal(
          (await row("reader-first:reader-document:solo")).id,
          source.id,
        );
        assert.equal(
          (await row("reader-first:reader-highlight:solo-highlight")).id,
          highlight.id,
        );
        assert.equal(
          (await row("reader-first:reader-highlight:solo-highlight"))
            .properties["text"],
          "Different export text",
        );
        assert.equal(
          (await row("reader-first:reader-highlight:solo-highlight"))
            .properties["readwise_id"],
          "91",
        );
        assert.equal((await all()).has("reader-first:highlight:91"), false);
        return "no fabricated numeric IDs; delayed export enriches the original two rows";
      },
    );
    await verify(
      "reader fixture: explicit source creation recovers response loss without a duplicate save",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        const createKey = await key();
        const creating = new ConnectorUnderProof(
          "readwise",
          url,
          createKey.key,
          options("creation"),
        );
        await once(creating);
        const created = await admin.POST("/items", {
          body: {
            type: "readwise.source",
            properties: {
              account: "creation",
              title: "Explicit saved title",
              url: "https://example.com/reader-proof",
              reader_create: true,
            },
          },
        });
        assert.ok(created.data, JSON.stringify(created.error));
        vendor.uncertain();
        await creating.once();
        const saves = vendor.writes.filter(
          (write) => write.path === "/v3/save/",
        ).length;
        assert.equal(saves, 1);
        await once(creating);
        assert.equal(
          vendor.writes.filter((write) => write.path === "/v3/save/").length,
          saves,
        );
        const updated = await admin.GET("/items/{id}", {
          params: { path: { id: created.data.item.id } },
        });
        assert.ok(updated.data, JSON.stringify(updated.error));
        assert.equal(
          updated.data.item.properties["canonical_key"],
          "creation:reader-document:created",
          JSON.stringify({
            local: updated.data.item,
            imported: [...(await all()).values()].filter(
              (item) => item.properties["account"] === "creation",
            ),
            writes: vendor.writes.filter(
              (write) =>
                write.path.includes("created") || write.path.includes("save"),
            ),
          }),
        );
        assert.equal(
          vendor.documents.get("created")?.title,
          "Explicit saved title",
        );
        return "explicit opt-in, one save across response loss, same local row linked to the verified Reader result";
      },
    );
    const overtaken = async (
      account: string,
      extra: Record<string, unknown>,
    ) => {
      vendor.sources.length = 0;
      vendor.documents.clear();
      const runner = new ConnectorUnderProof(
        "readwise",
        url,
        (await key()).key,
        { ...options(account), ...extra },
      );
      await once(runner);
      const created = await admin.POST("/items", {
        body: {
          type: "readwise.source",
          properties: {
            account,
            title: "Overtaken create",
            url: `https://example.com/${account}`,
            reader_create: true,
          },
        },
      });
      assert.ok(created.data, JSON.stringify(created.error));
      const saves = vendor.writes.filter(
        (write) => write.path === "/v3/save/",
      ).length;
      vendor.uncertain();
      await runner.once();
      assert.equal(
        vendor.writes.filter((write) => write.path === "/v3/save/").length,
        saves + 1,
      );
      assert.ok(vendor.documents.has("created"));
      await transition(created.data.item, "trashed");
      const imported = async () =>
        [...(await all()).values()].filter(
          (item) =>
            item.properties["account"] === account &&
            item.properties["reader_id"] === "created",
        );
      return { runner, item: created.data.item, saves: saves + 1, imported };
    };
    await verify(
      "reader fixture: a trash over a lost create keeps the document, leaves it out of the import and a restore takes it back",
      async () => {
        const { runner, item, saves, imported } = await overtaken("overtrash", {
          readwise_reader_propagate_purge: true,
        });
        // The first run claims the document, its sync keeps the claim and the second settles the trash; the third finds nothing to do.
        await runner.once();
        await once(runner);
        await once(runner);
        assert.ok(vendor.documents.has("created"));
        assert.equal(
          vendor.writes.filter((write) => write.path === "/v3/delete/created/")
            .length,
          0,
        );
        assert.deepEqual(await imported(), []);
        await transition(item, "active");
        await once(runner);
        await once(runner);
        const restored = await admin.GET("/items/{id}", {
          params: { path: { id: item.id } },
        });
        assert.ok(restored.data, JSON.stringify(restored.error));
        assert.equal(
          restored.data.item.properties["canonical_key"],
          "overtrash:reader-document:created",
        );
        assert.equal(
          vendor.writes.filter((write) => write.path === "/v3/save/").length,
          saves,
        );
        assert.deepEqual(await imported(), []);
        return "no Reader delete, no import of the claimed document, the restored row linked to it with no second save";
      },
    );
    await verify(
      "reader fixture: a purge with propagation on over a lost create keeps the document and never imports it",
      async () => {
        const { runner, item, imported } = await overtaken("overpurge", {
          readwise_reader_propagate_purge: true,
        });
        const purged = await admin.POST("/items/{id}/purge", {
          params: { path: { id: item.id } },
        });
        assert.ok(purged.response.ok, JSON.stringify(purged.error));
        await runner.once();
        await once(runner);
        await once(runner);
        assert.ok(vendor.documents.has("created"));
        assert.equal(
          vendor.writes.filter((write) => write.path === "/v3/delete/created/")
            .length,
          0,
        );
        assert.deepEqual(await imported(), []);
        return "purge propagation on, no Reader delete, the document stays out of the import";
      },
    );
    await verify(
      "reader fixture: a highlight made in Marfa goes to Readwise and stays under its source, and one restored from the bin is made again as the same row",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        vendor.sources.push({
          user_book_id: 70,
          source: "kindle",
          title: "Book",
          author: "A. Writer",
          highlights: [{ id: 71, text: "Kindle passage", note: "Kept" }],
        });
        const runner = new ConnectorUnderProof(
          "readwise",
          url,
          (await key()).key,
          options("both", false),
        );
        await once(runner);
        const book = await row("both:source:70");
        const kindle = await row("both:highlight:71");
        const made = await admin.POST("/items", {
          body: {
            type: "readwise.highlight",
            properties: {
              account: "both",
              text: "Made in Marfa",
              note: "Mine",
            },
          },
        });
        assert.ok(made.data, JSON.stringify(made.error));
        const edge = await admin.POST("/edges", {
          body: {
            from_id: made.data.item.id,
            to_id: book.id,
            edge_type: "excerpt-of",
          },
        });
        assert.ok(edge.response.ok, JSON.stringify(edge.error));
        await once(runner);
        await transition(kindle, "trashed");
        await once(runner);
        assert.equal(vendor.sources[0]?.highlights[0]?.is_deleted, true);
        await transition(await row("both:highlight:71"), "active");
        await once(runner);
        await once(runner);
        const own = vendor.sources.filter(({ source }) => source === "marfa");
        assert.deepEqual(
          own.map((source) =>
            source.highlights.map(({ text, note }) => [text, note]),
          ),
          [
            [
              ["Made in Marfa", "Mine"],
              ["Kindle passage", "Kept"],
            ],
          ],
        );
        const again = await row("both:highlight:71");
        assert.equal(again.id, kindle.id);
        assert.equal(
          again.properties["readwise_id"],
          String(own[0]?.highlights[1]?.id),
        );
        for (const { id } of [made.data.item, kindle])
          assert.deepEqual(await sourcesOf(id), [book.id]);
        const rows = [...(await all()).values()].filter(
          (item) => item.properties["account"] === "both",
        );
        // The book and the Kindle highlight: Readwise's copy of the one made in Marfa is no row of its own.
        assert.equal(rows.length, 2);
        return "one copy at Readwise of each, the same two rows under their own source, no second source in Marfa";
      },
    );
    await verify(
      "reader fixture: highlights an app deletes and sends again keep their rows, tags and edits, and none deleted in Marfa comes back",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        const app = {
          user_book_id: 80,
          source: "podcasts",
          title: "Episode",
          highlights: Array.from({ length: 6 }, (_, at) => ({
            id: 81 + at,
            text: `What the app first sent, ${String(at)}`,
            url: `https://app.example/snip/${String(at)}`,
            highlighted_at: "2026-01-01T09:00:00Z",
          })),
        };
        vendor.sources.push(app);
        const runner = new ConnectorUnderProof(
          "readwise",
          url,
          (await key()).key,
          options("returned", false),
        );
        await once(runner);
        const at = (id: number) => row(`returned:highlight:${String(id)}`);
        const edited = await at(81);
        await patch(edited, { text: "Cleaned", note: "Mine" });
        await setTags(admin, edited.id, ["kept"]);
        const binned = await at(82);
        await transition(binned, "trashed");
        await transition(await at(83), "archived");
        const purged = await at(84);
        await transition(purged, "trashed");
        await once(runner);
        const gone = await admin.POST("/items/{id}/purge", {
          params: { path: { id: purged.id } },
        });
        assert.ok(gone.response.ok, JSON.stringify(gone.error));
        await once(runner);
        const held = async () =>
          Promise.all(
            [...(await all()).values()]
              .filter((item) => item.properties["account"] === "returned")
              .sort((a, b) => a.id.localeCompare(b.id))
              .map(async ({ id, state, properties: { text, note } }) => ({
                id,
                state,
                text,
                note,
                // The server reads neither for an item in the bin.
                ...(state !== "trashed" && {
                  tags: await tagsOf(admin, id),
                  under: await sourcesOf(id),
                }),
              })),
          );
        const before = await held();
        assert.equal(before.length, 6);
        const writes = vendor.writes.length;
        for (let times = 0; times < 2; times++) {
          vendor.deleteSent(true);
          vendor.sendAgain();
          await once(runner);
          assert.deepEqual(await held(), before);
        }
        assert.equal(vendor.writes.length, writes);
        const live = (url: string) =>
          app.highlights.filter(
            (one: { url: string; is_deleted?: boolean }) =>
              one.url === url && one.is_deleted !== true,
          );
        await patch(await at(81), { text: "Cleaned again" });
        await transition(await at(82), "active");
        await once(runner);
        assert.deepEqual(
          live("https://app.example/snip/0").map(({ text }) => text),
          ["Cleaned again"],
        );
        const [back] = live("https://app.example/snip/1");
        assert.equal(
          (await at(82)).properties["canonical_key"],
          `returned:highlight:${String(back?.id)}`,
        );
        assert.equal(
          vendor.sources.some(({ source }) => source === "marfa"),
          false,
        );
        return "two returns changed no row, tag or edge and sent nothing; an edit and a restore then reached the live copies";
      },
    );
    await verify(
      "reader fixture: complete inventories above the deletion cap archive nothing",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        for (let index = 0; index < 21; index++)
          vendor.documents.set(`guard-${String(index)}`, {
            id: `guard-${String(index)}`,
            category: "article",
            title: "Deletion guard",
          });
        const initialKey = await key();
        await once(
          new ConnectorUnderProof(
            "readwise",
            url,
            initialKey.key,
            options("guard"),
          ),
        );
        const expected = [...(await all()).values()].filter(
          (item) => item.properties["account"] === "guard",
        );
        assert.equal(expected.length, 21);
        vendor.documents.clear();
        const missingKey = await key();
        await once(
          new ConnectorUnderProof(
            "readwise",
            url,
            missingKey.key,
            options("guard"),
          ),
        );
        for (const item of (await all()).values())
          if (item.properties["account"] === "guard")
            assert.equal(item.state, "active");
        return "21 confirmed direct absences, zero archives; smaller-set witness passed earlier";
      },
    );
    await verify(
      "reader fixture: Reader turned on after the export keeps IDs, content and repeated runs stable",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        const html = "<article>Fresh current installation 漢字</article>";
        vendor.sources.push({
          user_book_id: 91,
          source: "reader",
          external_id: "fresh-doc",
          title: "Fresh article",
          highlights: [
            { id: 92, external_id: "fresh-hi", text: "Fresh passage" },
          ],
        });
        vendor.documents.set("fresh-doc", {
          id: "fresh-doc",
          category: "article",
          title: "Fresh article",
          location: "new",
          html_content: html,
          updated_at: stamp,
        });
        vendor.documents.set("fresh-hi", {
          id: "fresh-hi",
          category: "highlight",
          parent_id: "fresh-doc",
          content: "Fresh passage",
          updated_at: stamp,
        });
        const freshKey = await key();
        const freshExport = new ConnectorUnderProof(
          "readwise",
          url,
          freshKey.key,
          options("fresh", false),
        );
        const freshReader = new ConnectorUnderProof(
          "readwise",
          url,
          freshKey.key,
          { ...options("fresh"), readwise_reader_inbound_only: true },
        );
        const freshRows = async () =>
          new Map(
            [...(await all())].filter(
              ([, item]) => item.properties["account"] === "fresh",
            ),
          );
        await once(freshExport);
        const original = await freshRows();
        assert.equal(original.size, 2);
        for (const [natural, item] of original)
          assert.equal(item.properties["canonical_key"], natural);
        await once(freshReader);
        const adopted = await freshRows();
        assert.equal(adopted.size, 2);
        for (const [natural, item] of adopted) {
          assert.equal(item.id, original.get(natural)?.id);
          assert.equal(item.source_id, natural);
          assert.equal(item.properties["reader_managed"], true);
        }
        const snapshot = async () => {
          const files = await settledFiles(admin);
          return {
            items: await freshRows(),
            files: [...files].filter(
              ([, item]) => item.properties["account"] === "fresh",
            ),
          };
        };
        const retained = await snapshot();
        const file = retained.files.find(
          ([, item]) => item.properties["resource_kind"] === "html",
        )?.[1];
        assert.ok(file);
        const content = await admin.GET("/blobs/{hash}", {
          params: { path: { hash: String(file.properties["blob_ref"]) } },
          parseAs: "arrayBuffer",
        });
        assert.ok(content.data, JSON.stringify(content.error));
        assert.equal(Buffer.from(content.data).toString(), html);
        await once(freshExport);
        await once(freshReader);
        assert.deepEqual(await snapshot(), retained);
        return "current binaries, original IDs and natural keys, retained HTML, unchanged item and file versions";
      },
    );
    await verify(
      "reader fixture: unique active highlight alias preserves historical rows and content",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        const html = "<article>Lifecycle preservation 漢字</article>";
        const source = {
          user_book_id: 101,
          source: "reader",
          external_id: "lifecycle-doc",
          title: "Lifecycle article",
          is_deleted: false,
          highlights: [
            {
              id: 102,
              external_id: "lifecycle-hi",
              text: "Historical passage",
              is_deleted: false,
            },
            {
              id: 103,
              external_id: "lifecycle-hi",
              text: "Active passage",
              is_deleted: false,
            },
          ],
        };
        vendor.sources.push(source);
        vendor.documents.set("lifecycle-doc", {
          id: "lifecycle-doc",
          category: "article",
          title: "Lifecycle article",
          location: "new",
          html_content: html,
          updated_at: stamp,
        });
        vendor.documents.set("lifecycle-hi", {
          id: "lifecycle-hi",
          category: "highlight",
          parent_id: "lifecycle-doc",
          content: "Current Reader passage",
          updated_at: stamp,
        });
        const lifecycleKey = await key();
        const exportOnly = new ConnectorUnderProof(
          "readwise",
          url,
          lifecycleKey.key,
          options("lifecycle", false),
        );
        const reader = new ConnectorUnderProof(
          "readwise",
          url,
          lifecycleKey.key,
          { ...options("lifecycle"), readwise_reader_inbound_only: true },
        );
        await once(exportOnly);
        const historical = await row("lifecycle:highlight:102");
        const active = await row("lifecycle:highlight:103");
        const old = source.highlights[0];
        assert.ok(old);
        old.is_deleted = true;
        const writes = vendor.writes.length;
        await once(reader);
        const retired = await row("lifecycle:highlight:102");
        assert.equal(retired.id, historical.id);
        assert.equal(retired.state, "archived");
        assert.deepEqual(retired.properties, historical.properties);
        const adopted = await row("lifecycle:highlight:103");
        assert.equal(adopted.id, active.id);
        assert.equal(adopted.source_id, active.source_id);
        assert.equal(adopted.properties["readwise_id"], "103");
        assert.equal(
          adopted.properties["canonical_key"],
          "lifecycle:reader-highlight:lifecycle-hi",
        );
        assert.equal(adopted.properties["text"], "Active passage");
        assert.equal(adopted.properties["readwise_text"], "Active passage");
        const snapshot = async () => {
          const files = await settledFiles(admin);
          return {
            items: [...(await all())].filter(
              ([, item]) => item.properties["account"] === "lifecycle",
            ),
            files: [...files].filter(
              ([, item]) => item.properties["account"] === "lifecycle",
            ),
          };
        };
        const retained = await snapshot();
        assert.equal(retained.items.length, 3);
        const file = retained.files.find(
          ([, item]) => item.properties["resource_kind"] === "html",
        )?.[1];
        assert.ok(file);
        const blob = await admin.GET("/blobs/{hash}", {
          params: { path: { hash: String(file.properties["blob_ref"]) } },
          parseAs: "arrayBuffer",
        });
        assert.ok(blob.data);
        assert.equal(Buffer.from(blob.data).toString(), html);
        await once(reader);
        assert.deepEqual(await snapshot(), retained);
        assert.equal(vendor.writes.length, writes);
        return "active row ID retained, historical row archived with its content, export passage and HTML retained, exact unchanged versions, zero provider writes";
      },
    );
    await verify(
      "reader fixture: a purge deletes a document the connector read, and never one that a row was only linked to by hand",
      async () => {
        vendor.sources.length = 0;
        vendor.documents.clear();
        for (const [id, location] of [
          ["read-1", "new"],
          ["feed-1", "feed"],
        ] as const)
          vendor.documents.set(id, {
            id,
            category: "article",
            title: `Document ${id}`,
            location,
            updated_at: stamp,
          });
        const purgeKey = await key();
        const runner = new ConnectorUnderProof("readwise", url, purgeKey.key, {
          ...options("purges"),
          readwise_reader_propagate_purge: true,
        });
        const byHand = await create(admin, "readwise.source", {
          title: "By hand",
          canonical_key: "purges:reader-document:feed-1",
        });
        await once(runner);
        await once(runner);
        for (const { id } of [
          byHand,
          await row("purges:reader-document:read-1"),
        ]) {
          await trash(admin, id);
          await purge(admin, id);
        }
        await once(runner);
        assert.ok(!vendor.documents.has("read-1"));
        assert.ok(vendor.documents.has("feed-1"));
        return "one document deleted in Reader, and the one linked by hand is still there";
      },
    );
    // Last, since the mapping holds for every run after it.
    await verify(
      "reader fixture: with sources mapped onto core.media.article, three runs keep each document one item, and an edit in Marfa reaches Reader",
      async () => {
        const target = "core.media.article";
        const owner = createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        });
        const saved = await owner.PUT("/plugins/{name}/connector/mapping", {
          params: { path: { name: "readwise" } },
          body: {
            version: 0,
            kinds: {
              source: {
                enabled: true,
                target_type: target,
                tier: "feed",
                fields: Object.fromEntries(
                  ["title", "author", "url"].map((field) => [
                    field,
                    { from: field },
                  ]),
                ),
              },
            },
          },
        });
        assert.ok(saved.data, JSON.stringify(saved.error));
        vendor.sources.length = 0;
        vendor.documents.clear();
        for (const index of [1, 2]) {
          vendor.sources.push({
            user_book_id: 200 + index,
            source: "reader",
            external_id: `mapped-${String(index)}`,
            title: `Export title ${String(index)}`,
            highlights: [
              {
                id: 210 + index,
                external_id: `mapped-hi-${String(index)}`,
                text: `Passage ${String(index)}`,
              },
            ],
          });
          vendor.documents.set(`mapped-${String(index)}`, {
            id: `mapped-${String(index)}`,
            category: "article",
            title: `Reader title ${String(index)}`,
            location: "new",
            updated_at: stamp,
          });
          vendor.documents.set(`mapped-hi-${String(index)}`, {
            id: `mapped-hi-${String(index)}`,
            category: "highlight",
            parent_id: `mapped-${String(index)}`,
            content: `Passage ${String(index)}`,
            updated_at: stamp,
          });
        }
        const mappedKey = await key();
        const runner = new ConnectorUnderProof(
          "readwise",
          url,
          mappedKey.key,
          options("mapped"),
        );
        const articles = async () =>
          [...(await rowsOf(admin, target, "readwise")).values()].sort((a, b) =>
            String(a.properties["canonical_key"]).localeCompare(
              String(b.properties["canonical_key"]),
            ),
          );
        await once(runner);
        const first = await articles();
        await once(runner);
        await once(runner);
        const third = await articles();
        assert.deepEqual(
          third.map(({ properties }) => properties["canonical_key"]),
          [
            "mapped:reader-document:mapped-1",
            "mapped:reader-document:mapped-2",
          ],
        );
        assert.deepEqual(
          third.map(({ id }) => id),
          first.map(({ id }) => id),
        );
        const [article] = third;
        assert.ok(article);
        await patch(article, { title: "Edited in Marfa" });
        await patch(await row("mapped:highlight:211"), {
          note: "Noted in Marfa",
        });
        await once(runner);
        assert.equal(
          vendor.documents.get("mapped-1")?.title,
          "Edited in Marfa",
        );
        assert.equal(
          vendor.documents.get("mapped-hi-1")?.notes,
          "Noted in Marfa",
        );
        await once(runner);
        const after = await articles();
        assert.equal(after.length, 2);
        assert.equal(after[0]?.properties["title"], "Edited in Marfa");
        return "two documents, two articles over five runs; the title and a highlight's note edited in Marfa are in Reader";
      },
    );
    await verify(
      "reader fixture: with highlights mapped onto core.highlight too, a color and a passage's formatting stay with Reader off, a color removed in Readwise goes, and a purge deletes the document",
      async () => {
        const owner = createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        });
        const path = { path: { name: "readwise" } };
        const mapping = await owner.GET("/plugins/{name}/connector/mapping", {
          params: path,
        });
        assert.ok(mapping.data, JSON.stringify(mapping.error));
        const kind = (target: string, fields: string[]) => ({
          enabled: true,
          target_type: target,
          tier: "feed" as const,
          fields: Object.fromEntries(
            fields.map((field) => [field, { from: field }]),
          ),
        });
        const saved = await owner.PUT("/plugins/{name}/connector/mapping", {
          params: path,
          body: {
            version: mapping.data.version,
            kinds: {
              source: kind("core.media.article", ["title", "url"]),
              highlight: kind("core.highlight", ["text", "note", "color"]),
            },
          },
        });
        assert.ok(saved.data, JSON.stringify(saved.error));
        const [source] = vendor.sources;
        const [exported] = source?.highlights ?? [];
        const document = vendor.documents.get("mapped-1");
        assert.ok(exported && document);
        exported.color = "yellow";
        exported.text = "**Passage** 1";
        const marksKey = await key();
        const runner = (reader: boolean) =>
          new ConnectorUnderProof("readwise", url, marksKey.key, {
            ...options("marks", reader),
            readwise_reader_propagate_purge: true,
          });
        const on = runner(true);
        const held = async (type: string, natural: string) => {
          const value = (await rowsOf(admin, type, "readwise")).get(natural);
          assert.ok(value, `Missing ${natural}`);
          return value;
        };
        const article = () => held("core.media.article", "marks:source:201");
        const mark = () => held("core.highlight", "marks:highlight:211");
        await once(on);
        await once(on);
        assert.equal((await mark()).properties["color"], "yellow");
        assert.equal((await mark()).properties["text"], "**Passage** 1");
        await patch(await mark(), { color: "blue" });
        await once(on);
        assert.equal(exported.color, "blue");
        await once(runner(false));
        await once(runner(false));
        assert.equal((await mark()).properties["color"], "blue");
        assert.equal((await mark()).properties["text"], "**Passage** 1");
        exported.color = "";
        await once(runner(false));
        assert.equal((await mark()).properties["color"], undefined);
        await once(on);
        const { id } = await article();
        await trash(admin, id);
        await purge(admin, id);
        await once(on);
        assert.ok(!vendor.documents.has("mapped-1"));
        return "yellow, blue from Marfa, then none from Readwise; its document deleted in Reader";
      },
    );
    await verify(
      "reader fixture: with highlights mapped onto core.note, one put in the bin and restored is made again with the note, color, tags and location that no row holds",
      async () => {
        const owner = createClient({
          baseUrl: url,
          credential: installerKeyAt(url),
        });
        const path = { path: { name: "readwise" } };
        const mapping = await owner.GET("/plugins/{name}/connector/mapping", {
          params: path,
        });
        assert.ok(mapping.data, JSON.stringify(mapping.error));
        const saved = await owner.PUT("/plugins/{name}/connector/mapping", {
          params: path,
          body: {
            version: mapping.data.version,
            kinds: {
              highlight: {
                enabled: true,
                target_type: "core.note",
                tier: "feed",
                fields: { body: { from: "text" } },
                tags: "none",
              },
            },
          },
        });
        assert.ok(saved.data, JSON.stringify(saved.error));
        vendor.sources.length = 0;
        vendor.documents.clear();
        vendor.sources.push({
          user_book_id: 300,
          source: "kindle",
          title: "Book",
          author: "A. Writer",
          highlights: [
            {
              id: 301,
              text: "Kindle passage",
              note: "Mine",
              color: "blue",
              location: 42,
              location_type: "page",
              tags: [{ name: "craft" }],
            },
          ],
        });
        const runner = new ConnectorUnderProof(
          "readwise",
          url,
          (await key()).key,
          options("noted", false),
        );
        await once(runner);
        const note = (await rowsOf(admin, "core.note", "readwise")).get(
          "noted:highlight:301",
        );
        assert.ok(note);
        await trash(admin, note.id);
        await once(runner);
        assert.equal(vendor.sources[0]?.highlights[0]?.is_deleted, true);
        await restore(admin, note.id);
        await once(runner);
        const again = vendor.sources
          .flatMap(({ highlights }) => highlights)
          .filter((one) => one.is_deleted !== true);
        assert.equal(again.length, 1);
        assert.partialDeepStrictEqual(again[0], {
          text: "Kindle passage",
          note: "Mine",
          color: "blue",
          location: 42,
          location_type: "page",
        });
        assert.ok(again[0]?.tags?.some(({ name }) => name === "craft"));
        return `made again as ${JSON.stringify(again[0])}`;
      },
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        `${String(failures.length)} Reader fixture statements failed`,
      );
  } finally {
    await vendor.close();
  }
}
