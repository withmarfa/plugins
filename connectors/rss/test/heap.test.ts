import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { mark } from "../../../kit/src/agreement.js";
import { png, scene } from "../../../kit/test/picture-fixtures.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { certificate, removeCertificate, tls } from "./tls.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");
const copies = 50_000;
const heapMb = 256;

afterAll(removeCertificate);

async function listening(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, done));
  return `localhost:${String((server.address() as AddressInfo).port)}`;
}

async function closed(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}

// Noise, so that its thumbnail takes the kilobytes that a photograph's does.
function photograph(): Uint8Array {
  const pixels = scene(192, 192);
  let seed = 7;
  for (let at = 0; at < pixels.data.length; at += 1) {
    if (at % 4 === 3) continue;
    seed = (seed * 1103515245 + 12345) % 2147483648;
    pixels.data[at] = ((pixels.data[at] ?? 0) + (seed % 96)) % 256;
  }
  return png(pixels);
}

interface Page {
  data: { id: string; item_id?: string }[];
}

// Marfa with `copies` more of the entry and the picture it holds, each agreed and connected as they are,
// and made only as it is sent.
class Copying {
  readonly listed = new Map<string, number>();
  private originals: readonly string[] = [];
  private renamed: readonly string[] = [];
  private readonly server = createServer((req, res) => {
    this.answer(req, res).catch(() => res.destroy());
  });

  constructor(private readonly marfa: ScriptedServer) {}

  async start(): Promise<string> {
    return `http://${await listening(this.server)}`;
  }

  copy(): void {
    this.originals = this.marfa.rows.map(({ id }) => id);
    this.renamed = this.marfa.rows.flatMap(({ properties }) =>
      Object.values(properties).filter(
        (value): value is string =>
          typeof value === "string" && value.includes("the-first"),
      ),
    );
  }

  stop(): Promise<void> {
    return closed(this.server);
  }

  private async answer(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "", this.marfa.url);
    const { method, headers } = req;
    const lists = method === "GET" && url.pathname === "/items";
    const agrees = url.pathname.endsWith("/agreements/lookup");
    const looksUp = url.pathname === "/items/lookup";
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null) url.searchParams.delete("cursor");
    const sent = request(url, { method, headers });
    const answered = once(sent, "response") as Promise<[IncomingMessage]>;
    let ids: string[] = [];
    if (agrees || looksUp) {
      const by = agrees ? "item_ids" : "ids";
      const body = JSON.parse(await text(req)) as Record<string, string[]>;
      ids = body[by] ?? [];
      if (ids.length > 0) body[by] = [...new Set(ids.map(this.originalOf))];
      sent.removeHeader("Content-Length");
      sent.end(JSON.stringify(body));
    } else req.pipe(sent);
    const [got] = await answered;
    if (this.originals.length === 0 || !(lists || ids.length > 0)) {
      await pipeline(got, res.writeHead(got.statusCode ?? 500, got.headers));
      return;
    }
    const page = JSON.parse(await text(got)) as Page;
    delete got.headers["content-length"];
    res
      .writeHead(got.statusCode ?? 500, got.headers)
      .end(
        lists
          ? this.pageOf(page, url.searchParams, cursor)
          : this.copiesOf(page, ids),
      );
  }

  private readonly originalOf = (id: string): string =>
    this.originals.find((one) => one.slice(8) === id.slice(8)) ?? id;

  private copyOf(row: string, at: number): string {
    const number = at.toString(16).padStart(8, "0");
    const named = (value: string): string =>
      value.replaceAll("the-first", `copy-${String(at)}`);
    const made = this.originals.reduce(
      (made, id) => made.replaceAll(id, `${number}${id.slice(8)}`),
      row,
    );
    return named(
      this.renamed.reduce(
        (made, value) => made.replaceAll(mark(value), mark(named(value))),
        made,
      ),
    );
  }

  private pageOf(
    page: Page,
    query: URLSearchParams,
    cursor: string | null,
  ): string {
    if (cursor === null) return JSON.stringify({ ...page, next_cursor: "0" });
    const row = JSON.stringify(
      page.data.find(({ id }) => this.originals.includes(id)),
    );
    const from = Number(cursor);
    const to = Math.min(copies, from + Number(query.get("limit")));
    this.listed.set(query.get("type") ?? "", to);
    const rows = Array.from({ length: to - from }, (_, at) =>
      this.copyOf(row, from + at),
    );
    return `{"data":[${rows.join(",")}],"next_cursor":${to < copies ? `"${String(to)}"` : "null"}}`;
  }

  private copiesOf(page: Page, ids: readonly string[]): string {
    const byId = new Map(
      page.data.map((one) => [one.item_id ?? one.id, JSON.stringify(one)]),
    );
    const data = ids.flatMap((id) => {
      const original = this.originalOf(id);
      const one = byId.get(original);
      if (one === undefined) return [];
      const at = parseInt(id.slice(0, 8), 16);
      return [
        JSON.parse(id === original ? one : this.copyOf(one, at)) as unknown,
      ];
    });
    return JSON.stringify({ ...page, data });
  }
}

describe("a run where Marfa holds many entries", () => {
  it.each([
    ["", false],
    [" once its place in the log is gone", true],
  ])(
    `reads ${String(copies)}, each with a thumbnail and a picture, in a heap of ${String(heapMb)} MB%s`,
    async (_, isLost) => {
      const marfa = await new ScriptedServer("rss", {
        types: ["rss.entry", "rss.picture"],
        edges: ["attached-to"],
      }).start();
      marfa.mapping.version = 1;
      marfa.mapping.kinds["picture"] = { enabled: true };
      const copying = new Copying(marfa);
      const photo = photograph();
      const pictures = createHttps(tls, (_req, res) => {
        res.writeHead(200, { "Content-Type": "image/png" }).end(photo);
      });
      const image = `https://${await listening(pictures)}/a.png`;
      const words = Array.from({ length: 500 }, (_, at) => `word${String(at)}`);
      const entry = (id: string) => ({
        id,
        title: id,
        content_text: words.join(" "),
        image,
      });
      const items = [entry("the-first")];
      const feed = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/feed+json" }).end(
          JSON.stringify({
            version: "https://jsonfeed.org/version/1.1",
            title: "Feed",
            items,
          }),
        );
      });
      const env = marfa.processEnv({
        PATH: process.env["PATH"],
        MARFA_API_URL: await copying.start(),
        MARFA_API_KEY: marfa.key,
        rss_feeds: `http://${await listening(feed)}/feed.json`,
        rss_private_hosts: "localhost",
        NODE_EXTRA_CA_CERTS: certificate,
      });
      const heap = `--max-old-space-size=${String(heapMb)}`;
      try {
        await run("node", [heap, built, "--once"], { env });
        copying.copy();
        items.push(entry("another"));
        marfa.tooOld = isLost;
        await run("node", [heap, built, "--once"], { env });
        expect([...copying.listed]).toEqual([
          ["rss.entry", copies],
          ["rss.picture", copies],
        ]);
        const another = marfa.rows.find(
          ({ properties }) => properties["title"] === "another",
        );
        expect(another?.properties).toMatchObject({
          thumbnail: expect.stringMatching(/^data:/) as string,
          rss_pictures: { saved: [image], pending: [] },
        });
        expect(
          marfa.problems.get(marfa.keySource)?.["resync"] !== undefined,
        ).toBe(isLost);
      } finally {
        await copying.stop();
        await marfa.stop();
        await Promise.all([closed(pictures), closed(feed)]);
      }
    },
    120_000,
  );
});
