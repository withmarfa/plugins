import { Refusal, type Marfa } from "./marfa.js";

const codes = [
  "connector_not_signed_in",
  "connector_sign_in_settings_missing",
  "connector_sign_in_required",
  "connector_sign_in_unavailable",
  "connector_sign_in_not_declared",
] as const;

/** A token for the provider the connector's `signIn` names, which Marfa refreshes. Send it as a bearer token and keep none past `expiresAt`. */
export interface AccessToken {
  readonly token: string;
  /** An ISO time at least five minutes after the answer. */
  readonly expiresAt: string;
  /** What the provider reported; empty where it reported none. */
  readonly scopes: readonly string[];
}

// Marks an `AccessTokenRefused` so the kit finds one a connector's own copy of
// this package made, which `instanceof` would not.
const refusedMark = Symbol.for("@withmarfa/connector/access-token-refused");

/**
 * What `accessToken` throws when Marfa will not give the sign-in token. The
 * owner mends `connector_not_signed_in`, `connector_sign_in_settings_missing`
 * and `connector_sign_in_required`; `connector_sign_in_unavailable` passes, so
 * ask again after `retryAt`; `connector_sign_in_not_declared` is the
 * definition's fault. Any other refusal is thrown as the kit throws it.
 */
export class AccessTokenRefused extends Error {
  override name = "AccessTokenRefused";
  readonly [refusedMark] = true;

  constructor(
    message: string,
    readonly code: (typeof codes)[number],
    /** The provider's word for `connector_sign_in_required` (`invalid_grant`, `invalid_client` or `unauthorized_client`), or its outcome for `connector_sign_in_unavailable`. */
    readonly reason: string | undefined,
    /** The settings Marfa cannot read, for `connector_sign_in_settings_missing`. */
    readonly settings: readonly string[],
    /** When Marfa will ask the provider again, for `connector_sign_in_unavailable`. */
    readonly retryAt: string | undefined,
  ) {
    super(message);
  }
}

/** The `AccessTokenRefused` that `error` is, whichever copy of this package made it, or undefined. */
export function accessTokenRefused(
  error: unknown,
): AccessTokenRefused | undefined {
  return error instanceof Error && refusedMark in error
    ? (error as AccessTokenRefused)
    : undefined;
}

function named(value: unknown): string[] {
  return Array.isArray(value)
    ? (value as unknown[]).filter(
        (one): one is string => typeof one === "string",
      )
    : [];
}

export async function accessTokenOf(
  marfa: Marfa,
  connectorId: string,
  signal: AbortSignal,
  now: () => Date,
): Promise<AccessToken> {
  try {
    const answer = await marfa.accessToken(connectorId, signal);
    return {
      token: answer.access_token,
      expiresAt: answer.expires_at,
      scopes: answer.scopes,
    };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const code = codes.find((one) => one === error.code);
    if (code === undefined) throw error;
    const reason: unknown = error.details["reason"];
    throw new AccessTokenRefused(
      error.message,
      code,
      typeof reason === "string" ? reason : undefined,
      named(error.details["settings"]),
      error.retryAfterMs === undefined
        ? undefined
        : new Date(now().getTime() + error.retryAfterMs).toISOString(),
    );
  }
}
