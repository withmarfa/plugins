import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createServer as createHttp,
  request as httpRequest,
  type Server,
} from "node:http";
import {
  createServer as createHttps,
  request as httpsRequest,
} from "node:https";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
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
import { guardedFetcher } from "../../../kit/src/fetch.js";
import { privateHostSet } from "../../../kit/src/network.js";
import { pictureFetcher } from "../../../kit/src/pictures.js";
import { png as drawn, scene } from "../../../kit/test/picture-fixtures.js";
import { ScriptedServer } from "../../../kit/test/scripted-server.js";
import type { Item as Row } from "@withmarfa/connector";
import type { Picture } from "@withmarfa/connector/pictures";
import {
  addressesOf,
  maxBytesPerRun,
  maxPassMs,
  maxPicturesPerEntry,
  maxPicturesPerRun,
  mayPass,
  privateHostsFor,
  readEntries,
  savePictures,
  textHash,
  titleOf,
} from "../src/pictures.js";
import { privateHosts } from "../src/feeds.js";
import { certificate, removeCertificate, tls } from "./tls.js";

const run = promisify(execFile);
const built = resolve(import.meta.dirname, "../dist/main.js");

function png(seed: number, padding = 0): Buffer {
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    u32(13),
    Buffer.from("IHDR"),
    u32(8),
    u32(8),
    Buffer.from([8, 6, 0, 0, 0]),
    Buffer.alloc(4),
    Buffer.alloc(40 + padding, seed),
  ]);
}

const sha = (text: string | Buffer): string =>
  createHash("sha256").update(text).digest("hex");

type Answer =
  | { body: Buffer; type?: string }
  | { status: number }
  | { redirect: string }
  | { drop: true }
  | { hang: true };

