import type { PrivateHosts } from "@withmarfa/connector/network";
import { createHash } from "node:crypto";
import { getFeed, type GetOptions } from "./fetch.js";

export function hashed(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 32);
}

// A port names another server and stays. Only the host is lowercased: a path is
// case-sensitive.
export function canonicalFeedUrl(feedUrl: string): string {
  const url = new URL(feedUrl.trim());
  const host = url.host.replace(/^www\./, "");
  return `${host}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

export function feedKey(feedUrl: string, name?: string): string {
  return name === undefined
    ? hashed(`feed-url:${canonicalFeedUrl(feedUrl)}`)
    : hashed(`feed-name:${name}`);
}

export interface Validators {
  etag?: string;
  last_modified?: string;
}

export type Fetched =
  | {
      status: 200;
      bytes: Uint8Array;
      contentType: string | null;
      validators: Validators;
      url: string;
      moved: boolean;
      movedTo?: string;
    }
  | { status: number; moved: boolean; movedTo?: string };

/** A validator is echoed back verbatim; past this a server is not using it
 *  as one, and it is not kept. */
const maxValidatorLength = 1024;

function sniffed(bytes: Uint8Array): string | undefined {
  const [a, b, c, d] = bytes;
  if (a === 0xef && b === 0xbb && c === 0xbf) return "utf-8";
  if (a === 0xfe && b === 0xff) return "utf-16be";
  if (a === 0xff && b === 0xfe) return "utf-16le";
  if (a === 0x3c && b === 0x00 && c === 0x3f && d === 0x00) return "utf-16le";
  if (a === 0x00 && b === 0x3c && c === 0x00 && d === 0x3f) return "utf-16be";
  return undefined;
}

// Precedence per XML's media types (RFC 7303): byte order mark, Content-Type
// charset, XML declaration, then UTF-8.
export function decodeFeed(
  bytes: Uint8Array,
  contentType: string | null,
): string {
  const header = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "")?.[1];
  const declared = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([^"']+)["']/.exec(
    new TextDecoder("latin1").decode(bytes.subarray(0, 1024)),
  )?.[1];
  // A declaration read from single-byte text cannot be true of UTF-16 or
  // UTF-32, whatever it says; generators write one out of habit.
  const declaration =
    declared !== undefined && /^utf-?(16|32)/i.test(declared)
      ? undefined
      : declared;
  for (const label of [sniffed(bytes), header, declaration]) {
    if (label === undefined) continue;
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // Not an encoding this platform knows; the next source may name one.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export async function fetchFeed(
  feed: { url: string },
  validators: Validators | undefined,
  allowed: PrivateHosts | undefined,
  signal: AbortSignal,
  options?: GetOptions,
): Promise<Fetched> {
  const headers: Record<string, string> = {
    Accept:
      "application/atom+xml, application/rss+xml, application/feed+json, application/xml;q=0.9, */*;q=0.8",
  };
  if (validators?.etag !== undefined)
    headers["If-None-Match"] = validators.etag;
  if (validators?.last_modified !== undefined) {
    headers["If-Modified-Since"] = validators.last_modified;
  }
  const answer = await getFeed(feed.url, headers, allowed, signal, options);
  if (answer.bytes === undefined) {
    return {
      status: answer.status,
      moved: answer.moved,
      ...(answer.movedTo !== undefined && { movedTo: answer.movedTo }),
    };
  }
  const header = (name: string): string | undefined =>
    answer.headers.get(name) ?? undefined;
  const kept = (name: string): string | undefined => {
    const value = header(name);
    return value !== undefined && value.length <= maxValidatorLength
      ? value
      : undefined;
  };
  const etag = kept("etag");
  const lastModified = kept("last-modified");
  return {
    status: 200,
    bytes: answer.bytes,
    contentType: header("content-type") ?? null,
    validators: {
      ...(etag !== undefined && { etag }),
      ...(lastModified !== undefined && { last_modified: lastModified }),
    },
    url: answer.url,
    moved: answer.moved,
    ...(answer.movedTo !== undefined && { movedTo: answer.movedTo }),
  };
}
