import { randomBytes } from "node:crypto";
import {
  approveMessage,
  BridgeConflict,
  BridgeNotFound,
  BridgeOutcomeUnknown,
  BridgeRefused,
  BridgeRejected,
  BridgeSnapshotExpired,
  BridgeUnavailable,
  BridgeUnreachable,
  brief,
  NotTheBridge,
  keySetting,
} from "./errors.js";
import {
  authorization,
  canonicalRequest,
  canonicalResponse,
  isPluginName,
  isPort,
  isTarget,
  keyBytesOf,
  responseSigned,
  sign,
} from "./wire.js";

// So a broken or hostile peer cannot fill memory.
export const largestAnswer = 16 * 1024 * 1024;

// The bridge answers `413 too_large` to a longer body before it reads it.
export const largestBody = 64 * 1024;

const requestTimeoutMs = 15_000;

const noBody = new Uint8Array();

type Method = "GET" | "POST";

export interface BridgeOptions {
  /** The plugin's name, as `apple-bridge approve` takes it. */
  readonly plugin: string;
  /** The key `apple-bridge approve` printed. */
  readonly key: string;
  readonly port: number;
  readonly signal: AbortSignal;
  /** Replaces the 15 seconds a request may take. */
  readonly timeoutMs?: number;
  /** Replaces the clock and nonce, so a test can pin a request. */
  readonly now?: () => number;
  readonly nonce?: () => string;
}

export interface Bridge {
  /** The answer's parsed JSON, once its signature has been checked. */
  get(target: string): Promise<unknown>;
  /**
   * Posts `body` as JSON to a write route, and returns the answer's parsed
   * JSON once its signature has been checked.
   *
   * Throws `BridgeOutcomeUnknown` unless a signed answer says whether the
   * write was made, and `BridgeRejected` before sending a body over 64 KiB.
   */
  send(target: string, body: unknown): Promise<unknown>;
}

class TooLarge extends Error {}

async function readBody(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > largestAnswer) {
    await response.body?.cancel().catch(() => undefined);
    throw new TooLarge();
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
    response.body?.getReader();
  if (reader === undefined) return noBody;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > largestAnswer) throw new TooLarge();
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

function parse(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return undefined;
  }
}

function field(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null
    ? Reflect.get(body, name)
    : undefined;
}

