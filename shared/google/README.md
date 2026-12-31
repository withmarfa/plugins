# @withmarfa/google

The Google sign-in that every Google connector shares. Marfa signs the owner in to Google, keeps the refresh token and exchanges it for access tokens; a connector built on this package asks Marfa for a token with `context.accessToken()` and says what to do when Marfa cannot give one. This package is private to the workspace and is never published.

This page is reference. It describes what the package does, the conditions a person can meet and what to do about each. The setup steps for a person belong in the Marfa docs.

## The settings

Every Google connector declares the same three settings, exported as `googleSettings`. Marfa holds them and reads them to sign in and to refresh the grant. A Google connector reads none of them.

| Setting                | Holds                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `google_client_id`     | The ID of a Web application OAuth client in the owner's Google Cloud project. Required. |
| `google_client_secret` | That client's secret. A secret, and required.                                           |
| `google_refresh_token` | The grant, set by `marfa plugins sign-in`. A secret, and not required to start a run.   |

The owner sets the first two with `marfa plugins settings <connector> --set google_client_id=<id>` and `marfa plugins secret <connector> google_client_secret`. The connector never holds the refresh token or the client secret.

## Signing in

A Google connector declares `signIn: googleSignIn(scopes)`, which the generator writes as the plugin's `connector.sign_in`: `kind` `oauth2`, `provider` `google`, the scopes, and the names of the three settings. The scopes are the connector's own beside `openid`, which gives the account's identity for [one account per instance](#one-account-per-instance).

To sign in, the owner makes a **Web application** OAuth client, adds `<sign-in address>/connect/oauth/callback` as its authorized redirect URI, sets the client ID and secret, and runs `marfa plugins sign-in <connector>`. Marfa sends the owner's browser to Google, exchanges the code it gets back and keeps the refresh token as `google_refresh_token`. The connector never sees a code, and the owner never sees the token.

Where the owner has not signed in, Marfa refuses the token with `connector_not_signed_in`, and `connectGoogle` raises the condition `google:sign-in` and throws `SettingsRefused`, so the process exits with code 4 and waits for the settings or the sign-in to change. It calls Google for nothing.

## Stopping for the owner

Marfa answers `connector_sign_in_required` when Google ends a grant (`invalid_grant`) or refuses a client it does not know or has not authorized (`invalid_client` or `unauthorized_client`), and `connector_sign_in_settings_missing` when it cannot read the client ID or secret. A grant that belongs to another Google account than the connector's rows is refused by the connector itself. Only the owner can mend any of these, so the connector raises the condition and throws `SettingsRefused` with the condition's message, caused by the `GoogleError`. The kit fails the run and exits with code 4, and the connector's host waits for the settings or the sign-in to change instead of restarting it. The host can't see a new sign-in that replaces a refused account, because Marfa gives a token both before and after it. After you sign in again, run `marfa plugins run <name>`, or wait up to 30 minutes.

## Use in a connector

```ts
import { connectGoogle, googleSettings, googleSignIn } from "@withmarfa/google";

const scopes = ["https://www.googleapis.com/auth/calendar.readonly"];
const source = "google-calendar";
const needs = {
  plugin: "google-calendar",
  source,
  scopes,
  types: ["google.calendar.event"],
};

export default defineConnector({
  // ...
  name: needs.plugin,
  source,
  settings: googleSettings,
  signIn: googleSignIn(scopes),
  async run(context) {
    const google = connectGoogle(context, needs);
    const access = await google.ready();
    const body = await google.json(
      "https://www.googleapis.com/calendar/v3/...",
    );
  },
  async onChange(change, context) {
    const google = connectGoogle(context, needs);
    // google.fetch and google.json check the account before they send.
  },
});
```

