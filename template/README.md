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
5. To carry changes back, give each type a `link_field`, the property that holds the vendor's own id, and write `onChange`. Send an edit's `change.changed` alone, and in a create only what `context.written` names: the owner's mapping can leave a field out of the row, so a field that the row lacks isn't always an empty one ([`onChange`](../kit/README.md#onchange)). A row made by hand in a type with a link goes to the vendor, so something meant to stay in Marfa belongs in a core type.
6. Expect a create to land although its answer is lost. The example sends the row's id as an idempotency key, so that the next try finds what the first one made. Until a try is answered, the example holds back each listed item that has the row's title and that Marfa doesn't know, because the one the create made would become a second row. If your vendor changes a title as it stores it, such as by trimming it, change the row's title the same way before you compare the two. If your vendor takes no such key, use [`change.attempted`](../kit/README.md#other-fields-of-a-change) to look for what the create made. Hand what a try finds to [`settleFound`](../kit/README.md#settling-what-an-earlier-create-made) instead of writing the row over it, because someone might have changed it at the vendor. What only looks like the create's can be the person's own, so a trash never deletes it ([a create that a trash overtakes](../kit/README.md#a-create-or-remake-that-a-trash-or-purge-overtakes)).
7. If the connector carries changes back and has no `inbound`, decide on [`readsOnCarry`](../kit/README.md#readsoncarry). Set it to `true` where reading what changed at the vendor takes a few requests, whatever the account holds. Leave it out where the read grows with the library, and read the rows `context.hints` names.
8. Where a run returns without reading a type or an item it was asked for, call [`context.unread`](../kit/README.md#a-run-that-cant-read-everything), so that no edit made in Marfa replaces a change the run missed. The example calls it for an item with no title and for one that the vendor refuses to show. An item that the list leaves out takes a request of its own, so the example asks for it on a scheduled run and calls `unread` for it on any other. If your vendor lists everything it holds, archive what the list leaves out instead of asking.
9. Hold large batches until the owner confirms them, as the example does. Every kind whose rows `run` archives needs `holdArchives: true` and the text setting `<name>_confirm_archives`, because one wrong answer from the vendor, such as an empty list, would otherwise archive them all ([the archive hold](../kit/README.md#writing-rows)). A connector whose `onChange` deletes at the vendor needs a `preflight` that counts the deletes and hands them to `holdDeletes`, and the text setting `<name>_confirm_deletes`. The example counts what the list leaves out and doesn't ask the vendor about it, because asking about each item could use up the vendor's limit on requests on every run. If your vendor's list drops deleted items, the owner is therefore asked again when a large bin is emptied in Marfa. Where one delete takes much more than itself, such as a list with its tasks, hand it to `confirmDeletes` instead ([`preflight`](../kit/README.md#preflight)).
10. Tell a refused credential from a refused item. Where the vendor refuses the credential, throw `SettingsRefused` with the setting's name: the process exits with code `4`, and its host waits for the owner to change the setting ([exit codes](../kit/README.md#exit-codes)). Where it refuses one item, throw `Refused` or `Unreachable` from `onChange`, so that the run goes on ([when the vendor doesn't take a change](../kit/README.md#when-the-vendor-does-not-take-a-change)). A `403` can be either, such as a token that may only read or an item that someone else owns, so read in your vendor's answer which it is. The example goes by the address: a `403` on the list or on a create stops the connector, and an edit of an item that gets one is sent again on each run. A trash that gets one waits until the row is restored, because one sent again on each run would count toward the hold each time.
11. Check whether your vendor needs any of these, which the example doesn't show:
    - A field that both sides add to, such as a list or a note, goes in the kind's [`merges`](../kit/README.md#the-definition), so that neither side's change is lost.
    - A field that a later run reads off the connector's own rows, such as a file's address, goes in the kind's [`readsBack`](../kit/README.md#fields-a-connector-reads-back).
    - Where the vendor deletes for good, a restored row's item is gone, and the example's restore is refused. To make the item again, write [`remake`](../kit/README.md#remake), and give its create an idempotency key of its own, so that the vendor doesn't answer with the item it deleted.
    - Where the vendor deletes for good, `onChange` reads the item just before the delete and hands that reading to [`keepBeforeTrash`](../kit/README.md#what-the-vendor-held-before-a-trash), so that a restore brings back what changed there since the last run. The same call keeps what the row doesn't hold.

## Generate the plugin folder

After `pnpm build`, run `pnpm connectors:generate`. It writes the rest of `plugin/`: `plugin.json`, a type file for each kind and an edge type file for each connection type Marfa does not ship. `pnpm connectors:check` fails when any of them is out of date or a type has no guidance. Never edit them by hand.

## Test

`test/connector.test.ts` runs the example as a process against a scripted server and a stub vendor. Rewrite it for your connector. `test/quiet-run.test.ts` runs the kit's shared tests: one counts the requests of a run with nothing new, one checks that a row that missed a change takes it once `written` answers something new, and the others run your connector with each of its kinds mapped onto another type. Keep it, with `hold` starting your vendor's stub holding the given number of items and at least one item of every kind. The mapped runs read Marfa's own types from the pinned server, so run `scripts/monorepo.sh` first. Add each setting that names the vendor's address to the list in `scripts/test/provider-address.test.ts`, which then checks that the connector refuses any other address. Then run:

```bash
pnpm install && pnpm build && pnpm test
```

The install adds the connector to `pnpm-lock.yaml`, so commit the lockfile with the connector.

## Run it against a real Marfa

A connector host runs only a connector from a release, because only a release adds the connector's code to its plugin. If you install `connectors/<name>/plugin` and assign the connector to a host, the host logs `its plugin carries no code, so nothing runs`.

To run a connector before its release, start a throwaway Marfa and act as its host yourself. A connector starts only with the key that its host mints for it, never with a key you make by hand. Don't use a Marfa whose items you want to keep.

Work in the repository's root, with the connector built. If you haven't run `scripts/monorepo.sh` yet, run it first: it downloads the server and the `marfa` command to `vendor/`. In the commands, `<name>` is the `name` in `src/definition.ts`.

1. In one terminal, start the server on a free port, in a folder of its own:

   ```bash
   server="$PWD/vendor/marfa-server/marfa-server"
   folder="$(cd "$(mktemp -d)" && pwd -P)"
   echo "$folder"
   (cd "$folder" && MARFA_LISTEN_HOST=127.0.0.1 MARFA_PORT=0 MARFA_CONTROL_SOCKET="$folder/marfa.sock" "$server")
   ```

   It prints the folder, and then logs `Marfa server listening on port <port>`.

2. In a second terminal, set the folder and the port that the first one printed. Commands through the server's private socket need no sign-in:

   ```bash
   folder=<folder>
   url=http://127.0.0.1:<port>
   throwaway() {
     env -u MARFA_API_URL -u MARFA_API_KEY -u MARFA_PROFILE \
       vendor/marfa/marfa --socket "$folder/marfa.sock" "$@"
   }
   ```

3. Install the plugin, assign the connector to a new host, and set its settings and secrets:

   ```bash
   throwaway plugins install connectors/<name>/plugin
   code="$(throwaway hosts add dev --json | node -p 'JSON.parse(fs.readFileSync(0)).code')"
   throwaway plugins assign <name> --host dev
   throwaway plugins settings <name> --set <setting>=<value>
   throwaway plugins secret <name> <setting>
   ```

4. Within 15 minutes, redeem the host's one-time code and mint the connector's key, as a host does:

   ```bash
   host_key="$(printf '{"code":"%s"}' "$code" |
     curl -fsS -H 'Content-Type: application/json' -d @- "$url/connector-hosts/redeem" |
     node -p 'JSON.parse(fs.readFileSync(0)).key')"
   key="$(printf 'Authorization: Bearer %s' "$host_key" |
     curl -fsS -X POST -H @- "$url/connector-hosts/self/connectors/<name>/key" |
     node -p 'JSON.parse(fs.readFileSync(0)).key')"
   ```

   If the code ended before you redeemed it, get another with `throwaway hosts link dev --json`.

5. Run the connector and see what it reported:

   ```bash
   MARFA_API_URL="$url" MARFA_API_KEY="$key" node connectors/<name>/dist/main.js --once
   throwaway connectors list
   ```

   If a setting names a stand-in for the vendor on this machine, also set `MARFA_CONNECTOR_STAND_INS=1` for the connector.

6. Make a key for yourself, which the private socket needs to read or change items, and see what the connector wrote. Change an item under the version that `items get` shows, and the next run carries the change to the vendor:

   ```bash
   mine="$(throwaway keys create --label dev --source dev --all-access --json |
     node -p 'JSON.parse(fs.readFileSync(0)).key')"
   as_owner() {
     env -u MARFA_PROFILE MARFA_API_URL="$url" MARFA_API_KEY="$mine" \
       vendor/marfa/marfa "$@"
   }
   as_owner items list --type <type>
   as_owner items get <id>
   as_owner items update <id> --version <version> --prop <field>=<value>
   ```

7. After you change the code, run `pnpm build` and run the connector again. After you change the definition, also run `pnpm connectors:generate`, and install the plugin again with a later version, such as `--version 0.0.1`. If you added a type or a connection type, also mint the key again with the second command of step 4, because a key can write only the types its plugin named when it was minted.
8. When you're done, stop the server with Control-C and delete its folder.

After a release, [Run a plugin's connector on a connector host](https://docs.marfa.so/use/run-a-plugin-connector) says how an owner installs the connector and links a host.

## What generation writes

The plugin each connector is published as, in the shape `types/<name>/` has (`plugin.json` with a `connector` section, `types/<id>.json` with `<id>.md` beside it, `edge-types/<id>.json`). Everything but the Markdown is generated from the connector's `connector()` in its `src/definition.ts` (`src/main.ts` only starts it): `title`, `mark`, `maker`, `marfa` (the later of the release every connector needs and the `marfa` it names for what its runs use), `source`, `runs` (`on: "host"`, and `every_minutes` where the definition sets `runEvery`), its `settings` (each a `name` in lowercase snake case, a `label`, a `kind` of `text`, `number`, `boolean` or `choice`, `secret` for text only and never with a `default`, `multiline` for text only, written only when `true`, `default`, `required` and `choices`) and its `types`, each a kind with a `name`, a `direction`, `default_mapping` with `enabled: false` where it ships off, and `tags` and `favorite` where it brings them. The connector's `edge_types` are the edge types of its `connections`, its own and Marfa's, so the key a host mints writes exactly those. A host-minted key writes only its kinds' types, so a definition declares every type the connector can ever write in its widest shape; one that changes with a setting takes the settings as `connector(settings)`, `main.ts` hands `connector` itself to `main`, which builds it again from the settings Marfa holds at the start of every run, and the definition exports `widest`, the settings that give it its widest shape, which the generator builds it from. A definition reads no `process.env`. After `pnpm build`, `pnpm connectors:generate` rewrites the JSON and `pnpm connectors:check`, which `Checks` runs, fails when any is out of date, when a type has no guidance or when a guidance file has no type; never edit the JSON by hand. Write each type's guidance, at most 1,000 characters, in `types/<id>.md`.