function text(body: unknown, name: string): string | undefined {
  const value = field(body, name);
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * A client for the Apple bridge on this Mac, for one run. It signs each request
 * with the plugin's key and trusts an answer only once its signature checks.
 *
 * Throws `BridgeRefused` where the key cannot be used, so the process exits 4.
 * No message holds the key or a request's body.
 */
export function connectBridge(options: BridgeOptions): Bridge {
  const { plugin, key, port, signal } = options;
  if (!isPluginName(plugin)) {
    throw new Error(
      "an Apple bridge plugin is named by 1 to 64 lowercase letters, digits and hyphens",
    );
  }
  if (!isPort(port)) {
    throw new Error(
      "the Apple bridge port is a whole number from 1024 to 65535",
    );
  }
  const secret = keyBytesOf(key);
  if (secret === undefined) {
    throw new BridgeRefused(
      `The ${keySetting} setting is not a key that \`apple-bridge approve\` prints, which starts with mab1_ and is 48 characters. Run \`apple-bridge approve ${plugin} | marfa plugins secret ${plugin} ${keySetting}\`.`,
    );
  }
  const timeoutMs = options.timeoutMs ?? requestTimeoutMs;
  const now = options.now ?? (() => Date.now());
  const nonceOf = options.nonce ?? (() => randomBytes(16).toString("hex"));

  const refused = (): BridgeRefused =>
    new BridgeRefused(approveMessage(plugin, port));

  async function exchange(
    method: Method,
    target: string,
    header: string,
    body: Uint8Array,
  ): Promise<{ response: Response; body: Uint8Array }> {
    const limit = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(
        `http://127.0.0.1:${String(port)}${target}`,
        {
          method,
          headers:
            method === "POST"
              ? { Authorization: header, "Content-Type": "application/json" }
              : { Authorization: header },
          ...(method === "POST" && { body }),
          redirect: "error",
          signal: AbortSignal.any([signal, limit]),
        },
      );
      return { response, body: await readBody(response) };
    } catch (cause) {
      // The run stopping is its own, not the bridge's failure.
      signal.throwIfAborted();
      if (cause instanceof TooLarge) {
        throw new NotTheBridge(
          port,
          "The answer is larger than the 16 MiB this client reads.",
        );
      }
      if (!limit.aborted && isRedirect(cause)) {
        throw new NotTheBridge(port, "The answer is a redirect.");
      }
      // A write that was sent may have been made, whatever ended the wait
      // for its answer.
      if (method === "POST" && !connectionRefused(cause)) {
        throw new BridgeOutcomeUnknown(undefined, { cause });
      }
      throw new BridgeUnreachable(port, { cause });
    }
  }

  function failure(method: Method, status: number, parsed: unknown): Error {
    const code = text(parsed, "error");
    const message = text(parsed, "message");
    if (status === 403 || (status === 401 && code !== "replay")) {
      return message === undefined
        ? refused()
        : new BridgeRefused(brief(message));
    }
    const said =
      message ??
      `The Apple bridge answered ${String(status)}${code === undefined ? "" : ` ${code}`}.`;
    // Only a signed 4xx or 503 says a write was not made.
    if (
      method === "POST" &&
      (status < 400 || status >= 500) &&
      status !== 503
    ) {
      if (status !== 504 || code !== "outcome_unknown")
        return new BridgeOutcomeUnknown();
      const id = text(parsed, "id");
      return new BridgeOutcomeUnknown(
        message,
        id === undefined ? undefined : { id },
      );
    }
    if (status === 409 && code === "conflict") {
      return new BridgeConflict(
        said,
        field(parsed, "reminder"),
        field(parsed, "list"),
      );
    }
    if (status === 409 && code === "snapshot_expired") {
      return new BridgeSnapshotExpired(said);
    }
    if (status === 404) return new BridgeNotFound(said, code ?? "not_found");
    if (status === 422) {
      return new BridgeRejected(
        text(parsed, "code") ?? code ?? "rejected",
        said,
      );
    }
    return new BridgeUnavailable(
      said,
      status === 503
        ? (text(parsed, "reason") ?? "unavailable")
        : (code ?? `status_${String(status)}`),
      field(parsed, "retry") === true || status === 429 || code === "replay",
    );
  }

  const request = async (
    method: Method,
    target: string,
    sent: Uint8Array,
  ): Promise<unknown> => {
    if (!isTarget(target)) {
      throw new Error(
        "an Apple bridge request target starts with / and holds none of %, .., //, # or \\",
      );
    }
    const ts = String(Math.floor(now() / 1000));
    const nonce = nonceOf();
    const sig = sign(
      secret,
      canonicalRequest({ method, target, ts, nonce, body: sent }),
    );
    const { response, body } = await exchange(
      method,
      target,
      authorization({ plugin, ts, nonce, sig }),
      sent,
    );
    const status = response.status;
    const header = response.headers.get("MarfaBridge-Signature");
    if (header === null) {
      if (status === 401 || status === 403) throw refused();
      throw new NotTheBridge(
        port,
        `The answer (${String(status)}) carries no signature.`,
      );
    }
    if (
      !responseSigned(
        secret,
        canonicalResponse({ nonce, status, body }),
        header,
      )
    ) {
      throw new NotTheBridge(
        port,
        `The answer (${String(status)}) carries a signature this plugin's key does not make.`,
      );
    }
    const parsed = parse(body);
    if (status === 200 && parsed !== undefined) return parsed;
    if (status === 200 && method === "GET") {
      throw new BridgeUnavailable(
        "The Apple bridge answered with something that is not JSON.",
        "bad_answer",
      );
    }
    throw failure(method, status, parsed);
  };

  return {
    get: (target) => request("GET", target, noBody),
    async send(target, body) {
      let json: unknown;
      try {
        json = JSON.stringify(body);
      } catch {
        // Its message can name the body's own keys.
        json = undefined;
      }
      if (typeof json !== "string") {
        throw new Error("an Apple bridge request body is a JSON value");
      }
      const sent = Buffer.from(json, "utf8");
      if (sent.byteLength > largestBody) {
        throw new BridgeRejected(
          "too_large",
          "The change is larger than the 64 KiB the Apple bridge reads, so it was not sent.",
        );
      }
      return request("POST", target, sent);
    },
  };
}

function isRedirect(error: unknown): boolean {
  const cause: unknown =
    error instanceof Error ? (error.cause ?? error) : error;
  return cause instanceof Error && /redirect/i.test(cause.message);
}

// Nothing was sent on a connection that was never made. Any other failure of a
// write stays an unknown outcome, so do not add a code here on a guess.
function connectionRefused(error: unknown): boolean {
  for (let at = error; at instanceof Error; at = at.cause) {
    if (Reflect.get(at, "code") === "ECONNREFUSED") return true;
  }
  return false;
}
