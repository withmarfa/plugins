# plugins

WithMarfa's plugins for Marfa. A plugin is what an owner adds to a Marfa: a connector, a family of common types (`common.*`) with guidance on using them, or both. This repository holds the connectors, the kit and template they are built from, the connector host that runs them, and the common type families.

- **Names.** Never call this repository a directory, registry or marketplace. Marfa's docs keep their Catalog as the reference of everything a Marfa can hold. The Marfa plugin for Claude Code and Codex is withmarfa/marfa-plugin, a different thing.
- **Public, before release.** This repository is public while development continues, which is not a release milestone.

## Where things are

- `types/<name>/`: a common type family (`types/README.md`).
- `kit/`: `@withmarfa/connector`, the runtime every connector is built on. `kit/README.md` is the reference for how a run goes, settings, mapping, carrying changes back, exit codes and telemetry.
- `shared/`: private packages that related connectors share.
- `template/`: what a new connector starts from. `template/README.md` has the steps.
- `connectors/<name>/`: a connector, run and never published. Its `plugin/` folder is what a release publishes.
- `host/`: the connector host, `marfa-connector-host`. `host/README.md` says how an owner uses it and how it works.
- `scripts/`: the pins, the proof, the release and the repository's own tests. `scripts/README.md` describes each, and what each CI job runs.

## Commands

Use Node 26 or later. No Marfa checkout is needed.

- `pnpm install --frozen-lockfile`, then `pnpm build`. The tests and the proof run built code, so build again after a change.
- `pnpm typecheck`, `pnpm lint`, `pnpm format:check`.
- `scripts/monorepo.sh` before `pnpm test` or `pnpm proof`: it downloads the pinned release's `marfa-server` and `marfa`. The first `pnpm test` also downloads the Node the host carries.
- `pnpm test` for every unit test, or `pnpm exec vitest run <path>` for one file.
- `pnpm proof --group <name>` for one proof group, or `pnpm proof` for all. The groups marked `hooks` in `scripts/proof/shards.ts` also need `scripts/monorepo.sh hooks`, which builds a server from source with Rust.
- `pnpm connectors:generate` after `pnpm build` when a connector's definition changes, and `pnpm connectors:check` to check the result.

## Rules for connectors and types

- **A published type family only ever gains** fields, status words and types. It never loses or narrows one.
- **Never edit the JSON in `connectors/*/plugin/` by hand.** Change `src/definition.ts` and run `pnpm connectors:generate`. Only the guidance, `types/<id>.md`, is written by hand, at most 1,000 characters each.
- **A definition declares every type the connector can ever write, in its widest shape,** and reads no `process.env`. A host-minted key writes only the types the plugin declares.
- **A connector names no tier when it creates an item.** The server gives the item the tier the owner's mapping chose, `feed` by default. Moving an item between tiers otherwise is a person's or an app's act.
- **A connector writes to its vendor only through the kit's watch phase,** and only where its brief says it carries changes back.
- **A connector reaches its vendor only through `guardedFetch`** (`@withmarfa/connector/fetch`), which refuses private and loopback addresses that the host's sandbox cannot. Lint refuses other ways to the network, but cannot see inside a library: hand `guardedFetch` to a library that sends its own requests, as the GitHub connector does with Octokit.
- **A connector reads a setting that names its vendor's address with `providerAddress`,** given the vendor's origin as a constant in its code, so a credential goes only there.
- **The transport to Marfa is `@withmarfa/client`** and nothing else.
- **A connector needs Node 26 or later.** The connector host carries the release that `host/node.json` pins.

## Secrets, privacy and telemetry

