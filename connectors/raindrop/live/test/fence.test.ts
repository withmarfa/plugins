import { createServer, type IncomingMessage, type Server } from "node:http";
import { request as rawRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Fence, Made } from "../fence.ts";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Handler = (seen: Seen) => {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

/** A local server standing in for Raindrop, or for a host the token must
 *  never reach. */
async function serve(handler: Handler = () => ({})): Promise<{
  url: string;
  seen: Seen[];
  close: () => Promise<void>;
}> {
  const seen: Seen[] = [];
  const http: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const one: Seen = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(one);
      const answer = handler(one);
      res.writeHead(answer.status ?? 200, {
        "Content-Type": "application/json",
        ...answer.headers,
      });
      res.end(JSON.stringify(answer.body ?? { result: true, items: [] }));
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const port = (http.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/rest/v1/`,
    seen,
    close: () =>
      new Promise((done) => {
        http.closeAllConnections();
        http.close(() => {
          done();
        });
      }),
  };
}

const token = "real-token-for-the-test";
const placeholder = "placeholder-for-the-test";

/** Sends a request exactly as written, path included, which `fetch` would
 *  normalize. */
function send(
  base: string,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: IncomingMessage["headers"] }> {
  const { hostname, port } = new URL(base);
  return new Promise((done, fail) => {
    const req = rawRequest(
      {
        host: hostname,
        port,
        method,
        path,
        headers: {
          Authorization: `Bearer ${placeholder}`,
          ...(body !== undefined && { "Content-Type": "application/json" }),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          done({ status: res.statusCode ?? 0, headers: res.headers });
        });
      },
    );
    req.on("error", fail);
    req.end(body);
  });
}

describe("the live check's fence", () => {
  let folder: string;
  let made: Made;
  let elsewhere: Awaited<ReturnType<typeof serve>>;
  let upstream: Awaited<ReturnType<typeof serve>>;
  let fence: Fence;
  let answer: Handler;

  const start = async (): Promise<void> => {
    upstream = await serve((seen) => answer(seen));
    fence = await new Fence({
      upstream: upstream.url,
      token,
      placeholder,
      made,
    }).start();
  };

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "fence-test-"));
    made = new Made(join(folder, "made.json"));
    elsewhere = await serve();
    answer = () => ({});
    await start();
  });

  afterEach(async () => {
    await fence.close();
    await upstream.close();
    await elsewhere.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const fenceOrigin = (): string => new URL(fence.url).origin;
  const elsewhereHost = (): string => new URL(elsewhere.url).host;

  it("never sends the token to another host, whatever the path", async () => {
    const paths = [
      `/rest/v1//${elsewhereHost()}/rest/v1/user`,
      `/rest/v1/http://${elsewhereHost()}/rest/v1/user`,
      `/rest/v1/http:${elsewhereHost()}/user`,
      `/rest/v1/%2F%2F${elsewhereHost()}/user`,
      `/rest/v1/../../user`,
      `/user`,
      `//${elsewhereHost()}/rest/v1/user`,
      `http://${elsewhereHost()}/rest/v1/user`,
    ];
    for (const path of paths) {
      const answered = await send(fenceOrigin(), "GET", path);
      expect(answered.status, path).toBe(403);
    }
    expect(elsewhere.seen).toEqual([]);
    expect(upstream.seen).toEqual([]);
    expect(fence.violations).toHaveLength(paths.length);
  });

  it("passes a redirect back, and never follows it with the token", async () => {
    answer = (seen) =>
      seen.url.endsWith("/file")
        ? {
            status: 302,
            headers: { Location: `${elsewhere.url}storage/file` },
          }
        : {};
    const answered = await send(
      fenceOrigin(),
      "GET",
      "/rest/v1/raindrop/5/file",
    );
    expect(answered.status).toBe(302);
    expect(answered.headers.location).toBe(`${elsewhere.url}storage/file`);
    expect(elsewhere.seen).toEqual([]);
  });

  it("lets through only the reads the connector and the check make", async () => {
    const allowed = [
      "user",
      "user/stats",
      "collections",
      "collections/childrens",
      "collection/12",
      "raindrops/0?sort=-lastUpdate&perpage=50&page=0",
      "raindrops/-99?perpage=50&page=2&search=%23marfa-validation",
      "raindrops/12?nested=true&perpage=50&page=0",
      "raindrop/7",
      "raindrop/7/cache?json=1",
      "raindrop/7/file",
      "tags",
      "highlights?perpage=50",
    ];
    for (const path of allowed) {
      const answered = await send(fenceOrigin(), "GET", `/rest/v1/${path}`);
      expect(answered.status, path).toBe(200);
    }
    const refused = [
      "backup",
      "user/export",
      "raindrops/0/export.html",
      "raindrop/7/cache/refresh",
      "collections/clean",
      "raindrops/0?perpage=50&clean=true",
      "user?anything=1",
      "collection/abc",
    ];
    for (const path of refused) {
      const answered = await send(fenceOrigin(), "GET", `/rest/v1/${path}`);
      expect(answered.status, path).toBe(403);
    }
    expect(upstream.seen.map((one) => one.url)).toEqual(
      allowed.map((path) => `/rest/v1/${path}`),
    );
    expect(fence.violations).toHaveLength(refused.length);
  });

  it("refuses a write that is not sent as JSON", async () => {
    made.raindrop(7);
    const answered = await send(
      fenceOrigin(),
      "PUT",
      "/rest/v1/raindrop/7",
      JSON.stringify({ title: "x" }),
      { "Content-Type": "application/x-www-form-urlencoded" },
    );
    expect(answered.status).toBe(403);
    expect(upstream.seen).toEqual([]);
  });

  it("forwards a JSON write as JSON, as the fence read it", async () => {
    made.raindrop(7);
    const answered = await send(
      fenceOrigin(),
      "PUT",
      "/rest/v1/raindrop/7",
      '{ "title" :  "x",\n "collection": {"$id": -1} }',
      { "Content-Type": "Application/JSON; charset=utf-8" },
    );
    expect(answered.status).toBe(200);
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]?.headers["content-type"]).toBe("application/json");
    expect(upstream.seen[0]?.body).toBe(
      JSON.stringify({ title: "x", collection: { $id: -1 } }),
    );
  });

  it("refuses a body that another parser could read differently", async () => {
    made.raindrop(7);
    const bodies = [
      '{"collection":{"$id":999},"collection":{"$id":-1}}',
      '{"collection":{"$id":999,"$id":-1}}',
      '{"collection":{"$id":999},"coll\\u0065ction":{"$id":-1}}',
      '﻿{"title":"x"}',
    ];
    for (const body of bodies) {
      const answered = await send(
        fenceOrigin(),
        "PUT",
        "/rest/v1/raindrop/7",
        body,
      );
      expect(answered.status, body).toBe(403);
    }
    const invalid = Buffer.from([
      0x7b, 0x22, 0x74, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
    ]);
    const answered = await new Promise<number>((done, fail) => {
      const { hostname, port } = new URL(fence.url);
      const req = rawRequest(
        {
          host: hostname,
          port,
          method: "PUT",
          path: "/rest/v1/raindrop/7",
          headers: {
            Authorization: `Bearer ${placeholder}`,
            "Content-Type": "application/json",
          },
        },
        (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        },
      );
      req.on("error", fail);
      req.end(invalid);
    });
    expect(answered).toBe(403);
    expect(upstream.seen).toEqual([]);
  });

  it("refuses a create that names its own date", async () => {
    for (const path of ["raindrop", "collection"]) {
      const answered = await send(
        fenceOrigin(),
        "POST",
        `/rest/v1/${path}`,
        JSON.stringify({ title: "x", created: "2020-01-01T00:00:00Z" }),
      );
      expect(answered.status, path).toBe(403);
    }
    expect(upstream.seen).toEqual([]);
  });

  it("refuses a write with a query, and a read with a body", async () => {
    made.raindrop(7);
    expect(
      (
        await send(
          fenceOrigin(),
          "PUT",
          "/rest/v1/raindrop/7?collection=12",
          JSON.stringify({ title: "x" }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await send(fenceOrigin(), "GET", "/rest/v1/user", "{}", {
          "Content-Length": "2",
        })
      ).status,
    ).toBe(403);
    expect(upstream.seen).toEqual([]);
  });

  describe("recording what a create made", () => {
    const date = "Thu, 03 Dec 2026 12:00:00 GMT";
    const library = (seen: Seen): ReturnType<Handler> => {
      const headers = { Date: date };
      if (seen.url.startsWith("/rest/v1/raindrops/0"))
        return {
          headers,
          body: { result: true, items: [{ _id: 100, created: "2020-01-01" }] },
        };
      if (seen.url.startsWith("/rest/v1/collections"))
        return { headers, body: { result: true, items: [{ _id: 200 }] } };
      return { headers };
    };
    const create =
      (item: Record<string, unknown>): Handler =>
      (seen) =>
        seen.method === "POST"
          ? { body: { result: true, item } }
          : library(seen);
    const post = (path: string): Promise<{ status: number }> =>
      send(fenceOrigin(), "POST", `/rest/v1/${path}`, JSON.stringify({}));

    it("records a new bookmark made after the run started", async () => {
      answer = create({ _id: 101, created: "2026-12-03T12:00:05.000Z" });
      await fence.inventory();
      await post("raindrop");
      expect([...made.raindrops]).toEqual([101]);
      expect(fence.violations).toEqual([]);
    });

    it("refuses to record a bookmark that was there before", async () => {
      answer = create({ _id: 100, created: "2026-12-03T12:00:05.000Z" });
      await fence.inventory();
      await post("raindrop");
      expect([...made.raindrops]).toEqual([]);
      expect(made.unrecorded).toHaveLength(1);
      expect(fence.violations).toHaveLength(1);
    });

    it("refuses to record a collection that was there before", async () => {
      answer = create({ _id: 200, created: "2026-12-03T12:00:05.000Z" });
      await fence.inventory();
      await post("collection");
      expect([...made.collections]).toEqual([]);
      expect(fence.violations).toHaveLength(1);
    });

    it("refuses to record a bookmark made before the run started", async () => {
      answer = create({ _id: 102, created: "2026-12-03T11:59:59.000Z" });
      await fence.inventory();
      await post("raindrop");
      expect([...made.raindrops]).toEqual([]);
      expect(fence.violations).toHaveLength(1);
    });

    it("refuses to record a bookmark a read showed before the create was sent", async () => {
      answer = create({ _id: 103, created: "2026-12-03T12:00:05.000Z" });
      await fence.inventory();
      const listed = answer;
      answer = (seen) =>
        seen.url === "/rest/v1/raindrop/103"
          ? { body: { result: true, item: { _id: 103 } } }
          : listed(seen);
      await send(fenceOrigin(), "GET", "/rest/v1/raindrop/103");
      await post("raindrop");
      expect([...made.raindrops]).toEqual([]);
      expect(fence.violations).toHaveLength(1);
    });

    it("keeps a create it cannot judge out of what clean-up deletes", async () => {
      answer = create({ _id: 104 });
      await fence.inventory();
      await post("raindrop");
      expect([...made.raindrops]).toEqual([]);
      expect(made.unrecorded).toHaveLength(1);
      expect(fence.violations).toHaveLength(1);
    });

    it("knows what its first read of the account found", async () => {
      answer = create({ _id: 101, created: "2026-12-03T12:00:05.000Z" });
      expect(fence.existedBefore("raindrop", 100)).toBe(false);
      await fence.inventory();
      await send(fenceOrigin(), "GET", "/rest/v1/raindrop/300");
      expect(fence.existedBefore("raindrop", 100)).toBe(true);
      expect(fence.existedBefore("collection", 200)).toBe(true);
      expect(fence.existedBefore("raindrop", 200)).toBe(false);
      expect(fence.existedBefore("raindrop", 300)).toBe(false);
    });

    it("records nothing as made before it knows the library", async () => {
      answer = create({ _id: 105, created: "2026-12-03T12:00:05.000Z" });
      await post("raindrop");
      expect([...made.raindrops]).toEqual([]);
      expect(made.unrecorded).toHaveLength(1);
    });
  });
});
