import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { BodyTooLarge } from "@withmarfa/connector/fetch";
import { describe, expect, it } from "vitest";
import { endpoint } from "../src/client.js";
import { download, limited, StorageFailed, typeOf } from "../src/download.js";

const api = endpoint("https://api.raindrop.io/rest/v1/");

describe("which addresses a file is fetched from", () => {
  it.each([
    ["not an address", "nothing"],
    ["plain http", "http://s3.example.com/a"],
    ["a private network's literal address", "https://10.0.0.5/a"],
    ["a loopback address", "https://127.0.0.1/a"],
    ["credentials in the address", "https://user:pass@s3.example.com/a"],
    ["another scheme", "file:///etc/passwd"],
  ])("refuses %s before connecting", async (_, link) => {
    await expect(
      download(link, { api, max: 1000, signal: new AbortController().signal }),
    ).rejects.toThrow("the address is not usable");
  });

  it("takes http only to this machine, and only from a stand-in on this machine", async () => {
    const storage = createHttpServer((_, res) => {
      res.writeHead(200, { "Content-Type": "text/html" }).end("kept");
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    const port = (storage.address() as AddressInfo).port;
    const options = {
      api: endpoint(`http://127.0.0.1:${String(port)}/rest/v1/`),
      max: 1000,
      signal: new AbortController().signal,
    };
    try {
      const fetched = await download(
        `http://127.0.0.1:${String(port)}/storage/a`,
        options,
      );
      expect(fetched.type).toBe("text/html");
      expect(await new Response(fetched.body).text()).toBe("kept");
      await expect(download("http://example.com/a", options)).rejects.toThrow(
        "the address is not usable",
      );
    } finally {
      storage.closeAllConnections();
      await new Promise((done) => storage.close(done));
    }
  });

  it("never lets the link Raindrop gives name a host on this machine other than the API's", async () => {
    let requests = 0;
    const storage = createHttpServer((_, res) => {
      requests += 1;
      res.writeHead(200).end("kept");
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    const port = (storage.address() as AddressInfo).port;
    const options = {
      api: endpoint(`http://127.0.0.1:${String(port)}/rest/v1/`),
      max: 1000,
      signal: new AbortController().signal,
    };
    try {
      await expect(
        download(`http://localhost:${String(port)}/storage/a`, options),
      ).rejects.toThrow("the address is not usable");
      expect(requests).toBe(0);
      // Witness: the same server, named as the API names it, is reached.
      const fetched = await download(
        `http://127.0.0.1:${String(port)}/storage/a`,
        options,
      );
      expect(await new Response(fetched.body).text()).toBe("kept");
      expect(requests).toBe(1);
    } finally {
      storage.closeAllConnections();
      await new Promise((done) => storage.close(done));
    }
  });
});

describe("each hop of a download", () => {
  async function listening(
    server: Server | ReturnType<typeof createHttpServer>,
  ): Promise<number> {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
  }

  async function closed(
    server: Server | ReturnType<typeof createHttpServer>,
  ): Promise<void> {
    await new Promise<void>((done) => {
      server.close(() => {
        done();
      });
    });
  }

  const options = (from: string) => ({
    api: endpoint(from),
    max: 1000,
    signal: new AbortController().signal,
  });

  it("does not connect to a name that resolves to this machine", async () => {
    let connections = 0;
    const target = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    const port = await listening(target);
    try {
      await expect(
        download(`https://localhost:${String(port)}/a`, options(api.url.href)),
      ).rejects.toBeInstanceOf(StorageFailed);
      expect(connections).toBe(0);
    } finally {
      await closed(target);
    }
  });

  it("does not follow a redirect to a name that resolves to this machine", async () => {
    let connections = 0;
    const target = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    const port = await listening(target);
    const storage = createHttpServer((_, res) => {
      res.writeHead(302, { location: `https://localhost:${String(port)}/b` });
      res.end();
    });
    const from = await listening(storage);
    try {
      await expect(
        download(
          `http://127.0.0.1:${String(from)}/a`,
          options(`http://127.0.0.1:${String(from)}/rest/v1/`),
        ),
      ).rejects.toBeInstanceOf(StorageFailed);
      expect(connections).toBe(0);
    } finally {
      await closed(storage);
      await closed(target);
    }
  });
});

describe("a body kept moving", () => {
  const stream = (chunks: number[]): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        for (const size of chunks) controller.enqueue(new Uint8Array(size));
        controller.close();
      },
    });

  async function read(body: ReadableStream<Uint8Array>): Promise<number> {
    let total = 0;
    for await (const part of body) total += part.length;
    return total;
  }

  it("passes a body through", async () => {
    expect(await read(limited(stream([10, 10]), 1000))).toBe(20);
  });

  it("ends with the kit's error past the limit, and says so to the caller", async () => {
    let told: Error | undefined;
    const cut = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.error(new BodyTooLarge(10));
      },
    });
    await expect(
      read(
        limited(cut, 1000, (error) => {
          told = error;
        }),
      ),
    ).rejects.toBeInstanceOf(BodyTooLarge);
    expect(told).toBeInstanceOf(BodyTooLarge);
  });

  it("ends with an error where the host sends nothing for too long", async () => {
    const silent = new ReadableStream<Uint8Array>();
    await expect(read(limited(silent, 20))).rejects.toBeInstanceOf(
      StorageFailed,
    );
  });
});

describe("the media type of an answer", () => {
  it("is lowercase and without parameters", () => {
    expect(typeOf("Text/HTML; charset=utf-8")).toBe("text/html");
  });

  it("is nothing where the value is not a type", () => {
    expect(typeOf(null)).toBeUndefined();
    expect(typeOf("garbage")).toBeUndefined();
  });
});
