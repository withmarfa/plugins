# @withmarfa/apple-bridge

The client that a connector uses to reach the Apple bridge, the program on a Mac that holds Full Disk Access and Apple's permissions and serves plugins over a local port. This package is private to the workspace and is never published. The wire it speaks is the bridge's protocol reference, `docs/protocol.md` in withmarfa/apple-bridge; this page describes only the client.

## What it protects

The key is what keeps one plugin's connector from reading another app's data through the bridge, and a signed answer is what tells a connector that the bridge, and not a program that took its port, answered. The key is a secret setting, so it also sits on the Marfa server, and the bridge cannot protect Apple data from a program that runs as the same user and can read the bridge's own key file.

## The setting

A connector spreads `bridgeSettings` into its `settings` and calls `checkBridgeEnv` from its `checkEnv`.

| Setting            | Holds                                                                           |
| ------------------ | ------------------------------------------------------------------------------- |
| `apple_bridge_key` | The plugin's key, from `apple-bridge approve <plugin>`. A secret, and required. |

The owner approves the plugin and keeps the key in one step: `apple-bridge approve <plugin> | marfa plugins secret <plugin> apple_bridge_key`.

`checkBridgeEnv` refuses a key of the wrong form. Its message names the setting and never holds the key.

## The port

`connectBridge` takes no port, and no setting names one. It uses the port that the bridge's own settings on this Mac name, so an owner who sets another port does it once, with `apple-bridge port <n>`. `@withmarfa/apple-bridge/port` finds it, for a connector and for the connector host:

1. **What the host says.** On macOS, the connector host reads the bridge's settings each time it starts a connector that declares `apple_bridge_key`, opens that port in the connector's sandbox and names it in the connector's environment, as `MARFA_APPLE_BRIDGE_PORT`. When the bridge's settings name another port, the host starts the connector again, also when it holds the connector after exit `4`. A value that isn't a whole number from 1024 to 65535 fails the run.
1. **The bridge's settings.** A connector that no host started, such as one run by hand, reads the bridge's `bridge.json` itself at the start of each run.
1. **The default port, 47219,** when that file is missing, can't be read or names no port from 1024 to 65535.

A host too old to name the port also keeps the connector from reading the file, so the connector uses the default port. If it can't reach the bridge there, `BridgeUnreachable` says to update the host.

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
  signal: context.signal,
});
const lists = await bridge.get("/v1/reminders/lists");
```

`get` signs the request, sends it to `127.0.0.1` with no redirect, gives it 15 seconds, reads at most 16 MiB of answer and checks the answer's signature in constant time before it parses anything. It returns the parsed JSON of a `200`. A target the bridge would refuse before routing, such as one with `%`, `..` or `//`, throws before anything is sent.

A read that gets no answer in 15 seconds throws `BridgeUnreachable`. Nothing was changed, so the read is safe to make again.

## Reading a file

```ts
const file = {
  key: `${noteFile.id}:${noteFile.sha256}`,
  load: async (signal: AbortSignal) => ({
    bytes: bridge.readFile(
      `/v1/notes/files/${noteFile.id}`,
      { size: noteFile.size, sha256: noteFile.sha256 },
      { signal },
    ),
    mime_type: noteFile.mimeType,
  }),
};
```

`readFile` returns a `ReadableStream` that a kit file's `load` hands on as its `bytes`. The path is the bridge's route for one file, and the client adds `?offset=<n>&length=<n>`. The size and SHA-256 come from the signed library answer that lists the file, never from the route that serves its bytes.