- **A connector's settings and secrets live in Marfa.** The owner sets them, and the kit reads them at the start of every run. Nothing in this repository holds a value, and `--setup` prints commands and writes no file.
- **A connector's environment holds only** `MARFA_API_URL`, `MARFA_API_KEY`, the telemetry settings and, for a connector that uses the Apple bridge, `MARFA_APPLE_BRIDGE_PORT`, which the connector host sets (`shared/apple-bridge/README.md`).
- **`MARFA_CONNECTOR_STAND_INS=1` is for the tests, the proof and `scripts/`.** Without it, a connector refuses a vendor's stand-in on this machine. The connector host never sets it or passes it on.
- **The kit redacts every secret** from the log, conditions, run reports, errors and telemetry as soon as it reads it.
- **The host's keys** (`host.key` and `connectors/<plugin>/key`) are mode 600. A connector's key goes only into that connector's `MARFA_API_KEY`, never on a command line or in `status`. The host deletes the connectors' keys when `install` links it again, when a connector leaves it, and when the Marfa it is linked to refuses the host's own key. When another Marfa answers at that address and refuses the key, the host deletes nothing.
- **Marfa sends nothing about itself until its owner sets where.** Shipped code carries no vendor token, name or dependency, and sends nothing by default. The kit exports telemetry over OTLP only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and loads that code only then.
- **The connector host asks GitHub for releases once a day, unless the owner turns that off:** for its own, and, only on a Mac that has an Apple bridge, for withmarfa/apple-bridge's. Neither request says anything of the instance. `host/README.md` lists every request.
- **Nothing of a downloaded bridge runs before its proof, signature, version and macOS are checked** (`host/src/bridge.ts`). The repository, its numbers and the signing team are constants there, which a fork changes.
- **A failure must reach the owner.** Who records it depends on when it happens:
  - A run that fails is recorded in Marfa with its error, by the kit.
  - A connector that ends with an error it did not report, or that cannot start because its code is refused or its sandbox cannot be checked, gets a failed run from the connector host.
  - A start that fails before the connector registers is logged, and exported when telemetry is on. A failure before telemetry starts, such as a missing `MARFA_API_KEY`, is logged only.

## Tests

- **A new proof group** needs an entry in `scripts/proof/shards.ts` and a runner in `scripts/proof/main.ts`. Refresh a group's `seconds` when its time changes a lot, since they balance the shards.
- **A test never asserts how long something took.** It counts the work, or relies on the test timeout to end a hang.
- **Make an HTTP stub that unit test files share with `createResettingServer`** (`scripts/proof/resetting-server.ts`), not `createServer`, and call `closeAllConnections` before `close`, which closes idle connections itself. Otherwise each stopped server keeps a port for 30 seconds on macOS, and full runs side by side use up the machine's ports.
- **A failed test runs once more in CI,** and the job summary lists each one that then passed. A test listed more than once gets an issue and a fix.

## Working here

- Read Code Review Rules, at the end of this file, before you build: a finished change is held to them.
- American English in code, comments, commits and prose.
- Strict TypeScript.
- Removed means gone: no shims, aliases or compatibility paths.
- No personal details of any machine or person: no absolute paths, hostnames, account names or credentials. Configuration comes from the environment.

## Getting work to `main`

- Make worktrees in `.claude/worktrees/`: `git worktree add .claude/worktrees/<name> -b <branch> origin/main`.
- Use scoped Conventional Commits, such as `feat(kit):` or `fix(rss):`.
- Work reaches `main` only through a pull request from a feature branch. Never push `main`.
- Open a pull request as a draft, with the sections **Summary**, **Changes**, **Testing**, **Notes for reviewers** and **Checklist**. Fill in the first three and tick every box honestly, or the required check `Pull request description` fails.
- **A draft runs only `Checks`, without the tests.** Marking it ready, and every push after, runs everything the change can affect. The required checks are `Full CI` and `Pull request description`. On a draft the gate is named `Draft CI`, so `Full CI` stays expected and blocks the merge until the ready run finishes.
- **A session merges its own pull request** once the review its risk calls for is done, with that depth stated on the pull request: squash, branch deleted. It waits for every required check, except in the admin-merge cases below.
- CodeQL is not a required check, so auto-merge ignores it: wait for its run to finish green before you merge a change to code. The dependency audit is not required either.
- **Getting finished work to `main` comes first.** Branches need not be up to date with `main`, so update one only for a conflict or for something on `main` it needs. When `main` is red, fix it first in one small pull request, because a red `main` fails every open pull request's checks.
- Never hold back a push or a check to ration runners. Merge a stack in order, and cancel superseded runs.
- **After the merge,** remove the worktree with `git worktree remove`, then its branch with `git branch -D`, because git sees a squash-merged branch as unmerged. Then run `git pull --ff-only` on `main`. If git refuses a removal, report it rather than forcing it.

### Admin merges

`gh pr merge <number> --squash --admin --delete-branch` goes ahead without waiting for `Full CI` in these cases only, and the pull request says which:

