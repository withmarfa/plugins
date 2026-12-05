import { randomBytes } from "node:crypto";
import {
  approveMessage,
  BridgeRefused,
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

const requestTimeoutMs = 15_000;

const noBody = new Uint8Array();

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
 * No message holds the key.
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
  const unreachable = (cause?: unknown): BridgeUnreachable =>
    new BridgeUnreachable(port, cause === undefined ? undefined : { cause });

  async function exchange(
    target: string,
    header: string,
  ): Promise<{ response: Response; body: Uint8Array }> {
    const limit = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(
        `http://127.0.0.1:${String(port)}${target}`,
        {
          method: "GET",
          headers: { Authorization: header },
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
      throw unreachable(cause);
    }
  }

  return {
    async get(target) {
      if (!isTarget(target)) {
        throw new Error(
          "an Apple bridge request target starts with / and holds none of %, .., //, # or \\",
        );
      }
      const ts = String(Math.floor(now() / 1000));
      const nonce = nonceOf();
      const sig = sign(
        secret,
        canonicalRequest({ method: "GET", target, ts, nonce, body: noBody }),
      );
      const { response, body } = await exchange(
        target,
        authorization({ plugin, ts, nonce, sig }),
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
      if (status === 200) {
        if (parsed === undefined) {
          throw new BridgeUnavailable(
            "The Apple bridge answered with something that is not JSON.",
            "bad_answer",
          );
        }
        return parsed;
      }
      const code = text(parsed, "error");
      const message = text(parsed, "message");
      if (status === 403 || (status === 401 && code !== "replay")) {
        throw message === undefined
          ? refused()
          : new BridgeRefused(brief(message));
      }
      throw new BridgeUnavailable(
        message ??
          `The Apple bridge answered ${String(status)}${code === undefined ? "" : ` ${code}`}.`,
        status === 503
          ? (text(parsed, "reason") ?? "unavailable")
          : (code ?? `status_${String(status)}`),
        field(parsed, "retry") === true || status === 429 || code === "replay",
      );
    },
  };
}

function isRedirect(error: unknown): boolean {
  const cause: unknown =
    error instanceof Error ? (error.cause ?? error) : error;
  return cause instanceof Error && /redirect/i.test(cause.message);
}
