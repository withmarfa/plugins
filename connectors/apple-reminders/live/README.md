# Apple Reminders live check

A check you run by hand on a Mac, against the real Apple bridge and Reminders. It runs the Apple Reminders connector, as built, against a throwaway local Marfa server and the bridge, and prints a numbered list of statements, each `ok` or `FAIL` with its evidence. It never runs in CI: no test glob, proof shard or workflow picks it up.

The check reads your whole Reminders library. It writes only to a list it makes itself, and the bridge enforces that: the check refuses to start unless the bridge has a write limit set for `apple-reminders`, and a list the plugin makes through the bridge joins that limit, so a write to any other list is refused by the bridge as `outside_limit`.

## Before you start

From the repository root:

1. Install and build: `pnpm install --frozen-lockfile`, then `pnpm build`.
1. Fetch the pinned Marfa server: `scripts/monorepo.sh`.
1. Start the Apple bridge app, with Full Disk Access and full access to Reminders.
1. Approve the plugin, and keep its key: `apple-bridge approve apple-reminders`.
1. Set a write limit, naming any list you keep for tests: `apple-bridge limit apple-reminders --lists <list id>`. The check adds its own list to the limit.

## Run the check

Put the key in `APPLE_BRIDGE_KEY`. The check and the connector find the bridge's port in the bridge's own settings:

```sh
APPLE_BRIDGE_KEY=<key> node --experimental-strip-types connectors/apple-reminders/live/check.ts
```

The key is never printed. The check removes `APPLE_BRIDGE_KEY` from its environment as soon as it reads it, and gives it to the connector only as its `apple_bridge_key` setting on the local Marfa server.

It checks, in this order:

1. The whole library is read in with `apple_reminders_read_only` on, and every reminder in a shared list is marked not editable.
1. Two runs with writes on send nothing, and the bridge's count of writes refused outside the limit doesn't move. A refusal there means the connector rewrites what it read, and stops the check.
1. A reminder made in Marfa reaches the check's list with a tag, the flag, a due time in a zone, a URL and a subtask, each read back from the bridge's library.
1. An edit in Marfa reaches Reminders, and a change made through the bridge reaches Marfa.
1. A trash in Marfa deletes the reminder, and a restore brings the same reminder back.
1. A run after all that sends nothing, and nothing was refused outside the limit.
1. The check's list and its reminders are deleted. Reminders keeps them in Recently Deleted for about 30 days.

The check exits `0` when every statement holds, `1` when any fails, and `2` when it refuses to start.

### Options

- `--self-test`: runs the whole check against the stub bridge in `scripts/proof/apple-bridge-stub.ts`, with no key.
- `--clean`: deletes the list an earlier run made and could not delete.

### If a run stops

The check writes the id of the list it makes to `~/.cache/marfa-apple-reminders-live/made.json`. Clean-up runs at the end of every run, failed or not. If the process is killed before clean-up finishes, run the check with `--clean`. The check refuses to start while that file names a list.