1. The jobs left are ones the change cannot affect.
2. Check bookkeeping, on a head that passed its full checks.
3. A fix for a red `main` that changes only tests, once its local quick checks pass.
4. A pull request that failed only because `main` was red, once `main` is fixed, when the only failed jobs are the ones `main` broke and its local quick checks pass. It needs no rebase and no full rerun.
5. A clean update from `main` of a head that passed `Full CI`, once the run the update starts is cancelled and `git diff origin/main...HEAD` shows the same change as before the update.

A change to data, access, the Marfa pin (`scripts/monorepo.commit`), a migration or a release waits for `Full CI` to pass, except for a clean update from `main` of a head that already passed it.

GitHub merges no draft, so mark one ready and cancel the run that starts first. After an admin merge, watch the merged commit's runs on `main` and fix `main` forward if one fails.

### Dependabot pull requests

A run that Dependabot starts is held: its jobs are skipped and `Full CI` stays expected, so nothing merges untested.

- To check one, run `gh pr ready --undo <number> && gh pr ready <number>`, or push a commit to its branch. Only a push also runs the dependency audit.
- Rerunning a held run leaves it held. Don't close and reopen the pull request, because closing it makes Dependabot drop the update.

## CI

- **Every job runs on a standard GitHub-hosted runner,** never a personal self-hosted runner or a paid third-party one.
- **`scripts/ci-changes.ts` decides which jobs a change runs,** and a skipped job passes its required check. `scripts/test/ci-changes.test.ts` pins the rules, and any doubt runs everything.
- **Markdown under `types/<name>/` and `connectors/<name>/plugin/` is code,** because a type's guidance ships in the plugin. It runs `Plugins` and `Proof`.
- A job's time limit is about twice its usual longest time. Keep it so when a job gets slower or faster.
- A scheduled workflow that fails opens, or comments on, one issue titled `Scheduled run failed: <workflow>`.

## The pins

The Marfa pin (`scripts/monorepo.commit`, with `@withmarfa/client` in the host, kit and scripts manifests) and the Node pin (`host/node.json`) move by themselves: `follow-releases.yml` and `follow-node.yml` open a pull request each day there is something newer, with auto-merge armed.

- Before moving a pin by hand, look for an open pull request that changes it. `scripts/README.md` has the steps.
- A pin's pull request that fails its checks stays open and stops the next. The session that finds it fixes it or closes it.
- Merging one starts no release.

## Versions

- Every version is the previous one plus 0.0.1, whatever the size of the change.
- A version exists only as a git tag, and no one writes one into a file. The session that finishes a logical set of merged work creates the tag, unless its brief says not to.
- Pushing the tag `v<version>` runs `.github/workflows/release.yml`, which releases every plugin at that version, once the commit's CI run on `main` has passed. A release is never overwritten. A manual run builds everything and publishes nothing.

## Writing

- Public prose (README, docs, issues, pull requests) follows the Google developer documentation style guide, in American English, with docs organized by Diátaxis: tutorials, how-to guides, reference and explanation kept apart.
- A change that a reader of Marfa's docs would notice opens an issue on withmarfa/docs saying what changed, why and for whom. A new plugin is the exception: whoever builds it writes its Catalog page there, merged once the plugin is released.

## Comments

The code is the source of truth. Code that reads well matters more than explanation around it. A comment says only what the code cannot, and when in doubt, it goes.

A comment stays for these four reasons only, each in as few lines as it needs:

1. **A constraint from outside:** Node and its permission flags, the macOS and Linux sandbox, a vendor API (Todoist, GitHub, Readwise, Raindrop and the like), a library or a protocol. Check the claim for the version in use (`pnpm-lock.yaml`, `host/node.json`, the vendor's current documentation or a quick run) before you write it, and name the version or link the source. A claim that cannot be settled cheaply is not written, unless it guards working code. Then one line says what not to replace that code with, and the claim goes to an issue.
2. **A trap the code cannot carry:** an ordering, a race, a guard, a wait or a fallback that a competent agent reading only the code would "fix" and break. Try a name, a type, an assertion or a test first. In tests, this includes why a wait, a fixed clock, a retry or a stub's shape is needed, and the witness of a test that asserts absence.
3. **The kit's exported docs:** the exports listed in `kit/package.json` are the public API for connector authors. Each doc is a one-line summary, then a refusal, an error or a non-obvious condition the author needs. Not how the kit does it. Internal items get no doc comment; a trap there is a plain `//` line.
4. **A comment a tool requires,** such as a lint or `@ts-expect-error` reason, a license header, or the tag after a pinned action in a workflow (`uses: x@<sha> # v4.2.0`).

Everything else has a better home, and one fact lives in one place:

| What                                                      | Where                                |
| --------------------------------------------------------- | ------------------------------------ |
| What the code does                                        | The code: names, types and structure |
| What must stay true                                       | A type, an assertion or a test       |
| What a connector author can rely on                       | The kit's doc comments               |
| Why it was built, and what is left to do                  | The issue                            |
| How a change was made, and a reviewer's question answered | The pull request and its commits     |
| A convention or trap across the repository                | This file                            |

So never: narration or restating, history ("previously", "no longer", "used to"), our issue numbers, people, `TODO` or `FIXME` (file an issue), a paragraph where one line does, or text repeated between a type and its members or across files.

`scripts/check-comments.ts` fails a pull request for the bans a pattern can catch, in whole-line comments the change adds. It cannot judge the rest of this section, so review does.

## Code Review Rules

Report only a real problem: one that breaks the issue's acceptance criteria, a rule written in an instruction file (quote it) or correctness, and say how it fails: the input, state or step, and what goes wrong. If you cannot say how it fails, it is not a finding. Leave formatting, lint and anything CI catches to CI, and skip any convention that is not written down. Check the whole tree, not only the diff, and name each finding by the check it breaks.

- **Done.** The acceptance criteria are met, the change was run for real in the conditions it will meet and not only compiled, new behavior has a test that was seen failing first, and what the pull request claims is true. A test that asserts absence has a witness: the same path with the condition removed produces the thing.
- **True.** A comment, doc, instruction file or contract statement the change touches or leaves untrue is a finding, fixed in the same change. New prose follows the standard under Writing for its kind. A claim of completeness ("all callers updated") is checked by searching, not accepted.
- **Comments.** A comment that Comments bans is a finding, and so is an explanation added to answer a review: the answer belongs in the pull request. So is a cut comment that guarded a trap, an outside constraint or a condition a caller needs.
- **Nothing left behind.** Dead code, shims, old names and references to removed things.
- **Every path.** A permission, check or interpretation of a value holds at every operation, including one the change adds, and in every copy of the logic: the server and the working copy, a fallback, a retry. Nothing is exempted by a name or field someone else controls.
- **Check and write are one step.** A decision is made on the state the write commits, with no wait, retry or asynchronous boundary between. Intent kept for a retry is captured, unchangeable, when it is sent, and announcements follow the order the writes were admitted.
- **Report only what is known.** Success, absence, completeness and current authority are claimed only on evidence that proves them: a refusal does not prove a write never committed, an old receipt does not prove present access, a partial snapshot is not a full inventory. A failure is not cleared by an unrelated operation.
- **Keep what people made.** A refused, failed or uncertain write is kept where the person can get it back, never dropped or rolled over newer work. Clean-up acts only on what it proved gone, and an edit keeps every byte it did not mean to change.
- **Real conditions.** Real clocks and dates, number ranges across languages and SQLite, runtime limits, slow or absent peers, untidy input, other platforms and file systems. One bad item, slow peer or hiccup stays contained and never takes down the batch, the folder or the job.
- **Rare cases.** A finding says what must go wrong first, and how a person gets there. One that needs two or more unlucky things together (a crash or lost answer at one moment, a server put back to an older copy, more than a month away, two writers within the same few seconds, damaged data, input nobody would make) is said in the pull request, not filed. A random search compares before and after: what `main` already does isn't a finding. A guard for a rare case is measured first where nothing has gone wrong. A part that fails review twice comes out, and its limit is written down.
- **Flaky tests.** An unexplained flaky test is a finding: reproduce it, or say exactly why it cannot recur.
- **Nothing leaves by default.** A change that makes anything leave the owner's machine with no destination set, or that adds a vendor name, token, setting or dependency to product code outside the vendor check's allowlist, is a defect.

Mark a finding blocking when it changes how Marfa behaves or breaks a criterion or rule, and a quick fix when it is a name, a stale reference or a wrong count. Keep a problem that was there before the change apart from findings against it, and list it only if it is clearly wrong and would keep coming up.
