import { afterEach } from "vitest";
import { start } from "../../../kit/dist/main.js";
import { systemClock } from "../../../kit/dist/runtime.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { readwiseVendor } from "../../../scripts/proof/readwise-vendor.js";
import { connector } from "../src/definition.js";

let runs = 0;
const stopping: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stopping.splice(0)) await stop();
});

export async function fixture(
  settings: Record<string, unknown> = {},
  incremental = false,
  pageSize = Infinity,
) {
  const marfa = await new ScriptedServer("readwise", {
    types: [
      "readwise.source",
      "readwise.highlight",
      "readwise.file",
      "readwise.picture",
    ],
    edges: ["excerpt-of", "references", "attached-to"],
  }).start();
  const vendor = await readwiseVendor({ incremental, pageSize });
  stopping.push(async () => {
    await marfa.stop();
    await vendor.close();
  });
  // One document saved in Reader, with one highlight, as both the export and Reader list it, and one book only the export knows.
  vendor.sources.push(
    {
      user_book_id: 1,
      source: "reader",
      external_id: "doc-1",
      title: "Export title",
      highlights: [
        { id: 11, external_id: "hi-1", text: "Export passage", note: "Note" },
      ],
    },
    {
      user_book_id: 2,
      source: "kindle",
      external_id: "book-2",
      title: "Book",
      highlights: [{ id: 21, external_id: "k-21", text: "Kindle passage" }],
    },
  );
  vendor.documents.set("doc-1", {
    id: "doc-1",
    category: "article",
    title: "Reader title",
    location: "new",
    html_content: "<article><p>Retained</p></article>",
  });
  vendor.documents.set("hi-1", {
    id: "hi-1",
    category: "highlight",
    parent_id: "doc-1",
    content: "Reader passage",
    notes: "Note",
  });
  let definition = connector();
  const once = async (extra: Record<string, unknown> = {}) => {
    const lines: string[] = [];
    const code = await start(definition, {
      argv: ["--once"],
      env: marfa.processEnv({
        MARFA_API_URL: marfa.url,
        MARFA_API_KEY: marfa.key,
        readwise_account: "primary",
        // Readwise's limits are kept for a token as long as the process lives.
        readwise_access_token: `reader-fixture-token-${String((runs += 1))}`,
        readwise_api_url: `${vendor.base}/v2/`,
        readwise_reader_api_url: `${vendor.base}/v3/`,
        ...settings,
        ...extra,
      }),
      write: (line) => lines.push(line),
      clock: systemClock,
      requestTimeoutMs: 30_000,
      random: Math.random,
      onStop: () => undefined,
      onWake: () => undefined,
    });
    if (code !== 0)
      throw new Error(`exit ${String(code)}\n${lines.join("\n")}`);
  };
  /** Starts the connector anew, as its host does; every run before it shares one process. */
  const restart = () => {
    definition = connector();
  };
  const rows = (type: string) => marfa.rows.filter((row) => row.type === type);
  return { marfa, vendor, once, restart, rows };
}

export const readerOn = { readwise_reader: true };
