export interface GoogleEndpoints {
  readonly token: string;
  readonly userinfo: string;
  /**
   * An origin besides Google's that may receive an access token; a test points
   * it at its stub.
   */
  readonly api?: string | undefined;
}

export const googleEndpoints: GoogleEndpoints = {
  token: "https://oauth2.googleapis.com/token",
  userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
};

/**
 * Where the sign-in reaches Google and how it keeps time; a connector passes
 * none of it.
 */
export interface GoogleOptions {
  readonly endpoints?: Partial<GoogleEndpoints> | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface Settings {
  readonly plugin: string;
  readonly endpoints: GoogleEndpoints;
  readonly now: () => number;
  readonly timeoutMs: number;
}

export function settings(
  plugin: string,
  options: GoogleOptions = {},
): Settings {
  return {
    plugin,
    endpoints: { ...googleEndpoints, ...options.endpoints },
    now: options.now ?? Date.now,
    timeoutMs: options.timeoutMs ?? 30_000,
  };
}

// Google's own API hosts over HTTPS only, so a link in an answer cannot lead
// the token elsewhere.
export function trusts(url: URL, endpoints: GoogleEndpoints): boolean {
  if (
    url.protocol === "https:" &&
    (url.hostname === "googleapis.com" ||
      url.hostname.endsWith(".googleapis.com"))
  ) {
    return true;
  }
  return (
    endpoints.api !== undefined && url.origin === new URL(endpoints.api).origin
  );
}
