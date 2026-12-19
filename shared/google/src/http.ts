import {
  BodyTooLarge,
  FetchTimedOut,
  guardedFetch,
  type GuardedRequest,
} from "@withmarfa/connector/fetch";
import { classify, GoogleError } from "./errors.js";
import type { Settings } from "./endpoints.js";

// So a broken peer cannot fill memory.
export const largest = 16 * 1024 * 1024;

const tooLarge = (): GoogleError =>
  new GoogleError(
    "Google's answer is larger than this connector reads",
    "passing",
  );

// `send` caps the body at `largest`.
async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    if (error instanceof BodyTooLarge) throw tooLarge();
    throw error;
  }
}

/** What a request to Google may carry; the client sets the rest. */
export type GoogleRequest = Pick<
  GuardedRequest,
  "method" | "headers" | "body" | "signal"
>;

export async function send(
  settings: Settings,
  signal: AbortSignal,
  what: string,
  url: string,
  init: GoogleRequest,
): Promise<Response> {
  try {
    return await guardedFetch(url, {
      ...init,
      ...settings.reach,
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
      timeoutMs: settings.timeoutMs,
      maxBytes: largest,
    });
  } catch (cause) {
    // The run stopping is its own, not a failure of Google's.
    signal.throwIfAborted();
    if (cause instanceof BodyTooLarge) throw tooLarge();
    throw new GoogleError(
      cause instanceof FetchTimedOut
        ? `${what} did not answer within ${String(Math.round(settings.timeoutMs / 1000))} seconds`
        : `${what} could not be reached`,
      "passing",
      { cause },
    );
  }
}

// A 401 sends once more with a token that replaces the refused one.
export async function sendAuthorized(
  settings: Settings,
  signal: AbortSignal,
  tokenFor: (stale: string | undefined) => Promise<string>,
  url: URL,
  init: GoogleRequest,
): Promise<Response> {
  let stale: string | undefined;
  for (let attempt = 0; ; attempt += 1) {
    const token = await tokenFor(stale);
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await send(settings, signal, "Google", url.toString(), {
      ...init,
      headers,
    });
    if (response.status !== 401 || attempt > 0) return response;
    await response.body?.cancel();
    stale = token;
  }
}

export async function parseJson(
  settings: Settings,
  response: Response,
): Promise<unknown> {
  const text = await readText(response);
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    if (response.ok) {
      throw new GoogleError(
        "Google answered something that is not JSON",
        "passing",
        { status: response.status },
      );
    }
  }
  if (!response.ok) {
    throw classify(
      response.status,
      body,
      response.headers.get("Retry-After"),
      settings.now(),
    );
  }
  return body;
}