- **A range at a time.** Each read of the stream asks the bridge for the next range of at most 8 MiB, so a file is never held whole. Each range is a signed `GET` under the same rules as `get`, and its answer may be up to 8 MiB of raw bytes. Answers to `get` and `send` keep their 16 MiB limit.
- **Nothing partial.** The stream errors, and never ends, when an answer is unsigned or badly signed, is not the length asked for or is a bridge error, or when all the ranges together are not `size` bytes with the hash `sha256`. The last range is held back until the whole file's hash has matched, so a consumer that reads to the end has the whole file or an error.
- **A file that changed** is `BridgeUnavailable` with `reason` `file_changed` and `retry` `true`: read the library again for the file's new size and hash. A range of the wrong length is `bad_answer`.
- **An empty file** needs no request: its hash must be that of no bytes.
- **Stopping.** The run's signal and the one passed in `options.signal` both end the stream with their own reason, and cancelling the stream ends any range in flight.

## Writing

```ts
const answer = await bridge.send("/v1/reminders/reminders", {
  request: "0b6f3f0c-6a51-4a0e-9d0b-3c1f5a7e2d10",
  title: "Buy milk",
});
```

`send` posts a JSON body to a `POST` route of the bridge, under the same rules as `get`: `127.0.0.1` only, no redirect, 15 seconds, at most 16 MiB of answer, the answer's signature checked in constant time before anything is parsed, and the target checked before anything is sent. The signature covers the method, the whole target and the hash of the body's bytes. It returns the parsed JSON of a `200`, whatever the route puts in it. The routes, their bodies and their error codes are the protocol reference's, and `send` carries them as they are.

- **The body** is at most 64 KiB as UTF-8, the bridge's own limit. `send` throws `BridgeRejected` with the code `too_large` for a larger one, and an error for a value that is not JSON, before anything is sent.
- **A write is never reported as not made unless a signed answer says so.** Only a signed `4xx` or `503` says that. For anything else, `send` throws `BridgeOutcomeUnknown`: the bridge's signed `504 outcome_unknown`, any other signed answer that is not a JSON `200`, no answer in 15 seconds, or a connection that drops after the request was sent.
- **A connection refused before anything was sent** is still `BridgeUnreachable`.
- **After a `BridgeOutcomeUnknown`,** the write may be in the app or not. Send the same body again in a later run, with the same `request` value where the route takes one, so that the bridge can find what it made and make nothing twice. The kit's `context.outbound` keeps a request for that. Where the bridge's `504` for a create names the new reminder's or list's `id`, the error carries it.
- **`wroteNothing(error)`** says whether an error proves that the bridge wrote nothing, as the kit's `sendDelete` asks with `isRefused`.

## What it throws

