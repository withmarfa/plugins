import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { MarfaClient } from "@withmarfa/client";
import { check } from "./check.js";
import {
  ConnectorUnderProof,
  edit,
  hostMintedKey,
  installedAsKindOf,
  rowsOf,
  setTags,
  tagsOf,
  type Item,
} from "./connector.js";

export async function proveReadwise(
  marfa: MarfaClient,
  url: string,
): Promise<void> {
  const passage = "A complete passage 漢字\n".repeat(300);
  const highlight = {
    id: 42,
    text: passage,
    note: "A personal annotation",
    is_deleted: false,
    updated_at: new Date().toISOString(),
    highlighted_at: new Date().toISOString(),
    location: 17,
    location_type: "time_offset",
    color: "yellow",
    tags: [{ name: "reading" }],
    is_favorite: true,
  };
  const book = {
    user_book_id: 42,
    title: "A source",
    source: "reader",
    external_id: "reader-document-42",
    book_tags: [{ name: "to-read" }],
    // The archive hold keeps the last highlight of a library, so a second stays.
    highlights: [highlight, { id: 43, text: "Another passage" }],
  };
  const vendor = createServer((request, response) => {
    if (
      request.method !== "GET" ||
      request.headers.authorization !== "Token readwise-proof-token"
    ) {
      response.writeHead(401).end();
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({ count: 1, nextPageCursor: null, results: [book] }),
    );
  });
  await new Promise<void>((done) => vendor.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${String((vendor.address() as AddressInfo).port)}/`;
  try {
    const { key } = await hostMintedKey(url, "readwise");
    const runner = new ConnectorUnderProof("readwise", url, key, {
      readwise_account: "proof",
      readwise_access_token: "readwise-proof-token",
      readwise_api_url: base,
    });
    const once = async (more: Record<string, unknown> = {}): Promise<void> => {
      const result = await runner.run(["--once"], more);
      if (result.code !== 0)
        throw new Error(`Readwise run failed: ${result.output}`);
    };
    const all = async (): Promise<Map<string, Item>> =>
      new Map([
        ...(await rowsOf(marfa, "readwise.source", "readwise")),
        ...(await rowsOf(marfa, "readwise.highlight", "readwise")),
      ]);
    const row = async (key: string): Promise<Item> => {
      const found = (await all()).get(key);
      if (found === undefined) throw new Error(`Readwise row ${key} missing`);
      return found;
    };
    await check(
      "readwise: full passages inherit core types and reference their source",
      async () => {
        await once();
        const source = await row("proof:source:42");
        const imported = await row("proof:highlight:42");
        await installedAsKindOf(marfa, "readwise.source", "core.media", [
          source,
        ]);
        await installedAsKindOf(marfa, "readwise.highlight", "core.highlight", [
          imported,
        ]);
        if (
          imported.properties["text"] !== passage ||
          imported.properties["note"] !== highlight.note ||
          imported.properties["locator_type"] !== "time" ||
          source.properties["external_id"] !== book.external_id
        )
          throw new Error(
            "Readwise fields differ from the complete vendor record",
          );
        const { data, error } = await marfa.GET("/items/{id}/edges", {
          params: {
            path: { id: imported.id },
            query: { edge_type: "excerpt-of" },
          },
        });
        if (data === undefined)
          throw new Error(
            `Readwise edges could not be read: ${JSON.stringify(error)}`,
          );
        if (
          !data.data.some(
            (edge) => edge.from_id === imported.id && edge.to_id === source.id,
          )
        )
          throw new Error(
            "Readwise highlight has no canonical source reference",
          );
        return "feed rows with distinct identities, full text and canonical reference";
      },
    );
    await check(
      "readwise: an unchanged export changes neither imported rows nor edges",
      async () => {
        const before = await all();
        const imported = await row("proof:highlight:42");
        const edges = await marfa.GET("/items/{id}/edges", {
          params: {
            path: { id: imported.id },
            query: { edge_type: "excerpt-of" },
          },
        });
        if (edges.data === undefined)
          throw new Error("Readwise edge snapshot failed");
        await once();
        if (JSON.stringify([...before]) !== JSON.stringify([...(await all())]))
          throw new Error("An unchanged export changed imported rows");
        const after = await marfa.GET("/items/{id}/edges", {
          params: {
            path: { id: imported.id },
            query: { edge_type: "excerpt-of" },
          },
        });
        if (
          after.data === undefined ||
          JSON.stringify(after.data) !== JSON.stringify(edges.data)
        )
          throw new Error("An unchanged export changed excerpt-of edges");
        return "identical item and reference snapshots";
      },
    );
    await check(
      "readwise: explicit deletion archives a highlight without erasing its text",
      async () => {
        highlight.is_deleted = true;
        await once();
        const imported = await row("proof:highlight:42");
        if (
          imported.state !== "archived" ||
          imported.properties["text"] !== passage
        )
          throw new Error("Readwise deletion lost content or did not archive");
        return "archived highlight retains its full passage";
      },
    );
    await check(
      "readwise: an upstream restoration returns the imported highlight",
      async () => {
        highlight.is_deleted = false;
        await once();
        if ((await row("proof:highlight:42")).state !== "active")
          throw new Error("Readwise restoration left its highlight archived");
        return "the same highlight is active again";
      },
    );
    await check(
      "readwise: tags and a favorite land as Marfa tags, are no properties, and follow the export as it changes",
      async () => {
        const imported = await row("proof:highlight:42");
        const source = await row("proof:source:42");
        const landed = {
          highlight: (await tagsOf(marfa, imported.id)).join(),
          source: (await tagsOf(marfa, source.id)).join(),
        };
        if (
          landed.highlight !== "favorite,reading" ||
          landed.source !== "to-read" ||
          "tags" in imported.properties ||
          "is_favorite" in imported.properties ||
          "tags" in source.properties
        )
          throw new Error(
            `the highlight holds ${landed.highlight}, the source ${landed.source}, and the properties ${JSON.stringify(imported.properties)}`,
          );
        highlight.tags = [{ name: "reading" }, { name: "quoted" }];
        highlight.is_favorite = false;
        highlight.updated_at = new Date().toISOString();
        await once();
        const after = (await tagsOf(marfa, imported.id)).join();
        if (after !== "quoted,reading")
          throw new Error(`after the change the highlight holds ${after}`);
        return `first ${landed.highlight}, then ${after}; the source holds ${landed.source}`;
      },
    );
    await check(
      "readwise: a row left with the old tags and favorite properties and no Marfa tags has them as Marfa tags and a favorite after the next run, and the properties are cleared",
      async () => {
        highlight.tags = [{ name: "reading" }, { name: "quoted" }];
        highlight.is_favorite = true;
        highlight.updated_at = new Date().toISOString();
        const imported = await row("proof:highlight:42");
        await setTags(marfa, imported.id, []);
        await edit(marfa, await row("proof:highlight:42"), {
          tags: ["reading", "quoted"],
          is_favorite: true,
        });
        // Otherwise the tags cleared above are a person's to take off at Readwise.
        await once({ readwise_reader_inbound_only: true });
        const after = await row("proof:highlight:42");
        const tags = (await tagsOf(marfa, after.id)).join();
        if (tags !== "favorite,quoted,reading")
          throw new Error(`the highlight holds the tags ${tags}`);
        if ("tags" in after.properties || "is_favorite" in after.properties)
          throw new Error(
            `the old properties stand: ${JSON.stringify(after.properties)}`,
          );
        return `the highlight holds ${tags}, with no tags or is_favorite property`;
      },
    );
    await check(
      "readwise: invalid credentials fail without changing imported content",
      async () => {
        await once();
        const before = await all();
        const failed = await runner.run(["--once"], {
          readwise_access_token: "readwise-wrong-token",
        });
        if (failed.code === 0 || !failed.output.includes("401"))
          throw new Error("Readwise authentication failure was not reported");
        if (JSON.stringify([...before]) !== JSON.stringify([...(await all())]))
          throw new Error(
            "Readwise authentication failure changed imported rows",
          );
        return "HTTP 401 reported and imported rows unchanged";
      },
    );
  } finally {
    vendor.closeAllConnections();
    await new Promise<void>((done) =>
      vendor.close(() => {
        done();
      }),
    );
  }
}
