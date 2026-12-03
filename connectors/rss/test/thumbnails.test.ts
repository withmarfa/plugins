import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createHttps, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import { jpeg, scene } from "../../../kit/test/picture-fixtures.js";
import { maxThumbnailsPerRun } from "../src/thumbnails.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

/** A picture the kit can make a thumbnail of, and one it cannot decode. */
const picture = (width: number): Buffer =>
  Buffer.from(jpeg(scene(width, Math.round(width * 0.75))));
const notDecodable = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(60, 1),
]);

// ---- A local HTTPS server for the pictures, with a certificate made for
// the run. ----

const directory = mkdtempSync(join(tmpdir(), "rss-thumbnails-"));
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    join(directory, "key.pem"),
    "-out",
    join(directory, "cert.pem"),
    "-days",
    "2",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost",
  ],
  { stdio: "ignore" },
);
const tls: ServerOptions = {
  key: readFileSync(join(directory, "key.pem")),
  cert: readFileSync(join(directory, "cert.pem")),
};
const certificate = join(directory, "cert.pem");

type Answer =
  { body: Buffer; type?: string } | { status: number } | { drop: true };

let pictures: Record<string, Answer> = {};
let asked: string[] = [];
let picturePort = 0;
const pictureServer = createHttps(tls, (req, res) => {
  const path = req.url ?? "";
  asked.push(path);
  const answer = Object.hasOwn(pictures, path) ? pictures[path] : undefined;
  if (answer === undefined) res.writeHead(404).end();
  else if ("drop" in answer) req.socket.destroy();
  else if ("status" in answer) res.writeHead(answer.status).end();
  else {
    res
      .writeHead(200, { "Content-Type": answer.type ?? "image/jpeg" })
      .end(answer.body);
  }
});
const at = (path: string): string =>
  `https://localhost:${String(picturePort)}${path}`;

beforeAll(async () => {
  await new Promise<void>((done) => pictureServer.listen(0, done));
  picturePort = (pictureServer.address() as AddressInfo).port;
});
afterAll(async () => {
  pictureServer.closeAllConnections();
  await new Promise((done) => pictureServer.close(done));
  rmSync(directory, { recursive: true });
});

interface Item {
  id: string;
  title?: string;
  content_html?: string;
  image?: string;
}

