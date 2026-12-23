import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { PassThrough, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { SettingsRefused } from "./environment.js";
import { guardedLookup, hostOf, isPrivate, RefusedAddress } from "./network.js";
import { allows, issued, type PrivateHosts } from "./private-hosts.js";

const defaultMaxBytes = 32 * 1024 * 1024;
const defaultTimeoutMs = 60_000;
const defaultMaxRedirects = 5;
const longestTimer = 2_147_483_647;

/**
 * Why `guardedFetch` refused before a request or at a redirect. `hop` counts
 * the requests before the refused one.
 *
 * - `not_https`: the address or a redirect is `http`, and `allowHttp` is not
 *   set.
 * - `not_web`: a redirect leads to something that is not an `http` or `https`
 *   address.
 * - `credentials`: the address or a redirect carries a user name or password.
 * - `redirect`: the answer is a redirect and `redirect` is `"error"`.
 * - `too_many_redirects`: more redirects than `maxRedirects`.
 * - `body`: a redirect would take the request's body to another origin.
 */
export type FetchRefusal =
  | "not_https"
  | "not_web"
  | "credentials"
  | "redirect"
  | "too_many_redirects"
  | "body";

const refusalText: Record<FetchRefusal, string> = {
  not_https: "the address is not https",
  not_web: "a redirect leads to something that is not a web address",
  credentials: "the address carries a user name or password",
  redirect: "the answer is a redirect",
  too_many_redirects: "the answer redirected too many times",
  body: "a redirect would take the request's body to another origin",
};

/** A request `guardedFetch` would not send. Its message holds no address. */
export class FetchRefused extends Error {
  override name = "FetchRefused";

  constructor(
    readonly reason: FetchRefusal,
    readonly hop: number,
  ) {
    super(refusalText[reason]);
  }
}

/**
 * A connection to a loopback address that the operating system refused. Where the
 * connector host's sandbox keeps a connector off this machine, on macOS and
 * Linux, a connection there fails with it. `hop` counts the requests before it.
 */
export class SandboxRefused extends Error {
  override name = "SandboxRefused";

  constructor(readonly hop: number) {
    super(
      process.platform === "darwin" || process.platform === "linux"
        ? "the connector host's sandbox refused the connection to this machine"
        : "the operating system refused the connection to this machine",
    );
  }
}

/**
 * A body over `maxBytes`, by its declared length, which rejects the fetch, or
 * by the bytes it sends or decompresses to, which errors the body.
 */
export class BodyTooLarge extends Error {
  override name = "BodyTooLarge";

  constructor(readonly maxBytes: number) {
    super(`the answer is larger than ${String(maxBytes)} bytes`);
  }
}

/**
 * A time limit ran out: `first_byte` before the answer began, which rejects
 * the fetch, or `total` while its body was read, which errors the body. Its
 * `name` is `TimeoutError`, as a fetch's timeout is.
 */
export class FetchTimedOut extends Error {
  override name = "TimeoutError";

  constructor(readonly phase: "first_byte" | "total") {
    super(
      phase === "first_byte"
        ? "no answer came in time"
        : "the answer did not arrive in full in time",
    );
  }
}

export interface GuardedRequest {
  /** `GET` unless set. */
  readonly method?: string | undefined;
  readonly headers?: ConstructorParameters<typeof Headers>[0] | undefined;
  readonly body?: string | Uint8Array | URLSearchParams | null | undefined;
  /** Rejects the fetch, or errors the body being read, with its reason. */
  readonly signal?: AbortSignal | null | undefined;
  /**
   * `follow` (the default) follows redirects, checking each hop as the first;
   * `manual` hands a redirect back as the answer; `error` refuses one.
   */
  readonly redirect?: "follow" | "manual" | "error" | undefined;
  /**
   * Hosts the owner allows to be this machine or a private network, from
   * `privateHostSet` or `providerAddress`. A host named here is allowed for
   * the first address and redirects that stay on it; once a redirect leaves
   * it, no later address is allowed, the first host included.
   */
  readonly privateHosts?: PrivateHosts | undefined;
  /** Allows `http` for the first address and every redirect. */
  readonly allowHttp?: boolean | undefined;
  /** 32 MiB unless set: the most bytes of the body, sent and decompressed. */
  readonly maxBytes?: number | undefined;
  /**
   * Milliseconds until the answer begins, redirects included: `timeoutMs`
   * unless set, or 60 seconds where that is `Infinity`. A time limit is at
   * most 2,147,483,647, the longest timer Node holds.
   */
  readonly firstByteMs?: number | undefined;
  /**
   * 60 seconds unless set: milliseconds until the body is read in full.
   * `Infinity` leaves the body untimed, for a download the connector times by
   * the pace of its own reading.
   */
  readonly timeoutMs?: number | undefined;
  /** 5 unless set. */
  readonly maxRedirects?: number | undefined;
  /**
   * `false` hands the body over as it was sent, still compressed, and asks
   * for `identity` unless `headers` names an `Accept-Encoding`. A body in an
   * encoding the kit does not know is handed over as sent either way.
   */
  readonly decompress?: boolean | undefined;
  /**
   * Called with each redirect's address before it is followed, once the kit
   * has checked its scheme; a throw refuses it with that error.
   */
  readonly onRedirect?: ((to: URL, status: number) => void) | undefined;
}

interface Transport {
  readonly http: typeof httpRequest;
  readonly https: typeof httpsRequest;
}

const redirects = new Set([301, 302, 303, 307, 308]);
const withoutBody = new Set([101, 103, 204, 205, 304]);
const credentialHeaders = ["authorization", "cookie", "proxy-authorization"];
const bodyHeaders = [
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-location",
];

// Node's global agent's options. Every socket in a guarded pool was connected
// through `guardedLookup`, so it may carry any later guarded request to its
// host; an allowed host's sockets keep to pools of their own.
const pooled = { keepAlive: true, scheduling: "lifo", timeout: 5000 } as const;
const agents = {
  guarded: {
    "http:": new HttpAgent({ ...pooled, lookup: guardedLookup }),
    "https:": new HttpsAgent({ ...pooled, lookup: guardedLookup }),
  },
  allowed: {
    "http:": new HttpAgent(pooled),
    "https:": new HttpsAgent(pooled),
  },
};

function limit(
  value: number | undefined,
  fallback: number,
  least: number,
  most = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined) return fallback;
  if (most === Infinity && value === Infinity) return value;
  if (!Number.isSafeInteger(value) || value < least || value > most) {
    throw new RangeError("a fetch limit is a positive whole number");
  }
  return value;
}

