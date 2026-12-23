import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  createServer as createTlsServer,
  request as httpsRequest,
} from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
} from "node:zlib";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { SettingsRefused } from "../src/environment.js";
import {
  BodyTooLarge,
  FetchRefused,
  FetchTimedOut,
  guardedFetch,
  guardedFetcher,
  providerAddress,
  SandboxRefused,
} from "../src/fetch.js";
import {
  privateHostSet,
  RefusedAddress,
  type PrivateHosts,
} from "../src/network.js";

const directory = mkdtempSync(join(tmpdir(), "guarded-fetch-"));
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

interface Seen {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
  readonly port: number;
}
type Handler = (seen: Seen, res: ServerResponse) => void;

let routes: Record<string, Handler> = {};
let seen: Seen[] = [];

function handle(port: () => number) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Seen = {
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        port: port(),
      };
      seen.push(entry);
      const route = routes[`${String(port())}${req.url ?? ""}`];
      if (route === undefined) res.writeHead(404).end();
      else route(entry, res);
    });
  };
}

const servers = {
  a: createServer(handle(() => ports.a)),
  b: createServer(handle(() => ports.b)),
  tls: createTlsServer(
    { key, cert },
    handle(() => ports.tls),
  ),
};
const ports = { a: 0, b: 0, tls: 0 };

