import type { SettingsDeclaration, SignIn } from "@withmarfa/connector";

/**
 * What every Google connector declares in its `settings`, spread beside its
 * own. The client is the owner's own Web application client. Marfa reads the
 * client and keeps the refresh token that `marfa plugins sign-in` sets, so the
 * connector reads none of the three.
 */
export const googleSettings = [
  {
    name: "google_client_id",
    label: "Google client ID",
    kind: "text",
    required: true,
  },
  {
    name: "google_client_secret",
    label: "Google client secret",
    kind: "text",
    secret: true,
    required: true,
  },
  {
    name: "google_refresh_token",
    label: "Google refresh token",
    kind: "text",
    secret: true,
  },
] as const satisfies SettingsDeclaration;

/**
 * A Google connector's `signIn`, asking for `scopes` and `openid`, which keeps
 * one account's rows apart from another's.
 */
export function googleSignIn(scopes: readonly string[]): SignIn {
  return {
    kind: "oauth2",
    provider: "google",
    scopes: ["openid", ...scopes],
    clientIdSetting: "google_client_id",
    clientSecretSetting: "google_client_secret",
    tokenSetting: "google_refresh_token",
  };
}
