import { Refused, Unreachable } from "@withmarfa/connector";
import { guardedFetch, SandboxRefused } from "@withmarfa/connector/fetch";
import { ReadwiseAuthorizationError, type Api, type Reach } from "./http.js";
import { pacerFor, type Budget } from "./pacing.js";

export interface WriteVendor {
  readonly name: Api;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly reach: Reach;
}

/** The vendor answered and did not take the write, so nothing of it is uncertain. */
export class WriteRefused extends Refused {
  constructor(
    vendor: string,
    readonly status: number,
    readonly answer: unknown,
  ) {
    super(
      status === 404
        ? `${vendor} no longer has this, so the change stays in Marfa`
        : `${vendor} write refused (HTTP ${String(status)})`,
    );
  }
}

export type Method = "POST" | "PATCH" | "DELETE";

export interface Written {
  readonly status: number;
  readonly body: unknown;
}

const answerLimit = 1024 * 1024;

export async function sendWrite(
  vendor: WriteVendor,
  budget: Budget,
  method: Method,
  url: URL,
  body?: unknown,
): Promise<Written> {
  const { name } = vendor;
  let response: Response;
  try {
    response = await pacerFor(vendor.token, budget).run(
      async () => {
        try {
          return await guardedFetch(url, {
            ...vendor.reach,
            method,
            headers: {
              Authorization: `Token ${vendor.token}`,
              Accept: "application/json",
              ...(body !== undefined && { "Content-Type": "application/json" }),
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
            redirect: "manual",
            signal: vendor.signal,
            timeoutMs: 30_000,
          });
        } catch (error) {
          throw new Unreachable(
            error instanceof SandboxRefused
              ? `${name} was not asked, because ${error.message}, so it is tried again next run`
              : `${name} write response was lost, so it is tried again next run`,
          );
        }
      },
      { signal: vendor.signal },
    );
  } catch (error) {
    if (
      error instanceof Unreachable &&
      error.requestNotApplied === true &&
      error.retryAt !== undefined
    )
      throw new Unreachable(`${name} rate limit`, {
        scope: name,
        retryAt: error.retryAt,
        requestNotApplied: true,
      });
    throw error;
  }
  const { status } = response;
  if (method === "DELETE" && [204, 404].includes(status)) {
    await response.body?.cancel();
    return { status, body: undefined };
  }
  if (status === 401 || status === 403) {
    await response.body?.cancel();
    throw status === 401
      ? new ReadwiseAuthorizationError(status, name)
      : new Forbidden(
          `${name} does not let this access token write (HTTP 403)`,
          { scope: name },
        );
  }
  if (status >= 500) {
    await response.body?.cancel();
    throw new Unreachable(`${name} write uncertain (HTTP ${String(status)})`);
  }
  if (!response.ok)
    throw new WriteRefused(
      name,
      status,
      await read(response).catch(() => undefined),
    );
  if (![200, 201].includes(status)) {
    await response.body?.cancel();
    throw new Unreachable(
      `${name} write returned an unrecognized success status`,
    );
  }
  try {
    return { status, body: await read(response) };
  } catch {
    throw unreadable(name);
  }
}

class Forbidden extends Unreachable {}

/** What the outbound journal is told of a write that made nothing. The kit takes it only with a deadline, here one long past. */
export const nothingMade = {
  retryAt: new Date(0).toISOString(),
  requestNotApplied: true,
} as const;

/** Awaits a create kept in the outbound journal. One refused for its token made nothing, so what is like it is never taken for its work; the next request of a refused token stops the run. */
export async function journaled<T>(scope: Api, create: Promise<T>): Promise<T> {
  try {
    return await create;
  } catch (error) {
    if (
      !(error instanceof ReadwiseAuthorizationError) &&
      !(error instanceof Forbidden)
    )
      throw error;
    throw new Unreachable(error.message, { scope, ...nothingMade });
  }
}

export function unreadable(name: string): Unreachable {
  return new Unreachable(
    `${name} write returned an unreadable confirmation, so it is tried again next run`,
  );
}

async function read(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    if (reader !== undefined)
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const value: unknown = next.value;
        if (!(value instanceof Uint8Array)) throw new Error("invalid chunk");
        length += value.byteLength;
        if (length > answerLimit) throw new Error("too large");
        parts.push(value);
      }
    return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
}
