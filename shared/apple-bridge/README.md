# @withmarfa/apple-bridge

The client that a connector uses to reach the Apple bridge, the program on a Mac that holds Full Disk Access and Apple's permissions and serves plugins over a local port. This package is private to the workspace and is never published. The wire it speaks is the bridge's protocol reference, `docs/protocol.md` in withmarfa/apple-bridge; this page describes only the client.

## What it protects

The key is what keeps one plugin's connector from reading another app's data through the bridge, and a signed answer is what tells a connector that the bridge, and not a program that took its port, answered. The key is a secret setting, so it also sits on the Marfa server, and the bridge cannot protect Apple data from a program that runs as the same user and can read the bridge's own key file.

## The settings

A connector spreads `bridgeSettings` into its `settings` and calls `checkBridgeEnv` from its `checkEnv`.

| Setting             | Holds                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `apple_bridge_key`  | The plugin's key, from `apple-bridge approve <plugin>`. A secret, and required.                       |
| `apple_bridge_port` | The port the bridge listens on, 47219 unless the owner changed it. A whole number from 1024 to 65535. |

The owner approves the plugin and keeps the key in one step: `apple-bridge approve <plugin> | marfa plugins secret <plugin> apple_bridge_key`.

`checkBridgeEnv` refuses a port or a key of the wrong form. Its messages name the setting and never hold the key.

## Reading

```ts
import {
  bridgeSettings,
  checkBridgeEnv,
  connectBridge,
} from "@withmarfa/apple-bridge";

const bridge = connectBridge({
  plugin: "apple-reminders",
  key: env.apple_bridge_key,
  port: env.apple_bridge_port,
  signal: context.signal,
});
const lists = await bridge.get("/v1/reminders/lists");
```

`get` signs the request, sends it to `127.0.0.1` with no redirect, gives it 15 seconds, reads at most 16 MiB of answer and checks the answer's signature in constant time before it parses anything. It returns the parsed JSON of a `200`. A target the bridge would refuse before routing, such as one with `%`, `..` or `//`, throws before anything is sent.

## What it throws

| Error               | When                                                                                                                                                                                                                        | What the run does                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `BridgeUnavailable` | The bridge signed a `503` for a reason (`full_disk_access`, `store_missing`, `store_shape`, `store_busy`, `no_account` or `not_supported`), or another answer that is not data. It carries `reason`, `message` and `retry`. | Fails, and archives nothing.               |
| `BridgeRefused`     | The key is not accepted: an unsigned `401` or `403`, or a signed `403`. It extends the kit's `SettingsRefused`, and its message names `apple-bridge approve <plugin>` and `marfa plugins secret <plugin> apple_bridge_key`. | Exits 4 and waits for a settings change.   |
| `AccountsChanged`   | The accounts the bridge lists are not the ones this connector read from before ([Another Apple Account](#another-apple-account)). It extends the kit's `SettingsRefused` and carries `reason` `account_changed`.            | Exits 4 and waits for a settings change.   |
| `NotTheBridge`      | An answer has no signature, or one this key does not make, except an unsigned `401` or `403`; or it is a redirect or larger than 16 MiB.                                                                                    | Fails.                                     |
| `BridgeUnreachable` | The connection is refused, or no answer comes in 15 seconds: "The Apple bridge isn't running on this Mac, or isn't listening on port _n_."                                                                                  | Fails, and the host starts it again later. |

A run that is told to stop throws the stop, never one of these. No message, cause or log line holds the key.

`get` throws each of these in place of the answer's data, so the answer of a bridge that could not read an app, or of a program that is not the bridge, is never taken for an empty one.

## Another Apple Account

A connector that reads accounts calls `guardAccounts(state, accounts, env, connector)` with each answer that lists them, before it uses the answer, and declares `confirmAccountsSetting(connector)` among its settings. It also calls `checkAccountsSetting(settings, connector)` inside the function it hands to `main`, so a connector that guards accounts without declaring the setting, or declares it as a secret or not as text, stops at the start with exit 2 and not on the first change of account. Called before `main`, as in `main(connector())`, the error reaches no handler of the kit's, and the process exits 1.

- **The first run** records the account set, with each account's `id` and `active` flag, under the state key `apple_bridge_accounts`.
- **A later answer** that lacks an account recorded as active, or holds it as inactive, throws `AccountsChanged`, so the connector reads nothing from what may be another library. It exits 4, since only the owner can confirm the change.
- **The owner confirms** by setting `<connector>_confirm_accounts` to the value the message names, `<count>:<hash>`, for one run. The message starts with `Set <setting>=<value> for one run to read again.`, so the value survives the 500 characters a condition keeps however many accounts follow. The hash covers the accounts that changed and the last value spent, so a value confirms one change once, and a spent value confirms nothing later. The value is spent only in a run whose state the kit keeps, which it does once every write in the run lands.
- **A value no change used** is spent by the next run in which no recorded account is gone, so a value set for an account that came back cannot confirm the same account going later.
- **A change that loses nothing**, such as a new account, updates the record with no confirmation.
- **Every call passes the full account list**, as the bridge reports the Mac's accounts, however many times a run calls it. An account a call leaves out reads as gone, and a call whose list loses nothing spends the value the owner set, so a run whose calls pass lists that differ offers a new value on every run and never reads again.
