import {
  FetchRefused,
  guardedFetch,
  SandboxRefused,
} from "@withmarfa/connector/fetch";
import type { PrivateHosts } from "@withmarfa/connector/network";
import { Readable } from "node:stream";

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
    if (at instanceof FetchRefused || at instanceof SandboxRefused) {
      return at.message;
    }
    const code = (at as NodeJS.ErrnoException).code;
    if (typeof code === "string")
      return `${plainly[code] ?? "it failed"} (${code})`;
  }
  return error instanceof Error && error.constructor === Error
    ? error.message
    : "the cause was not given";
}

const permanent = new Set([301, 308]);

interface Reached {
  response: Response;
  moved: boolean;
  // Where the first hop's permanent redirect pointed, which may redirect again.
  movedTo?: string;
}

interface Reach {
  readonly agent: string;
  readonly maxBytes: number;
  readonly maxRedirects: number;
  readonly firstByteMs?: number;
  readonly timeoutMs: number;
  readonly decompress: boolean;
}

// The credentials a listed address carries go to its own origin alone, as Basic authorization.
async function reach(
  configured: string,
  headers: Readonly<Record<string, string>>,
  privateHosts: PrivateHosts | undefined,
  signal: AbortSignal,
  how: Reach,
): Promise<Reached> {
  const start = new URL(configured);
  const credentials =
    start.username !== "" || start.password !== ""
      ? `Basic ${Buffer.from(`${decodeURIComponent(start.username)}:${decodeURIComponent(start.password)}`).toString("base64")}`
      : undefined;
  start.username = "";
  start.password = "";
  let hop = 0;
  let moved = false;
  let movedTo: string | undefined;
  const response = await guardedFetch(start, {
    headers: {
      ...headers,
      "User-Agent": how.agent,
      ...(credentials !== undefined && { Authorization: credentials }),
    },
    signal,
    privateHosts,
    allowHttp: true,
    maxBytes: how.maxBytes,
    maxRedirects: how.maxRedirects,
    ...(how.firstByteMs !== undefined && { firstByteMs: how.firstByteMs }),
    timeoutMs: how.timeoutMs,
    decompress: how.decompress,
    onRedirect: (to, status) => {
      if (hop === 0 && permanent.has(status)) {
        moved = true;
        movedTo = to.href;
      }
      hop += 1;
    },
  });
  return { response, moved, ...(movedTo !== undefined && { movedTo }) };
}

export interface Answer {
  status: number;
  headers: Headers;
  bytes?: Uint8Array;
  url: string;
  moved: boolean;
  // Where the first hop's permanent redirect pointed, which may redirect again.
  movedTo?: string;
}

export async function getFeed(
  configured: string,
  headers: Readonly<Record<string, string>>,
  privateHosts: PrivateHosts | undefined,
  signal: AbortSignal,
  { maxBytes = maxFeedBytes, userAgent: agent = userAgent }: GetOptions = {},
): Promise<Answer> {
  const { response, ...reached } = await reach(
    configured,
    headers,
    privateHosts,
    signal,
    {
      agent,
      maxBytes,
      maxRedirects,
      timeoutMs: fetchTimeoutMs,
      decompress: true,
    },
  );
  const answer = { status: response.status, headers: response.headers };
  if (response.status !== 200) {
    await response.body?.cancel();
    return { ...answer, url: response.url, ...reached };
  }
  return {
    ...answer,
    bytes: new Uint8Array(await response.arrayBuffer()),
    url: response.url,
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
  /** Redirects followed before the kit refuses the next; the RSS limit by default. */
  maxRedirects?: number;
}

export interface Streamed {
  status: number;
  headers: Headers;
  /** The body of a 200 answer; it fails with the kit's `BodyTooLarge` past `maxBytes`. */
  body?: Readable;
  url: string;
  moved: boolean;
}

// The body is not timed as a whole: a caller times its reading.
export async function streamFrom(
  configured: string,
  headers: Readonly<Record<string, string>>,
  privateHosts: PrivateHosts | undefined,
  signal: AbortSignal,
  {
    maxBytes,
    firstByteMs,
    userAgent: agent = userAgent,
    decode = false,
    maxRedirects: redirectLimit = maxRedirects,
  }: StreamOptions,
): Promise<Streamed> {
  const { response, moved } = await reach(
    configured,
    headers,
    privateHosts,
    signal,
    {
      agent,
      maxBytes,
      maxRedirects: redirectLimit,
      firstByteMs,
      timeoutMs: Infinity,
      decompress: decode,
    },
  );
  const answer = {
    status: response.status,
    headers: response.headers,
    url: response.url,
    moved,
  };
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    return answer;
  }
  return {
    ...answer,
    body: Readable.fromWeb(response.body),
  };
}
