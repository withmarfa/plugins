import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsRefused } from "@withmarfa/connector";
import {
  BridgeRefused,
  BridgeUnavailable,
  BridgeUnreachable,
  NotTheBridge,
  connectBridge,
  largestAnswer,
} from "../src/index.js";
import { canonicalRequest, sign } from "../src/wire.js";
import { BridgeStub, vectorKey, vectorKeyBytes } from "./stub.js";

const plugin = "apple-reminders";
let stub: BridgeStub;

beforeEach(async () => {
  stub = await new BridgeStub().start();
});
afterEach(async () => {
  await stub.stop();
});

function client(extra: Partial<Parameters<typeof connectBridge>[0]> = {}) {
  return connectBridge({
    plugin,
    key: vectorKey,
    port: stub.listening,
    signal: new AbortController().signal,
    ...extra,
  });
}

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

// Every message, cause and field an error carries, as one string.
function everything(error: unknown): string {
  const parts: string[] = [];
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    parts.push(at.message, at.stack ?? "", JSON.stringify(at));
  }
  return parts.join("\n");
}

function refusedBecause(error: unknown) {
  expect(everything(error)).not.toContain(vectorKey);
  expect(everything(error)).not.toContain(vectorKey.slice(5));
  return error;
}

describe("a signed answer", () => {
  it("returns the parsed body of a 200", async () => {
    stub.answer = { status: 200, body: '{"accounts":[],"lists":[]}' };
    await expect(client().get("/v1/reminders/lists")).resolves.toEqual({
      accounts: [],
      lists: [],
    });
  });

  it("signs the request as the protocol says and sends nothing it forbids", async () => {
    stub.answer = { status: 200, body: "{}" };
    const at = Date.parse("2025-12-05T12:00:00Z");
    await client({
      now: () => at,
      nonce: () => "00112233445566778899aabbccddeeff",
    }).get("/v1/reminders/lists");
    const seen = stub.seen[0];
    expect(seen?.method).toBe("GET");
    expect(seen?.target).toBe("/v1/reminders/lists");
    expect(seen?.headers.origin).toBeUndefined();
    expect(seen?.headers["transfer-encoding"]).toBeUndefined();
    expect(seen?.headers["content-length"]).toBeUndefined();
    expect(seen?.headers.host).toBe(`127.0.0.1:${String(stub.listening)}`);
    expect(seen?.headers.authorization).toBe(
      `MarfaBridge v1 plugin=${plugin}, ts=1764936000, nonce=00112233445566778899aabbccddeeff, sig=${sign(
        vectorKeyBytes,
        canonicalRequest({
          method: "GET",
          target: "/v1/reminders/lists",
          ts: "1764936000",
          nonce: "00112233445566778899aabbccddeeff",
          body: new Uint8Array(),
        }),
      )}`,
    );
  });

  it("uses a new nonce for every request", async () => {
    const bridge = client();
    await bridge.get("/v1/status");
    await bridge.get("/v1/status");
    const nonces = stub.seen.map(
      (one) =>
        /nonce=([0-9a-f]{32})/.exec(one.headers.authorization ?? "")?.[1],
    );
    expect(new Set(nonces).size).toBe(2);
  });

  it("throws BridgeUnavailable for a 503, with the bridge's reason, message and retry", async () => {
    stub.answer = {
      status: 503,
      body: '{"error":"unavailable","message":"Turn on Full Disk Access for Apple Bridge (Development).","reason":"store_busy","retry":true}',
    };
    const error = await thrown(client().get("/v1/reminders/lists"));
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({
      reason: "store_busy",
      retry: true,
      message: "Turn on Full Disk Access for Apple Bridge (Development).",
    });
    refusedBecause(error);
  });

  it("does not take a 503 without a reason for an empty answer", async () => {
    stub.answer = { status: 503, body: "{}" };
    const error = await thrown(client().get("/v1/reminders/lists"));
    expect(error).toBeInstanceOf(BridgeUnavailable);
    expect(error).toMatchObject({ reason: "unavailable", retry: false });
  });

  it("throws BridgeUnavailable for a signed 404, 429 and replay", async () => {
    stub.answer = {
      status: 404,
      body: '{"error":"not_found","message":"No such route."}',
    };
    expect(await thrown(client().get("/v1/nothing"))).toMatchObject({
      reason: "not_found",
      retry: false,
    });
    stub.answer = {
      status: 429,
      body: '{"error":"rate_limited","message":"Slow down."}',
    };
    expect(await thrown(client().get("/v1/status"))).toMatchObject({
      reason: "rate_limited",
      retry: true,
    });
    stub.answer = {
      status: 401,
      body: '{"error":"replay","message":"Again."}',
    };
    expect(await thrown(client().get("/v1/status"))).toMatchObject({
      reason: "replay",
      retry: true,
    });
  });

  it("refuses a signed 403 with the bridge's words, so the process exits 4", async () => {
    stub.answer = {
      status: 403,
      body: '{"error":"wrong_app","message":"apple-reminders may not read Notes."}',
    };
    const error = await thrown(client().get("/v1/status"));
    expect(error).toBeInstanceOf(BridgeRefused);
    expect(error).toBeInstanceOf(SettingsRefused);
    expect((error as Error).message).toBe(
      "apple-reminders may not read Notes.",
    );
  });

  it("throws BridgeUnavailable for a signed 200 that is not JSON", async () => {
    stub.answer = { status: 200, body: "<html>" };
    expect(await thrown(client().get("/v1/status"))).toMatchObject({
      reason: "bad_answer",
    });
  });
});

