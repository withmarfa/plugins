import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const keyPrefix = "mab1_";
const keyLength = 48;
const keyBytes = 32;

export const defaultPort = 47219;
export const lowestPort = 1024;
export const highestPort = 65535;

/** The key's 32 bytes, or `undefined` for any other spelling of a key. */
export function keyBytesOf(key: string): Buffer | undefined {
  if (key.length !== keyLength || !key.startsWith(keyPrefix)) return undefined;
  const body = key.slice(keyPrefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
  const bytes = Buffer.from(body, "base64url");
  return bytes.length === keyBytes && bytes.toString("base64url") === body
    ? bytes
    : undefined;
}

export function isPort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= lowestPort &&
    port <= highestPort
  );
}

export function isPluginName(plugin: string): boolean {
  return /^[a-z0-9-]{1,64}$/.test(plugin);
}

/**
 * Whether the bridge routes the target as written: it refuses `%`, `..`, `//`,
 * `#` and `\`, and `fetch` sends a target only as the URL parser spells it, so
 * one the parser would change never matches its signature.
 */
export function isTarget(target: string): boolean {
  if (!target.startsWith("/") || /[%#\\]|\.\.|\/\//.test(target)) return false;
  try {
    const url = new URL(target, "http://127.0.0.1");
    return url.pathname + url.search === target;
  } catch {
    return false;
  }
}

export function bodyHash(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export function canonicalRequest(request: {
  readonly method: string;
  readonly target: string;
  readonly ts: string;
  readonly nonce: string;
  readonly body: Uint8Array;
}): string {
  return [
    "v1",
    request.method,
    request.target,
    request.ts,
    request.nonce,
    bodyHash(request.body),
  ].join("\n");
}

export function canonicalResponse(response: {
  readonly nonce: string;
  readonly status: number;
  readonly body: Uint8Array;
}): string {
  return [
    "v1-response",
    response.nonce,
    String(response.status),
    bodyHash(response.body),
  ].join("\n");
}

export function sign(key: Uint8Array, canonical: string): string {
  return createHmac("sha256", key).update(canonical).digest("base64url");
}

export function authorization(request: {
  readonly plugin: string;
  readonly ts: string;
  readonly nonce: string;
  readonly sig: string;
}): string {
  return `MarfaBridge v1 plugin=${request.plugin}, ts=${request.ts}, nonce=${request.nonce}, sig=${request.sig}`;
}

/**
 * Whether a `MarfaBridge-Signature` header value holds the signature `sign`
 * gives for this canonical response, compared in constant time.
 */
export function responseSigned(
  key: Uint8Array,
  canonical: string,
  header: string | null,
): boolean {
  const match =
    header === null ? null : /^v1 ([A-Za-z0-9_-]{43})$/.exec(header);
  const given = match?.[1];
  if (given === undefined) return false;
  const have = Buffer.from(given, "base64url");
  const want = Buffer.from(sign(key, canonical), "base64url");
  return (
    have.length === want.length &&
    have.toString("base64url") === given &&
    timingSafeEqual(have, want)
  );
}
