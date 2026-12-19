import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { privateHostSet, RefusedAddress } from "@withmarfa/connector/network";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BodyTooLarge } from "@withmarfa/connector/fetch";
import { fetchFeed, streamFrom } from "../src/index.js";

async function drain(body: AsyncIterable<Buffer> | undefined): Promise<Buffer> {
  if (body === undefined) throw new Error("no body");
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe("streaming a download", () => {
  let server: Server;
  let base: string;
  let other: string;
  let seen: IncomingHttpHeaders[];
  let answer: (req: { url: string }, res: ServerResponse) => void;
  const limits = { maxBytes: 1024, firstByteMs: 5000 };
  // The test server is on this machine, so the owner's leave names it.
  const listed = privateHostSet("127.0.0.1", "test_private_hosts");
  const signal = (): AbortSignal => AbortSignal.timeout(30_000);

  beforeEach(async () => {
    seen = [];
    server = createServer((req, res) => {
      seen.push(req.headers);
      answer({ url: req.url ?? "" }, res);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = String((server.address() as AddressInfo).port);
    base = `http://127.0.0.1:${port}`;
    other = `http://localhost:${port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it("hands back the body as a stream with the final address, status and headers", async () => {
    answer = ({ url }, res) => {
      if (url === "/start") {
        res.writeHead(302, { Location: "/final.mp3" }).end();
      } else {
        res.writeHead(200, { "Content-Type": "audio/mpeg" }).end("sound");
      }
    };
    const got = await streamFrom(`${base}/start`, {}, listed, signal(), limits);
    expect(got.status).toBe(200);
    expect(got.url).toBe(`${base}/final.mp3`);
    expect(got.moved).toBe(false);
    expect(got.headers.get("content-type")).toBe("audio/mpeg");
    expect((await drain(got.body)).toString()).toBe("sound");
    expect(seen[0]?.["accept-encoding"]).toBe("identity");
  });

  it("returns no body for an answer that is not 200", async () => {
    answer = (_, res) => {
      res.writeHead(404).end("missing");
    };
    const got = await streamFrom(`${base}/x`, {}, listed, signal(), limits);
    expect(got.status).toBe(404);
    expect(got.body).toBeUndefined();
  });

  it("refuses an address on this machine at the first hop unless the owner listed its host, though it is written as an address and not a name", async () => {
    answer = (_, res) => {
      res.writeHead(200).end("secret");
    };
    await expect(
      streamFrom(`${base}/x`, {}, undefined, signal(), limits),
    ).rejects.toMatchObject({ name: "RefusedAddress", hop: 0 });
    // Witness: the same address with its host listed is fetched.
    const got = await streamFrom(`${base}/x`, {}, listed, signal(), limits);
    expect((await drain(got.body)).toString()).toBe("secret");
    expect(seen).toHaveLength(1);
  });

  it("refuses a redirect to a host the owner did not list, at that hop", async () => {
    answer = (_, res) => {
      res.writeHead(302, { Location: `${other}/secret` }).end();
    };
    await expect(
      streamFrom(`${base}/start`, {}, listed, signal(), limits),
    ).rejects.toMatchObject({ name: "RefusedAddress", hop: 1 });
    expect(seen).toHaveLength(1);
    await expect(
      streamFrom(`${base}/start`, {}, listed, signal(), limits),
    ).rejects.toBeInstanceOf(RefusedAddress);
  });

  it("notes a permanent redirect at the first hop only", async () => {
    answer = ({ url }, res) => {
      if (url === "/old") res.writeHead(301, { Location: "/new" }).end();
      else if (url === "/new") res.writeHead(302, { Location: "/last" }).end();
      else res.writeHead(200).end("ok");
    };
    const got = await streamFrom(`${base}/old`, {}, listed, signal(), limits);
    expect(got.moved).toBe(true);
    expect(got.url).toBe(`${base}/last`);
    answer = ({ url }, res) => {
      if (url === "/old") res.writeHead(302, { Location: "/new" }).end();
      else if (url === "/new") res.writeHead(301, { Location: "/last" }).end();
      else res.writeHead(200).end("ok");
    };
    const later = await streamFrom(`${base}/old`, {}, listed, signal(), limits);
    expect(later.moved).toBe(false);
  });

  it("gives a feed's first permanent redirect as its own address, not where the redirects end", async () => {
    answer = ({ url }, res) => {
      if (url === "/old") res.writeHead(301, { Location: "/new#top" }).end();
      else if (url === "/new") res.writeHead(302, { Location: "/last" }).end();
      else res.writeHead(200).end("<rss/>");
    };
    const got = await fetchFeed(
      { url: `${base}/old` },
      undefined,
      listed,
      signal(),
    );
    expect(got).toMatchObject({ url: `${base}/last`, movedTo: `${base}/new` });
    answer = ({ url }, res) => {
      if (url === "/old") res.writeHead(302, { Location: "/new" }).end();
      else if (url === "/new") res.writeHead(301, { Location: "/last" }).end();
      else res.writeHead(200).end("<rss/>");
    };
    const later = await fetchFeed(
      { url: `${base}/old` },
      undefined,
      listed,
      signal(),
    );
    expect(later).not.toHaveProperty("movedTo");
  });

  it("stops after five redirects", async () => {
    answer = (_, res) => {
      res.writeHead(302, { Location: "/again" }).end();
    };
    await expect(
      streamFrom(`${base}/again`, {}, listed, signal(), limits),
    ).rejects.toMatchObject({ reason: "too_many_redirects" });
  });

  it("follows as many redirects as the caller allows", async () => {
    answer = ({ url }, res) => {
      const hop = Number(url.slice(1) || "0");
      if (hop < 8)
        res.writeHead(302, { Location: `/${String(hop + 1)}` }).end();
      else res.writeHead(200).end("ok");
    };
    await expect(
      streamFrom(`${base}/0`, {}, listed, signal(), limits),
    ).rejects.toMatchObject({ reason: "too_many_redirects" });
    const got = await streamFrom(`${base}/0`, {}, listed, signal(), {
      ...limits,
      maxRedirects: 8,
    });
    expect((await drain(got.body)).toString()).toBe("ok");
    await expect(
      streamFrom(`${base}/0`, {}, listed, signal(), {
        ...limits,
        maxRedirects: 7,
      }),
    ).rejects.toMatchObject({ reason: "too_many_redirects" });
  });

  it("refuses a body whose declared length is past the cap, before reading it", async () => {
    answer = (_, res) => {
      res.writeHead(200, { "Content-Length": "4096" });
      res.write("x");
    };
    await expect(
      streamFrom(`${base}/big`, {}, listed, signal(), limits),
    ).rejects.toBeInstanceOf(BodyTooLarge);
  });

  it("fails the stream once the bytes sent pass the cap, declared or not", async () => {
    answer = (_, res) => {
      res.writeHead(200, { "Transfer-Encoding": "chunked" });
      res.end(Buffer.alloc(2048, 0x61));
    };
    const got = await streamFrom(`${base}/big`, {}, listed, signal(), limits);
    await expect(drain(got.body)).rejects.toBeInstanceOf(BodyTooLarge);
  });

  it("lets a body of exactly the cap through", async () => {
    answer = (_, res) => {
      res.writeHead(200, { "Content-Length": "1024" }).end(Buffer.alloc(1024));
    };
    const got = await streamFrom(`${base}/ok`, {}, listed, signal(), limits);
    expect((await drain(got.body)).byteLength).toBe(1024);
  });

  it("decompresses only when asked, and holds the unpacked bytes to the cap too", async () => {
    const packed = gzipSync(Buffer.alloc(100_000));
    answer = (_, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" }).end(packed);
    };
    const raw = await streamFrom(`${base}/z`, {}, listed, signal(), {
      maxBytes: 4096,
      firstByteMs: 5000,
    });
    expect(await drain(raw.body)).toEqual(packed);
    const unpacked = await streamFrom(`${base}/z`, {}, listed, signal(), {
      maxBytes: 4096,
      firstByteMs: 5000,
      decode: true,
    });
    expect(seen.at(-1)?.["accept-encoding"]).toBe("gzip, deflate, br");
    await expect(drain(unpacked.body)).rejects.toBeInstanceOf(BodyTooLarge);
  });

  it("sends a listed address's credentials to its own origin alone", async () => {
    const elsewhere = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((done) => elsewhere.listen(0, "127.0.0.1", done));
    try {
      const next = `http://127.0.0.1:${String((elsewhere.address() as AddressInfo).port)}`;
      answer = (_, res) => {
        res.writeHead(302, { Location: `${next}/next` }).end();
      };
      const address = base.replace("http://", "http://reader:pass@");
      await streamFrom(`${address}/start`, {}, listed, signal(), limits);
      expect(seen[0]?.authorization).toBe(
        `Basic ${Buffer.from("reader:pass").toString("base64")}`,
      );
      expect(seen[1]?.authorization).toBeUndefined();
    } finally {
      elsewhere.closeAllConnections();
      await new Promise((done) => elsewhere.close(done));
    }
  });

  it("gives up when the first byte does not come in time, but not on a slow body", async () => {
    answer = (_, res) => {
      setTimeout(() => {
        res.writeHead(200).end("late");
      }, 400);
    };
    await expect(
      streamFrom(`${base}/slow`, {}, listed, signal(), {
        maxBytes: 1024,
        firstByteMs: 100,
      }),
    ).rejects.toBeTruthy();
    answer = (_, res) => {
      res.writeHead(200);
      res.write("a");
      setTimeout(() => {
        res.end("b");
      }, 300);
    };
    const got = await streamFrom(`${base}/trickle`, {}, listed, signal(), {
      maxBytes: 1024,
      firstByteMs: 100,
    });
    expect((await drain(got.body)).toString()).toBe("ab");
  });

  it("stops when the caller's signal does", async () => {
    answer = (_, res) => {
      res.writeHead(200);
      res.write("a");
    };
    const stop = new AbortController();
    const got = await streamFrom(
      `${base}/hang`,
      {},
      listed,
      stop.signal,
      limits,
    );
    setTimeout(() => {
      stop.abort();
    }, 50);
    await expect(drain(got.body)).rejects.toBeTruthy();
  });

  it("sends the given User-Agent, and the headers the caller names", async () => {
    answer = (_, res) => {
      res.writeHead(200).end("ok");
    };
    await streamFrom(`${base}/x`, { Range: "bytes=0-" }, listed, signal(), {
      ...limits,
      userAgent: "Test/1",
    });
    expect(seen[0]?.["user-agent"]).toBe("Test/1");
    expect(seen[0]?.range).toBe("bytes=0-");
  });
});
