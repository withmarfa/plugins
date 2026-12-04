import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import {
  acceptable,
  download,
  limited,
  StorageFailed,
  TooLarge,
  typeOf,
} from "../src/download.js";

const api = "https://api.raindrop.io/rest/v1/";

describe("which addresses a file is fetched from", () => {
  it("takes https at a public host", () => {
    expect(acceptable("https://s3.example.com/a?sig=1", api)?.host).toBe(
      "s3.example.com",
    );
  });

  it.each([
    ["not an address", "nothing"],
    ["plain http", "http://s3.example.com/a"],
    ["a private network's literal address", "https://10.0.0.5/a"],
    ["a loopback address", "https://127.0.0.1/a"],
    ["credentials in the address", "https://user:pass@s3.example.com/a"],
    ["another scheme", "file:///etc/passwd"],
  ])("refuses %s", (_, link) => {
    expect(acceptable(link, api)).toBeUndefined();
  });

  it("takes http between two addresses on this machine, which a test's stand-in is", () => {
    expect(
      acceptable("http://127.0.0.1:9/storage/a", "http://127.0.0.1:8/rest/v1/"),
    ).toBeDefined();
    expect(
      acceptable("http://example.com/a", "http://127.0.0.1:8/rest/v1/"),
    ).toBeUndefined();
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
    api: from,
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
        download(`https://localhost:${String(port)}/a`, options(api)),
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

describe("a body kept to a limit", () => {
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

  it("passes a body within the limit", async () => {
    expect(await read(limited(stream([10, 10]), 20, 1000))).toBe(20);
  });

  it("ends with an error past the limit, and says so to the caller", async () => {
    let told: Error | undefined;
    await expect(
      read(
        limited(stream([10, 10, 10]), 20, 1000, (error) => {
          told = error;
        }),
      ),
    ).rejects.toBeInstanceOf(TooLarge);
    expect(told).toBeInstanceOf(TooLarge);
  });

  it("ends with an error where the host sends nothing for too long", async () => {
    const silent = new ReadableStream<Uint8Array>();
    await expect(read(limited(silent, 20, 20))).rejects.toBeInstanceOf(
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
