import {
  guardHost,
  hostOf,
  isPrivate,
  RefusedAddress,
} from "@withmarfa/connector/network";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { PassThrough, type Readable, type Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const fetchTimeoutMs = 60_000;

// Applied to the bytes on the wire and to the decompressed bytes, so a compressed bomb stops where a plain body would. Large podcast feeds run to about 20 MiB.
export const maxFeedBytes = 24 * 1024 * 1024;

export const maxRedirects = 5;

export const userAgent = "MarfaRSS (+https://github.com/withmarfa/plugins)";

export interface GetOptions {
  /** Bytes allowed on the wire and again once decompressed. */
  maxBytes?: number;
  userAgent?: string;
}

export class TooLarge extends Error {
  override name = "TooLarge";
}

export class TooManyRedirects extends Error {
  override name = "TooManyRedirects";
}

const plainly: Record<string, string> = {
  ECONNREFUSED: "its server refused the connection",
  ECONNRESET: "its server closed the connection before answering",
  ENOTFOUND: "its host was not found",
  EAI_AGAIN: "its host could not be looked up for now",
  EHOSTUNREACH: "its host could not be reached",
  ENETUNREACH: "its network could not be reached",
  ETIMEDOUT: "its server did not answer in time",
  CERT_HAS_EXPIRED: "its certificate has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "its certificate is for another host",
  DEPTH_ZERO_SELF_SIGNED_CERT: "its certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN: "its certificate is not one this machine trusts",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:
    "its certificate is not one this machine trusts",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
    "its certificate is not one this machine trusts",
};

// From the error's code, never its message, which a transport may write the address into.
export function failureOf(error: unknown): string {
  for (
    let at: unknown = error, depth = 0;
    at instanceof Error && depth < 8;
    at = at.cause, depth += 1
  ) {
    if (at.name === "TimeoutError") {
      return `it did not answer within ${String(fetchTimeoutMs / 1000)} seconds`;
    }
    const code = (at as NodeJS.ErrnoException).code;
    if (typeof code === "string")
      return `${plainly[code] ?? "it failed"} (${code})`;
  }
  return error instanceof Error && error.constructor === Error
    ? error.message
    : "the cause was not given";
}

function get(
  url: URL,
  headers: Record<string, string>,
  lookup: LookupFunction | undefined,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((done, fail) => {
    const sent = request(url, {
      headers,
      signal,
      // A pooled socket was connected for another feed, perhaps unguarded.
      agent: false,
      ...(lookup !== undefined && { lookup }),
    });
    sent.once("response", done);
    sent.once("error", fail);
    sent.end();
  });
}

function decoderFor(encoding: string | undefined): Transform | undefined {
  switch (encoding?.trim().toLowerCase() ?? "identity") {
    case "":
    case "identity":
      return undefined;
    case "gzip":
    case "x-gzip":
      return createGunzip();
    case "deflate":
      return createInflate();
    case "br":
      return createBrotliDecompress();
    default:
      throw new Error(`a body in the ${String(encoding)} encoding`);
  }
}

function limited(max: number) {
  return async function* (source: AsyncIterable<Buffer>) {
    let size = 0;
    for await (const chunk of source) {
      size += chunk.byteLength;
      if (size > max) throw new TooLarge();
      yield chunk;
    }
  };
}

function refuseDeclared(response: IncomingMessage, max: number): void {
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) {
    response.destroy();
    throw new TooLarge();
  }
}

function decoderOrDestroy(response: IncomingMessage): Transform | undefined {
  try {
    return decoderFor(response.headers["content-encoding"]);
  } catch (error) {
    response.destroy();
    throw error;
  }
}

async function bodyOf(
  response: IncomingMessage,
  signal: AbortSignal,
  max: number,
): Promise<Uint8Array> {
  refuseDeclared(response, max);
  const decoder = decoderOrDestroy(response);
  const chunks: Buffer[] = [];
  async function kept(source: AsyncIterable<Buffer>): Promise<void> {
    for await (const chunk of source) chunks.push(chunk);
  }
  if (decoder === undefined) {
    await pipeline(response, limited(max), kept, { signal });
  } else {
    await pipeline(response, limited(max), decoder, limited(max), kept, {
      signal,
    });
  }
  return Buffer.concat(chunks);
}

export interface Answer {
  status: number;
  headers: IncomingMessage["headers"];
  bytes?: Uint8Array;
  url: string;
  moved: boolean;
  // Where the first hop's permanent redirect pointed, which may redirect again.
  movedTo?: string;
}

const redirects = new Set([301, 302, 303, 307, 308]);
const permanent = new Set([301, 308]);
const compressed = "gzip, deflate, br";

interface Reached {
  response: IncomingMessage;
  url: string;
  moved: boolean;
  movedTo?: string;
}

