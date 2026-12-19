import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BodyTooLarge } from "@withmarfa/connector/fetch";
import {
  privateHostSet,
  RefusedAddress,
} from "@withmarfa/connector/network";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalFeedUrl,
  decodeFeed,
  feedKey,
  getFeed,
  maxFeedBytes,
} from "../src/index.js";
import { gzipBomb } from "./bomb.js";

describe("a feed's identity", () => {
  it("keeps a path's case and drops the scheme, www and a trailing slash", () => {
    expect(canonicalFeedUrl("https://WWW.Example.COM/Feed/")).toBe(
      "example.com/Feed",
    );
    expect(canonicalFeedUrl("http://example.com/Feed")).toBe(
      "example.com/Feed",
    );
    expect(canonicalFeedUrl("https://example.com/feed")).not.toBe(
      canonicalFeedUrl("https://example.com/Feed"),
    );
  });

  it("keys a feed apart from its address's credentials and fragment, and keeps a port", () => {
    expect(
      canonicalFeedUrl("https://reader:pass@www.example.org:443/rss.xml#top"),
    ).toBe("example.org/rss.xml");
    expect(feedKey("https://reader:pass@example.org/rss.xml")).toBe(
      feedKey("https://reader:rotated@example.org/rss.xml"),
    );
    expect(canonicalFeedUrl("https://example.org:8443/rss.xml")).toBe(
      "example.org:8443/rss.xml",
    );
    expect(canonicalFeedUrl("https://example.org/rss.xml?page=2")).toBe(
      "example.org/rss.xml?page=2",
    );
  });
});

describe("decoding a feed", () => {
  it("reads the charset a feed's bytes are in", () => {
    const latin = Buffer.from(
      '<?xml version="1.0" encoding="ISO-8859-1"?><t>Résumé</t>',
      "latin1",
    );
    expect(decodeFeed(latin, "application/xml")).toContain("Résumé");
    expect(decodeFeed(latin, "text/xml; charset=ISO-8859-1")).toContain(
      "Résumé",
    );
    expect(decodeFeed(latin, "text/xml; charset=no-such-charset")).toContain(
      "Résumé",
    );
    const utf8 = Buffer.from("<?xml version='1.0'?><t>Résumé</t>", "utf8");
    expect(decodeFeed(utf8, null)).toContain("Résumé");
    const utf16 = Buffer.from("﻿<?xml version='1.0'?><t>Résumé</t>", "utf16le");
    expect(decodeFeed(utf16, "application/xml; charset=utf-8")).toContain(
      "Résumé",
    );
    const latinDeclaredUtf8 = Buffer.from(
      '<?xml version="1.0" encoding="utf-8"?><t>Résumé</t>',
      "latin1",
    );
    expect(
      decodeFeed(latinDeclaredUtf8, "text/xml; charset=ISO-8859-1"),
    ).toContain("Résumé");
    const markedUtf8 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("<?xml version='1.0'?><t>Résumé</t>", "utf8"),
    ]);
    expect(decodeFeed(markedUtf8, "text/xml; charset=ISO-8859-1")).toContain(
      "Résumé",
    );
    const unmarked16 = Buffer.from(
      "<?xml version='1.0'?><t>Résumé</t>",
      "utf16le",
    );
    expect(decodeFeed(unmarked16, null)).toContain("Résumé");
  });
});

describe("fetching a feed", () => {
  let server: Server;
  let base: string;
  let requests: number;
  let answer: (res: import("node:http").ServerResponse) => void;
  // The test server is on this machine, so the owner's setting names it.
  const listed = privateHostSet("127.0.0.1", "test_private_hosts");

  beforeEach(async () => {
    requests = 0;
    server = createServer((_, res) => {
      requests += 1;
      answer(res);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it("reads a private address only when the private hosts name its host, however it was given", async () => {
    answer = (res) => {
      res.writeHead(200, { "Content-Type": "application/xml" }).end("<rss/>");
    };
    const refused = getFeed(
      `${base}/feed.xml`,
      {},
      privateHostSet("nas.example", "test_private_hosts"),
      AbortSignal.timeout(30_000),
    );
    await expect(refused).rejects.toBeInstanceOf(RefusedAddress);
    await expect(
      getFeed(`${base}/feed.xml`, {}, undefined, AbortSignal.timeout(30_000)),
    ).rejects.toBeInstanceOf(RefusedAddress);
    expect(requests).toBe(0);
    // Witness: with its host named, the same address is read.
    const read = await getFeed(
      `${base}/feed.xml`,
      {},
      listed,
      AbortSignal.timeout(30_000),
    );
    expect(read.status).toBe(200);
    expect(requests).toBe(1);
  });

  it("stops a compressed bomb at the cap, holding memory to a fraction of what it unpacks to", async () => {
    const unpacked = 1024 * 1024 * 1024;
    const bomb = await gzipBomb(unpacked);
    expect(bomb.byteLength).toBeLessThan(maxFeedBytes);
    answer = (res) => {
      res
        .writeHead(200, {
          "Content-Type": "application/xml",
          "Content-Encoding": "gzip",
        })
        .end(bomb);
    };
    const before = process.resourceUsage().maxRSS;
    await expect(
      getFeed(`${base}/bomb.xml`, {}, listed, AbortSignal.timeout(30_000)),
    ).rejects.toBeInstanceOf(BodyTooLarge);
    const grewKiB = process.resourceUsage().maxRSS - before;
    expect(grewKiB * 1024).toBeLessThan(unpacked / 8);
  });

  it("stops a plain body past the cap, whether or not it declares its length", async () => {
    const big = Buffer.alloc(maxFeedBytes + 1, 0x20);
    for (const declared of [true, false]) {
      answer = (res) => {
        res.writeHead(200, {
          "Content-Type": "application/xml",
          ...(!declared && { "Transfer-Encoding": "chunked" }),
          ...(declared && { "Content-Length": String(big.byteLength) }),
        });
        res.end(big);
      };
      await expect(
        getFeed(`${base}/big.xml`, {}, listed, AbortSignal.timeout(30_000)),
      ).rejects.toBeInstanceOf(BodyTooLarge);
    }
  });
});
