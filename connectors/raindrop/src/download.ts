import {
  BodyTooLarge,
  FetchRefused,
  guardedFetch,
  SandboxRefused,
  type ProviderAddress,
} from "@withmarfa/connector/fetch";
import { RefusedAddress } from "@withmarfa/connector/network";

const headerMs = 30_000;
const idleMs = 60_000;
const maxRedirects = 3;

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

const thisMachine = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Not https is refused, except between two addresses on this machine, which a test's stand-in is.
function usable(url: URL, api: ProviderAddress): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      api.url.protocol === "http:" &&
      thisMachine.has(url.hostname))
  );
}

export interface Fetched {
  readonly body: ReadableStream<Uint8Array>;
  readonly type: string | undefined;
}

export interface DownloadOptions {
  /** A private host is reached only where it is the API's own. */
  readonly api: ProviderAddress;
  readonly max: number;
  readonly signal: AbortSignal;
  readonly headerMs?: number;
  readonly idleMs?: number;
  readonly onError?: (error: Error) => void;
}

export async function download(
  link: string,
  options: DownloadOptions,
): Promise<Fetched> {
  const url = URL.parse(link);
  if (url === null || !usable(url, options.api)) {
    throw new StorageFailed("the address is not usable");
  }
  let response: Response;
  try {
    response = await guardedFetch(url, {
      signal: options.signal,
      ...options.api.reach,
      maxBytes: options.max,
      firstByteMs: options.headerMs ?? headerMs,
      timeoutMs: Infinity,
      maxRedirects,
      decompress: false,
      onRedirect: (to) => {
        if (!usable(to, options.api)) {
          throw new StorageFailed("the address is not usable");
        }
      },
    });
  } catch (error) {
    if (
      options.signal.aborted ||
      error instanceof StorageFailed ||
      error instanceof BodyTooLarge
    ) {
      throw error;
    }
    if (error instanceof SandboxRefused) throw new StorageFailed(error.message);
    if (error instanceof FetchRefused) {
      throw new StorageFailed(
        error.reason === "too_many_redirects"
          ? "too many redirects"
          : "the address is not usable",
      );
    }
    if (error instanceof RefusedAddress) {
      throw new StorageFailed("the address is not usable");
    }
    throw new StorageFailed("the storage host did not answer");
  }
  const status = response.status;
  if ([400, 401, 403, 410].includes(status)) {
    await response.body?.cancel();
    throw new StorageRefused(status);
  }
  if (status < 200 || status >= 300) {
    await response.body?.cancel();
    throw new StorageFailed(`the storage host answered ${String(status)}`);
  }
  return received(response, options);
}

// The body is within `options.max`: the kit's guarded fetch caps it there.
export function received(
  response: Response,
  options: DownloadOptions,
): Fetched {
  if (response.body === null) {
    throw new StorageFailed("the answer has no body");
  }
  return {
    body: limited(response.body, options.idleMs ?? idleMs, options.onError),
    type: typeOf(response.headers.get("content-type")),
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
  idle: number,
  onError?: (error: Error) => void,
): ReadableStream<Uint8Array> {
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
        controller.enqueue(next.value);
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof BodyTooLarge) onError?.(error);
        controller.error(error);
      }
    },
    cancel(reason) {
      stop(reason instanceof Error ? reason : new Error("cancelled"));
    },
  });
}