describe("an answer the key did not sign", () => {
  it("refuses an unsigned 401 as the key being refused, naming the commands", async () => {
    stub.answer = {
      status: 401,
      body: '{"error":"not_approved","message":"No."}',
      signature: "none",
    };
    const error = await thrown(client().get("/v1/reminders/lists"));
    expect(error).toBeInstanceOf(BridgeRefused);
    expect(error).toBeInstanceOf(SettingsRefused);
    const { message } = error as Error;
    expect(message).toContain(`apple-bridge approve ${plugin}`);
    expect(message).toContain(
      `marfa plugins secret ${plugin} apple_bridge_key`,
    );
    refusedBecause(error);
  });

  it("refuses an unsigned 403 the same way", async () => {
    stub.answer = {
      status: 403,
      body: '{"error":"forbidden_origin"}',
      signature: "none",
    };
    expect(await thrown(client().get("/v1/status"))).toBeInstanceOf(
      BridgeRefused,
    );
  });

  it("throws NotTheBridge for an unsigned 200, whatever it says", async () => {
    stub.answer = {
      status: 200,
      body: '{"accounts":[],"lists":[]}',
      signature: "none",
    };
    const error = await thrown(client().get("/v1/reminders/lists"));
    expect(error).toBeInstanceOf(NotTheBridge);
    expect((error as Error).message).toContain(String(stub.listening));
    refusedBecause(error);
  });

  it("throws NotTheBridge for an unsigned 503 or 400, which a squatter can forge", async () => {
    stub.answer = {
      status: 503,
      body: '{"reason":"no_account"}',
      signature: "none",
    };
    expect(await thrown(client().get("/v1/status"))).toBeInstanceOf(
      NotTheBridge,
    );
    stub.answer = {
      status: 400,
      body: '{"error":"bad_request"}',
      signature: "none",
    };
    expect(await thrown(client().get("/v1/status"))).toBeInstanceOf(
      NotTheBridge,
    );
  });

  it("throws NotTheBridge for a 200 signed with another key", async () => {
    stub.answer = { status: 200, body: '{"accounts":[]}', signature: "wrong" };
    expect(await thrown(client().get("/v1/status"))).toBeInstanceOf(
      NotTheBridge,
    );
  });

  it("throws NotTheBridge for a 401 whose signature is wrong", async () => {
    stub.answer = {
      status: 401,
      body: '{"error":"replay"}',
      signature: "wrong",
    };
    expect(await thrown(client().get("/v1/status"))).toBeInstanceOf(
      NotTheBridge,
    );
  });

  it("throws NotTheBridge for a body changed after signing", async () => {
    stub.answer = {
      status: 200,
      body: '{"accounts":[1]}',
      signedBody: '{"accounts":[]}',
    };
    expect(await thrown(client().get("/v1/status"))).toBeInstanceOf(
      NotTheBridge,
    );
    stub.answer = { status: 200, body: '{"accounts":[]}' };
    await expect(client().get("/v1/status")).resolves.toEqual({ accounts: [] });
  });

  it("refuses a redirect and follows nothing", async () => {
    stub.answer = {
      status: 302,
      body: "",
      signature: "none",
      headers: { Location: "/v1/hello" },
    };
    const error = await thrown(client().get("/v1/status"));
    expect(error).toBeInstanceOf(NotTheBridge);
    expect(stub.seen).toHaveLength(1);
  });

  it("refuses a body over 16 MiB while reading it", async () => {
    stub.answer = {
      status: 200,
      body: Buffer.alloc(largestAnswer + 1, 0x20),
      signature: "none",
    };
    const error = await thrown(client().get("/v1/status"));
    expect(error).toBeInstanceOf(NotTheBridge);
    expect((error as Error).message).toContain("16 MiB");
  });

  it("refuses a body over 16 MiB that declares no length", async () => {
    const chunked = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      let sent = 0;
      const write = () => {
        while (sent <= largestAnswer / chunk.length + 1) {
          sent += 1;
          if (!response.write(chunk)) {
            response.once("drain", write);
            return;
          }
        }
        response.end();
      };
      write();
    });
    await new Promise<void>((done) => chunked.listen(0, "127.0.0.1", done));
    try {
      const port = (chunked.address() as AddressInfo).port;
      expect(await thrown(client({ port }).get("/v1/status"))).toBeInstanceOf(
        NotTheBridge,
      );
    } finally {
      chunked.closeAllConnections();
      await new Promise<void>((done) => {
        chunked.close(() => {
          done();
        });
      });
    }
  });
});

