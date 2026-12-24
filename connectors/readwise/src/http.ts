import { SettingsRefused, Unreachable } from "@withmarfa/connector";
import {
  BodyTooLarge,
  guardedFetch,
  providerAddress,
  type ProviderAddress,
} from "@withmarfa/connector/fetch";
import type { Pacer } from "@withmarfa/connector/pacer";
import { pacerFor, type Budget } from "./pacing.js";
import { apiOrigin } from "./settings.js";

export function endpoint(
  value = `${apiOrigin}/api/v2/`,
  setting = "readwise_api_url",
): string {
  const { url } = providerAddress(value, setting, apiOrigin);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

export type Reach = ProviderAddress["reach"];

/** The `guardedFetch` options that reach an address `endpoint` read. */
export function reachOf(base: string): Reach {
  return providerAddress(base, "readwise_api_url", apiOrigin).reach;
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
/** A 401 refuses the token itself, which only the owner can mend. A 403 can be one API the account does not have, such as Readwise Books. */
export class ReadwiseAuthorizationError extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly api: Api = "Readwise",
  ) {
    super(
      status === 401
        ? `${api} refused readwise_access_token. Copy the token from Readwise again, and save it with \`marfa plugins secret readwise readwise_access_token\``
        : `${api} does not let this access token read (HTTP 403)`,
      // The run's error says it after the message.
      status === 401 ? { cause: new SettingsRefused("HTTP 401") } : undefined,
    );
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
  protected readonly reach: Reach;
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
    this.reach = reachOf(this.base);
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
        error instanceof BodyTooLarge
          ? "Readwise response exceeds the size limit"
          : error instanceof Error
            ? error.message
            : String(error),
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
    return guardedFetch(url, {
      ...this.reach,
      method: "GET",
      headers: {
        Authorization: `Token ${this.token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: this.signal,
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxBytes,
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
    const text = await response.text();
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