// Follows redirects by hand so every hop, the first included, is checked against the private hosts; the credentials a listed address carries go to its own origin alone. Returns the first response that is not a followed redirect, unread.
async function reach(
  configured: string,
  headers: Readonly<Record<string, string>>,
  privateHosts: ReadonlySet<string>,
  signal: AbortSignal,
  agent: string,
  encodings: string,
  ownerTyped: boolean,
  redirectLimit: number,
): Promise<Reached> {
  const start = new URL(configured);
  const credentials =
    start.username !== "" || start.password !== ""
      ? `Basic ${Buffer.from(`${decodeURIComponent(start.username)}:${decodeURIComponent(start.password)}`).toString("base64")}`
      : undefined;
  start.username = "";
  start.password = "";
  start.hash = "";
  const listed = hostOf(start);
  // The owner's leave covers the host they listed and no other, so a public
  // feed cannot redirect onto a host named for another feed. A private address
  // the owner typed is leave too; one a feed's author wrote never is.
  const ownerAllows =
    (ownerTyped && isPrivate(listed)) || privateHosts.has(listed);
  let url = start;
  let moved = false;
  let movedTo: string | undefined;
  for (let hop = 0; ; hop += 1) {
    const host = hostOf(url);
    const allowed = ownerAllows && host === listed;
    const lookup = guardHost(host, allowed, hop);
    let response;
    try {
      response = await get(
        url,
        {
          ...headers,
          "Accept-Encoding": encodings,
          "User-Agent": agent,
          ...(credentials !== undefined &&
            url.origin === start.origin && { Authorization: credentials }),
        },
        lookup,
        signal,
      );
    } catch (error) {
      throw error instanceof RefusedAddress ? new RefusedAddress(hop) : error;
    }
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (redirects.has(status) && location !== undefined) {
      response.destroy();
      if (hop >= redirectLimit) throw new TooManyRedirects();
      const next = new URL(location, url);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error("a redirect to an address that is not http or https");
      }
      next.username = "";
      next.password = "";
      next.hash = "";
      if (hop === 0 && permanent.has(status)) {
        moved = true;
        movedTo = next.href;
      }
      url = next;
      continue;
    }
    return {
      response,
      url: url.href,
      moved,
      ...(movedTo !== undefined && { movedTo }),
    };
  }
}

export async function getFeed(
  configured: string,
  headers: Readonly<Record<string, string>>,
  privateHosts: ReadonlySet<string>,
  outer: AbortSignal,
  { maxBytes = maxFeedBytes, userAgent: agent = userAgent }: GetOptions = {},
): Promise<Answer> {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(fetchTimeoutMs)]);
  const { response, ...reached } = await reach(
    configured,
    headers,
    privateHosts,
    signal,
    agent,
    compressed,
    true,
    maxRedirects,
  );
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    response.destroy();
    return { status, headers: response.headers, ...reached };
  }
  return {
    status,
    headers: response.headers,
    bytes: await bodyOf(response, signal, maxBytes),
    ...reached,
  };
}

export interface StreamOptions {
  /** Bytes the body may hold, checked against the declared length first. */
  maxBytes: number;
  /** Milliseconds allowed, redirects included, until the final response's headers arrive. */
  firstByteMs: number;
  userAgent?: string;
  /** Decompress the body, within `maxBytes` on the wire and again decompressed. Off, the request asks for no compression and the bytes come as sent. */
  decode?: boolean;
  /** Redirects followed before `TooManyRedirects`; the RSS limit by default. */
  maxRedirects?: number;
}

export interface Streamed {
  status: number;
  headers: IncomingMessage["headers"];
  /** The body of a 200 answer; it fails with `TooLarge` past `maxBytes`. */
  body?: Readable;
  url: string;
  moved: boolean;
}

export async function streamFrom(
  configured: string,
  headers: Readonly<Record<string, string>>,
  privateHosts: ReadonlySet<string>,
  outer: AbortSignal,
  {
    maxBytes,
    firstByteMs,
    userAgent: agent = userAgent,
    decode = false,
    maxRedirects: redirectLimit = maxRedirects,
  }: StreamOptions,
): Promise<Streamed> {
  const late = new AbortController();
  const timer = setTimeout(() => {
    late.abort(new DOMException("no first byte", "TimeoutError"));
  }, firstByteMs);
  let reached: Reached;
  try {
    reached = await reach(
      configured,
      headers,
      privateHosts,
      AbortSignal.any([outer, late.signal]),
      agent,
      decode ? compressed : "identity",
      false,
      redirectLimit,
    );
  } finally {
    clearTimeout(timer);
  }
  const { response, url, moved } = reached;
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    response.destroy();
    return { status, headers: response.headers, url, moved };
  }
  refuseDeclared(response, maxBytes);
  const decoder = decode ? decoderOrDestroy(response) : undefined;
  const body = new PassThrough();
  const done =
    decoder === undefined
      ? pipeline(response, limited(maxBytes), body, { signal: outer })
      : pipeline(
          response,
          limited(maxBytes),
          decoder,
          limited(maxBytes),
          body,
          { signal: outer },
        );
  done.catch((error: unknown) => {
    body.destroy(error as Error);
  });
  return { status, headers: response.headers, body, url, moved };
}