let pictures: Record<string, Answer> = {};
let asked: string[] = [];
let picturePort = 0;
const pictureServer = createHttps(tls, (req, res) => {
  const path = req.url ?? "";
  asked.push(path);
  const answer = Object.hasOwn(pictures, path) ? pictures[path] : undefined;
  if (answer === undefined) res.writeHead(404).end();
  else if ("drop" in answer) req.socket.destroy();
  else if ("hang" in answer) return;
  else if ("redirect" in answer)
    res.writeHead(302, { Location: answer.redirect }).end();
  else if ("status" in answer) res.writeHead(answer.status).end();
  else {
    res
      .writeHead(200, { "Content-Type": answer.type ?? "image/png" })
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
  removeCertificate();
});

interface Item {
  id: string;
  title?: string;
  content_html?: string;
  image?: string;
}

describe("the pictures an entry points to", () => {
  let marfa: ScriptedServer;
  let feeds: Server;
  let base: string;
  let port = 0;
  let documents: Record<string, Item[]>;

  const img = (address: string): string => `<img src="${address}" alt="a">`;

  beforeEach(async () => {
    pictures = {};
    asked = [];
    documents = { "/one.json": [] };
    marfa = await new ScriptedServer("rss", {
      types: ["rss.entry", "rss.picture"],
      edges: ["attached-to"],
    }).start();
    // The picture kind ships off, so the owner turns it on; the test of the
    // kind off takes the choice back.
    marfa.mapping.version = 1;
    marfa.mapping.kinds["picture"] = { enabled: true };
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
    port = (feeds.address() as AddressInfo).port;
    base = `http://localhost:${String(port)}`;
  });

  afterEach(async () => {
    await marfa.stop();
    feeds.closeAllConnections();
    await new Promise((done) => feeds.close(done));
  });

  function environment(paths: string[]): Record<string, unknown> {
    return {
      PATH: process.env["PATH"],
      MARFA_API_URL: marfa.url,
      MARFA_API_KEY: marfa.key,
      rss_feeds: paths
        .map((path) => (path.startsWith("http") ? path : `${base}${path}`))
        .join("\n"),
      rss_private_hosts: "localhost",
      NODE_EXTRA_CA_CERTS: certificate,
    };
  }

  async function once(
    paths = ["/one.json"],
    more: Record<string, unknown> = {},
  ): Promise<{ code: number | null; output: string }> {
    try {
      const { stderr } = await run("node", [built, "--once"], {
        env: marfa.processEnv({ ...environment(paths), ...more }),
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
  const filesOf = (entryId: string) => {
    const id = entry(entryId).id;
    return marfa.rows.filter(
      (row) =>
        row.type === "rss.picture" &&
        marfa.targetsOf(row.id, "attached-to").includes(id),
    );
  };
  const manifest = (entryId: string) =>
    entry(entryId).properties["rss_pictures"] as {
      text: string;
      saved: string[];
      pending: string[];
      not_kept: Record<string, string>;
      over?: number;
    };

  it("saves nothing and fetches nothing while the picture kind is off, and keeps the entry's text", async () => {
    delete marfa.mapping.kinds["picture"];
    marfa.mapping.version = 2;
    pictures["/a.png"] = { body: png(1) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    // The entry's own thumbnail is the one fetch: the address is refused for
    // good, since the fixture is not a picture that decodes, so it is not asked
    // for again.
    expect(asked).toEqual(["/a.png"]);
    expect(entry("e1").properties).not.toHaveProperty("rss_pictures");
    expect(entry("e1").properties["body"]).toContain(at("/a.png"));
    expect(marfa.rows.filter((row) => row.type === "rss.picture")).toEqual([]);
    expect(marfa.uploads).toBe(0);

    marfa.mapping.kinds["picture"] = { enabled: true };
    marfa.mapping.version = 3;
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/a.png"]);
    expect(filesOf("e1")).toHaveLength(1);
  });

  it("leaves the saved pictures as they are while the entry kind is off", async () => {
    pictures["/a.png"] = { body: png(1) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    marfa.mapping.kinds["entry"] = { enabled: false };
    marfa.mapping.version = 2;
    expect((await once()).code).toBe(0);
    expect((await once()).code).toBe(0);
    expect(
      marfa.rows
        .filter((row) => row.type === "rss.picture")
        .map((row) => row.state),
    ).toEqual(["active"]);
  });

  it("takes a key that can't write the picture type while the kind is off, as it ships, and refuses it while the kind is on", async () => {
    documents["/one.json"] = [{ id: "e1", title: "One" }];
    await marfa.stop();
    marfa = await new ScriptedServer("rss", {
      types: ["rss.entry"],
      edges: ["attached-to"],
    }).start();
    expect((await once()).code).toBe(0);
    marfa.mapping.kinds["picture"] = { enabled: true };
    marfa.mapping.version = 1;
    const narrow = await once();
    expect(narrow.code).toBe(3);
    expect(narrow.output).toContain("which the kind picture lands on");
  });

  // A listed private host, whose feed's address the type has no field for.
  const onType = (fields: Record<string, { type: string }>): void => {
    marfa.types.set("my.entry", { id: "my.entry", fields });
    marfa.mapping.kinds["entry"] = {
      enabled: true,
      target_type: "my.entry",
      tier: "feed",
    };
  };
  const texts = { title: { type: "string" }, body: { type: "string" } };
  const saved = () => marfa.rows.filter((row) => row.type === "rss.picture");

  it("saves the pictures of entries mapped onto another type, and does not ask again for a refused one", async () => {
    onType(texts);
    pictures["/a.png"] = { body: png(1) };
    pictures["/missing.png"] = { status: 404 };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/a.png")) + img(at("/missing.png")),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(saved()).toHaveLength(1);
    expect(asked.sort()).toEqual(["/a.png", "/missing.png"]);
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
  });

  it("saves the pictures in the text of entries mapped onto a type that keeps no text, and asks again only for one that may pass", async () => {
    onType({ title: { type: "string" }, thumbnail: { type: "string" } });
    pictures["/a.png"] = { body: Buffer.from(drawn(scene(32, 32))) };
    pictures["/busy.png"] = { status: 503 };
    pictures["/missing.png"] = { status: 404 };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html:
          img(at("/a.png")) + img(at("/busy.png")) + img(at("/missing.png")),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(saved()).toHaveLength(1);
    const [row] = marfa.rows.filter(({ type }) => type === "my.entry");
    expect(row?.properties["thumbnail"]).toMatch(/^data:image/);
    asked = [];
    pictures["/busy.png"] = { body: png(2) };
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/busy.png"]);
    expect(saved()).toHaveLength(2);
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
  });

  it("saves the pictures of an entry that left its feed before the kind was turned on, whose type keeps no text", async () => {
    onType({ title: { type: "string" } });
    delete marfa.mapping.kinds["picture"];
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/a.png")) + img(at("/b.png")),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(saved()).toEqual([]);
    documents["/one.json"] = [];
    marfa.mapping.kinds["picture"] = { enabled: true };
    marfa.mapping.version = 2;
    expect((await once()).code).toBe(0);
    expect(saved()).toHaveLength(2);
  });

  it("asks no listed private host for the pictures of an entry whose feed's address another app changed to it", async () => {
    delete marfa.mapping.kinds["picture"];
    pictures["/a.png"] = { body: png(1) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    const ran = async (origin: string): Promise<string[]> => {
      asked = [];
      const { code } = await once([`${origin}/one.json`], {
        rss_private_hosts: "localhost 127.0.0.1",
      });
      expect(code).toBe(0);
      return asked;
    };
    const feed = base.replace("localhost", "127.0.0.1");
    expect(await ran(feed)).toEqual([]);
    documents["/one.json"] = [];
    marfa.edit(entry("e1").id, { feed_origin: base });
    onType(texts);
    marfa.mapping.kinds["picture"] = { enabled: true };
    marfa.mapping.version = 2;
    expect(await ran(feed)).toEqual([]);
    expect(entry("e1").properties["feed_origin"]).toBe(base);
    expect(manifest("e1")).toBeUndefined();
  });

  it.each([
    ["a type that keeps the text", texts],
    ["a type that keeps no text", { title: { type: "string" } }],
  ])(
    "asks and saves on %s as on its own, with as many and as long addresses as an entry holds",
    async (_, fields) => {
      onType(fields);
      const paths = Array.from(
        { length: maxPicturesPerEntry },
        (_, n) => `/${String(n)}-${"x".repeat(235)}.png`,
      );
      for (const path of paths) pictures[path] = { status: 503 };
      documents["/one.json"] = [
        {
          id: "e1",
          title: "One",
          content_html: paths.map((path) => img(at(path))).join(""),
        },
      ];
      const asks: number[] = [];
      for (let run = 0; run < 4; run += 1) {
        asked = [];
        expect((await once()).code).toBe(0);
        asks.push(asked.length);
        for (const [n, path] of paths.slice(0, 10).entries())
          pictures[path] = { body: png(n) };
      }
      expect(asks).toEqual([20, 20, 10, 0]);
      expect(saved()).toHaveLength(10);
    },
  );

  it("saves the pictures of an entry as files attached to it, and accounts for them on the entry", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/cover.png"] = { body: png(2) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        image: at("/cover.png"),
        content_html: `<p>Text</p>${img(at("/a.png"))}`,
      },
    ];
    expect((await once()).code).toBe(0);

    expect(marfa.types.get("rss.picture")?.["parent"]).toBe("core.file.image");
    const files = filesOf("e1");
    expect(files.map((file) => file.properties["source_url"]).sort()).toEqual(
      [at("/a.png"), at("/cover.png")].sort(),
    );
    for (const file of files) {
      const address = file.properties["source_url"] as string;
      expect(file.tier).toBe("feed");
      expect(file.state).toBe("active");
      expect(file.properties["title"]).toBe(titleOf(address, "image/png"));
      expect(file.properties["title"]).toMatch(/^p-[0-9a-f]{12}\.png$/);
      expect(file.properties["mime_type"]).toBe("image/png");
      expect(typeof file.properties["blob_ref"]).toBe("string");
    }
    expect(marfa.uploads).toBe(2);

    const held = manifest("e1");
    expect(held.saved.sort()).toEqual([at("/a.png"), at("/cover.png")].sort());
    expect(held.pending).toEqual([]);
    expect(held.not_kept).toEqual({});
    expect(held.text).toMatch(/^[0-9a-f]{64}$/);
    expect(entry("e1").properties["body"]).toContain(at("/a.png"));
  });

  it("changes nothing in a second run, and keeps the manifest through a rewrite of the entry", async () => {
    pictures["/a.png"] = { body: png(1) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    const first = manifest("e1");
    const version = entry("e1").version;
    const file = filesOf("e1")[0];
    const fileVersion = file?.version;
    asked = [];
    const uploads = marfa.uploads;

    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
    expect(marfa.uploads).toBe(uploads);
    expect(filesOf("e1")).toHaveLength(1);
    expect(filesOf("e1")[0]?.version).toBe(fileVersion);
    expect(entry("e1").version).toBe(version);

    documents["/one.json"] = [
      { id: "e1", title: "One, renamed", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    expect(entry("e1").properties["title"]).toBe("One, renamed");
    expect(manifest("e1")).toEqual(first);
    expect(asked).toEqual([]);
    expect(filesOf("e1")).toHaveLength(1);
  });

  describe("an entry whose row holds a manifest and a thumbnail", () => {
    const named = () => ({ rss_feeds: `news=${base}/one.json` });
    let held: Record<string, unknown>;

    beforeEach(async () => {
      pictures["/a.png"] = { body: Buffer.from(drawn(scene(32, 32))) };
      documents["/one.json"] = [
        { id: "e1", title: "One", image: at("/a.png") },
      ];
      expect((await once()).code).toBe(0);
      const { rss_pictures, thumbnail } = entry("e1").properties;
      expect(rss_pictures).toMatchObject({ saved: [at("/a.png")] });
      expect(thumbnail).toMatch(/^data:image/);
      held = { rss_pictures, thumbnail };
      documents["/one.json"] = [
        { id: "e1", title: "One, renamed", image: at("/a.png") },
      ];
    });

    for (const [when, more] of [
      ["its feed changes it", () => ({})],
      ["its feed is given a name, and so its row another key", named],
    ] as const)
      it(`is written once, with both, when ${when}`, async () => {
        const { id, version } = entry("e1");
        expect((await once(undefined, more())).code).toBe(0);
        expect(entry("e1")).toMatchObject({
          id,
          version: version + 1,
          properties: { title: "One, renamed", ...held },
        });
      });

    it("is not written when the read of what its row holds fails, and has both once it is", async () => {
      const before = structuredClone(entry("e1"));
      // The write that follows looks the row up alike, so only the first is refused.
      let read = false;
      marfa.refuseWhere(
        "POST /items/lookup",
        ({ body }) => {
          if (read) return false;
          read = Object.hasOwn(body as object, "source_ids");
          return read;
        },
        500,
        "unreadable",
      );
      const refused = await once();
      expect(refused.output).toContain("unreadable");
      expect(entry("e1")).toEqual(before);

      expect((await once()).code).toBe(0);
      expect(entry("e1").properties).toMatchObject({
        title: "One, renamed",
        ...held,
      });
    });
  });

  it("records a refused picture as not kept, and does not ask for it again until the text changes", async () => {
    pictures["/missing.png"] = { status: 404 };
    pictures["/page.png"] = {
      body: Buffer.from("<html></html>"),
      type: "text/html",
    };
    pictures["/ok.png"] = { body: png(3) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: [at("/missing.png"), at("/page.png"), at("/ok.png")]
          .map(img)
          .join(""),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(manifest("e1").saved).toEqual([at("/ok.png")]);
    expect(manifest("e1").not_kept).toEqual({
      [at("/missing.png")]: "bad_status",
      [at("/page.png")]: "not_a_picture",
    });
    expect(filesOf("e1")).toHaveLength(1);

    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);

    pictures["/missing.png"] = { body: png(4) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html:
          [at("/missing.png"), at("/page.png"), at("/ok.png")]
            .map(img)
            .join("") + "<p>Edited</p>",
      },
    ];
    expect((await once()).code).toBe(0);
    expect(asked.sort()).toEqual(["/missing.png", "/page.png"]);
    expect(manifest("e1").saved.sort()).toEqual(
      [at("/missing.png"), at("/ok.png")].sort(),
    );
    expect(manifest("e1").not_kept).toEqual({
      [at("/page.png")]: "not_a_picture",
    });
  });

  it("never fetches an address that is not https, and records it", async () => {
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(`${base}/plain.png`),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(manifest("e1").not_kept).toEqual({
      [`${base}/plain.png`]: "not_https",
    });
    expect(filesOf("e1")).toEqual([]);
  });

  it("asks again, a run at a time, for a picture whose fetch failed in a way that may pass, then stops", async () => {
    pictures["/flaky.png"] = { drop: true };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/flaky.png")) },
    ];
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([at("/flaky.png")]);
    expect(manifest("e1").not_kept).toEqual({});

    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([at("/flaky.png")]);

    pictures["/flaky.png"] = { drop: true };
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([]);
    expect(manifest("e1").not_kept).toEqual({
      [at("/flaky.png")]: "fetch_failed",
    });
    // Neither the picture nor its entry's thumbnail is asked for again at
    // once: a failed thumbnail waits a while, so that entries that keep
    // failing do not hold back the rest.
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);

    documents["/one.json"] = [
      { id: "e2", title: "Two", content_html: img(at("/later.png")) },
    ];
    pictures["/later.png"] = { drop: true };
    expect((await once()).code).toBe(0);
    pictures["/later.png"] = { body: png(5) };
    expect((await once()).code).toBe(0);
    expect(manifest("e2").saved).toEqual([at("/later.png")]);
    expect(manifest("e2").pending).toEqual([]);
  });

  it("reads at most the first pictures of an entry, and says how many it did not", async () => {
    const addresses = Array.from({ length: maxPicturesPerEntry + 3 }, (_, n) =>
      at(`/n${String(n)}.png`),
    );
    addresses.forEach((address, n) => {
      pictures[new URL(address).pathname] = { body: png(n + 1) };
    });
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: addresses.map(img).join("") },
    ];
    expect((await once()).code).toBe(0);
    expect(filesOf("e1")).toHaveLength(maxPicturesPerEntry);
    expect(manifest("e1").saved).toEqual(
      addresses.slice(0, maxPicturesPerEntry),
    );
    expect(manifest("e1").over).toBe(3);
  });

  it("saves at most 100 pictures in a run, and the rest in the next", async () => {
    const entries = 6;
    documents["/one.json"] = Array.from({ length: entries }, (_, e) => ({
      id: `e${String(e)}`,
      title: `E${String(e)}`,
      content_html: Array.from({ length: maxPicturesPerEntry }, (_, n) => {
        const path = `/e${String(e)}-${String(n)}.png`;
        pictures[path] = { body: png((e * 20 + n) % 250) };
        return img(at(path));
      }).join(""),
    }));
    const result = await once();
    expect(result.code).toBe(0);
    // Each entry's first picture is asked for once more, for its thumbnail.
    expect(asked).toHaveLength(maxPicturesPerRun + entries);
    const saved = marfa.rows.filter((row) => row.type === "rss.picture");
    expect(saved).toHaveLength(maxPicturesPerRun);
    const pending = Array.from(
      { length: entries },
      (_, e) => manifest(`e${String(e)}`).pending.length,
    ).reduce((sum, n) => sum + n, 0);
    expect(pending).toBe(entries * maxPicturesPerEntry - maxPicturesPerRun);
    expect(marfa.runs.at(-1)?.summary ?? "").toContain("reached its limit");

    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toHaveLength(
      entries * maxPicturesPerEntry - maxPicturesPerRun,
    );
    expect(marfa.rows.filter((row) => row.type === "rss.picture")).toHaveLength(
      entries * maxPicturesPerEntry,
    );
    for (let e = 0; e < entries; e += 1) {
      expect(manifest(`e${String(e)}`).pending).toEqual([]);
    }
  });

  it("leaves a picture that would take a run past its byte limit for the next run", async () => {
    const size = 24 * 1024 * 1024;
    const count = Math.floor(maxBytesPerRun / size) + 1;
    const paths = Array.from(
      { length: count },
      (_, n) => `/big${String(n)}.png`,
    );
    paths.forEach((path, n) => {
      pictures[path] = { body: png(n + 1, size) };
    });
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: paths.map((path) => img(at(path))).join(""),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(filesOf("e1")).toHaveLength(count - 1);
    expect(manifest("e1").pending).toEqual([at(paths[count - 1] ?? "")]);

    expect((await once()).code).toBe(0);
    expect(filesOf("e1")).toHaveLength(count);
    expect(manifest("e1").pending).toEqual([]);
  }, 120_000);

  it("keeps two pictures of the same name from two places apart", async () => {
    pictures["/site-a/cat.png"] = { body: png(7) };
    pictures["/site-b/cat.png"] = { body: png(8) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/site-a/cat.png")) + img(at("/site-b/cat.png")),
      },
      { id: "e2", title: "Two", content_html: img(at("/site-a/cat.png")) },
    ];
    expect((await once()).code).toBe(0);
    expect(filesOf("e1")).toHaveLength(2);
    expect(filesOf("e2")).toHaveLength(1);
    const titles = marfa.rows
      .filter((row) => row.type === "rss.picture")
      .map((row) => row.properties["title"]);
    expect(new Set(titles).size).toBe(2);
    const bytes = filesOf("e1").map(
      (row) => marfa.blobs.get(row.properties["blob_ref"] as string)?.bytes,
    );
    expect(bytes.map((one) => one && sha(one)).sort()).toEqual(
      [sha(png(7)), sha(png(8))].sort(),
    );
  });

  it("does not save a picture that was trashed or purged again, even when the entry's text changes", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    pictures["/c.png"] = { body: png(3) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/a.png")) + img(at("/b.png")),
      },
    ];
    expect((await once()).code).toBe(0);
    const [first, second] = filesOf("e1");
    marfa.trash(first?.id ?? "");
    marfa.trash(second?.id ?? "");
    marfa.purgeById(second?.id ?? "");
    asked = [];
    const uploads = marfa.uploads;

    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
    expect(marfa.uploads).toBe(uploads);
    expect(Object.values(manifest("e1").not_kept)).toEqual([
      "removed",
      "removed",
    ]);
    expect(manifest("e1").saved).toEqual([]);
    expect(filesOf("e1").filter((row) => row.state === "active")).toEqual([]);

    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/a.png")) + img(at("/b.png")) + img(at("/c.png")),
      },
    ];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/c.png"]);
    expect(manifest("e1").saved).toEqual([at("/c.png")]);
    expect(manifest("e1").not_kept).toEqual({
      [at("/a.png")]: "removed",
      [at("/b.png")]: "removed",
    });
  });

  it("archives the pictures of an entry that is archived, leaves those of a trashed entry in the bin with it, and brings them back with the entry", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
      { id: "e2", title: "Two", content_html: img(at("/b.png")) },
    ];
    expect((await once()).code).toBe(0);
    marfa.transition(entry("e1").id, "archived");
    marfa.trash(entry("e2").id);

    const archiving = await once();
    expect(archiving.code).toBe(0);
    expect(archiving.output).toContain("1 archived with their entries");
    expect(filesOf("e1").map((row) => row.state)).toEqual(["archived"]);
    expect(filesOf("e2").map((row) => row.state)).toEqual(["trashed"]);

    marfa.transition(entry("e1").id, "active");
    asked = [];
    const uploads = marfa.uploads;
    const restoring = await once();
    expect(restoring.code).toBe(0);
    expect(restoring.output).toContain("1 brought back with theirs");
    expect(filesOf("e1").map((row) => row.state)).toEqual(["active"]);
    expect(filesOf("e1")).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(marfa.uploads).toBe(uploads);
    expect(marfa.rows.filter((row) => row.type === "rss.picture")).toHaveLength(
      2,
    );

    const version = filesOf("e1")[0]?.version;
    expect((await once()).code).toBe(0);
    expect(filesOf("e1")[0]?.version).toBe(version);
  });

  it("reads the feeds and succeeds while Marfa refuses every picture it brings back alike", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    const one = {
      id: "e1",
      title: "One",
      content_html: img(at("/a.png")) + img(at("/b.png")),
    };
    documents["/one.json"] = [one];
    expect((await once()).code).toBe(0);
    marfa.transition(entry("e1").id, "archived");
    expect((await once()).code).toBe(0);
    const held = filesOf("e1");
    expect(held.map((row) => row.state)).toEqual(["archived", "archived"]);

    marfa.transition(entry("e1").id, "active");
    for (const { id } of held)
      marfa.refuseWhere(
        `POST /items/${id}/transition`,
        () => true,
        400,
        "validation_error",
      );
    for (const id of ["n1", "n2", "n3"]) {
      documents["/one.json"] = [one, { id, title: id, content_html: "New" }];
      const run = await once();
      expect(run.code).toBe(0);
      expect(run.output).toContain(
        "the pictures could not be saved this run: it failed (validation_error)",
      );
      expect(entry(id)).toBeDefined();
    }
  });

  it("leaves a picture that a person archived, trashed or restored where they put it", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    pictures["/c.png"] = { body: png(3) };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/a.png")) + img(at("/b.png")) + img(at("/c.png")),
      },
    ];
    expect((await once()).code).toBe(0);
    const [first, second, third] = filesOf("e1");
    marfa.transition(first?.id ?? "", "archived");
    marfa.trash(second?.id ?? "");

    marfa.transition(entry("e1").id, "archived");
    expect((await once()).code).toBe(0);
    marfa.transition(entry("e1").id, "active");
    expect((await once()).code).toBe(0);

    const states = new Map(
      filesOf("e1").map((row) => [row.id, row.state] as const),
    );
    expect(states.get(first?.id ?? "")).toBe("archived");
    expect(states.get(second?.id ?? "")).toBe("trashed");
    expect(states.get(third?.id ?? "")).toBe("active");
  });

  it("counts the pictures it archived, not the ones the kit left because a person restored them", async () => {
    pictures["/a.png"] = { body: png(1) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    marfa.transition(entry("e1").id, "archived");
    expect((await once()).output).toContain("1 archived with their entries");

    marfa.transition(filesOf("e1")[0]?.id ?? "", "active");
    const again = await once();
    expect(again.code).toBe(0);
    expect(again.output).toContain("0 archived with their entries");
    expect(filesOf("e1").map((row) => row.state)).toEqual(["active"]);
  });

  it("repairs the connection of a picture saved by a run that was stopped before it ended", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { hang: true };
    documents["/one.json"] = [
      {
        id: "e1",
        title: "One",
        content_html: img(at("/a.png")) + img(at("/b.png")),
      },
    ];
    const child = spawn("node", [built, "--once"], {
      env: marfa.processEnv(environment(["/one.json"])),
      stdio: "ignore",
    });
    const exited = new Promise<void>((done) =>
      child.once("exit", () => {
        done();
      }),
    );
    // The first picture is saved before the second is asked for.
    for (let waited = 0; !asked.includes("/b.png"); waited += 1) {
      if (waited > 600) throw new Error("the second picture was not asked for");
      await new Promise((done) => setTimeout(done, 50));
    }
    child.kill("SIGTERM");
    await exited;

    const rows = () => marfa.rows.filter((row) => row.type === "rss.picture");
    expect(rows()).toHaveLength(1);
    expect(filesOf("e1")).toHaveLength(1);
    // As a run stopped after Marfa refused the create's connection leaves it.
    marfa.edges = [];

    pictures["/b.png"] = { body: png(2) };
    asked = [];
    expect((await once()).code).toBe(0);
    // The stopped run kept no mark of the entry's thumbnail, so it is asked for again before the picture.
    expect(asked).toEqual(["/a.png", "/b.png"]);
    expect(rows()).toHaveLength(2);
    expect(filesOf("e1")).toHaveLength(2);
    expect(manifest("e1").saved).toHaveLength(2);

    const versions = rows().map((row) => row.version);
    expect((await once()).code).toBe(0);
    expect(rows().map((row) => row.version)).toEqual(versions);
    expect(rows()).toHaveLength(2);
  }, 60_000);

  it("asks again for a picture whose host said it was busy, and saves it in a later run", async () => {
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/busy.png")) },
    ];
    pictures["/busy.png"] = { status: 503 };
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([at("/busy.png")]);
    expect(manifest("e1").not_kept).toEqual({});
    expect(filesOf("e1")).toEqual([]);

    pictures["/busy.png"] = { body: png(1) };
    expect((await once()).code).toBe(0);
    expect(manifest("e1").saved).toEqual([at("/busy.png")]);
    expect(manifest("e1").pending).toEqual([]);
    expect(filesOf("e1")).toHaveLength(1);
  });

  it("asks again, a run at a time, for a picture whose host said to slow down, then stops", async () => {
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/slow.png")) },
    ];
    pictures["/slow.png"] = { status: 429 };
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([at("/slow.png")]);
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([at("/slow.png")]);
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([]);
    expect(manifest("e1").not_kept).toEqual({
      [at("/slow.png")]: "bad_status",
    });

    // The entry's thumbnail waits for the host to relent: nothing is asked
    // for in the next run.
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
  });

  it("never asks again for a picture the host said was missing", async () => {
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/gone.png")) },
    ];
    pictures["/gone.png"] = { status: 404 };
    expect((await once()).code).toBe(0);
    expect(manifest("e1").pending).toEqual([]);
    expect(manifest("e1").not_kept).toEqual({
      [at("/gone.png")]: "bad_status",
    });

    // It is there now, and the connector does not look until the text changes.
    pictures["/gone.png"] = { body: png(1) };
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual([]);
    expect(filesOf("e1")).toEqual([]);
  });

  it("reads the pictures it holds in pages, not once for each entry, however often it runs", async () => {
    // Eleven entries of twenty pictures each: 220 pictures, which one read
    // of 500 holds. A run over each entry's attachments would ask eleven
    // times.
    pictures = {};
    documents["/one.json"] = Array.from({ length: 11 }, (_, e) => ({
      id: `e${String(e)}`,
      title: `Entry ${String(e)}`,
      content_html: Array.from({ length: maxPicturesPerEntry }, (_, p) => {
        const path = `/${String(e)}-${String(p)}.png`;
        pictures[path] = { body: png(1) };
        return img(at(path));
      }).join(""),
    }));
    for (let runs = 0; runs < 3; runs += 1) {
      expect((await once()).code).toBe(0);
    }
    // The witness for the absence below: saving does write this way.
    expect(marfa.requestsTo("POST", "/items/bulk")).not.toEqual([]);
    expect(marfa.rows.filter((row) => row.type === "rss.picture")).toHaveLength(
      220,
    );
    expect(manifest("e0").pending).toEqual([]);

    marfa.requests = [];
    asked = [];
    const idle = await once();
    expect(idle.code).toBe(0);
    expect(asked).toEqual([]);
    const listings = marfa.requestsTo("GET", "/items");
    const pictureReads = listings.filter(
      (one) => one.query.get("type") === "rss.picture",
    );
    expect(pictureReads).toHaveLength(1);
    for (const one of pictureReads) {
      expect(one.query.get("include")).toBe("edges");
      expect(one.query.get("limit")).toBe("500");
    }
    // No read asks which pictures are attached to one entry.
    expect(listings.filter((one) => one.query.get("filter") !== null)).toEqual(
      [],
    );
    // Nor does any write: an idle run changes nothing.
    expect(marfa.requestsTo("POST", "/items/bulk")).toEqual([]);
    expect(marfa.requestsTo("POST", "/edges/bulk")).toEqual([]);
    expect(idle.output).toContain("0 saved");
  }, 180_000);

  it("keeps what it saved and tries again next run when the read of its pictures fails", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    const held = marfa.rows.filter((row) => row.type === "rss.picture");
    expect(held).toHaveLength(1);
    const versions = held.map((row) => row.version);

    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
      { id: "e2", title: "Two", content_html: img(at("/b.png")) },
    ];
    // Marfa fails when the connector reads its pictures.
    marfa.refuseWhere(
      "GET /items",
      (request) => request.query.get("type") === "rss.picture",
      503,
      "unavailable",
    );
    asked = [];
    const refused = await once();
    // The feeds are not failed, the new entry is written, and no picture is fetched or changed; the new entry's thumbnail is the one ask.
    expect(refused.code).toBe(0);
    expect(refused.output).toContain(
      "the pictures could not be saved this run",
    );
    expect(refused.output).toContain("unavailable");
    expect(entry("e2")).toBeDefined();
    expect(asked).toEqual(["/b.png"]);
    expect(filesOf("e1")).toHaveLength(1);
    expect(
      marfa.rows
        .filter((row) => row.type === "rss.picture")
        .map((row) => row.version),
    ).toEqual(versions);

    marfa.stopRefusing();
    asked = [];
    expect((await once()).code).toBe(0);
    expect(asked).toEqual(["/b.png"]);
    expect(filesOf("e1")).toHaveLength(1);
    expect(filesOf("e2")).toHaveLength(1);
    expect(manifest("e2").saved).toEqual([at("/b.png")]);
  });

  it("names no tier for a picture, which takes the tier the owner's mapping chose for pictures, whatever its entry's", async () => {
    pictures["/a.png"] = { body: png(1) };
    marfa.mapping.kinds["picture"] = {
      enabled: true,
      target_type: "rss.picture",
      tier: "library",
    };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    expect((await once()).code).toBe(0);
    expect(entry("e1").tier).toBe("feed");
    expect(filesOf("e1").map((row) => row.tier)).toEqual(["library"]);
    const creates = marfa
      .requestsTo("POST", "/items/bulk")
      .flatMap(
        (request) =>
          (request.body as { items: Record<string, unknown>[] }).items,
      );
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.some((item) => "tier" in item)).toBe(false);
  });

  it("fetches a picture from a private host only when the host is its own feed's", async () => {
    pictures["/a.png"] = { body: png(1) };
    pictures["/b.png"] = { body: png(2) };
    documents["/one.json"] = [
      { id: "e1", title: "One", content_html: img(at("/a.png")) },
    ];
    documents["/two.json"] = [
      { id: "e2", title: "Two", content_html: img(at("/b.png")) },
    ];
    const other = `http://127.0.0.1:${String(port)}/two.json`;
    // Both hosts are listed, so the second feed is read; its picture is on
    // localhost, which is listed but is not that feed's host.
    expect(
      (
        await once(["/one.json", other], {
          rss_private_hosts: "localhost 127.0.0.1",
        })
      ).code,
    ).toBe(0);

    expect(filesOf("e1")).toHaveLength(1);
    expect(manifest("e1").saved).toEqual([at("/a.png")]);
    expect(filesOf("e2")).toEqual([]);
    expect(manifest("e2").not_kept).toEqual({
      [at("/b.png")]: "private_address",
    });
    // The first feed's thumbnail and picture; the second feed's host is not one it may fetch from, so nothing of it is asked for.
    expect(asked).toEqual(["/a.png", "/a.png"]);
  });
});