function encoded(
  body: GuardedRequest["body"],
): { bytes: Buffer; type?: string } | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") {
    return { bytes: Buffer.from(body), type: "text/plain;charset=UTF-8" };
  }
  if (body instanceof URLSearchParams) {
    return {
      bytes: Buffer.from(body.toString()),
      type: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  if (!(body instanceof Uint8Array)) {
    throw new TypeError("a body is a string, bytes or URLSearchParams");
  }
  return { bytes: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
}

function checked(url: URL, allowHttp: boolean, hop: number): URL {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new FetchRefused("not_web", hop);
  }
  if (url.protocol === "http:" && !allowHttp) {
    throw new FetchRefused("not_https", hop);
  }
  if (url.username !== "" || url.password !== "") {
    throw new FetchRefused("credentials", hop);
  }
  url.hash = "";
  return url;
}

// As Node's fetch decodes (undici 8.14 in Node 26.15): the codings in reverse
// order, at most five, gzip and deflate flushed leniently so an empty or cut
// body is not an error, and `deflate` with or without its zlib header. A
// coding it does not know leaves the body as it was sent.
const maxCodings = 5;
const lenient = {
  flush: zlib.constants.Z_SYNC_FLUSH,
  finishFlush: zlib.constants.Z_SYNC_FLUSH,
};

function decodersFor(header: string | undefined): Transform[] {
  const codings =
    header === undefined || header === ""
      ? []
      : header.toLowerCase().split(",");
  if (codings.length > maxCodings) {
    throw new TypeError("fetch failed", {
      cause: new Error(
        `too many content-encodings in response: ${String(codings.length)}, maximum allowed is ${String(maxCodings)}`,
      ),
    });
  }
  const decoders: Transform[] = [];
  for (const coding of codings.reverse()) {
    switch (coding.trim()) {
      case "gzip":
      case "x-gzip":
        decoders.push(zlib.createGunzip(lenient));
        break;
      case "deflate":
        decoders.push(inflate());
        break;
      case "br":
        decoders.push(
          zlib.createBrotliDecompress({
            flush: zlib.constants.BROTLI_OPERATION_FLUSH,
            finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
          }),
        );
        break;
      case "zstd":
        // Node 22.12 has no zstd decoder (Node 22.15 added it).
        if (typeof zlib.createZstdDecompress !== "function") return [];
        decoders.push(
          zlib.createZstdDecompress({
            flush: zlib.constants.ZSTD_e_continue,
            finishFlush: zlib.constants.ZSTD_e_end,
            params: { [zlib.constants.ZSTD_d_windowLogMax]: 23 },
          }),
        );
        break;
      default:
        return [];
    }
  }
  return decoders;
}

// A zlib stream's header is a first byte whose low four bits are 8; without
// one the body is raw deflate, which some servers send as `deflate`.
function inflate(): Transform {
  let inner: Transform | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (inner === undefined) {
        if (chunk.byteLength === 0) {
          done();
          return;
        }
        inner =
          ((chunk[0] ?? 0) & 0x0f) === 8
            ? zlib.createInflate(lenient)
            : zlib.createInflateRaw(lenient);
        inner.on("data", (data: Buffer) => this.push(data));
        inner.on("error", (error) => this.destroy(error));
      }
      inner.write(chunk, () => {
        done();
      });
    },
    flush(done) {
      if (inner === undefined) {
        done();
        return;
      }
      inner.once("end", () => {
        done();
      });
      inner.end();
    },
  });
}