describe("a bridge that is not there", () => {
  it("throws BridgeUnreachable with the owner's words when nothing listens", async () => {
    const port = stub.listening;
    await stub.stop();
    const error = await thrown(client({ port }).get("/v1/status"));
    expect(error).toBeInstanceOf(BridgeUnreachable);
    expect((error as Error).message).toBe(
      `The Apple bridge isn't running on this Mac, or isn't listening on port ${String(port)}.`,
    );
    refusedBecause(error);
    stub = await new BridgeStub().start();
  });

  it("throws BridgeUnreachable when no answer comes in time", async () => {
    stub.answer = { status: 200, body: "{}", hang: true };
    const error = await thrown(client({ timeoutMs: 100 }).get("/v1/status"));
    expect(error).toBeInstanceOf(BridgeUnreachable);
  });

  it("lets the run's own stop through as itself, not as a failure of the bridge", async () => {
    stub.answer = { status: 200, body: "{}", hang: true };
    const stop = new AbortController();
    const pending = thrown(client({ signal: stop.signal }).get("/v1/status"));
    stop.abort(new Error("stopping"));
    expect(await pending).toMatchObject({ message: "stopping" });
  });
});

describe("the arguments", () => {
  it("refuses a key that is not one, without holding it", () => {
    const bad = "mab1_not-a-real-key";
    const error = (() => {
      try {
        client({ key: bad });
      } catch (caught) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(BridgeRefused);
    expect(everything(error)).not.toContain(bad);
  });

  it("refuses a plugin name, a port and a target the bridge would not take", async () => {
    expect(() => client({ plugin: "Apple Reminders" })).toThrow(/plugin/);
    expect(() => client({ port: 80 })).toThrow(/port/);
    expect(() => client({ port: 47219.5 })).toThrow(/port/);
    await expect(client().get("/v1/%2e")).rejects.toThrow(/target/);
    expect(stub.seen).toHaveLength(0);
  });

  it("never holds the key in what it throws, whatever the bridge says", async () => {
    stub.answer = {
      status: 503,
      body: `{"error":"unavailable","message":"fine","reason":"store_missing","retry":false}`,
    };
    const answers: Awaited<typeof stub.answer>[] = [
      stub.answer,
      { status: 401, body: "{}", signature: "none" },
      { status: 200, body: "{}", signature: "none" },
      { status: 200, body: "{}", signature: "wrong" },
    ];
    for (const answer of answers) {
      stub.answer = answer;
      refusedBecause(await thrown(client().get("/v1/status")));
    }
  });
});
