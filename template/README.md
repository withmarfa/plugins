# A new connector

A connector is a small folder: `src/definition.ts` says what the connector is and what one run reads from its vendor, and `src/main.ts` starts it. The kit, `@withmarfa/connector`, does the rest: it registers the connector, reads its settings from Marfa, writes only what changed, carries changes made in Marfa back to the vendor where you ask it to, and reports each run. The [kit's README](../kit/README.md) is the reference for what it does: the key, settings, mapping, carrying changes back, webhooks, exit codes and telemetry. The kit's exported types and their comments in `kit/src/define.ts` describe each option.

## Start one

1. Copy the template without its build output and installed packages, and set `name` in the copy's `package.json` to `<name>`:

   ```bash
   mkdir connectors/<name>
   cp -R template/connector/package.json template/connector/tsconfig.json template/connector/src template/connector/test template/connector/plugin connectors/<name>/
   ```

2. Add `{ "path": "connectors/<name>" }` to the references in the root `tsconfig.json`.

## Define the connector

1. Replace `src/example.item.json` with the type the connector writes, and write its guidance, at most 1,000 characters, in `plugin/types/<id>.md`.
2. In `src/definition.ts`, name the connector and its plugin (`title`, an Iconify `mark` and `maker`), its `source` and the source's name and mark. Give it `types`, each with a `name`, a `direction` (`in`, `out` or `both`) and a type with the `fields` the vendor holds. Declare the `settings` it reads, each with a lowercase snake case `name`, a `label` and a `kind` (`text`, `number`, `boolean` or `choice`), and `secret`, `default`, `required` or `choices` where they apply. Write `run`, which reads the vendor and hands what it found to `upsert`, and what the vendor deleted to `archive`.
3. Export the definition as `connector()` and read no `process.env` in it. The owner sets each setting in Marfa, and the kit reads it from there at the start of every run.
4. Set `vendorOrigin` in `src/definition.ts` to your vendor's origin. Use this constant to set the default API address. Pass it to `providerAddress` in `checkEnv` and before each request. Send requests through `guardedFetch` from `@withmarfa/connector/fetch` and spread the returned `reach` into the request options. Lint rejects direct calls to `fetch` and `node:http`. The [kit's README](../kit/README.md#fetching-from-the-vendor) explains which addresses and redirects the kit allows. To run the connector against a stand-in for the vendor on this machine, set `MARFA_CONNECTOR_STAND_INS=1` in its environment, as the tests do. Without it, the connector refuses the address.
5. To carry changes back, give each type a `link_field`, the property that holds the vendor's own id, and write `onChange`. A row made by hand in a type with a link goes to the vendor, so something meant to stay in Marfa belongs in a core type.
6. Declare `readsOnCarry` in a connector that carries changes back and has no `inbound`, with the reason for its answer. Answer `true` where reading what changed at the vendor takes a few requests whatever the account holds, so that the run an edit in Marfa starts also takes the vendor's changes. Answer `false` where the read grows with the library, and read the rows `context.hints` names. The [kit's README](../kit/README.md#readsoncarry) says what the answer changes.
7. Say what a run read. A run that finds nothing new still calls `upsert` with an empty list, and one that stops partway calls `context.unread`, as [A run that can't read everything](../kit/README.md#a-run-that-cant-read-everything) says. An edit made in Marfa otherwise waits, or goes out over a change the run missed.

## Generate the plugin folder

After `pnpm build`, run `pnpm connectors:generate`. It writes the rest of `plugin/`: `plugin.json`, a type file for each kind and an edge type file for each connection type Marfa does not ship. `pnpm connectors:check` fails when any of them is out of date or a type has no guidance. Never edit them by hand.

## Test

`test/connector.test.ts` runs the example as a process against a scripted server and a stub vendor. Rewrite it for your connector. `test/quiet-run.test.ts` runs the kit's shared tests: one counts the requests of a run with nothing new, and the others run your connector with each of its kinds mapped onto another type. Keep it, with `hold` starting your vendor's stub holding the given number of items and at least one item of every kind. The mapped runs read Marfa's own types from the pinned server, so run `scripts/monorepo.sh` first. Then run:

```bash
pnpm install && pnpm build && pnpm test
```

The install adds the connector to `pnpm-lock.yaml`, so commit the lockfile with the connector.

## Run it under a host

A connector starts from the key its connector host mints for it, never from a key you make by hand. Install the plugin, link a host and assign the connector to it, as [Run a plugin's connector on a connector host](https://docs.marfa.so/use/run-a-plugin-connector) says. Linking a host needs a sign-in from the last fifteen minutes:

```bash
marfa plugins install connectors/<name>/plugin
marfa login --fresh-sign-in
marfa hosts add "<machine>"
marfa plugins assign <name> --host "<machine>"
```

Owners set the settings with `marfa plugins settings <name> --set <setting>=<value>` and each secret with `marfa plugins secret <name> <setting>`. The host starts the connector with its key, and the connector keeps no file: its state and settings are on the instance.

A connector runs under the connector host.

## What generation writes

The plugin each connector is published as, in the shape `types/<name>/` has (`plugin.json` with a `connector` section, `types/<id>.json` with `<id>.md` beside it, `edge-types/<id>.json`). Everything but the Markdown is generated from the connector's `connector()` in its `src/definition.ts` (`src/main.ts` only starts it): `title`, `mark`, `maker`, `marfa` (the later of what the definition's own features need and the `marfa` it names for what its runs use), `source`, `runs` (`on: "host"`, and `every_minutes` where the definition sets `runEvery`, which raises `marfa` to at least 0.0.129), its `settings` (each a `name` in lowercase snake case, a `label`, a `kind` of `text`, `number`, `boolean` or `choice`, `secret` for text only and never with a `default`, `multiline` for text only, written only when `true`, `default`, `required` and `choices`) and its `types`, each a kind with a `name`, a `direction`, `default_mapping` with `enabled: false` where it ships off, and `tags` and `favorite` where it brings them. The connector's `edge_types` are the edge types of its `connections`, its own and Marfa's, so the key a host mints writes exactly those. A host-minted key writes only its kinds' types, so a definition declares every type the connector can ever write in its widest shape; one that changes with a setting takes the settings as `connector(settings)`, `main.ts` hands `connector` itself to `main`, which builds it again from the settings Marfa holds at the start of every run, and the definition exports `widest`, the settings that give it its widest shape, which the generator builds it from. A definition reads no `process.env`. After `pnpm build`, `pnpm connectors:generate` rewrites the JSON and `pnpm connectors:check`, which `Checks` runs, fails when any is out of date, when a type has no guidance or when a guidance file has no type; never edit the JSON by hand. Write each type's guidance, at most 1,000 characters, in `types/<id>.md`.