// IPv4 rules also match IPv4-mapped IPv6.
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("0.0.0.0", "ipv4");
loopback.addAddress("::1", "ipv6");
loopback.addAddress("::", "ipv6");

// A connector is given no use of node:os, so this machine's other addresses are not known here.
function onThisMachine(address: unknown): boolean {
  if (typeof address !== "string") return false;
  const bare = address.replace(/%.*$/, "");
  const version = isIP(bare);
  if (version === 0) return false;
  const family = version === 4 ? "ipv4" : "ipv6";
  return loopback.check(bare, family);
}

// The host's sandbox refuses `connect` to this machine with EPERM, but a
// content filter or firewall can refuse any address with EPERM too. With
// several addresses Node gathers each attempt's error in `errors`.
function refusedHere(error: unknown): boolean {
  const attempts: unknown = (error as { errors?: unknown } | null)?.errors;
  return (
    Array.isArray(attempts) && attempts.length > 0 ? attempts : [error]
  ).every((one: unknown) => {
    const failed = one as NodeJS.ErrnoException & { address?: unknown };
    return failed.code === "EPERM" && onThisMachine(failed.address);
  });
}

function counted(maxBytes: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.byteLength;
      if (size > maxBytes) done(new BodyTooLarge(maxBytes));
      else done(null, chunk);
    },
  });
}

function headersOf(response: IncomingMessage): Headers {
  const headers = new Headers();
  const raw = response.rawHeaders;
  for (let at = 0; at + 1 < raw.length; at += 2) {
    headers.append(raw[at] ?? "", raw[at + 1] ?? "");
  }
  return headers;
}

