import { execFileSync } from "node:child_process";
import type { ServerResponse } from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { LookupAddress } from "node:dns";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import type { LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  fetchPicture,
  pictureFetcher,
  type PictureRefusal,
} from "../src/pictures.js";
import { guardedFetcher } from "../src/fetch.js";
import { privateHostSet } from "../src/network.js";
import {
  thumbnailFetcher,
  thumbnailKey,
  thumbnailRefusalHolds,
} from "../src/thumbnails.js";
import { jpeg, scene } from "./picture-fixtures.js";

// An http address is asked for over https at the same host, path and query.
// The server's one port stands for 443: the wrapper below points every request
// at it, and records the address the kit asked for.

const directory = mkdtempSync(join(tmpdir(), "pictures-upgrade-"));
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
const key = readFileSync(join(directory, "key.pem"));
const cert = readFileSync(join(directory, "cert.pem"));
rmSync(directory, { recursive: true });

type Handler = (respond: ServerResponse) => void;
let routes: Record<string, Handler> = {};
let reached: string[] = [];
let asked: string[] = [];
let port = 0;
const server = createServer({ key, cert }, (req, res) => {
  reached.push(req.url ?? "");
  const route = Object.hasOwn(routes, req.url ?? "")
    ? routes[req.url ?? ""]
    : undefined;
  if (route === undefined) res.writeHead(404).end();
  else route(res);
});

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});
afterEach(() => {
  routes = {};
  reached = [];
  asked = [];
});

const source = jpeg(scene(800, 600));
const redirect =
  (to: string): Handler =>
  (res) => {
    res.writeHead(302, { Location: to }).end();
  };
const serve: Handler = (res) => {
  res.writeHead(200).end(source);
};

// Every request the kit makes for a picture is an https one, so the http
// transport throws.
const pictured = (https: typeof httpsRequest) =>
  pictureFetcher(
    guardedFetcher({
      http: () => {
        throw new Error("a picture is never asked for over http");
      },
      https,
    }),
  );

// A real port in the address is kept as it is; one the kit left out is the
// server's.
const through = (trust: boolean) =>
  pictured(((url: URL, options: object) => {
    asked.push(url.href);
    return httpsRequest(url, {
      ...options,
      ...(trust && { ca: cert }),
      ...(url.port === "" && { port }),
    });
  }) as typeof httpsRequest);
const trusting = through(true);
const allowed = {
  privateHosts: privateHostSet("localhost", "test_private_hosts"),
};

async function refusal(
  address: string,
  options?: Parameters<typeof trusting>[1],
  fetcher = trusting,
): Promise<PictureRefusal | "fetched"> {
  const result = await fetcher(address, options);
  return result.ok ? "fetched" : result.reason;
}

describe("an http address with no port", () => {
  it("is asked for over https at the same host, path and query", async () => {
    routes["/a/p.jpg?v=2"] = serve;
    const got = await trusting("http://localhost/a/p.jpg?v=2#frag", allowed);
    expect(got).toMatchObject({
      ok: true,
      url: "https://localhost/a/p.jpg?v=2",
    });
    expect(asked).toEqual(["https://localhost/a/p.jpg?v=2"]);
    expect(reached).toEqual(["/a/p.jpg?v=2"]);
  });

  it("counts :80 as no port, which the address drops", async () => {
    routes["/p"] = serve;
    expect(await refusal("http://localhost:80/p", allowed)).toBe("fetched");
    expect(asked).toEqual(["https://localhost/p"]);
  });

  it("gets a thumbnail kept under the address the source gave", async () => {
    routes["/p"] = serve;
    const address = "http://localhost/p";
    const made = await thumbnailFetcher((where, options) =>
      trusting(where, options),
    )(address, { picture: allowed });
    expect(made).toMatchObject({
      ok: true,
      changed: true,
      key: thumbnailKey(address),
      url: "https://localhost/p",
    });
  });

  it("is not asked over http when it names a port, even the one https uses", async () => {
    routes["/p"] = serve;
    for (const address of [
      `http://localhost:${String(port)}/p`,
      "http://localhost:8080/p",
      "http://localhost:443/p",
    ]) {
      expect(await refusal(address, allowed)).toBe("not_https");
    }
    expect(asked).toEqual([]);
  });

  it("is refused when it redirects to http, with or without a port", async () => {
    routes["/a"] = redirect("http://localhost/end");
    routes["/b"] = redirect(`http://localhost:${String(port)}/end`);
    expect(await refusal("http://localhost/a", allowed)).toBe("not_https");
    expect(await refusal("http://localhost/b", allowed)).toBe("not_https");
    expect(reached).toEqual(["/a", "/b"]);
  });

  it("follows a redirect to https, which is checked as an https address is", async () => {
    routes["/a"] = redirect("https://127.0.0.1/secret");
    routes["/b"] = redirect("https://stats.wordpress.com/b.gif");
    routes["/c"] = redirect("/p");
    routes["/p"] = serve;
    expect(await refusal("http://localhost/a", allowed)).toBe(
      "private_address",
    );
    expect(await refusal("http://localhost/b", allowed)).toBe("tracker");
    expect(await refusal("http://localhost/c", allowed)).toBe("fetched");
  });

  it("is refused for a private host, and nothing is sent", async () => {
    routes["/p"] = serve;
    expect(await refusal("http://localhost/p")).toBe("private_address");
    expect(
      await refusal("http://localhost/p", {
        privateHosts: privateHostSet("nas.example", "test_private_hosts"),
      }),
    ).toBe("private_address");
    expect(await refusal("http://127.0.0.1/p", allowed)).toBe(
      "private_address",
    );
    expect(await refusal("http://[::1]/p", allowed)).toBe("private_address");
    expect(reached).toEqual([]);
  });

  it("is refused for a tracker, whatever the scheme it was given in, and nothing is sent", async () => {
    for (const address of [
      "http://stats.wordpress.com/b.gif",
      "http://pixel.wp.com/g.gif?v=ext",
      "http://feeds.feedburner.com/~r/site/~4/abc",
    ]) {
      expect(await refusal(address)).toBe("tracker");
    }
    expect(asked).toEqual([]);
  });

  it("is refused when it carries credentials or is not an address", async () => {
    expect(await refusal("http://user:pass@localhost/p", allowed)).toBe(
      "invalid_address",
    );
    expect(await refusal("http://", allowed)).toBe("invalid_address");
    expect(asked).toEqual([]);
  });
});