- `connectGoogle(context, { plugin, source, scopes, types }, options?)` returns a `Google` for one run, `onChange`, `remake` or `preflight`. It takes the context the kit hands each of them, never a context from the run's `forScope`, which cannot keep the account: passing one throws. `plugin` is the connector's name, which its conditions tell the owner to sign in with. `source` is the connector's own `source`. `scopes` lists every scope the connector needs. `types` lists the connector's own types, whose rows hold the account in their `source_id`; see [One account per instance](#one-account-per-instance). An empty `plugin`, `source`, `scopes` or `types` throws.
- `options` can replace the Google endpoints, the clock and the request timeout. Tests use it to point a connector at a local stub.

### `google.ready()`

Call it once in a run, and await it before any other work with Marfa or Google, including reads. Where no account is kept, `ready` keeps it with a checkpoint that goes through the kit's serial scope operations, and the kit fails that checkpoint if any other row operation of the run, such as an `upsert` or a `held` read, is in progress at the same time. It:

1. Gets an access token from Marfa, asking again when the process holds none or it is within a minute of its end. A refusal Marfa gave stops the run here.
2. Learns the signed-in account. Marfa's answer names none, so it asks Google's userinfo endpoint, once for each token.
3. Checks the account as [One account per instance](#one-account-per-instance) describes. Where the connector keeps no account yet, it keeps this one, with a checkpoint of the connector's state, before the run writes a row.
4. Raises the conditions below, and returns `Access`.

`Access` holds `account` (the account's `sub`), `granted` (the scopes Marfa reports the grant holds, or `undefined` where it reports none), `missing` (the connector's scopes the grant lacks) and `has(scope)`.

Put `account` in each `source_id`, as `<account>:<id>`, so that two accounts never share a row.

### `google.fetch` and `google.json`

`fetch` checks the account first, once for each `Google`, as `ready` does, so a call from `onChange`, `remake` or `preflight` is never sent for another account than the one the connector keeps. It then sends the request with a bearer token. It accepts only `https` addresses on `googleapis.com` or a subdomain of it, so a link inside a response cannot send the token elsewhere. It does not follow redirects, and it times out. On a `401` it asks Marfa for a new access token once and sends the request once more. Marfa keeps handing out the token it holds while more than five minutes of its life remain, so when Google revokes a token early the retry can be refused too, for up to about an hour; signing in again replaces the stored grant and clears it. A `401` that stands says nothing about the request, so its error is of the kind `access`: the run fails, and each change waits for the first run whose sign-in Google accepts.

`json` calls `fetch` and returns the parsed body, or `undefined` for an empty one. For an error answer it throws a `GoogleError`.

### `readForChanged`

`readForChanged(look, plugin, url, options?)` reads from Google in a connector's `changed`, which has no run's state or conditions. `look` is the `changed` context, which holds `accessToken` and `signal`; `plugin` is the connector's name. It sends one GET and returns the parsed JSON, or `undefined` for an empty body.

- It sends the token only to the addresses `fetch` accepts, and sends the request once more with a new token on a `401`.
- It throws a `GoogleError` for a failure, including a refused sign-in, and the kit's own error where Marfa does not answer. A look that aborts throws the abort. `changed` lets any of them out, and the kit logs it once and starts no run.
- It raises no condition, checks no account and reads and writes no state. A sign-in the owner must mend therefore throws, and the next run raises its condition.
- It uses the process's token, so it costs no request to Marfa while the token lasts. A token it fetches is kept for the runs after it. A wait that Marfa asked for, which a run recorded, is honored; one that `readForChanged` met is not recorded, so the next run asks Marfa for itself.

### `noteDelete`, `wasDeleted` and `afterDelete`

They're for a kind that declares `revive: "delivered"`, whose item can be restored in Google after the connector deleted it.

- `noteDelete(item, state)` keeps in the connector's state, under `deletes`, that the trash of a row deleted what it stands for. Call it where the trash is answered with an entry: once Google took the delete, or where `change.delivered` is set and Google still has the item deleted. Don't call it otherwise. It keeps the last 1,000.
- `wasDeleted(item, state)` answers whether the purged row's last trash was noted. If Google holds the item, someone restored it, so throw `Declined`: the purge deletes nothing, and a condition names what stays.
- `afterDelete(updated)` is the `changed_at` to answer the trash with, from the deleted item's own time. A list that Google answers late, with the item as it was before the delete, then brings no row back.

## One account per instance

A Marfa instance supports one Google account for its Google connectors. To use another Google account, use another Marfa instance.

Each connector keeps the account's `sub` in its state, under `google_account`, and checks every grant against it before the connector sends Google a request or writes to Marfa:

- **The first run.** Where the connector keeps no account, `ready` reads the rows of the connector's `types`, in every state, and judges only those written under the connector's `source`. If one of those holds a `source_id` that begins with another account, as `<sub>:`, the run fails with the account condition. A row from another source, such as one a person made, is never read for the account, whatever its `source_id` holds. Otherwise `ready` keeps the account at once, with a checkpoint of the connector's state, so it holds even if the run fails after writing rows.
- **After the state was cleared.** Clearing a connector's state also clears the kept account, but not its rows. The next run reads the rows as the first run does, so a grant for another account is refused while the first account's rows remain.
- **A later run.** A grant for another account fails the run with the account condition, and nothing is read or written.
- **`onChange`, `remake` and `preflight`.** Each makes its own `Google`, and some run before the run's own `ready`, so `fetch` and `json` check the grant against the kept account first. A grant for another account raises the account condition and throws a `GoogleError` of kind `account`, which fails the run, and nothing is sent. Where the connector keeps no account yet, they throw `Unreachable` with the scope `google:account`, so nothing is sent until a run has kept the account.
- **A run started between scheduled runs.** A run that a delivery or a change waiting in Marfa starts cannot take a checkpoint, so where no account is kept, it fails, and the next scheduled run keeps the account.

## Scopes are matched exactly

A scope counts as granted only when Marfa's answer lists that exact scope. A broader scope the grant holds, such as `calendar`, is not counted as a narrower one, such as `calendar.readonly`. A connector declares the scopes it needs, and a person widens a grant by signing in again, not by Google implying a scope.

If Marfa's answer lists no scope at all, the connector proceeds, `missing` is empty and `granted` is `undefined`. A warning says so. A scope that is really missing then shows as a `403` from the API.

## Conditions

A condition appears on the connector in Marfa until a run no longer raises it. Each has a key, and each message names what to do.

| Key                      | Raised when                                                                                                                                              | What the person does                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `google:sign-in`         | The owner has not signed in (`connector_not_signed_in`). The process exits with code 4.                                                                  | Set the client ID and secret, then run `marfa plugins sign-in <connector>`.                         |
| `google:client-settings` | Marfa cannot read the client ID or secret (`connector_sign_in_settings_missing`). The process exits with code 4.                                         | Set the settings the condition names.                                                               |
| `google:reconnect`       | Google refused the grant (`connector_sign_in_required` with `invalid_grant`): revoked, unused for six months, ended, or the project is still in Testing. | Run `marfa plugins sign-in <connector>` again. The process exits with code 4.                       |
| `google:client`          | Google refused the client (`connector_sign_in_required` with `invalid_client` or `unauthorized_client`).                                                 | Check `google_client_id` and `google_client_secret` are those of a Web application client, sign in. |
| `google:scope:<scope>`   | The grant lacks a scope the connector needs. One condition per scope.                                                                                    | Sign in again and leave every permission ticked.                                                    |
| `google:account`         | The grant belongs to another account than the one the connector keeps, or than the connector's rows came from.                                           | Sign in again with the original account, or use another instance.                                   |

After `google:sign-in`, `google:client-settings`, `google:reconnect`, `google:client` or `google:account`, the connector stops with exit code 4 and makes no further Google calls. It does not retry a grant Google has already refused.

## How errors are classified

`google.json` and `google.fetch` callers see `GoogleError`, with a `kind`. The kinds only the owner can mend, `sign-in`, `reconnect`, `client` and `account`, arrive as a `SettingsRefused` whose `cause` is the `GoogleError`:

| Kind        | Marfa or Google answered                                                                                                                                                                                                                           | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `sign-in`   | `connector_not_signed_in`                                                                                                                                                                                                                          | The owner has not signed in. Raises `google:sign-in`.                                  |
| `reconnect` | `connector_sign_in_required` with `invalid_grant`, or a reason the package does not know                                                                                                                                                           | The grant is over. Raises `google:reconnect`.                                          |
| `client`    | `connector_sign_in_required` with `invalid_client` or `unauthorized_client`, or `connector_sign_in_settings_missing`                                                                                                                               | The client is wrong or unreadable. Raises `google:client` or `google:client-settings`. |
| `account`   | (not an answer)                                                                                                                                                                                                                                    | The grant belongs to another account. Raises `google:account`.                         |
| `passing`   | `connector_sign_in_unavailable` (its `Retry-After` sets `retryAt`), a `429` that isn't about size, any `5xx`, a `403` for a rate limit, such as `rateLimitExceeded` or `userRateLimitExceeded`, no answer, or a body that is not JSON              | It can pass. Try again later.                                                          |
| `quota`     | A `403` with `quotaExceeded` or `dailyLimitExceeded`                                                                                                                                                                                               | The usage limit holds until Google resets it.                                          |
| `access`    | A `401` again after one refresh, or a `403` that every request would meet: a permission the sign-in lacks (`insufficientPermissions`), an API the project has not turned on (`accessNotConfigured`), or an account or project that is blocked      | Google does nothing for this connector until the owner mends it.                       |
| `refused`   | A `429` whose `details` hold a `violations` entry with the `subject` `DATA_TOO_LARGE` or `QUOTA_EXCEEDED` and no `RATE_LIMIT_EXCEEDED` reason, with the subject as `reason`, and anything else, such as a `400` or a `403` about the change itself | Google will not take the request as it stands.                                         |

A `Retry-After` header, as seconds or an HTTP date, sets `retryAt`. A past or invalid value is ignored, and no wait is believed beyond 24 hours.

`toChangeError(error)` turns a `GoogleError` into the kit's error for an `onChange` that fails: `passing` and `quota` become `Unreachable`, with `retryAt` where Google gave one, `access` becomes `Unreachable` with the scope `google:access`, so all the changes that wait share one condition, and `refused` becomes `Refused`. It returns `undefined` for any other error, which the caller rethrows.

`journaled(answer, now)` awaits the answer to a request kept in the kit's outbound journal, such as a create. Where Google answers that it did nothing with the request for now (a rate or usage limit, or `access`), it throws `Unreachable` with `requestNotApplied`, so no later run looks for what the request could have made. Wrap only the request itself in it: a read that fails beside it proves nothing. Any other error is rethrown.

## Sharing within one process

Every run and `onChange` in one process shares one access token, and one request to Marfa. A `connector_sign_in_unavailable` answer holds every call in the process until its `Retry-After` has passed, and each call in that time fails at once with the same error. Marfa itself keeps the token while it has more than five minutes left and repeats a refused sign-in without asking Google again.