// Exported for tests, which supply a transport that trusts their own server's
// certificate; a connector uses `guardedFetch`.
export function guardedFetcher(
  transport: Transport,
): (input: string | URL, init?: GuardedRequest) => Promise<Response> {
  return async (input, init = {}) => {
    const maxBytes = limit(init.maxBytes, defaultMaxBytes, 1);
    const timeoutMs = limit(init.timeoutMs, defaultTimeoutMs, 1, Infinity);
    if (timeoutMs !== Infinity && timeoutMs > longestTimer) {
      throw new RangeError("a time limit is at most 2147483647 milliseconds");
    }
    const firstByteMs = limit(
      init.firstByteMs,
      timeoutMs === Infinity ? defaultTimeoutMs : timeoutMs,
      1,
      longestTimer,
    );
    const maxRedirects = limit(init.maxRedirects, defaultMaxRedirects, 0);
    const outer = init.signal ?? undefined;
    outer?.throwIfAborted();
    const mode = init.redirect ?? "follow";
    const allowHttp = init.allowHttp === true;
    let url = checked(new URL(input), allowHttp, 0);
    const first = url;
    const listed = hostOf(first);
    let allowed = allows(init.privateHosts, listed);
    let method = (init.method ?? "GET").toUpperCase();
    let body = encoded(init.body);
    const headers = new Headers(init.headers);
    // As Node's fetch does when a caller names none (Node 26.15), so a vendor
    // sees no change.
    if (!headers.has("accept")) headers.set("accept", "*/*");
    if (!headers.has("user-agent")) headers.set("user-agent", "node");
    const decompress = init.decompress !== false;
    if (!headers.has("accept-encoding")) {
      headers.set(
        "accept-encoding",
        decompress ? "gzip, deflate, br" : "identity",
      );
    }
    if (body?.type !== undefined && !headers.has("content-type")) {
      headers.set("content-type", body.type);
    }

    const stop = new AbortController();
    let why: unknown;
    let answered = false;
    const end = (reason: unknown): void => {
      if (stop.signal.aborted) return;
      why = reason;
      stop.abort(reason);
    };
    const onAbort = (): void => {
      end(outer?.reason);
    };
    outer?.addEventListener("abort", onAbort, { once: true });
    const beginning = setTimeout(() => {
      end(new FetchTimedOut("first_byte"));
    }, firstByteMs);
    const whole =
      timeoutMs === Infinity
        ? undefined
        : setTimeout(() => {
            end(new FetchTimedOut(answered ? "total" : "first_byte"));
          }, timeoutMs);
    const settle = (): void => {
      clearTimeout(beginning);
      clearTimeout(whole);
      outer?.removeEventListener("abort", onAbort);
    };

    let response: IncomingMessage | undefined;
    let redirected = false;
    try {
      for (let hop = 0; ; hop += 1) {
        const host = hostOf(url);
        // Neither comes back once a hop leaves: the host it reached chooses
        // every later hop, the way back included.
        if (host !== listed) allowed = false;
        if (url.origin !== first.origin) {
          for (const name of credentialHeaders) headers.delete(name);
        }
        if (!allowed && isPrivate(host)) throw new RefusedAddress(hop);
        const sent = new Headers(headers);
        if (body !== undefined) {
          sent.set("content-length", String(body.bytes.byteLength));
        }
        const protocol = url.protocol as "http:" | "https:";
        try {
          response = await new Promise<IncomingMessage>((done, fail) => {
            const request = (
              protocol === "https:" ? transport.https : transport.http
            )(url, {
              method,
              headers: Object.fromEntries(sent),
              agent: (allowed ? agents.allowed : agents.guarded)[protocol],
              signal: stop.signal,
            });
            request.once("response", done);
            request.once("error", fail);
            request.end(body?.bytes);
          });
        } catch (error) {
          if (stop.signal.aborted) throw why;
          if (error instanceof RefusedAddress) throw new RefusedAddress(hop);
          if (refusedHere(error)) throw new SandboxRefused(hop);
          throw new TypeError("fetch failed", { cause: error });
        }
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (!redirects.has(status) || location === undefined) break;
        if (mode === "manual") break;
        response.destroy();
        if (mode === "error") throw new FetchRefused("redirect", hop);
        if (hop >= maxRedirects) {
          throw new FetchRefused("too_many_redirects", hop + 1);
        }
        const parsed = URL.parse(location, url.href);
        if (parsed === null) throw new FetchRefused("not_web", hop + 1);
        const next = checked(parsed, allowHttp, hop + 1);
        init.onRedirect?.(next, status);
        if (
          (status === 303 && method !== "HEAD") ||
          ((status === 301 || status === 302) && method === "POST")
        ) {
          method = "GET";
          body = undefined;
          for (const name of bodyHeaders) headers.delete(name);
        }
        if (body !== undefined && next.origin !== url.origin) {
          throw new FetchRefused("body", hop + 1);
        }
        url = next;
        redirected = true;
      }
      clearTimeout(beginning);
      answered = true;
      const status = response.statusCode ?? 0;
      if (status < 200 || status > 599) {
        throw new TypeError("fetch failed", {
          cause: new Error(`an answer with the status ${String(status)}`),
        });
      }
      let headersAnswered: Headers;
      try {
        headersAnswered = headersOf(response);
      } catch (error) {
        throw new TypeError("fetch failed", { cause: error });
      }
      let stream: ReadableStream<Uint8Array> | null = null;
      if (withoutBody.has(status) || method === "HEAD") {
        response.destroy();
        settle();
      } else {
        const declared = response.headers["content-length"];
        if (
          declared !== undefined &&
          /^\d+$/.test(declared) &&
          Number(declared) > maxBytes
        ) {
          throw new BodyTooLarge(maxBytes);
        }
        const decoders = decompress
          ? decodersFor(response.headers["content-encoding"])
          : [];
        stream = bodyOf(
          response,
          decoders,
          maxBytes,
          stop.signal,
          settle,
          () => (stop.signal.aborted ? why : undefined),
        );
      }
      let made: Response;
      try {
        made = new Response(stream, {
          status,
          statusText: response.statusMessage ?? "",
          headers: headersAnswered,
        });
      } catch {
        made = new Response(stream, { status, headers: headersAnswered });
      }
      return Object.defineProperties(made, {
        url: { value: url.href },
        redirected: { value: redirected },
      });
    } catch (error) {
      settle();
      response?.destroy();
      throw error;
    }
  };
}