describe("an http address whose https form does not answer", () => {
  it("is refused as unavailable over https when nothing listens", async () => {
    const closed = pictured(((url: URL, options: object) => {
      asked.push(url.href);
      return httpsRequest(url, { ...options, port: 1 });
    }) as typeof httpsRequest);
    expect(await refusal("http://localhost/p", allowed, closed)).toBe(
      "https_unavailable",
    );
    expect(asked).toEqual(["https://localhost/p"]);
  });

  it("is refused as unavailable over https when its certificate fails", async () => {
    routes["/p"] = serve;
    expect(await refusal("http://localhost/p", allowed, through(false))).toBe(
      "https_unavailable",
    );
  });

  it("is a failed fetch, as it was, where the failure comes after the first request", async () => {
    routes["/a"] = redirect("https://localhost:1/end");
    routes["/b"] = (res) => {
      res.writeHead(200, { "Content-Length": "100000" });
      res.write(Buffer.alloc(10), () => res.destroy());
    };
    expect(await refusal("http://localhost/a", allowed)).toBe("fetch_failed");
    expect(await refusal("http://localhost/b", allowed)).toBe("fetch_failed");
    // And an https address that does not connect is not blamed on an upgrade.
    expect(await refusal("https://localhost:1/p", allowed)).toBe(
      "fetch_failed",
    );
  });

  it("is refused as unavailable over https when the port speaks plain text", async () => {
    const plain = createTcpServer((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\n\r\n"));
    });
    await new Promise<void>((done) => plain.listen(0, done));
    try {
      const speaking = pictured(((url: URL, options: object) =>
        httpsRequest(url, {
          ...options,
          port: (plain.address() as AddressInfo).port,
        })) as typeof httpsRequest);
      expect(await refusal("http://localhost/p", allowed, speaking)).toBe(
        "https_unavailable",
      );
    } finally {
      await new Promise((done) => plain.close(done));
    }
  });

  it("is refused as unavailable over https when the first address is unreachable and the next refuses", async () => {
    const lookup: LookupFunction = (_host, _options, done) => {
      (done as (error: null, addresses: LookupAddress[]) => void)(null, [
        { address: "2001:db8::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ]);
    };
    const dual = pictured(((url: URL, options: object) =>
      httpsRequest(url, {
        ...options,
        lookup,
        port: 1,
      })) as typeof httpsRequest);
    expect(await refusal("http://localhost/p", allowed, dual)).toBe(
      "https_unavailable",
    );
  });

  it("is a failed fetch where the connection is reset, which says nothing about https", async () => {
    const resetting = createTcpServer((socket) => {
      socket.once("data", () => socket.resetAndDestroy());
    });
    await new Promise<void>((done) => resetting.listen(0, done));
    try {
      const reset = pictured(((url: URL, options: object) =>
        httpsRequest(url, {
          ...options,
          port: (resetting.address() as AddressInfo).port,
        })) as typeof httpsRequest);
      expect(await refusal("http://localhost/p", allowed, reset)).toBe(
        "fetch_failed",
      );
    } finally {
      await new Promise((done) => resetting.close(done));
    }
  });

  it("is a failed fetch where the name is too long to look up", async () => {
    const long = `http://${"a".repeat(300)}.example/p`;
    expect(await refusal(long, {}, fetchPicture)).toBe("fetch_failed");
  });

  it("stays a timeout where the first request times out", async () => {
    routes["/p"] = () => undefined;
    expect(
      await refusal("http://localhost/p", { ...allowed, timeoutMs: 200 }),
    ).toBe("timed_out");
  });

  it("is a failed fetch where the name does not resolve, which an upgrade does not explain", async () => {
    expect(await refusal("http://nothing.invalid/p", {}, fetchPicture)).toBe(
      "fetch_failed",
    );
  });

  it("is held for a week", () => {
    expect(thumbnailRefusalHolds("https_unavailable")).toBe("later");
  });
});
