import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AccessTokenRefused,
  type AccessToken,
  type Log,
  type State,
} from "@withmarfa/connector";
import type { GoogleContext } from "../src/google.js";
import { createResettingServer } from "../../../scripts/proof/resetting-server.js";

export interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
  /** Never answers, so the caller's time limit is what ends the call. */
  hang?: true;
}

export interface Received {
  method: string;
  path: string;
  authorization: string | undefined;
  form: URLSearchParams;
}

/** What Marfa's access-token door answers, as the server's own words. */
export interface Door {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export function refusedDoor(
  status: number,
  code: string,
  details: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Door {
  return { status, body: { error: { code, message: code, details } }, headers };
}

/** The OAuth client settings the connector declares, which Marfa reads to sign in. */
export const clientSettings = {
  google_client_id: "client-id.apps.googleusercontent.com",
  google_client_secret: "GOCSPX-client-secret-value",
};

export class GoogleStub {
  /** One entry for each time a connector asked Marfa for the access token. */
  readonly token: { at: number }[] = [];
  readonly userinfo: Received[] = [];
  readonly api: Received[] = [];
  sub = "sub-1111111111";
  scope: string | undefined = "openid https://www.googleapis.com/auth/a";
  expiresIn = 3600;
  now: () => number = Date.now;
  onToken: () => Door | undefined = () => undefined;
  onApi: (call: Received) => Reply | undefined = () => undefined;
  onUserinfo: (call: Received) => Reply | undefined = () => undefined;
  private server!: Server;
  private issued = 0;
  url = "";

  async start(): Promise<this> {
    this.server = createResettingServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const url = new URL(request.url ?? "/", "http://stub");
        const call: Received = {
          method: request.method ?? "GET",
          path: url.pathname,
          authorization: request.headers.authorization,
          form: new URLSearchParams(Buffer.concat(chunks).toString("utf8")),
        };
        const reply = this.answer(call);
        if (reply.hang === true) return;
        response.writeHead(reply.status ?? 200, {
          "Content-Type":
            reply.text === undefined ? "application/json" : "text/html",
          ...reply.headers,
        });
        response.end(reply.text ?? JSON.stringify(reply.json ?? {}));
      });
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }

  get endpoints() {
    return {
      userinfo: `${this.url}/userinfo`,
      api: this.url,
    };
  }

  private answer(call: Received): Reply {
    if (call.path === "/userinfo") {
      this.userinfo.push(call);
      return this.onUserinfo(call) ?? { json: { sub: this.sub } };
    }
    this.api.push(call);
    return this.onApi(call) ?? { json: { ok: true } };
  }

  /** The answer Marfa's access-token door gives, which a ScriptedServer serves. */
  door(): Door {
    this.token.push({ at: this.now() });
    const scripted = this.onToken();
    if (scripted !== undefined) return scripted;
    this.issued += 1;
    return {
      status: 200,
      body: {
        access_token: `ya29.access-token-number-${String(this.issued)}`,
        expires_at: new Date(this.now() + this.expiresIn * 1000).toISOString(),
        scopes: this.scope === undefined ? [] : this.scope.split(" "),
      },
    };
  }

  /** What the kit's `accessToken` gives a connector for that answer. */
  async ask(): Promise<AccessToken> {
    const { status, body, headers } = this.door();
    await Promise.resolve();
    const said = body as {
      access_token?: string;
      expires_at?: string;
      scopes?: string[];
      error?: { code: string; details?: Record<string, unknown> };
    };
    if (status === 200) {
      return {
        token: said.access_token ?? "",
        expiresAt: said.expires_at ?? "",
        scopes: said.scopes ?? [],
      };
    }
    const code = said.error?.code ?? "";
    const details = said.error?.details ?? {};
    const wait = Number(headers?.["Retry-After"]);
    if (code.startsWith("connector_")) {
      return Promise.reject(
        new AccessTokenRefused(
          code,
          code as ConstructorParameters<typeof AccessTokenRefused>[1],
          typeof details["reason"] === "string" ? details["reason"] : undefined,
          Array.isArray(details["settings"])
            ? (details["settings"] as string[])
            : [],
          Number.isFinite(wait)
            ? new Date(this.now() + wait * 1000).toISOString()
            : undefined,
        ),
      );
    }
    return Promise.reject(
      new Error(`Marfa answered ${String(status)} ${code}`),
    );
  }
}

export interface Held {
  readonly source: string;
  readonly source_id?: string;
}

export interface Captured {
  readonly context: GoogleContext;
  readonly lines: string[];
  readonly conditions: Map<string, string>;
  readonly secrets: string[];
  readonly state: Map<string, unknown>;
  readonly rows: Map<string, Held[]>;
  abort(): void;
}

export function captured(
  stub: GoogleStub,
  state = new Map<string, unknown>(),
  as: "run" | "watch" = "run",
): Captured {
  const rows = new Map<string, Held[]>();
  const lines: string[] = [];
  const conditions = new Map<string, string>();
  const secrets: string[] = [];
  const controller = new AbortController();
  const keep = (value: string): void => {
    if (value.length < 8) throw new Error("too short to keep secret");
    secrets.push(value);
  };
  const log: Pick<Log, "info" | "warn" | "condition"> = {
    info: (message) => lines.push(`info ${message}`),
    warn: (message) => lines.push(`warn ${message}`),
    condition: (key, message) => {
      conditions.set(key, message);
    },
  };
  const kept: Pick<State, "get"> = { get: (key) => state.get(key) };
  const ran: Pick<GoogleContext, "forScope" | "held" | "hints"> = {
    forScope: () => ({
      state: {
        checkpoint: (key, value) => {
          state.set(key, value);
          return Promise.resolve({ committed: true });
        },
      },
    }),
    held: (type) => Promise.resolve({ rows: rows.get(type) ?? [] }),
    hints: undefined,
  };
  return {
    context: {
      accessToken: async () => {
        const held = await stub.ask();
        keep(held.token);
        return held;
      },
      signal: controller.signal,
      state: kept,
      log,
      secret: keep,
      ...(as === "run" && ran),
    },
    lines,
    conditions,
    secrets,
    state,
    rows,
    abort: () => {
      controller.abort();
    },
  };
}