describe("the addresses an entry points to", () => {
  it("takes the image first and then the Markdown images of the body, each once, https and http alone", () => {
    const body = [
      "![one](https://example.org/1.png)",
      "![again](https://example.org/1.png)",
      '![titled](https://example.org/2.png "A title")',
      "![relative](/3.png)",
      "![data](data:image/png;base64,AAAA)",
      "![plain](http://example.org/4.png)",
      "[not a picture](https://example.org/5.png)",
    ].join("\n");
    expect(addressesOf(body, "https://example.org/cover.png")).toEqual({
      addresses: [
        "https://example.org/cover.png",
        "https://example.org/1.png",
        "https://example.org/2.png",
        "http://example.org/4.png",
      ],
      over: 0,
    });
    expect(addressesOf(undefined, undefined)).toEqual({
      addresses: [],
      over: 0,
    });
  });

  it("leaves out an address that is too long to be one", () => {
    const long = `https://example.org/${"a".repeat(2100)}.png`;
    expect(addressesOf(`![x](${long})`, undefined).addresses).toEqual([]);
  });
});

describe("the hosts a picture may be fetched from", () => {
  const listed = privateHosts("feeds.internal.example");

  it("allows a listed host for a picture on the host of the entry's own feed", () => {
    expect(
      privateHostsFor(
        listed,
        "https://feeds.internal.example:8443",
        "https://feeds.internal.example/a.png",
      ),
    ).toBe(listed);
  });

  it("allows nothing for a picture on another host, a feed that names none, or an address that is not one", () => {
    const own = "https://feeds.internal.example";
    const none = undefined;
    expect(
      privateHostsFor(
        listed,
        "https://other.example",
        "https://feeds.internal.example/a.png",
      ),
    ).toEqual(none);
    expect(privateHostsFor(listed, own, "https://other.example/a.png")).toEqual(
      none,
    );
    expect(
      privateHostsFor(
        listed,
        undefined,
        "https://feeds.internal.example/a.png",
      ),
    ).toEqual(none);
    expect(privateHostsFor(listed, own, "not an address")).toEqual(none);
    expect(
      privateHostsFor(
        privateHosts(undefined),
        own,
        "https://feeds.internal.example/a.png",
      ),
    ).toEqual(none);
  });
});

