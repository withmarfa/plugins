import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import {
  guardHost,
  hostOf,
  isPrivate,
  RefusedAddress,
} from "@withmarfa/connector/network";

const headerMs = 30_000;
const idleMs = 60_000;
const maxRedirects = 3;

export class TooLarge extends Error {
  override name = "TooLarge";
}

export class StorageRefused extends Error {
  override name = "StorageRefused";
  constructor(readonly status: number) {
    super(`the storage host answered ${String(status)}`);
  }
}

// The message holds no address, which is signed.
export class StorageFailed extends Error {
  override name = "StorageFailed";
}

const local = (url: URL): boolean =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

// Not https is refused, except between two addresses on this machine, which a test's stand-in is.
export function acceptable(link: string, api: string): URL | undefined {
  let url: URL;
  let base: URL;
  try {
    url = new URL(link);
    base = new URL(api);
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.protocol === "https:") {
    return isPrivate(hostOf(url)) ? undefined : url;
  }
  return url.protocol === "http:" && base.protocol === "http:" && local(url)
    ? url
    : undefined;
}

export interface Fetched {
  readonly body: ReadableStream<Uint8Array>;
  readonly type: string | undefined;
}

export interface DownloadOptions {
  readonly api: string;
  readonly max: number;
  readonly signal: AbortSignal;
  readonly headerMs?: number;
  readonly idleMs?: number;
  readonly onError?: (error: Error) => void;
}

function get(
  url: URL,
  lookup: LookupFunction | undefined,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((done, fail) => {
    const sent = send(url, {
      method: "GET",
      headers: { "Accept-Encoding": "identity" },
      signal,
      // A pooled socket was connected for another request, perhaps unguarded.
      agent: false,
      ...(lookup !== undefined && { lookup }),
    });
    sent.once("response", done);
    sent.once("error", fail);
    sent.end();
  });
}

export async function download(
  link: string,
  options: DownloadOptions,
): Promise<Fetched> {
  let at = acceptable(link, options.api);
  for (let hop = 0; ; hop += 1) {
    if (at === undefined) throw new StorageFailed("the address is not usable");
    const limit = new AbortController();
    const timer = setTimeout(() => {
      limit.abort();
    }, options.headerMs ?? headerMs);
    let response: IncomingMessage;
    try {
      // Plain http reaches only this machine, for a test's stand-in.
      const lookup =
        at.protocol === "https:"
          ? guardHost(hostOf(at), false, hop)
          : undefined;
      response = await get(
        at,
        lookup,
        AbortSignal.any([options.signal, limit.signal]),
      );
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (error instanceof RefusedAddress) {
        throw new StorageFailed("the address is not usable");
      }
      throw new StorageFailed("the storage host did not answer");
    } finally {
      clearTimeout(timer);
    }
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location !== undefined) {
      response.destroy();
      if (hop >= maxRedirects) throw new StorageFailed("too many redirects");
      at = acceptable(new URL(location, at).href, options.api);
      continue;
    }
    if ([400, 401, 403, 410].includes(status)) {
      response.destroy();
      throw new StorageRefused(status);
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new StorageFailed(`the storage host answered ${String(status)}`);
    }
    return kept(
      Readable.toWeb(response) as ReadableStream<Uint8Array>,
      response.headers["content-length"] ?? null,
      response.headers["content-type"] ?? null,
      options,
    );
  }
}

export async function received(
  response: Response,
  options: DownloadOptions,
): Promise<Fetched> {
  if (response.body === null) {
    throw new StorageFailed("the answer has no body");
  }
  return kept(
    response.body,
    response.headers.get("content-length"),
    response.headers.get("content-type"),
    options,
  );
}

async function kept(
  body: ReadableStream<Uint8Array>,
  length: string | null,
  type: string | null,
  options: DownloadOptions,
): Promise<Fetched> {
  const declared = Number(length ?? Number.NaN);
  if (Number.isFinite(declared) && declared > options.max) {
    await body.cancel();
    throw new TooLarge("the file is larger than the limit");
  }
  return {
    body: limited(body, options.max, options.idleMs ?? idleMs, options.onError),
    type: typeOf(type),
  };
}

export function typeOf(value: string | null): string | undefined {
  const type = value?.split(";")[0]?.trim().toLowerCase();
  return type !== undefined &&
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)
    ? type
    : undefined;
}

export function limited(
  body: ReadableStream<Uint8Array>,
  max: number,
  idle: number,
  onError?: (error: Error) => void,
): ReadableStream<Uint8Array> {
  let seen = 0;
  let timer: NodeJS.Timeout | undefined;
  const reader = body.getReader();
  const stop = (reason: Error): void => {
    clearTimeout(timer);
    onError?.(reason);
    void reader.cancel(reason).catch(() => undefined);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const waiting = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const reason = new StorageFailed("the transfer stalled");
          // Rejected first: stopping the reader ends its pending read as done,
          // which would pass a cut-off body for a whole one.
          reject(reason);
          stop(reason);
        }, idle);
      });
      try {
        const next = await Promise.race([reader.read(), waiting]);
        clearTimeout(timer);
        if (next.done) {
          controller.close();
          return;
        }
        seen += next.value.length;
        if (seen > max) {
          const reason = new TooLarge("the file is larger than the limit");
          stop(reason);
          controller.error(reason);
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        clearTimeout(timer);
        controller.error(error);
      }
    },
    cancel(reason) {
      stop(reason instanceof Error ? reason : new Error("cancelled"));
    },
  });
}