function bodyOf(
  response: IncomingMessage,
  decoders: readonly Transform[],
  maxBytes: number,
  stop: AbortSignal,
  settle: () => void,
  stopped: () => unknown,
): ReadableStream<Uint8Array> {
  const out = new PassThrough();
  const flowing = pipeline(
    [
      response,
      counted(maxBytes),
      ...decoders.flatMap((decoder) => [decoder, counted(maxBytes)]),
      out,
    ],
    { signal: stop },
  );
  flowing.then(settle, settle);
  const chunks = out[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await chunks.next();
          if (next.done === true) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          controller.error(stopped() ?? error);
        }
      },
      cancel() {
        settle();
        response.destroy();
        out.destroy();
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Fetches a web address as `fetch` does, refusing what a connector must not
 * reach. Each address, the first and every redirect's, is checked: a host that
 * is, or resolves as it connects to, this machine or a private network is
 * refused with `RefusedAddress` unless the owner allowed it in `privateHosts`.
 *
 * Unless `allowHttp`, it sends only `https`, a redirect to `http` included. It
 * sends `Authorization` and `Cookie` only until a redirect leaves the first
 * address's origin, refuses a redirect that would take the request's body to
 * another, and caps the answer and the time as `GuardedRequest` says.
 *
 * A connection to a loopback address that the operating system refused rejects
 * with `SandboxRefused`; any other failed connection with a `TypeError` whose
 * `cause` is the error.
 */
export const guardedFetch = guardedFetcher({
  http: httpRequest,
  https: httpsRequest,
});

/** A provider address as `providerAddress` read it. */
export interface ProviderAddress {
  readonly url: URL;
  /**
   * The `guardedFetch` options that reach it: for an address on this machine,
   * its host allowed, and `http` where the address is `http`.
   */
  readonly reach: {
    readonly privateHosts: PrivateHosts;
    readonly allowHttp: boolean;
  };
}

const thisMachine = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Reads the setting that names a vendor's address: one at `origin`, with no
 * credentials, query or fragment. Throws `SettingsRefused`, naming `setting`
 * and `origin`, for anything else.
 *
 * Where `MARFA_CONNECTOR_STAND_INS=1` is in the process's environment, it also
 * takes `http` or `https` on this machine, for a test's stand-in.
 *
 * `origin` is a constant in the connector's code, such as
 * `https://api.example.com`, never a value read from Marfa.
 *
 * Spread `reach` into each `guardedFetch` to the address.
 */
export function providerAddress(
  value: string,
  setting: string,
  origin: string,
): ProviderAddress {
  const vendor = new URL(origin).origin;
  const url = URL.parse(value);
  const local =
    process.env["MARFA_CONNECTOR_STAND_INS"] === "1" &&
    url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    thisMachine.has(url.hostname);
  if (
    url === null ||
    !(local || (url.protocol === "https:" && url.origin === vendor)) ||
    url.username !== "" ||
    url.password !== "" ||
    /[?#]/.test(url.href)
  ) {
    throw new SettingsRefused(
      `${setting} must be an address at ${vendor}, without credentials, a query or a fragment`,
    );
  }
  return {
    url,
    reach: {
      privateHosts: issued(local ? [hostOf(url)] : []),
      allowHttp: url.protocol === "http:",
    },
  };
}
