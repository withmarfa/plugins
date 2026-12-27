import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  CodeRefused,
  CodeStore,
  CodeUnavailable,
  httpsTransport,
} from "../src/code.js";
import { Home } from "../src/home.js";
import { CodeServer, scratch, sha256 } from "./helpers.js";

function store() {
  const home = new Home(scratch());
  const server = new CodeServer();
  return { home, server, code: new CodeStore(home, server.transport) };
}

const text = "export const connector = 1;\n".repeat(20);

describe("the connector host's code store", () => {
  it("reads the whole body though memory is collected before it is read", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const server = createServer((_, res) => res.end(text));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const answer = await httpsTransport(
        new URL(`http://127.0.0.1:${String(port)}/`),
        AbortSignal.timeout(10_000),
      );
      // A finalizer runs in a later turn than the collection.
      for (let n = 0; n < 4; n++) {
        await sleep(10);
        collect();
      }
      await sleep(10);
      let read = "";
      for await (const chunk of answer.body ?? [])
        read += Buffer.from(chunk).toString();
      expect(read).toBe(text);
      await answer.discard();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("keeps code whose SHA-256 matches, readable by the user alone, and reuses it", async () => {
    const { home, server, code } = store();
    const served = server.serve("rss", text);
    const file = await code.ensure("rss", served);
    expect(file).toBe(home.codeFile("rss", served.sha256));
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await code.ensure("rss", served);
    expect(server.asked).toHaveLength(1);
  });

  it("fetches again over a cached file whose bytes changed", async () => {
    const { home, server, code } = store();
    const served = server.serve("rss", text);
    const file = home.codeFile("rss", served.sha256);
    mkdirSync(home.code("rss"), { recursive: true });
    writeFileSync(file, "tampered");
    await code.ensure("rss", served);
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(server.asked).toHaveLength(1);
  });

  it("keeps nothing whose SHA-256 differs", async () => {
    const { home, server, code } = store();
    const served = { ...server.serve("rss", text), sha256: sha256("other") };
    await expect(code.ensure("rss", served)).rejects.toThrow(
      /has SHA-256 .* where the plugin names .*, so it was not kept/,
    );
    expect(readdirSync(home.code("rss"))).toEqual([]);
  });

  it("cuts off a body larger than its size and keeps nothing", async () => {
    const { home, server, code } = store();
    const served = server.serve("rss", text);
    const small = { ...served, size: 40 };
    await expect(code.ensure("rss", small)).rejects.toThrow(
      "is larger than the 40 bytes the plugin names",
    );
    // 16-byte chunks: the third passes 40 bytes, and nothing after it is read.
    expect(server.handedOut).toBe(3);
    expect(readdirSync(home.code("rss"))).toEqual([]);
  });

  it("refuses an http address for code", async () => {
    const { home, server, code } = store();
    const served = server.serve("rss", text);
    const plain = { ...served, url: "http://code.example.com/rss" };
    await expect(code.ensure("rss", plain)).rejects.toThrow(CodeRefused);
    await expect(code.ensure("rss", plain)).rejects.toThrow("is not https");
    expect(server.asked).toEqual([]);
    expect(existsSync(home.codeFile("rss", served.sha256))).toBe(false);
  });

  it("refuses a redirect to http, and follows one to https", async () => {
    const { home, server, code } = store();
    const served = server.serve("rss", text);
    server.redirects.set(
      "https://code.example.com/moved",
      "http://code.example.com/rss",
    );
    await expect(
      code.ensure("rss", { ...served, url: "https://code.example.com/moved" }),
    ).rejects.toThrow("is not https");
    expect(server.asked).toEqual(["https://code.example.com/moved"]);
    server.redirects.set("https://code.example.com/moved", "/rss");
    const file = await code.ensure("rss", {
      ...served,
      url: "https://code.example.com/moved",
    });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(server.asked.at(-1)).toBe("https://code.example.com/rss");
    expect(readdirSync(home.code("rss"))).toEqual([`${served.sha256}.mjs`]);
  });

  it("refuses an answer that is not the code", async () => {
    const { home, code } = store();
    await expect(
      code.ensure("rss", {
        url: "https://code.example.com/missing",
        sha256: sha256("x"),
        size: 1,
      }),
    ).rejects.toThrow("answered 404 for the code");
    expect(readdirSync(home.code("rss"))).toEqual([]);
  });

  it("tells what the plugin names wrong from what may pass", async () => {
    const home = new Home(scratch());
    const refusal = async (status: number): Promise<unknown> =>
      new CodeStore(home, () =>
        Promise.resolve({
          status,
          location: null,
          body: null,
          discard: () => Promise.resolve(),
        }),
      )
        .ensure("rss", {
          url: "https://code.example.com/rss?token=secret",
          sha256: "0".repeat(64),
          size: 1,
        })
        .catch((error: unknown) => error);
    for (const status of [302, 403, 404, 410])
      expect(await refusal(status)).toBeInstanceOf(CodeRefused);
    for (const status of [408, 429, 500, 503])
      expect(await refusal(status)).toBeInstanceOf(CodeUnavailable);
    mkdirSync(home.code("rss"), { recursive: true });
    chmodSync(home.code("rss"), 0o500);
    const server = new CodeServer();
    const kept = await new CodeStore(home, server.transport)
      .ensure("rss", server.serve("rss", "code"))
      .catch((error: unknown) => error);
    chmodSync(home.code("rss"), 0o700);
    expect(String(kept)).toMatch(/^Error: EACCES/);
  });

  it("deletes every code file but the one it keeps", async () => {
    const { home, server, code } = store();
    const one = server.serve("one", text);
    const two = server.serve("two", `${text}two`);
    await code.ensure("rss", one);
    await code.ensure("rss", two);
    await code.prune("rss", two.sha256);
    expect(readdirSync(home.code("rss"))).toEqual([`${two.sha256}.mjs`]);
    await code.prune("rss", undefined);
    expect(readdirSync(home.code("rss"))).toEqual([]);
  });
});
