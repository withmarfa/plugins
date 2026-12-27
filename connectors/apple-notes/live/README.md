# Apple Notes live check

A check you run by hand on a Mac, against the real Apple bridge and Notes. It runs the Apple Notes connector, as built, against a throwaway local Marfa server and the bridge, as one process that it wakes for each run, as the connector host does, and prints a numbered list of statements, each `ok` or `FAIL` with its evidence. It never runs in CI: no test glob, proof shard or workflow picks it up.

The check reads your whole Notes library. It writes nothing to Notes unless you add `--write`, and then it writes only in a folder it makes for itself and deletes at the end.

## Before you start

From the repository root:

1. Install and build: `pnpm install --frozen-lockfile`, then `pnpm build`.
1. Fetch the pinned Marfa server: `scripts/monorepo.sh`.
1. Start the Apple bridge app, with Full Disk Access.
1. Approve the plugin, and keep its key: `apple-bridge approve apple-notes`.

## Run the check

Put the key in `APPLE_BRIDGE_KEY`. The check and the connector find the bridge's port in the bridge's own settings:

```sh
APPLE_BRIDGE_KEY=<key> node --experimental-strip-types connectors/apple-notes/live/check.ts
```

The key is never printed. The check removes `APPLE_BRIDGE_KEY` from its environment as soon as it reads it, and gives it to the connector only as its `apple_bridge_key` setting on the local Marfa server.

It checks, in this order:

1. Every folder and note of an active account comes in with its title, and its body where Notes can read it. A locked note has no body.
1. Each folder is under its parent, each note is in its folder, and each link between notes is a `references` connection.
1. Each attachment comes in as a file row attached to its note, holding the bytes whose SHA-256 the bridge listed.
1. A second run moves no row, and the bridge's revision is the one the check read first. A library that changes while the check runs makes the check ask for another run.

With `--write`, it then makes a folder named `Marfa live check <random>` with AppleScript, and checks, in that folder only:

1. A note made in Marfa is made in the folder with its text, a tag and the pin.
1. A tag added in Marfa, and then text added at the end, reach the note with no conflicted copy, the text after the tag's line, and the run after writes nothing.
1. Text added at the start, at the end and as a new checklist item reaches the note, and the run after writes nothing.
1. Text added at the end that starts with a checklist item reaches the note exactly as written, and so does a table added at the end.
1. Text added at the end while the connector waits reaches the note from a new connector process, started after the first is stopped, and the run after writes nothing.
1. A change inside the text is declined: Notes keeps its text and Marfa keeps a conflicted copy.
1. Putting the note in the bin moves it to Recently Deleted, and restoring it brings the same note back.

Marfa writes a note's text only once it has been left alone for 2 minutes, so the check waits that long seven times. At the end it deletes the folder, which moves the note to Recently Deleted. The first `--write` run asks for permission to control Notes.

The first run uploads every attachment, so a large library takes a while.

The check exits `0` when every statement holds, `1` when any fails, and `2` when it refuses to start.

### Options

- `--write`: also writes to Notes, only in the folder the check makes.
- `--folder <name>`: with `--write`, writes in this existing folder instead of making one, and at the end moves only the note it made to Recently Deleted. Use it when the bridge limits the plugin to one folder, since the bridge then serves no folder the check makes.
- `--self-test`: runs the whole check against the stub bridge in `scripts/proof/apple-notes-stub.ts`, with no key.
