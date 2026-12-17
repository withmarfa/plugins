import { classify, GoogleError } from "./errors.js";
import type { Settings } from "./endpoints.js";

// So a broken peer cannot fill memory.
export const largest = 16 * 1024 * 1024;

export async function readText(
  response: Response,
  limit: number,
): Promise<string> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
    response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        throw new GoogleError(
          "Google's answer is larger than this connector reads",
          "passing",
        );
      }
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function send(
  settings: Settings,
  signal: AbortSignal,
  what: string,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const limit = AbortSignal.timeout(settings.timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.any([
        signal,
        limit,
        ...(init.signal ? [init.signal] : []),
      ]),
    });
  } catch (cause) {
    // The run stopping is its own, not a failure of Google's.
    signal.throwIfAborted();
    throw new GoogleError(
      limit.aborted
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
  init: RequestInit,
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
  const text = await readText(response, largest);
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
