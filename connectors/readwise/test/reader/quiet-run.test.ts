import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  backdate,
  lastPart,
  quietRun,
} from "../../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../../kit/test/scripted-server.js";
import { readwiseVendor } from "../../../../scripts/proof/readwise-vendor.js";
import { granted } from "../support.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../../dist/main.js");

const booksOff = "Books is off";

quietRun({
  setup: "Reader on",
  without: {
    book: booksOff,
    list: booksOff,
    picture: "Readwise's pictures are fetched from public addresses alone",
  },
  unchanging: { file: "A changed document has files of their own revision" },
  conditions: ["readwise:reader-adoption:doc"],
  sizes: [20, 420],
  async hold(size, mapped) {
    const marfa = await new ScriptedServer("readwise", granted).start();
    const vendor = await readwiseVendor({ incremental: mapped !== true });
    // Highlights of one document: a document's content is preserved a few at a time over many runs, and its listing waits while that work is full.
    vendor.documents.set("doc", {
      id: "doc",
      category: "article",
      title: "Document",
      location: "new",
      updated_at: "2026-09-20T09:00:00Z",
    });
    vendor.documents.set("reader-only", {
      id: "reader-only",
      category: "article",
      title: "Reader only",
      location: "new",
      updated_at: "2026-09-20T09:00:00Z",
    });
    vendor.sources.push({
      user_book_id: 1,
      source: "reader",
      external_id: "doc",
      title: "Document",
      category: "articles",
      updated_at: "2026-09-20T09:00:00Z",
      highlights: [{ id: 11, external_id: "highlight0", text: "Highlight 0" }],
    });
    for (let at = 0; at < size; at += 1) {
      vendor.documents.set(`highlight${String(at)}`, {
        id: `highlight${String(at)}`,
        category: "highlight",
        parent_id: "doc",
        content: `Highlight ${String(at)}`,
        updated_at: "2026-09-20T09:00:00Z",
      });
    }
    return {
      marfa,
      remove(kind, id) {
        // The export's one source and highlight are Reader's first ones.
        const of: Record<string, string> = { "1": "doc", "11": "highlight0" };
        const named =
          kind === "file" ? "doc" : (of[lastPart(id)] ?? lastPart(id));
        vendor.documents.delete(named);
        for (const source of vendor.sources) {
          source.is_deleted = named === "doc";
          for (const one of source.highlights)
            one.is_deleted = named === "doc" || named === one.external_id;
          source.updated_at = new Date().toISOString();
        }
        backdate(marfa, "fullAt");
      },
      async run() {
        await run("node", [built, "--once"], {
          env: marfa.processEnv({
            PATH: process.env["PATH"],
            MARFA_API_URL: marfa.url,
            MARFA_API_KEY: marfa.key,
            readwise_account: "primary",
            readwise_access_token: "reader-fixture-token",
            readwise_api_url: `${vendor.base}/v2/`,
            readwise_reader: true,
            readwise_reader_api_url: `${vendor.base}/v3/`,
          }),
        });
      },
      async stop() {
        await marfa.stop();
        await vendor.close();
      },
    };
  },
});
