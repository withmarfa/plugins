import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BridgeNotFound,
  BridgeRefused,
  BridgeUnavailable,
  NotTheBridge,
  connectBridge,
  largestRange,
  type BridgeFile,
} from "../src/index.js";
import {
  BridgeStub,
  everything,
  thrown,
  vectorKey,
  type Answer,
  type Seen,
} from "./stub.js";

const plugin = "apple-notes";
const path = "/v1/notes/files/0B6F3F0C-6A51-4A0E-9D0B-3C1F5A7E2D10";
const octet = { "Content-Type": "application/octet-stream" };

let stub: BridgeStub;

beforeEach(async () => {
  stub = await new BridgeStub().start();
});
afterEach(async () => {
  await stub.stop();
});

function client(signal = new AbortController().signal) {
  return connectBridge({
    plugin,
    key: vectorKey,
    port: stub.listening,
    signal,
  });
}

function bytesOf(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size; at += 1) bytes[at] = (at * 31 + (at >> 8)) & 0xff;
  return bytes;
}

function described(bytes: Buffer): BridgeFile {
  return {
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function rangeOf(seen: Seen): { offset: number; length: number } {
  const query = new URL(seen.target ?? "", "http://127.0.0.1").searchParams;
  return {
    offset: Number(query.get("offset")),
    length: Number(query.get("length")),
  };
}

// Serves `bytes` as the bridge does, unless `change` answers a range itself.
function serve(
  bytes: Buffer,
  change?: (range: { offset: number; length: number }) => Answer | undefined,
): void {
  stub.respond = (seen) => {
    const range = rangeOf(seen);
    return (
      change?.(range) ?? {
        status: 200,
        body: bytes.subarray(range.offset, range.offset + range.length),
        headers: octet,
      }
    );
  };
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe("reading a file's bytes", () => {
  it("reads a file larger than one range, range by range, and checks its hash", async () => {
    const bytes = bytesOf(2 * largestRange + 12_345);
    serve(bytes);
    const read = await drain(client().readFile(path, described(bytes)));
    expect(read.equals(bytes)).toBe(true);
    expect(stub.seen.map(rangeOf)).toEqual([
      { offset: 0, length: largestRange },
      { offset: largestRange, length: largestRange },
      { offset: 2 * largestRange, length: 12_345 },
    ]);
    expect(stub.seen.map((one) => one.target)).toEqual([
      `${path}?offset=0&length=${String(largestRange)}`,
      `${path}?offset=${String(largestRange)}&length=${String(largestRange)}`,
      `${path}?offset=${String(2 * largestRange)}&length=12345`,
    ]);
  });

  it("reads a file of exactly one range with one request", async () => {
    const bytes = bytesOf(largestRange);
    serve(bytes);
    const read = await drain(client().readFile(path, described(bytes)));
    expect(read.equals(bytes)).toBe(true);
    expect(stub.seen).toHaveLength(1);
  });

  it("asks for a range only when the stream is read", async () => {
    const bytes = bytesOf(2 * largestRange);
    serve(bytes);
    const reader = client().readFile(path, described(bytes)).getReader();
    expect(stub.seen).toHaveLength(0);
    await reader.read();
    expect(stub.seen).toHaveLength(1);
    await reader.cancel();
    expect(stub.seen).toHaveLength(1);
  });

  it("reads an empty file with no request, once its hash is the empty one", async () => {
    const empty = Buffer.alloc(0);
    expect(
      (await drain(client().readFile(path, described(empty)))).byteLength,
    ).toBe(0);
    expect(stub.seen).toHaveLength(0);
    const error = await thrown(
      drain(
        client().readFile(path, {
          size: 0,
          sha256: described(bytesOf(3)).sha256,
        }),
      ),
    );
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({ reason: "file_changed" });
  });
});

describe("a file that fails its checks", () => {
  it("errors on a range changed after signing, and gives nothing from the bad range on", async () => {
    const bytes = bytesOf(2 * largestRange);
    serve(bytes, ({ offset }) => {
      if (offset === 0) return undefined;
      const changed = Buffer.from(
        bytes.subarray(offset, offset + largestRange),
      );
      changed.writeUInt8(changed.readUInt8(100) ^ 1, 100);
      return {
        status: 200,
        body: changed,
        headers: octet,
        signedBody: bytes
          .subarray(offset, offset + largestRange)
          .toString("latin1"),
      };
    });
    const reader = client().readFile(path, described(bytes)).getReader();
    expect((await reader.read()).value?.byteLength).toBe(largestRange);
    expect(await thrown(reader.read())).toBeInstanceOf(NotTheBridge);
  });

  it("errors on a range signed with another key", async () => {
    const bytes = bytesOf(100);
    serve(bytes, () => ({
      status: 200,
      body: bytes,
      headers: octet,
      signature: "wrong",
    }));
    expect(
      await thrown(drain(client().readFile(path, described(bytes)))),
    ).toBeInstanceOf(NotTheBridge);
  });

  it("errors on an unsigned range", async () => {
    const bytes = bytesOf(100);
    serve(bytes, () => ({
      status: 200,
      body: bytes,
      headers: octet,
      signature: "none",
    }));
    expect(
      await thrown(drain(client().readFile(path, described(bytes)))),
    ).toBeInstanceOf(NotTheBridge);
  });

  it("errors, with no byte of the last range, when the whole file's hash is wrong", async () => {
    const bytes = bytesOf(largestRange + 10);
    serve(bytes);
    const reader = client()
      .readFile(path, { ...described(bytes), sha256: "0".repeat(64) })
      .getReader();
    expect((await reader.read()).value?.byteLength).toBe(largestRange);
    const error = await thrown(reader.read());
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({ reason: "file_changed", retry: true });
  });

  it("errors when the bridge's file is a different one of the size expected", async () => {
    const bytes = bytesOf(5000);
    const other = Buffer.from(bytes);
    other.writeUInt8(other.readUInt8(4999) ^ 1, 4999);
    serve(other);
    expect(
      await thrown(drain(client().readFile(path, described(bytes)))),
    ).toMatchObject({ reason: "file_changed" });
  });

  it("errors on a short range", async () => {
    const bytes = bytesOf(largestRange + 10);
    serve(bytes, ({ offset, length }) =>
      offset === 0
        ? { status: 200, body: bytes.subarray(0, length - 1), headers: octet }
        : undefined,
    );
    const error = await thrown(
      drain(client().readFile(path, described(bytes))),
    );
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({ reason: "bad_answer" });
  });

  it("errors on a range longer than the one asked for", async () => {
    const bytes = bytesOf(100);
    serve(bytes, () => ({
      status: 200,
      body: Buffer.concat([bytes, Buffer.from([1])]),
      headers: octet,
    }));
    expect(
      await thrown(drain(client().readFile(path, described(bytes)))),
    ).toMatchObject({ reason: "bad_answer" });
  });

  it("errors with the bridge's own error for a signed refusal, and reads no further", async () => {
    const bytes = bytesOf(2 * largestRange);
    serve(bytes, ({ offset }) =>
      offset === 0
        ? undefined
        : {
            status: 404,
            body: '{"error":"not_found","message":"The note file is gone."}',
          },
    );
    const reader = client().readFile(path, described(bytes)).getReader();
    await reader.read();
    const error = await thrown(reader.read());
    expect(error).toBeInstanceOf(BridgeNotFound);
    expect(stub.seen).toHaveLength(2);
  });

  it("errors with a refused key and a bridge that is unavailable", async () => {
    const bytes = bytesOf(10);
    serve(bytes, () => ({
      status: 403,
      body: '{"error":"forbidden","message":"No."}',
    }));
    expect(
      await thrown(drain(client().readFile(path, described(bytes)))),
    ).toBeInstanceOf(BridgeRefused);
    serve(bytes, () => ({
      status: 503,
      body: '{"error":"unavailable","reason":"full_disk_access","message":"Grant it."}',
    }));
    expect(
      await thrown(drain(client().readFile(path, described(bytes)))),
    ).toMatchObject({ reason: "full_disk_access" });
  });

  it("refuses a range over 8 MiB while reading it", async () => {
    const bytes = bytesOf(100);
    serve(bytes, () => ({
      status: 200,
      body: Buffer.alloc(largestRange + 1),
      headers: octet,
      signature: "none",
    }));
    const error = await thrown(
      drain(client().readFile(path, described(bytes))),
    );
    expect(error).toBeInstanceOf(NotTheBridge);
    expect((error as Error).message).toContain("8 MiB");
  });

  it("never holds the key in what it throws", async () => {
    const bytes = bytesOf(10);
    serve(bytes, () => ({ status: 200, body: "x", headers: octet }));
    const error = await thrown(
      drain(client().readFile(path, described(bytes))),
    );
    expect(everything(error)).not.toContain(vectorKey.slice(5));
  });
});

describe("stopping", () => {
  it("errors with the run's stop when it aborts mid-file, and asks for no more", async () => {
    const bytes = bytesOf(3 * largestRange);
    serve(bytes);
    const stop = new AbortController();
    const reader = client(stop.signal)
      .readFile(path, described(bytes))
      .getReader();
    await reader.read();
    stop.abort(new Error("stopping"));
    expect(await thrown(reader.read())).toMatchObject({ message: "stopping" });
    expect(stub.seen).toHaveLength(1);
  });

  it("errors with the signal given to the stream when it aborts during a range", async () => {
    const bytes = bytesOf(100);
    serve(bytes, () => ({ status: 200, body: "", hang: true }));
    const stop = new AbortController();
    const pending = thrown(
      drain(client().readFile(path, described(bytes), { signal: stop.signal })),
    );
    stub.arrived = () => {
      stop.abort(new Error("load stopped"));
    };
    expect(await pending).toMatchObject({ message: "load stopped" });
  });

  it("ends a range in flight when the reader cancels", async () => {
    const bytes = bytesOf(100);
    serve(bytes, () => ({ status: 200, body: "", hang: true }));
    const fetched = vi.spyOn(globalThis, "fetch");
    try {
      const reader = client().readFile(path, described(bytes)).getReader();
      const pending = reader.read();
      await vi.waitFor(() => {
        expect(stub.seen).toHaveLength(1);
      });
      const sent = fetched.mock.calls[0]?.[1]?.signal;
      expect(sent?.aborted).toBe(false);
      await reader.cancel();
      expect(await pending).toMatchObject({ done: true });
      expect(sent?.aborted).toBe(true);
    } finally {
      fetched.mockRestore();
    }
  });

  it("stops asking when the reader cancels", async () => {
    const bytes = bytesOf(2 * largestRange);
    serve(bytes);
    const stream = client().readFile(path, described(bytes));
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(stub.seen).toHaveLength(1);
  });
});

describe("the arguments", () => {
  it("refuses a path or a file the bridge would not take, before anything is sent", () => {
    const file = described(bytesOf(1));
    for (const bad of [
      "v1/notes/files/1",
      "/v1/notes/files/1?offset=0",
      "/v1/notes/../files",
      "/v1//files",
    ]) {
      expect(() => client().readFile(bad, file)).toThrow(/file path/);
    }
    for (const bad of [
      { size: -1, sha256: file.sha256 },
      { size: 1.5, sha256: file.sha256 },
      { size: 1, sha256: file.sha256.toUpperCase() },
      { size: 1, sha256: "abc" },
    ]) {
      expect(() => client().readFile(path, bad)).toThrow(/SHA-256/);
    }
    expect(stub.seen).toHaveLength(0);
  });
});

describe("reading a whole answer's bytes", () => {
  const artwork = "/v1/music/artwork/0123456789ABCDEF";

  it("returns the signed bytes of one GET, with no range asked", async () => {
    const bytes = bytesOf(1000);
    stub.respond = () => ({ status: 200, body: bytes, headers: octet });
    expect(Buffer.from(await client().getBytes(artwork))).toEqual(bytes);
    expect(stub.seen.map((one) => one.target)).toEqual([artwork]);
  });

  it("refuses an answer unsigned, signed with another key or over 8 MiB", async () => {
    for (const answer of [
      { status: 200, body: bytesOf(10), headers: octet, signature: "none" },
      { status: 200, body: bytesOf(10), headers: octet, signature: "wrong" },
      {
        status: 200,
        body: Buffer.alloc(largestRange + 1),
        headers: octet,
        signature: "none",
      },
    ] as const) {
      stub.respond = () => answer;
      expect(await thrown(client().getBytes(artwork))).toBeInstanceOf(
        NotTheBridge,
      );
    }
  });

  it("throws the bridge's own error for a signed refusal", async () => {
    stub.respond = () => ({
      status: 404,
      body: '{"error":"not_found","message":"The album has no artwork."}',
    });
    expect(await thrown(client().getBytes(artwork))).toBeInstanceOf(
      BridgeNotFound,
    );
    stub.respond = () => ({
      status: 503,
      body: '{"error":"unavailable","reason":"music_not_running","message":"Open Music."}',
    });
    expect(await thrown(client().getBytes(artwork))).toMatchObject({
      reason: "music_not_running",
    });
  });
});
