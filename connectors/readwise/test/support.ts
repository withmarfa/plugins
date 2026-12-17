import { spawn } from "node:child_process";
import { resolve as path } from "node:path";
import { afterEach } from "vitest";
import { start } from "../../../kit/dist/main.js";
import { systemClock } from "../../../kit/dist/runtime.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { readwiseVendor } from "../../../scripts/proof/readwise-vendor.js";
import { connector } from "../src/definition.js";

const built = path(import.meta.dirname, "../dist/main.js");
let runs = 0;
const stopping: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stopping.splice(0)) await stop();
});

/** What the connector's key may write. */
export const granted = {
  types: [
    "readwise.source",
    "readwise.highlight",
    "readwise.file",
    "readwise.picture",
    "readwise.book",
    "readwise.list",
  ],
  edges: [
    "excerpt-of",
    "references",
    "attached-to",
    "in-collection",
    "readwise.highlights-in",
  ],
};

export async function fixture(
  settings: Record<string, unknown> = {},
  incremental = false,
  pageSize = Infinity,
) {
  const marfa = await new ScriptedServer("readwise", granted).start();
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
  const env = (extra: Record<string, unknown> = {}) =>
    marfa.processEnv({
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      readwise_account: "primary",
      // Readwise's limits are kept for a token as long as the process lives.
      readwise_access_token: `reader-fixture-token-${String((runs += 1))}`,
      readwise_api_url: `${vendor.base}/v2/`,
      readwise_reader_api_url: `${vendor.base}/v3/`,
      readwise_books_api_url: `${vendor.base}/books/api/v1/`,
      ...settings,
      ...extra,
    });
  let definition = connector();
  const once = async (extra: Record<string, unknown> = {}) => {
    const lines: string[] = [];
    const code = await start(definition, {
      argv: ["--once"],
      env: env(extra),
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
  /**
   * One run in a process of its own, killed once `at` holds: as a write to
   * Readwise lands, or as Marfa is asked for anything. What asked is never
   * answered, as where the process died first.
   */
  const killed = async (point: "Readwise" | "Marfa", at: () => boolean) => {
    const child = spawn(process.execPath, [built, "--once"], {
      env: { PATH: process.env["PATH"], ...env() },
      stdio: "ignore",
    });
    const ended = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once("exit", (_code, signal) => {
        resolve(signal);
      }),
    );
    const stop = async () => {
      if (!at()) return;
      child.kill("SIGKILL");
      await new Promise(() => undefined);
    };
    if (point === "Readwise") vendor.hooks.landed = stop;
    else marfa.beforeAnswer = stop;
    const signal = await ended;
    delete vendor.hooks.landed;
    marfa.beforeAnswer = undefined;
    marfa.holder = undefined;
    if (signal !== "SIGKILL")
      throw new Error("the run ended before it was killed");
  };
  const rows = (type: string) => marfa.rows.filter((row) => row.type === type);
  return { marfa, vendor, once, killed, restart, rows };
}

export const readerOn = { readwise_reader: true };
export const booksOn = { readwise_books: true };
