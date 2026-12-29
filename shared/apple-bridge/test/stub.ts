import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { portVariable } from "../src/port.js";
import { canonicalResponse, keyBytesOf, sign } from "../src/wire.js";
import { createResettingServer } from "../../../scripts/proof/resetting-server.js";

export const vectorKey = "mab1_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

export const vectorKeyBytes: Buffer = (() => {
  const bytes = keyBytesOf(vectorKey);
  if (bytes === undefined) throw new Error("the vector key is a key");
  return bytes;
})();

export async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

// Every message, cause and field an error carries, as one string.
export function everything(error: unknown): string {
  const parts: string[] = [];
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    parts.push(at.message, at.stack ?? "", JSON.stringify(at));
  }
  return parts.join("\n");
}

export interface Seen {
  readonly method: string | undefined;
  readonly target: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
}

export interface Answer {
  readonly status: number;
  readonly body: string | Buffer;
  /** `valid` signs with the key, `wrong` with another, `none` leaves it out. */
  readonly signature?: "valid" | "wrong" | "none";
  readonly headers?: Record<string, string>;
  /** Signs this body instead of the one it sends. */
  readonly signedBody?: string;
  /** Never answers. */
  readonly hang?: true;
  /** Reads the whole request, then closes the connection with no answer. */
  readonly drop?: true;
}

/** A stand-in for the bridge on 127.0.0.1, answering as told, on the port that `connectBridge` then uses. */
export class BridgeStub {
  readonly seen: Seen[] = [];
  answer: Answer = { status: 200, body: "{}" };
  /** Answers each request itself, in place of `answer`. */
  respond: ((seen: Seen) => Answer) | undefined;
  /** Called once a request has arrived whole, before it is answered. */
  arrived: (() => void) | undefined;
  /** Requests whose connection closed before their answer was sent whole. */
  abandoned = 0;
  private server: Server | undefined;
  private port = 0;

  get listening(): number {
    return this.port;
  }

  async start(): Promise<this> {
    const other = Buffer.alloc(32, 7);
    this.server = createResettingServer((request, response) => {
      response.once("close", () => {
        if (!response.writableFinished) this.abandoned += 1;
      });
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const seen: Seen = {
          method: request.method,
          target: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks),
        };
        this.seen.push(seen);
        this.arrived?.();
        const {
          status,
          body,
          signature = "valid",
          headers,
          hang,
          drop,
          signedBody,
        } = this.respond?.(seen) ?? this.answer;
        if (hang) return;
        if (drop) {
          request.socket.destroy();
          return;
        }
        const bytes = typeof body === "string" ? Buffer.from(body) : body;
        const authorization = request.headers.authorization ?? "";
        const nonce = /nonce=([0-9a-f]{32})/.exec(authorization)?.[1] ?? "";
        const out: Record<string, string> = {
          "Content-Type": "application/json",
          ...headers,
        };
        if (signature !== "none") {
          const sig = sign(
            signature === "valid" ? vectorKeyBytes : other,
            canonicalResponse({
              nonce,
              status,
              body: signedBody === undefined ? bytes : Buffer.from(signedBody),
            }),
          );
          out["MarfaBridge-Signature"] = `v1 ${sig}`;
        }
        response.writeHead(status, out);
        response.end(bytes);
      });
    });
    await new Promise<void>((done) =>
      this.server?.listen(0, "127.0.0.1", done),
    );
    this.port = (this.server.address() as AddressInfo).port;
    process.env[portVariable] = String(this.port);
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((done) => {
      if (this.server === undefined) {
        done();
        return;
      }
      this.server.close(() => {
        done();
      });
    });
  }
}
