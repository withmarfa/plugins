# Apple Notes live check

A check you run by hand on a Mac, against the real Apple bridge and Notes. It runs the Apple Notes connector, as built, against a throwaway local Marfa server and the bridge, and prints a numbered list of statements, each `ok` or `FAIL` with its evidence. It never runs in CI: no test glob, proof shard or workflow picks it up.

The check reads your whole Notes library and writes nothing to Notes: the connector is read only, and so is the check.

## Before you start

From the repository root:

1. Install and build: `pnpm install --frozen-lockfile`, then `pnpm build`.
1. Fetch the pinned Marfa server: `scripts/monorepo.sh`.
1. Start the Apple bridge app, with Full Disk Access.
1. Approve the plugin, and keep its key: `apple-bridge approve apple-notes`.

## Run the check

Put the key in `APPLE_BRIDGE_KEY`, and the port in `APPLE_BRIDGE_PORT` if the bridge doesn't listen on 47219:

```sh
APPLE_BRIDGE_KEY=<key> node --experimental-strip-types connectors/apple-notes/live/check.ts
```

The key is never printed. The check removes `APPLE_BRIDGE_KEY` from its environment as soon as it reads it, and gives it to the connector only as its `apple_bridge_key` setting on the local Marfa server.

It checks, in this order:

1. Every folder and note of an active account comes in with its title, and its body where Notes can read it. A locked note has no body.
1. Each folder is under its parent, each note is in its folder, and each link between notes is a `references` connection.
1. Each attachment comes in as a file row attached to its note, holding the bytes whose SHA-256 the bridge listed.
1. A second run moves no row, and the bridge's revision is the one the check read first. A library that changes while the check runs makes the check ask for another run.

The first run uploads every attachment, so a large library takes a while.

The check exits `0` when every statement holds, `1` when any fails, and `2` when it refuses to start.

### Options

- `--self-test`: runs the whole check against the stub bridge in `scripts/proof/apple-notes-stub.ts`, with no key.
