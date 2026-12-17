import { runMarfa } from "../release/plugins.ts";
import { managerKeyAt } from "./host.js";

export const clientId = "proof-client.apps.googleusercontent.com";
export const clientSecret = "GOCSPX-proof-client-secret";

/** Google as a sign-in meets it: its tokens, and whose they are. */
export class GoogleProvider {
  readonly tokens: URLSearchParams[] = [];
  issued: string | undefined;
  ended = false;

  constructor(private readonly scopes: readonly string[]) {}

  answer(path: string, body: string): { status: number; body: unknown } {
    if (path === "/token") return this.token(new URLSearchParams(body));
    if (path === "/userinfo")
      return { status: 200, body: { sub: "proof-account" } };
    return { status: 404, body: {} };
  }

  private token(sent: URLSearchParams): { status: number; body: unknown } {
    this.tokens.push(sent);
    if (sent.get("grant_type") === "authorization_code") {
      this.issued = `1//proof-refresh-token-${String(this.tokens.length)}`;
      return {
        status: 200,
        body: { access_token: "ya29.sign-in", refresh_token: this.issued },
      };
    }
    if (this.ended || sent.get("refresh_token") !== this.issued)
      return { status: 400, body: { error: "invalid_grant" } };
    // Marfa refuses a token with under five minutes to live and keeps one only while more than five minutes remain, so this one is asked for again within seconds.
    return {
      status: 200,
      body: {
        access_token: `ya29.proof-${String(this.tokens.length)}`,
        expires_in: 302,
        scope: ["openid", ...this.scopes].join(" "),
      },
    };
  }

  /** Returns once Marfa no longer holds the last access token as good. */
  async end(): Promise<void> {
    this.ended = true;
    await new Promise((done) => setTimeout(done, 2500));
  }
}

/** Signs in with the printed command, as the owner does, and says what each side answered. */
export async function signInToGoogle(
  url: string,
  plugin: string,
  code: string,
): Promise<{ address: string; callback: number }> {
  const printed = await runMarfa(["plugins", "sign-in", plugin], {
    env: { MARFA_API_URL: url, MARFA_API_KEY: managerKeyAt(url) },
  });
  const address = /https?:\/\/\S+/.exec(printed.stdout)?.[0];
  if (printed.code !== 0 || address === undefined)
    throw new Error(
      `exit ${String(printed.code)}, printed ${printed.stdout}${printed.stderr}`,
    );
  const state = new URL(address).searchParams.get("state") ?? "";
  const back = await fetch(
    `${url}/connect/oauth/callback?${new URLSearchParams({ state, code }).toString()}`,
    { redirect: "manual", headers: { accept: "text/html" } },
  );
  return { address, callback: back.status };
}