describe("a picture listed at an http address", () => {
  // The entry keeps what derive writes, as its row does, so a second run reads the manifest the first left.
  function session(body: string, manifest?: unknown) {
    const entry = {
      id: "entry-1",
      type: "rss.entry",
      source: "rss",
      source_id: "feed:e1",
      state: "active",
      tier: "feed",
      properties: {
        body,
        feed_origin: "http://localhost",
        ...(manifest !== undefined && { rss_pictures: manifest }),
      } as Record<string, unknown>,
    } as unknown as Row;
    const saved: Row[] = [];
    const requested: string[] = [];
    const context = {
      heldPages: (type: string) => [type === "rss.entry" ? [entry] : saved],
      archive: () => Promise.resolve(),
      derive: (_: string, _keys: readonly string[], values: unknown) => {
        Object.assign(entry.properties, values);
        return Promise.resolve();
      },
      upsert: (
        _: string,
        rows: readonly {
          source_id: string;
          properties: Record<string, unknown>;
        }[],
      ) => {
        for (const row of rows) {
          saved.push({
            id: `picture-${String(saved.length)}`,
            type: "rss.picture",
            source_id: row.source_id,
            state: "active",
            tier: "feed",
            properties: { ...row.properties, blob_ref: "blob" },
          } as unknown as Row);
        }
        return Promise.resolve();
      },
      inspect: (_: string, by: { source_ids: readonly string[] }) =>
        Promise.resolve({
          items: saved.filter((row) =>
            by.source_ids.includes(row.source_id ?? ""),
          ),
          tombstones: [],
        }),
      signal: new AbortController().signal,
      log: { condition: () => undefined },
    };
    // The kit's own fetch, its one port standing for 443.
    const fetch = pictureFetcher(
      guardedFetcher({
        http: httpRequest,
        https: ((url: URL, options: object) => {
          requested.push(url.href);
          return httpsRequest(url, {
            ...options,
            ca: tls.cert,
            ...(url.port === "" && { port: picturePort }),
          });
        }) as typeof httpsRequest,
      }),
    );
    return {
      saved,
      requested,
      properties: entry.properties,
      manifest: () => entry.properties["rss_pictures"],
      run: async () =>
        savePictures(context as never, {
          entries: await readEntries(context as never, true),
          // From the kit's source, as the fetch above is: its fetch reads
          // only private hosts its own module made.
          privateHosts: privateHostSet(
            "localhost",
            "rss_private_hosts",
          ) as never,
          fetch: fetch as never,
        }),
    };
  }

  it("is saved over https, under the address the feed gave, and an http address with a port is not asked for", async () => {
    pictures["/a.png"] = { body: png(1) };
    asked = [];
    const one = session(
      "![](http://localhost/a.png)\n![](http://localhost:8080/b.png)",
    );
    const done = await one.run();
    expect(one.requested).toEqual(["https://localhost/a.png"]);
    expect(asked).toEqual(["/a.png"]);
    expect(done).toMatchObject({ saved: 1, notKept: 1 });
    expect(one.saved.map((row) => row.properties["source_url"])).toEqual([
      "http://localhost/a.png",
    ]);
    expect(one.manifest()).toMatchObject({
      saved: ["http://localhost/a.png"],
      not_kept: { "http://localhost:8080/b.png": "not_https" },
    });
  });

  const text = "![](http://localhost/a.png)\n![](http://localhost:8080/b.png)";
  const old = () => ({
    text: textHash(text, undefined),
    saved: [],
    pending: [],
    not_kept: {
      "http://localhost/a.png": "not_https",
      "http://localhost:8080/b.png": "not_https",
    },
  });

  it("is tried once for an entry the old rule refused it for, and then left alone", async () => {
    pictures["/a.png"] = { body: png(1) };
    asked = [];
    const one = session(text, old());
    expect(await one.run()).toMatchObject({ saved: 1, notKept: 1 });
    expect(one.requested).toEqual(["https://localhost/a.png"]);
    expect(one.manifest()).toMatchObject({
      saved: ["http://localhost/a.png"],
      not_kept: { "http://localhost:8080/b.png": "not_https" },
    });
    expect(await one.run()).toMatchObject({ fetched: 0 });
    expect(one.requested).toHaveLength(1);
  });

  it("is not tried again once a request found it redirects to http", async () => {
    pictures["/a.png"] = { redirect: "http://localhost/elsewhere.png" };
    asked = [];
    const one = session(text, old());
    expect(await one.run()).toMatchObject({ fetched: 1, saved: 0 });
    expect(asked).toEqual(["/a.png"]);
    expect(await one.run()).toMatchObject({ fetched: 0 });
    expect(await one.run()).toMatchObject({ fetched: 0 });
    expect(asked).toEqual(["/a.png"]);
  });

  it("asks again for a picture refused only because the feed's address was not known", async () => {
    pictures["/a.png"] = { body: png(1) };
    asked = [];
    const one = session("![a](https://localhost/a.png)");
    delete one.properties["feed_origin"];
    expect(await one.run()).toMatchObject({ saved: 0, notKept: 1 });
    expect(await one.run()).toMatchObject({ fetched: 0 });
    one.properties["feed_origin"] = "http://localhost";
    expect(await one.run()).toMatchObject({ saved: 1, notKept: 0 });
  });
});

