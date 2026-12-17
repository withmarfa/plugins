import { Unreachable } from "@withmarfa/connector";
import type { Pacer } from "@withmarfa/connector/pacer";
import { pacerFor, type Budget } from "./pacing.js";

export function endpoint(value = "https://readwise.io/api/v2/"): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(local && url.protocol === "http:"))
  ) {
    throw new Error(
      "readwise_api_url must use HTTPS (or local HTTP for tests), without credentials, query or fragment",
    );
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}
/** The API as messages name it, and the scope a rate limit or a refused token waits on. */
export type Api = "Reader" | "Readwise" | "Readwise Books";
export class ReadwiseThrottleError extends Error {}
export class RateLimited extends ReadwiseThrottleError {
  constructor(
    readonly until: string,
    readonly api: Api = "Readwise",
  ) {
    super(`Readwise rate limit: retry after ${until}`);
  }
}
export class ReadwiseAuthorizationError extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly api: Api = "Readwise",
  ) {
    super(`Readwise request failed (HTTP ${String(status)})`);
  }
}
export class InvalidCursor extends Error {
  constructor() {
    super("Readwise rejected the export page cursor");
  }
}
/** A read that gave no answer to use, which says nothing of what Readwise holds. */
export class ReadFailed extends Error {}
export interface ReadwiseHttpOptions {
  timeoutMs?: number;
  maxBytes?: number;
  waitUntil?: (retryAt: string) => Promise<void>;
  pacer?: Pacer;
}
export class ReadwiseHttp {
  protected readonly base: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly waitUntil: ((retryAt: string) => Promise<void>) | undefined;
  private readonly pacer: Pacer;
  constructor(
    base: string,
    private readonly token: string,
    private readonly signal: AbortSignal,
    private readonly budget: Budget,
    options: ReadwiseHttpOptions = {},
  ) {
    this.base = endpoint(base);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
    this.waitUntil = options.waitUntil;
    this.pacer = options.pacer ?? pacerFor(token, budget);
  }
  private get api(): Api {
    if (this.budget.endsWith("-read")) return "Readwise Books";
    return this.budget === "export" ? "Readwise" : "Reader";
  }
  protected async get<T>(
    url: URL,
    parse: (body: unknown) => T,
    { hasCursor = false, allowMissing = false } = {},
  ): Promise<T> {
    try {
      const response = await this.paced(url);
      return parse(await this.read(response, hasCursor, allowMissing));
    } catch (error) {
      this.signal.throwIfAborted();
      if (
        error instanceof ReadwiseThrottleError ||
        error instanceof ReadwiseAuthorizationError ||
        error instanceof InvalidCursor ||
        error instanceof Unreachable
      )
        throw error;
      throw new ReadFailed(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }
  private async paced(url: URL): Promise<Response> {
    const waitUntil = this.waitUntil;
    try {
      return await this.pacer.run(() => this.send(url), {
        signal: this.signal,
        ...(waitUntil !== undefined && {
          waitUntil: async (retryAt: string): Promise<void> => {
            try {
              await waitUntil(retryAt);
            } catch (cause) {
              this.signal.throwIfAborted();
              throw new ReadwiseThrottleError(
                "Readwise rate-limit wait failed",
                { cause },
              );
            }
          },
        }),
      });
    } catch (error) {
      if (
        error instanceof Unreachable &&
        error.requestNotApplied === true &&
        error.retryAt !== undefined
      )
        throw new RateLimited(error.retryAt, this.api);
      throw error;
    }
  }
  private send(url: URL): Promise<Response> {
    return fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Token ${this.token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.any([
        this.signal,
        AbortSignal.timeout(this.timeoutMs),
      ]),
    });
  }
  private async read(
    response: Response,
    hasCursor: boolean,
    allowMissing: boolean,
  ): Promise<unknown> {
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new ReadwiseAuthorizationError(response.status, this.api);
    }
    if (allowMissing && response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (
      !response.ok &&
      !(hasCursor && [400, 404, 422].includes(response.status))
    ) {
      await response.body?.cancel();
      throw new Error(
        `Readwise request failed (HTTP ${String(response.status)})`,
      );
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader !== undefined) {
      try {
        for (;;) {
          const result = await reader.read();
          if (result.done) break;
          const value: unknown = result.value;
          if (!(value instanceof Uint8Array))
            throw new Error("Readwise returned an invalid response chunk");
          size += value.byteLength;
          if (size > this.maxBytes)
            throw new Error("Readwise response exceeds the size limit");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (
      hasCursor &&
      response.status === 400 &&
      /^Invalid format on 'pageCursor'\.?$/.test(text.trim())
    )
      throw new InvalidCursor();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(
        `Readwise returned invalid JSON (HTTP ${String(response.status)})`,
      );
    }
    if (!response.ok) {
      const detail =
        typeof body === "object" &&
        body !== null &&
        "detail" in body &&
        typeof body.detail === "string"
          ? body.detail
          : "";
      if (
        hasCursor &&
        /(?:invalid|expired|unknown|unrecognized).{0,30}(?:page.?cursor|cursor)|(?:page.?cursor|cursor).{0,30}(?:invalid|expired|unknown|unrecognized)/i.test(
          detail,
        )
      )
        throw new InvalidCursor();
      throw new Error(
        `Readwise request failed (HTTP ${String(response.status)})`,
      );
    }
    return body;
  }
}