| Error                   | When                                                                                                                                                                                                                                                                             | What a connector does                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BridgeUnavailable`     | The bridge signed a `503` for a reason (`full_disk_access`, `store_missing`, `store_shape`, `store_busy`, `no_account`, `not_supported`, or `reminders_access` where it may read but not write), or another answer that is not data. It carries `reason`, `message` and `retry`. | For a read, lets it fail the run, which archives nothing. For a write, nothing was written: throws the kit's `Unreachable`, so the change waits.                                      |
| `BridgeNotFound`        | A signed `404`: the reminder or list is gone, or the bridge serves no such route. It extends `BridgeUnavailable`, with `reason` `not_found`.                                                                                                                                     | For a read, as `BridgeUnavailable`. For a write, nothing was written: throws `Unreachable`, and the next whole read archives the row if the vendor no longer holds it.                |
| `BridgeSnapshotExpired` | A signed `409 snapshot_expired`: the bridge no longer holds the snapshot a page of a read belongs to. It extends `BridgeUnavailable`, with `reason` `snapshot_expired` and `retry` `true`.                                                                                       | Starts the read again from its first page.                                                                                                                                            |
| `BridgeConflict`        | A signed `409 conflict`: the reminder or list changed since the connector read it, and nothing was written. It carries the current `reminder` or `list` from the answer.                                                                                                         | Throws `Unreachable`, so the next run reads again and the kit reconciles.                                                                                                             |
| `BridgeRejected`        | A signed `422`: the bridge will not make this write, and wrote nothing. It carries the bridge's `code`, such as `shared_list`, `invalid_date` or `capability_off`, and `message`. Also thrown, with the code `too_large`, for a body over 64 KiB.                                | Chooses by `code`: the kit's `Declined` where the app is not to take the change at all, such as a shared list, and `Refused` for a value the app rejects or a body that is too large. |
| `BridgeOutcomeUnknown`  | No signed answer says whether a write was made ([Writing](#writing)).                                                                                                                                                                                                            | Throws `Unreachable`, never `Refused` or `Declined`, and sends the same `request` again in a later run.                                                                               |
| `BridgeRefused`         | The key is not accepted: an unsigned `401` or `403`, or a signed `403`. It extends the kit's `SettingsRefused`, and its message names `apple-bridge approve <plugin>` and `marfa plugins secret <plugin> apple_bridge_key`.                                                      | Lets it through: the process exits 4 and waits for a settings change.                                                                                                                 |
| `AccountsChanged`       | The accounts the bridge lists are not the ones this connector read from before ([Another Apple Account](#another-apple-account)). It extends the kit's `SettingsRefused` and carries `reason` `account_changed`.                                                                 | Lets it through: the process exits 4 and waits for a settings change.                                                                                                                 |
| `NotTheBridge`          | An answer has no signature, or one this key does not make, except an unsigned `401` or `403`; or it is a redirect, larger than 16 MiB, or, for a range of a file, larger than 8 MiB.                                                                                             | Lets it fail the run. For a write it says nothing of whether the write was made, so the change waits and is sent again.                                                               |
| `BridgeUnreachable`     | The connection is refused, or a read gets no answer in 15 seconds: "The Apple bridge isn't running on this Mac, or isn't listening on port _n_."                                                                                                                                 | Lets it fail the run, and the host starts the connector again later. For a write, nothing was sent.                                                                                   |

A run that is told to stop throws the stop, never one of these, and a write that was in flight then is sent again by the next run. No message, cause or log line holds the key or a request's body. `BridgeConflict` holds the `reminder` or `list` from the bridge's answer as a field, never in its message.

`get` and `send` throw each of these in place of the answer's data, so the answer of a bridge that could not read an app, or of a program that is not the bridge, is never taken for an empty one or for a write that was made.

## Another Apple Account

A connector that reads accounts calls `guardAccounts(state, accounts, env, connector)` with each answer that lists them, before it uses the answer, and declares `confirmAccountsSetting(connector)` among its settings. It also calls `checkAccountsSetting(settings, connector)` inside the function it hands to `main`, so a connector that guards accounts without declaring the setting, or declares it as a secret or not as text, stops at the start with exit 2 and not on the first change of account. Called before `main`, as in `main(connector())`, the error reaches no handler of the kit's, and the process exits 1.

- **The first run** records the account set, with each account's `id` and `active` flag, under the state key `apple_bridge_accounts`.
- **A later answer** that lacks an account recorded as active, or holds it as inactive, throws `AccountsChanged`, so the connector reads nothing from what may be another library. It exits 4, since only the owner can confirm the change.
- **The owner confirms** by setting `<connector>_confirm_accounts` to the value the message names, `<count>:<hash>`, for one run. The message starts with `Set <setting>=<value> for one run to read again.`, so the value survives the 500 characters a condition keeps however many accounts follow. The hash covers the accounts that changed and the last value spent, so a value confirms one change once, and a spent value confirms nothing later. The value is spent only in a run whose state the kit keeps, which it does once every write in the run lands.
- **A value no change used** is spent by the next run in which no recorded account is gone, so a value set for an account that came back cannot confirm the same account going later.
- **A change that loses nothing**, such as a new account, updates the record with no confirmation.
- **Every call passes the full account list**, as the bridge reports the Mac's accounts, however many times a run calls it. An account a call leaves out reads as gone, and a call whose list loses nothing spends the value the owner set, so a run whose calls pass lists that differ offers a new value on every run and never reads again.