describe("the thumbnail of an entry", () => {
  let marfa: ScriptedServer;
  let feeds: Server;
  let base: string;
  let documents: Record<string, Item[]>;

  beforeEach(async () => {
    pictures = {};
    asked = [];
    documents = { "/one.json": [] };
    marfa = await new ScriptedServer("rss", {
      types: ["rss.entry", "rss.picture"],
      edges: ["attached-to"],
    }).start();
    // The picture kind ships off and these tests leave it so.
    marfa.mapping.version = 1;
    feeds = createHttp((req, res) => {
      const path = new URL(req.url ?? "/", "http://feeds.test").pathname;
      const items = documents[path];
      if (items === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/feed+json" }).end(
        JSON.stringify({
          version: "https://jsonfeed.org/version/1.1",
          title: "Test",
          items,
        }),
      );
    });
    await new Promise<void>((done) => feeds.listen(0, done));
    base = `http://localhost:${String((feeds.address() as AddressInfo).port)}`;
  });

  afterEach(async () => {
    await marfa.stop();
    feeds.closeAllConnections();
    await new Promise((done) => feeds.close(done));
  });

  async function once(): Promise<{ code: number | null; output: string }> {
    try {
      const { stderr } = await run("node", [built, "--once"], {
        env: marfa.processEnv({
          PATH: process.env["PATH"],
          MARFA_API_URL: marfa.url,
          MARFA_API_KEY: marfa.key,
          rss_feeds: `${base}/one.json`,
          rss_private_hosts: "localhost",
          NODE_EXTRA_CA_CERTS: certificate,
        }),
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return { code: 0, output: stderr };
    } catch (error) {
      const failed = error as { code: number | null; stderr: string };
      return { code: failed.code, output: failed.stderr };
    }
  }

  const entry = (entryId: string) => {
    const found = marfa.rows.find(
      (row) =>
        row.type === "rss.entry" && row.properties["entry_id"] === entryId,
    );
    if (found === undefined) throw new Error(`no entry ${entryId}`);
    return found;
  };
  const thumbnailOf = (entryId: string): unknown =>
    entry(entryId).properties["thumbnail"];
  /** A condition a run raised: a warning in its output. */
  const warnings = (output: string): string[] =>
    output.split("\n").filter((line) => line.includes(" warn "));

  it("lands on the entry as a small picture made from its image, and no picture is saved", async () => {
    pictures["/cover.jpg"] = { body: picture(1200) };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/cover.jpg") },
    ];
    const first = await once();
    expect(first.code).toBe(0);
    expect(warnings(first.output)).toEqual([]);
    const uri = thumbnailOf("e1");
    expect(typeof uri).toBe("string");
    expect(uri as string).toMatch(/^data:image\/jpeg;base64,/);
    expect(entry("e1").properties["image_url"]).toBe(at("/cover.jpg"));
    expect(first.output).toContain("thumbnails: 1 made, 0 refused");
    expect(asked).toEqual(["/cover.jpg"]);
    // The picture kind is off: nothing is saved, and the picture type is not
    // read.
    expect(marfa.uploads).toBe(0);
    expect(marfa.rows.filter((row) => row.type === "rss.picture")).toEqual([]);
    expect(
      marfa
        .requestsTo("GET", "/items")
        .filter((request) => request.query.get("type") === "rss.picture"),
    ).toEqual([]);
  });

  it("reads the entries once in a run, and still makes the thumbnail of an entry the run wrote", async () => {
    pictures["/cover.jpg"] = { body: picture(900) };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/cover.jpg") },
    ];
    marfa.requests.length = 0;
    expect((await once()).code).toBe(0);
    const reads = marfa.requests.filter(
      (request) =>
        request.method === "GET" &&
        request.path === "/items" &&
        request.query.get("type") === "rss.entry",
    );
    // The kit reads the type once to watch it; the connector reads it once.
    expect(reads).toHaveLength(2);
    expect(typeof thumbnailOf("e1")).toBe("string");
  });

  it("keeps the thumbnail through a rewrite of the entry and fetches nothing while the address stays", async () => {
    pictures["/cover.jpg"] = { body: picture(1200) };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/cover.jpg") },
    ];
    expect((await once()).code).toBe(0);
    const uri = thumbnailOf("e1");
    expect(typeof uri).toBe("string");

    asked = [];
    documents["/one.json"] = [
      { id: "e1", title: "One, edited", image: at("/cover.jpg") },
    ];
    expect((await once()).code).toBe(0);
    expect(entry("e1").properties["title"]).toBe("One, edited");
    expect(thumbnailOf("e1")).toBe(uri);
    expect(asked).toEqual([]);

    asked = [];
    expect((await once()).code).toBe(0);
    expect(thumbnailOf("e1")).toBe(uri);
    expect(asked).toEqual([]);
  });

  it("makes a new thumbnail when the entry's image changes, and only then", async () => {
    pictures["/one.jpg"] = { body: picture(1200) };
    pictures["/two.jpg"] = { body: picture(640) };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/one.jpg") },
    ];
    expect((await once()).code).toBe(0);
    const before = thumbnailOf("e1");
    expect(typeof before).toBe("string");

    asked = [];
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/two.jpg") },
    ];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/two.jpg"]);
    const after = thumbnailOf("e1");
    expect(typeof after).toBe("string");
    expect(after).not.toBe(before);

    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
    expect(thumbnailOf("e1")).toBe(after);
  });

  it("clears the thumbnail when the image changes to one that cannot be made, and when the image goes", async () => {
    pictures["/one.jpg"] = { body: picture(1200) };
    pictures["/bad.jpg"] = { body: notDecodable };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/one.jpg") },
    ];
    expect((await once()).code).toBe(0);
    expect(typeof thumbnailOf("e1")).toBe("string");

    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/bad.jpg") },
    ];
    const bad = await once();
    expect(bad.code).toBe(0);
    expect(warnings(bad.output)).toEqual([]);
    expect(thumbnailOf("e1")).toBeUndefined();

    documents["/one.json"] = [{ id: "e1", title: "One" }];
    expect((await once()).code).toBe(0);
    expect(thumbnailOf("e1")).toBeUndefined();
  });

  it("remembers a refusal that will come again, raises nothing, and tries a new address", async () => {
    pictures["/bad.jpg"] = { body: notDecodable };
    pictures["/svg.svg"] = {
      body: Buffer.from("<svg/>"),
      type: "image/svg+xml",
    };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/bad.jpg") },
      { id: "e2", title: "Two", image: at("/svg.svg") },
    ];
    const first = await once();
    expect(first.code).toBe(0);
    expect(warnings(first.output)).toEqual([]);
    expect(first.output).toContain("0 made, 2 refused");
    expect(thumbnailOf("e1")).toBeUndefined();
    expect(thumbnailOf("e2")).toBeUndefined();
    expect(asked.sort()).toEqual(["/bad.jpg", "/svg.svg"]);

    // It is a good picture now, and the connector does not look again.
    pictures["/bad.jpg"] = { body: picture(900) };
    asked = [];
    const second = await once();
    expect(second.code).toBe(0);
    expect(warnings(second.output)).toEqual([]);
    expect(second.output).toContain("0 made, 2 refused");
    expect(asked).toEqual([]);
    expect(thumbnailOf("e1")).toBeUndefined();

    // A new address is tried.
    pictures["/better.jpg"] = { body: picture(900) };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/better.jpg") },
      { id: "e2", title: "Two", image: at("/svg.svg") },
    ];
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/better.jpg"]);
    expect(typeof thumbnailOf("e1")).toBe("string");
    expect(thumbnailOf("e2")).toBeUndefined();
  });

  it("keeps a host's answer about the picture, such as a 404, and does not ask again in the next run", async () => {
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/gone.jpg") },
    ];
    const first = await once();
    expect(first.code).toBe(0);
    expect(warnings(first.output)).toEqual([]);
    expect(first.output).toContain("0 made, 1 refused");
    expect(asked).toEqual(["/gone.jpg"]);

    asked = [];
    const second = await once();
    expect(second.output).toContain("0 made, 1 refused");
    expect(asked).toEqual([]);
  });

  it("leaves a transient failure with no thumbnail and no condition, and waits a while before asking again", async () => {
    pictures["/cover.jpg"] = { drop: true };
    pictures["/busy.jpg"] = { status: 503 };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/cover.jpg") },
      { id: "e2", title: "Two", image: at("/busy.jpg") },
    ];
    const first = await once();
    expect(first.code).toBe(0);
    expect(warnings(first.output)).toEqual([]);
    expect(first.output).toContain("0 made, 0 refused");
    expect(thumbnailOf("e1")).toBeUndefined();
    expect(thumbnailOf("e2")).toBeUndefined();
    expect(entry("e1").properties["title"]).toBe("One");

    // The next run leaves them to wait, even though both are good now.
    pictures["/cover.jpg"] = { body: picture(800) };
    pictures["/busy.jpg"] = { body: picture(500) };
    asked = [];
    const second = await once();
    expect(second.code).toBe(0);
    expect(second.output).toContain("0 made, 2 refused");
    expect(asked).toEqual([]);
    expect(thumbnailOf("e1")).toBeUndefined();

    // A new address is tried at once.
    pictures["/new.jpg"] = { body: picture(700) };
    documents["/one.json"] = [
      { id: "e1", title: "One", image: at("/new.jpg") },
      { id: "e2", title: "Two", image: at("/busy.jpg") },
    ];
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/new.jpg"]);
    expect(typeof thumbnailOf("e1")).toBe("string");
    expect(thumbnailOf("e2")).toBeUndefined();
  });

  it("does not let entries that keep failing hold back the rest", async () => {
    const count = maxThumbnailsPerRun + 3;
    const paths = Array.from({ length: count }, (_, n) => `/f${String(n)}.jpg`);
    documents["/one.json"] = paths.map((path, n) => {
      pictures[path] = { status: 503 };
      return { id: `e${String(n)}`, title: `E${String(n)}`, image: at(path) };
    });
    const first = await once();
    expect(first.code).toBe(0);
    expect(asked).toHaveLength(maxThumbnailsPerRun);
    const tried = new Set(asked);
    const behind = paths.filter((path) => !tried.has(path));
    expect(behind).toHaveLength(3);

    // Those that failed still fail; the three behind them are good.
    for (const path of behind) pictures[path] = { body: picture(400) };
    asked = [];
    const second = await once();
    expect(second.code).toBe(0);
    expect(asked.sort()).toEqual([...behind].sort());
    expect(second.output).toContain(
      `3 made, ${String(maxThumbnailsPerRun)} refused, 0 left`,
    );
  }, 120_000);

  it("makes at most a set number of thumbnails in a run, and the rest in the next", async () => {
    const count = maxThumbnailsPerRun + 3;
    documents["/one.json"] = Array.from({ length: count }, (_, n) => {
      const path = `/n${String(n)}.jpg`;
      pictures[path] = { body: picture(300 + n) };
      return { id: `e${String(n)}`, title: `E${String(n)}`, image: at(path) };
    });
    const first = await once();
    expect(first.code).toBe(0);
    expect(first.output).toContain(
      `${String(maxThumbnailsPerRun)} made, 0 refused, 3 left`,
    );
    expect(asked).toHaveLength(maxThumbnailsPerRun);

    asked = [];
    const second = await once();
    expect(second.code).toBe(0);
    expect(asked).toHaveLength(3);
    for (let n = 0; n < count; n += 1) {
      expect(typeof thumbnailOf(`e${String(n)}`)).toBe("string");
    }
  }, 120_000);
});
