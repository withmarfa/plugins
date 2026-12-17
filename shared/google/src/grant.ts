import {
  accessTokenRefused,
  type AccessToken,
  type AccessTokenRefused,
} from "@withmarfa/connector";
import {
  clientCondition,
  clientSettingsCondition,
  reconnectCondition,
  signInCondition,
} from "./conditions.js";
import type { Settings } from "./endpoints.js";
import { GoogleError } from "./errors.js";

const margin = 60_000;

export interface Lent {
  readonly accessToken: () => Promise<AccessToken>;
}

function refusedBy(error: AccessTokenRefused, plugin: string): Error {
  const { code, reason } = error;
  const detail = { reason: reason ?? code };
  switch (code) {
    case "connector_not_signed_in":
      return new GoogleError(
        "this connector has not signed in to Google",
        "sign-in",
        { ...detail, condition: signInCondition(plugin), cause: error },
      );
    case "connector_sign_in_settings_missing":
      return new GoogleError(
        "Marfa cannot read this connector's Google client settings",
        "client",
        {
          ...detail,
          condition: clientSettingsCondition(error.settings),
          cause: error,
        },
      );
    case "connector_sign_in_required":
      return reason === "invalid_client" || reason === "unauthorized_client"
        ? new GoogleError(
            `Google does not accept the OAuth client (${reason})`,
            "client",
            {
              ...detail,
              condition: clientCondition(plugin, reason),
              cause: error,
            },
          )
        : new GoogleError(
            `Google refused the grant (${reason ?? code})`,
            "reconnect",
            { ...detail, condition: reconnectCondition(plugin), cause: error },
          );
    case "connector_sign_in_unavailable":
      return new GoogleError(
        `Google did not give an access token (${reason ?? code})`,
        "passing",
        { ...detail, retryAt: error.retryAt, cause: error },
      );
    case "connector_sign_in_not_declared":
      return new Error(
        "this connector's definition declares no signIn, so Marfa has no Google token to give it",
        { cause: error },
      );
  }
}

/**
 * One Google grant as a process holds it, shared by every run. Marfa holds the
 * refresh token and answers a token that lasts at least five minutes.
 */
export class Grant {
  scopes: ReadonlySet<string> | undefined;
  sub: string | undefined;
  private access: { token: string; until: number } | undefined;
  private notBefore: { at: number; error: GoogleError } | undefined;
  private inflight: Promise<string> | undefined;

  constructor(private readonly settings: Settings) {}

  /**
   * `stale` is a token the caller was just refused: replaced unless another
   * call already did.
   */
  token(lent: Lent, stale?: string): Promise<string> {
    return this.held(stale) ?? this.share(lent);
  }

  // As `token` for a look between runs: a refusal is not kept, so a run asks
  // Marfa for itself, and the call in flight is not joined, since its signal is
  // another's.
  look(lent: Lent, stale?: string): Promise<string> {
    return (
      this.held(stale) ?? this.obtain(lent).then((held) => this.keep(held))
    );
  }

  // A token still good, or the refusal Marfa asked to wait out.
  private held(stale: string | undefined): Promise<string> | undefined {
    const now = this.settings.now();
    if (
      this.access !== undefined &&
      this.access.token !== stale &&
      this.access.until - margin > now
    ) {
      return Promise.resolve(this.access.token);
    }
    if (this.notBefore !== undefined && now < this.notBefore.at) {
      return Promise.reject(this.notBefore.error);
    }
    return undefined;
  }

  private share(lent: Lent): Promise<string> {
    this.inflight ??= this.ask(lent).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async ask(lent: Lent): Promise<string> {
    try {
      return this.keep(await this.obtain(lent));
    } catch (error) {
      if (error instanceof GoogleError && error.retryAt !== undefined) {
        this.notBefore = { at: Date.parse(error.retryAt), error };
      }
      throw error;
    }
  }

  private async obtain(lent: Lent): Promise<AccessToken> {
    try {
      return await lent.accessToken();
    } catch (error) {
      const said = accessTokenRefused(error);
      if (said === undefined) throw error;
      throw refusedBy(said, this.settings.plugin);
    }
  }

  private keep(held: AccessToken): string {
    this.notBefore = undefined;
    const until = Date.parse(held.expiresAt);
    if (held.token !== this.access?.token) this.sub = undefined;
    this.access = {
      token: held.token,
      // A time that cannot be read is short, so the token is asked for again soon.
      until: Number.isFinite(until) ? until : this.settings.now() + 300_000,
    };
    this.scopes = held.scopes.length > 0 ? new Set(held.scopes) : undefined;
    return held.token;
  }
}

const grants = new Map<string, Grant>();

// A process holds one connector, so one grant for the plugin; the userinfo
// address keeps a test's stub apart from another's.
export function grantFor(settings: Settings): Grant {
  const key = [settings.plugin, settings.endpoints.userinfo].join("\0");
  let grant = grants.get(key);
  if (grant === undefined) {
    grant = new Grant(settings);
    grants.set(key, grant);
  }
  return grant;
}