describe("a refusal that may pass", () => {
  it.each([
    ["timed_out", undefined],
    ["fetch_failed", undefined],
    ["https_unavailable", undefined],
    ["upload_failed", undefined],
    ["bad_status", 408],
    ["bad_status", 425],
    ["bad_status", 429],
    ["bad_status", 500],
    ["bad_status", 502],
    ["bad_status", 503],
    ["bad_status", 504],
    ["bad_status", 599],
  ])("%s %s may pass", (reason, status) => {
    expect(mayPass(reason, status)).toBe(true);
  });

  it.each([
    ["bad_status", 400],
    ["bad_status", 401],
    ["bad_status", 403],
    ["bad_status", 404],
    ["bad_status", 410],
    ["bad_status", 451],
    ["bad_status", 302],
    ["bad_status", 201],
    ["bad_status", undefined],
    ["private_address", undefined],
    ["tracker", undefined],
    ["too_large", undefined],
    ["not_a_picture", undefined],
    ["svg", undefined],
    ["one_pixel", undefined],
  ])("%s %s does not", (reason, status) => {
    expect(mayPass(reason, status)).toBe(false);
  });
});

describe("the time a pass over pictures may take", () => {
  const entry = (n: number, pictures: number): Row =>
    ({
      id: `entry-${String(n)}`,
      type: "rss.entry",
      source: "rss",
      source_id: `feed:e${String(n)}`,
      state: "active",
      tier: "feed",
      properties: {
        body: Array.from(
          { length: pictures },
          (_, p) => `![](https://pics.example/${String(n)}-${String(p)}.png)`,
        ).join("\n"),
        feed_origin: "https://pics.example",
      },
    }) as unknown as Row;

  async function pass(minutes: number) {
    const entries = [entry(1, 3), entry(2, 2)];
    const saved: Row[] = [];
    const conditions: string[] = [];
    const manifests: unknown[] = [];
    let clock = 0;
    let n = 0;
    const context = {
      heldPages: (type: string) => [type === "rss.entry" ? entries : saved],
      archive: () => Promise.resolve(),
      derive: (_: string, keys: readonly string[], values: unknown) => {
        manifests.push([keys, values]);
        return Promise.resolve();
      },
      upsert: (
        _: string,
        rows: readonly {
          source_id: string;
          properties: Record<string, unknown>;
        }[],
      ) => {
        for (const row of rows) {
          saved.push({
            id: `picture-${String((n += 1))}`,
            type: "rss.picture",
            source_id: row.source_id,
            state: "active",
            tier: "feed",
            properties: { ...row.properties, blob_ref: "blob" },
          } as unknown as Row);
        }
        return Promise.resolve();
      },
      inspect: (_: string, by: { source_ids: readonly string[] }) =>
        Promise.resolve({
          items: saved.filter((row) =>
            by.source_ids.includes(row.source_id ?? ""),
          ),
          tombstones: [],
        }),
      signal: new AbortController().signal,
      log: {
        condition: (_: string, text: string) => void conditions.push(text),
      },
    };
    const done = await savePictures(context as never, {
      entries: await readEntries(context as never, true),
      privateHosts: privateHosts(undefined),
      now: () => clock,
      fetch: () => {
        clock += minutes * 60_000;
        return Promise.resolve({
          ok: true,
          bytes: Uint8Array.of(1, 2, 3, n),
          mime_type: "image/png",
          width: 8,
          height: 8,
          url: "https://pics.example/x.png",
        } satisfies Picture);
      },
    });
    return { done, conditions, manifests, saved };
  }

  it("is ten minutes", () => {
    expect(maxPassMs).toBe(10 * 60 * 1000);
  });

  it("starts no fetch after that, leaves the rest pending for the next run, and says so", async () => {
    // Each fetch takes four minutes: three start before the tenth minute.
    const slow = await pass(4);
    expect(slow.done.fetched).toBe(3);
    expect(slow.done.saved).toBe(3);
    expect(slow.done.left).toBe(2);
    expect(slow.conditions).toHaveLength(1);
    expect(slow.conditions[0]).toContain("10 minutes");
    const pending = slow.manifests.flatMap((one) => {
      const [, values] = one as [
        unknown,
        { rss_pictures: { pending: string[] } },
      ];
      return values.rss_pictures.pending;
    });
    expect(pending).toHaveLength(2);
  });

  it("raises nothing when every picture was fetched in time", async () => {
    const quick = await pass(0);
    expect(quick.done.saved).toBe(5);
    expect(quick.done.left).toBe(0);
    expect(quick.conditions).toEqual([]);
  });
});
