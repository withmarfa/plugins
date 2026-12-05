import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { canonicalResponse, keyBytesOf, sign } from "../src/wire.js";

export const vectorKey = "mab1_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

export const vectorKeyBytes: Buffer = (() => {
  const bytes = keyBytesOf(vectorKey);
  if (bytes === undefined) throw new Error("the vector key is a key");
  return bytes;
})();

export interface Seen {
  readonly method: string | undefined;
  readonly target: string | undefined;
  readonly headers: IncomingMessage["headers"];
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
}

/** A stand-in for the bridge on 127.0.0.1, answering as told. */
export class BridgeStub {
  readonly seen: Seen[] = [];
  answer: Answer = { status: 200, body: "{}" };
  private server: Server | undefined;
  private port = 0;

  get listening(): number {
    return this.port;
  }

  async start(): Promise<this> {
    const other = Buffer.alloc(32, 7);
    this.server = createServer((request, response) => {
      this.seen.push({
        method: request.method,
        target: request.url,
        headers: request.headers,
      });
      const {
        status,
        body,
        signature = "valid",
        headers,
        hang,
        signedBody,
      } = this.answer;
      if (hang) return;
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
    await new Promise<void>((done) =>
      this.server?.listen(0, "127.0.0.1", done),
    );
    this.port = (this.server.address() as AddressInfo).port;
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