beforeAll(async () => {
  for (const name of ["a", "b", "tls"] as const) {
    await new Promise<void>((done) =>
      servers[name].listen(0, "127.0.0.1", done),
    );
    ports[name] = (servers[name].address() as AddressInfo).port;
  }
});
afterAll(async () => {
  for (const server of Object.values(servers)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
afterEach(() => {
  routes = {};
  seen = [];
});

const a = (path: string): string =>
  `http://127.0.0.1:${String(ports.a)}${path}`;
const b = (path: string): string =>
  `http://127.0.0.1:${String(ports.b)}${path}`;
const secure = (path: string): string =>
  `https://localhost:${String(ports.tls)}${path}`;
const route = (port: number, path: string, handler: Handler): void => {
  routes[`${String(port)}${path}`] = handler;
};
const answer =
  (body: string, headers: Record<string, string> = {}): Handler =>
  (_seen, res) => {
    res.writeHead(200, headers).end(body);
  };
const redirect =
  (to: string, status = 302): Handler =>
  (_seen, res) => {
    res.writeHead(status, { Location: to }).end();
  };

const hasZstd = typeof zlib.zstdCompressSync === "function";
const hosts = (value: string): PrivateHosts =>
  privateHostSet(value, "test_private_hosts");
const local = { allowHttp: true, privateHosts: hosts("127.0.0.1") };
const trusting = guardedFetcher({
  http: httpRequest,
  https: ((url: URL, options: object) =>
    httpsRequest(url, { ...options, ca: cert })) as typeof httpsRequest,
});

describe("the address guard", () => {
  it.each([
    ["an IPv4 loopback literal", "127.0.0.1"],
    ["a private IPv4 literal", "10.1.2.3"],
    ["the cloud metadata address", "169.254.169.254"],
    ["an IPv6 loopback literal", "[::1]"],
    ["an IPv4-mapped IPv6 loopback", "[::ffff:127.0.0.1]"],
    ["an IPv4-mapped IPv6 in hexadecimal", "[::ffff:7f00:1]"],
    ["an IPv4-mapped private address written out", "[0:0:0:0:0:ffff:10.0.0.1]"],
    ["a unique local IPv6 literal", "[fd00::1]"],
  ])("refuses %s before anything is sent", async (_name, host) => {
    route(ports.a, "/", answer("reached"));
    await expect(
      guardedFetch(`http://${host}:${String(ports.a)}/`, { allowHttp: true }),
    ).rejects.toBeInstanceOf(RefusedAddress);
    expect(seen).toEqual([]);
  });

  it("refuses a name that resolves to this machine as it connects", async () => {
    route(ports.a, "/", answer("reached"));
    await expect(
      guardedFetch(`http://localhost:${String(ports.a)}/`, { allowHttp: true }),
    ).rejects.toBeInstanceOf(RefusedAddress);
    expect(seen).toEqual([]);
  });

  it("lets through a private host the owner allowed", async () => {
    route(ports.a, "/", answer("reached"));
    const response = await guardedFetch(a("/"), local);
    expect(await response.text()).toBe("reached");
  });

  it("refuses a redirect to a private host the owner did not allow", async () => {
    route(
      ports.a,
      "/start",
      redirect(`http://localhost:${String(ports.a)}/end`),
    );
    route(ports.a, "/end", answer("reached"));
    const refused = guardedFetch(a("/start"), local);
    await expect(refused).rejects.toBeInstanceOf(RefusedAddress);
    await expect(refused).rejects.toMatchObject({ hop: 1 });
    expect(seen.map(({ path }) => path)).toEqual(["/start"]);
  });

  it("never lets a redirect from another host onto an allowed host", async () => {
    route(ports.tls, "/start", redirect(a("/end")));
    route(ports.a, "/end", answer("reached"));
    await expect(
      trusting(secure("/start"), {
        privateHosts: hosts("localhost 127.0.0.1"),
        allowHttp: true,
      }),
    ).rejects.toBeInstanceOf(RefusedAddress);
    expect(seen.map(({ path }) => path)).toEqual(["/start"]);
  });

  it("never lets a redirect back onto the allowed host once one has left it", async () => {
    // `public.example` stands for a public host: the transport sends it to
    // server b, past the guard as a public address would go.
    const elsewhere = guardedFetcher({
      http: ((url: URL, options: object) =>
        httpRequest(
          url.hostname === "public.example"
            ? new URL(url.pathname, b("/"))
            : url,
          options,
        )) as typeof httpRequest,
      https: httpsRequest,
    });
    route(
      ports.a,
      "/start",
      redirect(`http://public.example:${String(ports.b)}/away`),
    );
    route(ports.b, "/away", redirect(a("/home")));
    route(ports.a, "/home", answer("home"));
    const refused = elsewhere(a("/start"), local);
    await expect(refused).rejects.toBeInstanceOf(RefusedAddress);
    await expect(refused).rejects.toMatchObject({ hop: 2 });
    expect(seen.map(({ path }) => path)).toEqual(["/start", "/away"]);
    // Witness: a redirect that stays on the allowed host gets there.
    route(ports.a, "/stay", redirect(a("/home")));
    const stayed = await elsewhere(a("/stay"), local);
    expect(await stayed.text()).toBe("home");
  });

  it("refuses a plain Set as private hosts, and sends nothing", async () => {
    route(ports.a, "/", answer("reached"));
    const plain = new Set(["127.0.0.1"]) as unknown as PrivateHosts;
    await expect(
      guardedFetch(a("/"), { allowHttp: true, privateHosts: plain }),
    ).rejects.toThrow(
      "privateHosts comes from privateHostSet or providerAddress",
    );
    expect(seen).toEqual([]);
  });

  it("makes private hosts only through privateHostSet and providerAddress", () => {
    const made = hosts("10.0.0.1");
    const Made = made.constructor as new (
      from: symbol,
      hosts: Iterable<string>,
    ) => PrivateHosts;
    expect(() => new Made(Symbol("PrivateHosts"), ["10.0.0.2"])).toThrow(
      "only privateHostSet and providerAddress make PrivateHosts",
    );
    expect([...made]).toEqual(["10.0.0.1"]);
  });
});

describe("the scheme", () => {
  it("is https unless http is allowed", async () => {
    route(ports.a, "/", answer("reached"));
    await expect(
      guardedFetch(a("/"), { privateHosts: local.privateHosts }),
    ).rejects.toMatchObject({ name: "FetchRefused", reason: "not_https" });
    expect(seen).toEqual([]);
  });

  it("refuses a redirect from https to http", async () => {
    route(
      ports.tls,
      "/start",
      redirect(`http://localhost:${String(ports.tls)}/end`),
    );
    const refused = trusting(secure("/start"), {
      privateHosts: hosts("localhost"),
    });
    await expect(refused).rejects.toBeInstanceOf(FetchRefused);
    await expect(refused).rejects.toMatchObject({
      reason: "not_https",
      hop: 1,
    });
    expect(seen.map(({ path }) => path)).toEqual(["/start"]);
  });

  it("refuses a redirect to something other than a web address", async () => {
    route(ports.a, "/start", redirect("file:///etc/passwd"));
    await expect(guardedFetch(a("/start"), local)).rejects.toMatchObject({
      reason: "not_web",
    });
  });

  it("refuses an address that carries credentials", async () => {
    await expect(
      guardedFetch(`http://user:pass@127.0.0.1:${String(ports.a)}/`, local),
    ).rejects.toMatchObject({ reason: "credentials" });
    route(
      ports.a,
      "/start",
      redirect(`http://u:p@127.0.0.1:${String(ports.a)}/end`),
    );
    await expect(guardedFetch(a("/start"), local)).rejects.toMatchObject({
      reason: "credentials",
      hop: 1,
    });
    expect(seen.map(({ path }) => path)).toEqual(["/start"]);
  });
});

describe("redirects", () => {
  it("follows them, re-checking each hop, and says where the answer came from", async () => {
    route(ports.a, "/start", redirect("/middle", 301));
    route(ports.a, "/middle", redirect(b("/end"), 308));
    route(ports.b, "/end", answer("arrived"));
    const hops: [string, number][] = [];
    const response = await guardedFetch(a("/start"), {
      ...local,
      onRedirect: (to, status) => hops.push([to.href, status]),
    });
    expect(await response.text()).toBe("arrived");
    expect(response.url).toBe(b("/end"));
    expect(response.redirected).toBe(true);
    expect(hops).toEqual([
      [a("/middle"), 301],
      [b("/end"), 308],
    ]);
  });

  it("stops a loop at the limit", async () => {
    route(ports.a, "/loop", redirect("/loop"));
    await expect(
      guardedFetch(a("/loop"), { ...local, maxRedirects: 3 }),
    ).rejects.toMatchObject({ reason: "too_many_redirects" });
    expect(seen).toHaveLength(4);
  });

  it("drops credentials on a redirect to another origin, and sends none again when one leads back", async () => {
    route(ports.a, "/start", redirect(b("/away")));
    route(ports.b, "/away", redirect(a("/home")));
    route(ports.a, "/home", answer("done"));
    const response = await guardedFetch(a("/start"), {
      ...local,
      headers: {
        Authorization: "Bearer secret",
        Cookie: "c=1",
        "Proxy-Authorization": "Basic x",
        "X-Kept": "1",
      },
    });
    expect(await response.text()).toBe("done");
    const [start, away, home] = seen;
    expect(start?.headers.authorization).toBe("Bearer secret");
    for (const hop of [away, home]) {
      expect(hop?.headers.authorization).toBeUndefined();
      expect(hop?.headers.cookie).toBeUndefined();
      expect(hop?.headers["proxy-authorization"]).toBeUndefined();
      expect(hop?.headers["x-kept"]).toBe("1");
    }
  });

  it.each([
    ["POST", 307],
    ["PATCH", 302],
  ])(
    "refuses to take a %s body to another origin on a %i",
    async (method, status) => {
      route(ports.a, "/start", redirect(b("/away"), status));
      route(ports.b, "/away", answer("away"));
      await expect(
        guardedFetch(a("/start"), { ...local, method, body: "payload" }),
      ).rejects.toMatchObject({ reason: "body", hop: 1 });
      expect(seen.map(({ path }) => path)).toEqual(["/start"]);
    },
  );

  it("turns a POST into a GET on a 303, and keeps it on a 307", async () => {
    route(ports.a, "/see", redirect("/end", 303));
    route(ports.a, "/keep", redirect("/end", 307));
    route(ports.a, "/end", answer("end"));
    const send = { ...local, method: "POST", body: "payload" };
    await (await guardedFetch(a("/see"), send)).text();
    await (await guardedFetch(a("/keep"), send)).text();
    expect(seen.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/see", "payload"],
      ["GET", "/end", ""],
      ["POST", "/keep", "payload"],
      ["POST", "/end", "payload"],
    ]);
  });

  it("hands back a redirect as it is under manual, and refuses one under error", async () => {
    route(ports.a, "/start", redirect("/end"));
    const manual = await guardedFetch(a("/start"), {
      ...local,
      redirect: "manual",
    });
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe("/end");
    await expect(
      guardedFetch(a("/start"), { ...local, redirect: "error" }),
    ).rejects.toMatchObject({ reason: "redirect" });
    expect(seen.map(({ path }) => path)).toEqual(["/start", "/start"]);
  });

  it("stops where onRedirect throws", async () => {
    route(ports.a, "/start", redirect("/end"));
    const refusal = new Error("not that one");
    await expect(
      guardedFetch(a("/start"), {
        ...local,
        onRedirect: () => {
          throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    expect(seen.map(({ path }) => path)).toEqual(["/start"]);
  });
});

describe("time limits", () => {
  it("times out a peer that never answers, at the first byte", async () => {
    route(ports.a, "/", () => undefined);
    const late = guardedFetch(a("/"), { ...local, firstByteMs: 200 });
    await expect(late).rejects.toBeInstanceOf(FetchTimedOut);
    await expect(late).rejects.toMatchObject({
      name: "TimeoutError",
      phase: "first_byte",
    });
  });

  it("counts the first byte across slow redirects, not once for each", async () => {
    for (let at = 0; at < 3; at += 1) {
      route(ports.a, `/s${String(at)}`, (_seen, res) => {
        setTimeout(() => {
          res.writeHead(302, { Location: `/s${String(at + 1)}` }).end();
        }, 150);
      });
    }
    route(ports.a, "/s3", answer("end"));
    await expect(
      guardedFetch(a("/s0"), { ...local, firstByteMs: 400 }),
    ).rejects.toMatchObject({ phase: "first_byte" });
  });

  it("times out a body that stops part way, as a whole", async () => {
    route(ports.a, "/", (_seen, res) => {
      res.writeHead(200, { "Content-Length": "5000" });
      res.write("part");
    });
    const response = await guardedFetch(a("/"), { ...local, timeoutMs: 300 });
    await expect(response.text()).rejects.toMatchObject({ phase: "total" });
  });

  it("gives the first byte the whole limit when only that is set", async () => {
    route(ports.a, "/", () => undefined);
    await expect(
      guardedFetch(a("/"), { ...local, timeoutMs: 200 }),
    ).rejects.toMatchObject({ phase: "first_byte" });
  });

  it("takes a byte cap past the longest timer, which time limits may not pass", async () => {
    route(ports.a, "/", answer("ok"));
    const response = await guardedFetch(a("/"), {
      ...local,
      maxBytes: 4 * 1024 * 1024 * 1024,
    });
    expect(await response.text()).toBe("ok");
  });

  it("refuses a limit that is not a positive whole number", async () => {
    for (const limits of [
      { maxBytes: 0 },
      { firstByteMs: -1 },
      { timeoutMs: 1.5 },
      { timeoutMs: 2_147_483_648 },
      { maxRedirects: -1 },
    ]) {
      await expect(
        guardedFetch(a("/"), { ...local, ...limits }),
      ).rejects.toThrow(RangeError);
    }
  });
});

describe("the size cap", () => {
  it("refuses a body whose declared length is over the cap, before reading it", async () => {
    route(ports.a, "/", (_seen, res) => {
      res.writeHead(200, { "Content-Length": "2048" });
      res.write("x");
    });
    const refused = guardedFetch(a("/"), { ...local, maxBytes: 1024 });
    await expect(refused).rejects.toBeInstanceOf(BodyTooLarge);
    await expect(refused).rejects.toMatchObject({ maxBytes: 1024 });
  });

  it("cuts a streamed body at the cap, and never reads it whole", async () => {
    let finished: boolean | undefined;
    const chunk = Buffer.alloc(64 * 1024, 1);
    const flood: Handler = (_seen, res) => {
      res.writeHead(200);
      let sent = 0;
      const more = (): void => {
        while (sent < 512) {
          sent += 1;
          if (!res.write(chunk)) {
            res.once("drain", more);
            return;
          }
        }
        res.end();
      };
      res.once("close", () => {
        finished = res.writableFinished;
      });
      more();
    };
    route(ports.a, "/", flood);
    const response = await guardedFetch(a("/"), {
      ...local,
      maxBytes: 256 * 1024,
    });
    await expect(response.arrayBuffer()).rejects.toBeInstanceOf(BodyTooLarge);
    await expect.poll(() => finished).toBe(false);
    // Witness: the same body under a cap it fits is read whole.
    finished = undefined;
    const whole = await guardedFetch(a("/"), { ...local, maxBytes: 64 << 20 });
    expect((await whole.arrayBuffer()).byteLength).toBe(512 * chunk.length);
    await expect.poll(() => finished).toBe(true);
  });

  it("counts decompressed bytes too, so a compressed bomb stops at the cap", async () => {
    const bomb = gzipSync(Buffer.alloc(8 << 20));
    route(ports.a, "/", (_seen, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" }).end(bomb);
    });
    const response = await guardedFetch(a("/"), {
      ...local,
      maxBytes: 1 << 20,
    });
    await expect(response.text()).rejects.toBeInstanceOf(BodyTooLarge);
  });

  it.skipIf(!hasZstd)(
    "counts bytes decoded from zstd, so a zstd bomb stops at the cap",
    async () => {
      const bomb = zlib.zstdCompressSync(Buffer.alloc(8 << 20));
      expect(bomb.byteLength).toBeLessThan(1 << 20);
      route(ports.a, "/", (_seen, res) => {
        res.writeHead(200, { "Content-Encoding": "zstd" }).end(bomb);
      });
      const response = await guardedFetch(a("/"), {
        ...local,
        maxBytes: 1 << 20,
      });
      await expect(response.text()).rejects.toBeInstanceOf(BodyTooLarge);
      // Witness: under a cap the decoded body fits, it is read whole.
      const whole = await guardedFetch(a("/"), { ...local, maxBytes: 9 << 20 });
      expect((await whole.arrayBuffer()).byteLength).toBe(8 << 20);
    },
  );
});

describe("an abort signal", () => {
  it("stops a request that waits, with the signal's reason", async () => {
    route(ports.a, "/", () => undefined);
    const stop = new AbortController();
    const pending = guardedFetch(a("/"), { ...local, signal: stop.signal });
    setTimeout(() => {
      stop.abort(new Error("stopped"));
    }, 100);
    await expect(pending).rejects.toThrow("stopped");
  });

  it("stops a body being read", async () => {
    route(ports.a, "/", (_seen, res) => {
      res.writeHead(200, { "Content-Length": "5000" });
      res.write("part");
    });
    const stop = new AbortController();
    const response = await guardedFetch(a("/"), {
      ...local,
      signal: stop.signal,
    });
    const reading = response.text();
    stop.abort(new Error("stopped"));
    await expect(reading).rejects.toThrow("stopped");
  });

  it("refuses at once when it has already aborted", async () => {
    route(ports.a, "/", answer("reached"));
    await expect(
      guardedFetch(a("/"), { ...local, signal: AbortSignal.abort("gone") }),
    ).rejects.toBe("gone");
    expect(seen).toEqual([]);
  });
});

describe("what is sent and answered", () => {
  it("sends what Node's fetch sends when the caller names nothing", async () => {
    route(ports.a, "/", answer("ok"));
    await (await guardedFetch(a("/"), local)).text();
    expect(seen[0]?.headers).toMatchObject({
      accept: "*/*",
      "user-agent": "node",
      "accept-encoding": "gzip, deflate, br",
    });
  });

  it("types a text body and a form body as fetch does", async () => {
    route(ports.a, "/", answer("ok"));
    await (
      await guardedFetch(a("/"), { ...local, method: "POST", body: "text" })
    ).text();
    await (
      await guardedFetch(a("/"), {
        ...local,
        method: "POST",
        body: new URLSearchParams({ a: "b c" }),
      })
    ).text();
    await (
      await guardedFetch(a("/"), {
        ...local,
        method: "POST",
        body: new Uint8Array([104, 105]),
      })
    ).text();
    expect(
      seen.map(({ headers, body }) => [headers["content-type"], body]),
    ).toEqual([
      ["text/plain;charset=UTF-8", "text"],
      ["application/x-www-form-urlencoded;charset=UTF-8", "a=b+c"],
      [undefined, "hi"],
    ]);
  });

  it("answers with status, headers and a decoded body", async () => {
    route(ports.a, "/", (_seen, res) => {
      res
        .writeHead(201, "Made", {
          "Content-Encoding": "gzip",
          "X-Thing": "one",
        })
        .end(gzipSync('{"ok":true}'));
    });
    const response = await guardedFetch(a("/"), local);
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Made");
    expect(response.headers.get("x-thing")).toBe("one");
    expect(response.redirected).toBe(false);
    expect(response.url).toBe(a("/"));
    expect(await response.json()).toEqual({ ok: true });
  });

  describe("decodes as Node's fetch does", () => {
    const packed = (text: string): Buffer => gzipSync(text);
    it.each([
      ["an empty gzip body", "gzip", Buffer.alloc(0)],
      ["a gzip body cut short", "gzip", packed("cut short").subarray(0, 15)],
      ["raw deflate sent as deflate", "deflate", deflateRawSync("raw")],
      ["zlib deflate", "deflate", deflateSync("wrapped")],
      ["an empty deflate body", "deflate", Buffer.alloc(0)],
      ["codings in the order applied", "deflate, gzip", packed("x")],
      [
        "two codings, each undone in turn",
        "Deflate , GZIP",
        gzipSync(deflateRawSync("layered")),
      ],
      ["brotli", "br", brotliCompressSync("brotli")],
      ["an unknown coding among known ones", "gzip, base64", packed("as sent")],
    ])("%s", async (_name, coding, body) => {
      route(ports.a, "/", (_seen, res) => {
        res.writeHead(200, { "Content-Encoding": coding }).end(body);
      });
      const expected = await fetch(a("/")).then(
        async (response) => new Uint8Array(await response.arrayBuffer()),
        (error: unknown) => error,
      );
      const got = await guardedFetch(a("/"), local).then(
        async (response) => new Uint8Array(await response.arrayBuffer()),
        (error: unknown) => error,
      );
      expect(got).toEqual(expected);
    });

    // Node 22.12 has no zstd in zlib; Node 22.15 and later do. Node 22's own fetch decodes no zstd, so these expect Node 26's answer.
    describe.skipIf(!hasZstd)("zstd", () => {
      it.each([
        ["zstd", "zstd", () => zlib.zstdCompressSync("plain")],
        [
          "gzip, then zstd",
          "gzip, zstd",
          () => zlib.zstdCompressSync(gzipSync("plain")),
        ],
      ])("%s", async (_name, coding, body) => {
        route(ports.a, "/", (_seen, res) => {
          res.writeHead(200, { "Content-Encoding": coding }).end(body());
        });
        const got = await guardedFetch(a("/"), local);
        expect(await got.text()).toBe("plain");
      });

      it("errors a body cut short where Node's decoder does", async () => {
        const whole = zlib.zstdCompressSync("cut short");
        route(ports.a, "/", (_seen, res) => {
          res
            .writeHead(200, { "Content-Encoding": "zstd" })
            .end(whole.subarray(0, whole.length - 4));
        });
        const text = (await guardedFetch(a("/"), local)).text();
        // Node 22's zstd decoder hands back what it could decode instead.
        if (Number(process.versions.node.split(".")[0]) >= 24)
          await expect(text).rejects.toThrow("unexpected end of file");
        else expect("cut short".startsWith(await text)).toBe(true);
      });
    });

    it("refuses more than five codings, as fetch does", async () => {
      route(ports.a, "/", (_seen, res) => {
        res
          .writeHead(200, {
            "Content-Encoding": "gzip, gzip, gzip, gzip, gzip, gzip",
          })
          .end("x");
      });
      const expected = await fetch(a("/")).catch((error: unknown) => error);
      expect(expected).toBeInstanceOf(TypeError);
      const got = guardedFetch(a("/"), local);
      await expect(got).rejects.toBeInstanceOf(TypeError);
      await expect(got).rejects.toMatchObject({
        message: (expected as TypeError).message,
        cause: {
          message: (expected as TypeError & { cause: Error }).cause.message,
        },
      });
    });
  });

  it("hands over a body in an unknown encoding as sent, as fetch does", async () => {
    route(ports.a, "/", answer("V0VCVlRU", { "Content-Encoding": "base64" }));
    const response = await guardedFetch(a("/"), local);
    expect(await response.text()).toBe("V0VCVlRU");
  });

  it("hands over a compressed body as sent when asked not to decompress", async () => {
    const packed = gzipSync("plain");
    route(ports.a, "/", (_seen, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" }).end(packed);
    });
    const response = await guardedFetch(a("/"), {
      ...local,
      decompress: false,
    });
    expect(Buffer.from(await response.arrayBuffer())).toEqual(packed);
    expect(seen[0]?.headers["accept-encoding"]).toBe("identity");
  });

  it("answers a 204 with no body", async () => {
    route(ports.a, "/", (_seen, res) => {
      res.writeHead(204).end();
    });
    const response = await guardedFetch(a("/"), local);
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  it("wraps a failed connection as fetch does, with the cause", async () => {
    const failed = guardedFetch("http://127.0.0.1:1/", local);
    await expect(failed).rejects.toBeInstanceOf(TypeError);
    await expect(failed).rejects.toMatchObject({
      message: "fetch failed",
      cause: { code: "ECONNREFUSED" },
    });
  });

  it("reaches https through the transport it is given", async () => {
    route(ports.tls, "/", answer("secure"));
    const response = await trusting(secure("/"), {
      privateHosts: hosts("localhost"),
    });
    expect(await response.text()).toBe("secure");
  });
});

describe("a connection the operating system refused", () => {
  const refusedBy = (failure: () => Error) =>
    guardedFetcher({
      http: ((url: URL, options: object) => {
        const request = httpRequest(url, options);
        process.nextTick(() => request.destroy(failure()));
        return request;
      }) as typeof httpRequest,
      https: httpsRequest,
    });
  // Shaped as Node's own: `address` is the one the socket tried.
  const connectError = (code: string, address: string): Error =>
    Object.assign(new Error(`connect ${code} ${address}:80`), {
      code,
      errno: -1,
      syscall: "connect",
      address,
      port: 80,
    });
  const refused = (address: string) => () => connectError("EPERM", address);
  const onPlatform = async (
    platform: NodeJS.Platform,
    run: () => Promise<void>,
  ): Promise<void> => {
    const real = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform });
    try {
      await run();
    } finally {
      if (real !== undefined) Object.defineProperty(process, "platform", real);
    }
  };
  it.each([
    ["a loopback address", refused("127.0.0.1")],
    ["the IPv6 loopback", refused("::1")],
    ["the unspecified address", refused("0.0.0.0")],
    ["an IPv4-mapped loopback", refused("::ffff:127.0.0.1")],
    [
      "each address Node tried",
      () => new AggregateError([refused("::1")(), refused("127.0.0.1")()]),
    ],
  ])("names one to %s on this machine", async (_name, failure) => {
    const answered = refusedBy(failure)(a("/"), local);
    await expect(answered).rejects.toBeInstanceOf(SandboxRefused);
    await expect(answered).rejects.toMatchObject({ hop: 0 });
  });

  it.each([
    ["to another machine", refused("203.0.113.5")],
    [
      "where one address Node tried is another machine's",
      () =>
        new AggregateError([refused("127.0.0.1")(), refused("203.0.113.5")()]),
    ],
    ["with another code", () => connectError("ECONNRESET", "127.0.0.1")],
  ])(
    "leaves one %s the TypeError fetch gives, with its cause",
    async (_name, failure) => {
      const cause = failure();
      const answered = refusedBy(() => cause)(a("/"), local);
      await expect(answered).rejects.toBeInstanceOf(TypeError);
      await expect(answered).rejects.toMatchObject({
        message: "fetch failed",
        cause,
      });
    },
  );

  it("names the connector host's sandbox on macOS and Linux alone", async () => {
    for (const platform of ["darwin", "linux"] as const)
      await onPlatform(platform, async () => {
        await expect(
          refusedBy(refused("127.0.0.1"))(a("/"), local),
        ).rejects.toThrow(
          "the connector host's sandbox refused the connection to this machine",
        );
      });
    await onPlatform("win32", async () => {
      const answered = refusedBy(refused("127.0.0.1"))(a("/"), local);
      await expect(answered).rejects.toThrow(
        "the operating system refused the connection to this machine",
      );
      await expect(answered).rejects.not.toThrow(/sandbox/);
    });
  });
});

describe("providerAddress", () => {
  const origin = "https://api.example.com";
  const read = (value: string) =>
    providerAddress(value, "vendor_api_url", origin);
  const refused = new SettingsRefused(
    "vendor_api_url must be an address at https://api.example.com, without credentials, a query or a fragment",
  );
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["another host", "https://other.example/"],
    ["a longer host", "https://api.example.com.other.example/"],
    ["the origin as a user name", "https://api.example.com@example.org/"],
    ["a trailing dot in the host", "https://api.example.com./"],
    ["another port", "https://api.example.com:8443/"],
    ["http to the vendor", "http://api.example.com/"],
    ["a private address", "https://10.0.0.5/api/v3"],
    ["credentials", "https://user:pass@api.example.com/"],
    ["a query", "https://api.example.com/?token=x"],
    ["a fragment", "https://api.example.com/#x"],
    ["another scheme", "ftp://127.0.0.1/"],
    ["an empty query", "https://api.example.com/?"],
    ["an empty fragment", "https://api.example.com/#"],
    ["a blob at the vendor's origin", "blob:https://api.example.com/x"],
    ["no address at all", "not an address"],
  ])("refuses %s, naming the setting and the origin", (_name, value) => {
    expect(() => read(value)).toThrow(refused);
  });

  it.each([
    ["localhost", "http://localhost:8080/"],
    ["127.0.0.1", "https://127.0.0.1:8443/"],
    ["::1", "http://[::1]:8080/"],
  ])("refuses %s in a process that allows no stand-ins", (_name, value) => {
    expect(() => read(value)).not.toThrow();
    for (const unset of [undefined, "", "0"]) {
      vi.stubEnv("MARFA_CONNECTOR_STAND_INS", unset);
      expect(() => read(value)).toThrow(refused);
    }
  });

  it.each([
    ["as it is", "https://api.example.com", "/"],
    ["with a path", "https://api.example.com/api/v3", "/api/v3"],
    ["in upper case", "HTTPS://API.Example.COM/v3/", "/v3/"],
    ["with its port", "https://api.example.com:443/v3", "/v3"],
  ])(
    "takes the vendor's origin %s, and allows it no private host",
    (_name, value, path) => {
      const { url, reach } = read(value);
      expect(url.href).toBe(`${origin}${path}`);
      expect([...reach.privateHosts]).toEqual([]);
      expect(reach.allowHttp).toBe(false);
    },
  );

  it.each([
    ["http://localhost:8080/", "localhost", true],
    ["https://127.0.0.1:8443/", "127.0.0.1", false],
    ["http://[::1]:8080/", "::1", true],
  ])("allows %s, on this machine", (value, host, allowHttp) => {
    const { reach } = read(value);
    expect([...reach.privateHosts]).toEqual([host]);
    expect(reach.allowHttp).toBe(allowHttp);
  });

  it("reaches a stand-in on this machine", async () => {
    route(ports.a, "/api/items", answer("[]"));
    const { url, reach } = read(a("/api/"));
    const response = await guardedFetch(new URL("items", url), { ...reach });
    expect(await response.text()).toBe("[]");
  });
});
