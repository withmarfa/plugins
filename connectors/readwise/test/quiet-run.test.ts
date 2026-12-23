import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { lastPart, quietRun } from "../../../kit/test/quiet-run.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { readwiseVendor } from "../../../scripts/proof/readwise-vendor.js";
import { granted } from "./support.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

const readerOff = "Reader is off";
const booksOff = "Books is off";

quietRun({
  without: {
    book: booksOff,
    list: booksOff,
    file: readerOff,
    picture: readerOff,
  },
  sizes: [10, 210],
  async hold(size) {
    const marfa = await new ScriptedServer("readwise", granted).start();
    const vendor = await readwiseVendor({ incremental: true });
    for (let at = 0; at < size; at += 1) {
      vendor.sources.push({
        user_book_id: 1000 + at,
        source: "kindle",
        external_id: `book-${String(at)}`,
        title: `Book ${String(at)}`,
        updated_at: "2026-09-20T09:00:00Z",
        highlights: [
          {
            id: 5000 + at,
            external_id: `highlight-${String(at)}`,
            text: `Highlight ${String(at)}`,
          },
        ],
      });
    }
    return {
      marfa,
      remove(kind, id) {
        const at = Number(lastPart(id));
        for (const source of vendor.sources) {
          if (kind === "source" ? source.user_book_id !== at : false) continue;
          if (kind === "source") source.is_deleted = true;
          for (const one of source.highlights)
            if (kind === "source" || one.id === at) {
              one.is_deleted = true;
              source.updated_at = new Date().toISOString();
            }
        }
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
