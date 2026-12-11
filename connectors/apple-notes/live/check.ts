import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

type ProofServerModule = typeof import("../../../scripts/proof/server.ts");
type ProofHostModule = typeof import("../../../scripts/proof/host.ts");
type ProofConnectorModule =
  typeof import("../../../scripts/proof/connector.ts");
type StubModule = typeof import("../../../scripts/proof/apple-notes-stub.ts");
type BridgeModule = typeof import("../../../shared/apple-bridge/src/index.ts");
type LibraryModule = typeof import("../src/library.ts");
type RowsModule = typeof import("../src/rows.ts");
type DiffModule = typeof import("../src/diff.ts");
type Launched = Awaited<ReturnType<ProofConnectorModule["launchProof"]>>;
type MarfaClient = Parameters<ProofConnectorModule["rowsOf"]>[0];
type Item = Awaited<ReturnType<ProofConnectorModule["item"]>>;

const root = resolve(import.meta.dirname, "../../..");
const plugin = "apple-notes";
const argv = process.argv.slice(2);
const folderAt = argv.indexOf("--folder");
const givenFolder = folderAt === -1 ? undefined : argv[folderAt + 1];
const args = new Set(
  folderAt === -1 ? argv : argv.filter((_, at) => at !== folderAt + 1),
);
const selfTest = args.has("--self-test");
const writing = args.has("--write");

const usage = `Usage: node --experimental-strip-types connectors/apple-notes/live/check.ts [--write [--folder <name>]] [--self-test]

  (no option)       Run the check against the Apple bridge on this Mac, with
                    the apple-notes key in APPLE_BRIDGE_KEY (and the port in
                    APPLE_BRIDGE_PORT where it isn't 47219).
  --write           Also write to Notes, only in a folder the check makes and
                    deletes when it ends.
  --folder <name>   With --write, write in this folder, which must exist,
                    instead, and delete only the note the check made there.
  --self-test       Run the check against the stub bridge, with no key.`;

if (args.has("--help")) {
  console.log(usage);
  process.exit(0);
}
for (const arg of args) {
  if (arg !== "--self-test" && arg !== "--write" && arg !== "--folder") {
    console.error(`Unknown option ${arg}.\n\n${usage}`);
    process.exit(2);
  }
}
if (folderAt !== -1 && (givenFolder === undefined || !writing || selfTest)) {
  console.error(
    `--folder takes a folder's name, with --write only.\n\n${usage}`,
  );
  process.exit(2);
}

const secrets: string[] = [];
function say(text: string): void {
  let out = text;
  for (const secret of secrets)
    if (secret !== "") out = out.split(secret).join("[redacted]");
  console.log(out);
}

let statements = 0;
let failures = 0;
async function statement(
  text: string,
  work: () => Promise<string>,
): Promise<void> {
  statements += 1;
  try {
    say(`${String(statements)}. ok   ${text}: ${await work()}`);
  } catch (error) {
    failures += 1;
    say(
      `${String(statements)}. FAIL ${text}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`no ${what}`);
  return value;
}

async function load<T>(path: string): Promise<T> {
  const file = join(root, path);
  if (!existsSync(file))
    throw new Error(`${path} is missing; run pnpm build first`);
  return (await import(pathToFileURL(file).href)) as T;
}

/** The ES module build of `@withmarfa/client`, as the scripts package resolves it. */
async function marfaClient(): Promise<{
  createClient: (options: {
    baseUrl: string;
    credential: string;
  }) => MarfaClient;
}> {
  const required = createRequire(join(root, "scripts/package.json")).resolve(
    "@withmarfa/client",
  );
  let folder = dirname(required);
  while (!existsSync(join(folder, "package.json"))) folder = dirname(folder);
  const manifest = JSON.parse(
    readFileSync(join(folder, "package.json"), "utf8"),
  ) as {
    exports: Record<string, { import: { default: string } }>;
  };
  const entry = must(manifest.exports["."], "client entry").import.default;
  return (await import(pathToFileURL(join(folder, entry)).href)) as Awaited<
    ReturnType<typeof marfaClient>
  >;
}

async function main(): Promise<number> {
  const { connectBridge } = await load<BridgeModule>(
    "shared/apple-bridge/dist/index.js",
  );
  let key = process.env["APPLE_BRIDGE_KEY"] ?? "";
  // Read once and removed, so no process the check starts inherits it.
  Reflect.deleteProperty(process.env, "APPLE_BRIDGE_KEY");
  let port = Number(process.env["APPLE_BRIDGE_PORT"] ?? "47219");
  let stub: InstanceType<StubModule["AppleNotesStub"]> | undefined;
  let folders: Folders =
    givenFolder === undefined ? appleScriptFolders : givenFolderOf(givenFolder);
  if (selfTest) {
    const { AppleNotesStub } = await load<StubModule>(
      "scripts/dist/proof/apple-notes-stub.js",
    );
    const { stubKey } = await load<{ stubKey: string }>(
      "scripts/dist/proof/apple-bridge-stub.js",
    );
    stub = await new AppleNotesStub().start();
    stub.account("iCloud");
    const recipes = stub.folder("Recipes");
    const baking = stub.folder("Baking", { parent: recipes.id });
    const bread = stub.note(baking, "Sourdough", "Feed the starter.", {
      pinned: true,
      tags: ["baking"],
    });
    stub.note(baking, "Cake", "See the bread.", { links: [bread.id] });
    stub.note(recipes, "Secret", "", { locked: true });
    stub.attach(bread, "starter.jpg", Buffer.from("bytes"), "image/jpeg");
    key = stubKey;
    port = stub.port;
    const held = stub;
    folders = {
      make(name) {
        held.folder(name);
        return Promise.resolve(name);
      },
      remove(name) {
        for (const [id, one] of held.folders)
          if (one.name === name) {
            for (const [noteId, note] of held.notes)
              if (note.folder === id) held.deleteOnPhone(noteId);
            held.folders.delete(id);
          }
        return Promise.resolve(`removed the folder "${name}"`);
      },
    };
  } else if (key === "") {
    say(
      "Set APPLE_BRIDGE_KEY to the key from apple-bridge approve apple-notes, or run with --self-test.",
    );
    return 2;
  }
  secrets.push(key);
  const controller = new AbortController();
  process.on("SIGINT", () => {
    controller.abort();
  });
  const bridge = connectBridge({
    plugin,
    key,
    port,
    signal: controller.signal,
  });
  try {
    return await check(bridge, key, port, folders);
  } finally {
    await stub?.close();
  }
}

// The bridge makes no folder, so the check asks Notes for its own.
interface Folders {
  // The name of the folder the check writes in, made for it.
  make(name: string): Promise<string>;
  // Takes away what the check made in the folder, and says what it did.
  remove(name: string, note: string): Promise<string>;
}

const osascript = promisify(execFile);
const appleScriptFolders: Folders = {
  async make(name) {
    await osascript("osascript", [
      "-e",
      "on run argv",
      "-e",
      'tell application "Notes" to make new folder with properties {name:(item 1 of argv)}',
      "-e",
      "end run",
      name,
    ]);
    return name;
  },
  async remove(name) {
    await osascript("osascript", [
      "-e",
      "on run argv",
      "-e",
      'tell application "Notes" to delete (every folder whose name is (item 1 of argv))',
      "-e",
      "end run",
      name,
    ]);
    return `removed the folder "${name}"; its notes are in Recently Deleted`;
  },
};

// A bridge limited to one folder serves no folder the check makes, so the
// check writes in that folder instead.
function givenFolderOf(folder: string): Folders {
  return {
    make: () => Promise.resolve(folder),
    async remove(_, note) {
      await osascript("osascript", [
        "-e",
        "on run argv",
        "-e",
        'tell application "Notes" to delete (every note of (first folder whose name is (item 1 of argv)) whose name is (item 2 of argv))',
        "-e",
        "end run",
        folder,
        note,
      ]);
      return `moved the note "${note}" to Recently Deleted`;
    },
  };
}

// The connector writes a note's text once its row has been still this long.
const quietMs = 2 * 60_000 + 5_000;

function bodyOf(row: Item): string {
  const body = row.properties["body"];
  return typeof body === "string" ? body : "";
}

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function check(
  bridge: ReturnType<BridgeModule["connectBridge"]>,
  key: string,
  port: number,
  folders: Folders,
): Promise<number> {
  const { readLibrary, readRevision } = await load<LibraryModule>(
    "connectors/apple-notes/dist/library.js",
  );
  const { viewOf, noteKey, folderKey, fileKey, untitledNote } =
    await load<RowsModule>("connectors/apple-notes/dist/rows.js");
  const { ProofServer } = await load<ProofServerModule>(
    "scripts/dist/proof/server.js",
  );
  const { freshConnectorKey, setSettings } = await load<ProofHostModule>(
    "scripts/dist/proof/host.js",
  );
  const proof = await load<ProofConnectorModule>(
    "scripts/dist/proof/connector.js",
  );
  const entry = join(root, "connectors/apple-notes/dist/main.js");
  if (!existsSync(entry))
    throw new Error(
      "connectors/apple-notes/dist is missing; run pnpm build first",
    );
  const client = await marfaClient();
  const server = new ProofServer();
  let connector: Launched | undefined;
  try {
    const booted = await server.boot();
    secrets.push(booted.key, booted.managementKey);
    const marfa = client.createClient({
      baseUrl: booted.url,
      credential: booted.key,
    });
    const minted = await freshConnectorKey(booted.url, plugin);
    secrets.push(minted.key);
    // One connector process for the whole check, as the connector host runs
    // it, woken for each run: what it learns at one run, it uses at the next.
    let output = "";
    let exitedWith: number | null | undefined;
    const run = async (): Promise<string> => {
      const from = output.length;
      if (connector === undefined) {
        await setSettings(booted.url, plugin, {
          apple_bridge_key: key,
          apple_bridge_port: port,
        });
        const launched = await proof.launchProof({
          entry,
          args: ["--every", "1h", "--look-every", "1h"],
          env: {
            PATH: process.env["PATH"],
            MARFA_API_URL: booted.url,
            MARFA_API_KEY: minted.key,
          },
        });
        launched.stderr?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        void launched.exited.then((exit) => {
          exitedWith = exit.code;
        });
        connector = launched;
      } else connector.kill("SIGUSR2");
      const ended = /run (succeeded|failed): ([^\n]*)/u;
      const deadline = Date.now() + 10 * 60_000;
      while (!ended.test(output.slice(from))) {
        if (exitedWith !== undefined || Date.now() > deadline)
          throw new Error(
            `the connector ${exitedWith === undefined ? "never finished the run" : `exited ${String(exitedWith)}`}: ${output.trim().split("\n").slice(-4).join(" | ")}`,
          );
        await pause(200);
      }
      const [, outcome, said] = must(ended.exec(output.slice(from)), "run");
      if (outcome === "failed")
        throw new Error(`the run failed: ${said ?? ""}`);
      return said ?? "succeeded";
    };
    // Stops the connector process, so the next run starts a new one that
    // holds nothing the last one learned.
    const restart = async (): Promise<void> => {
      if (connector === undefined) return;
      const stopping = connector;
      connector = undefined;
      stopping.kill("SIGTERM");
      await stopping.exited;
      exitedWith = undefined;
    };
    const rows = (type: string): Promise<Map<string, Item>> =>
      proof.rowsOf(marfa, type, minted.source);
    const targets = async (from: Item, type: string): Promise<string[]> => {
      const { data, error } = await marfa.GET("/items/{id}/edges", {
        params: { path: { id: from.id }, query: { edge_type: type } },
      });
      if (data === undefined)
        throw new Error(`the edges were refused: ${JSON.stringify(error)}`);
      return data.data
        .filter((edge) => edge.from_id === from.id)
        .map((edge) => edge.to_id);
    };
    const sources = async (ids: string[]): Promise<string[]> =>
      (
        await Promise.all(
          ids.map(async (id) => (await proof.item(marfa, id)).source_id),
        )
      )
        .filter((one): one is string => one !== undefined)
        .sort();

    const library = await readLibrary(bridge);
    const view = viewOf(library);
    let report = "";

    await statement(
      "every folder and note of an active account comes in, a locked note by its title only",
      async () => {
        report = await run();
        const notes = await rows("apple.notes.note");
        const folders = await rows("apple.notes.folder");
        const problems: string[] = [];
        for (const folder of view.folders) {
          const row = folders.get(folderKey(folder.id));
          if (row === undefined)
            problems.push(`no row for folder ${folder.id}`);
          else if (row.properties["title"] !== folder.name)
            problems.push(`folder ${folder.id} is titled differently`);
        }
        for (const note of view.notes) {
          const row = notes.get(noteKey(note.id));
          if (row === undefined) {
            problems.push(`no row for note ${note.id}`);
            continue;
          }
          const title = note.title === "" ? untitledNote : note.title;
          if (row.properties["title"] !== title)
            problems.push(`note ${note.id} is titled differently`);
          const body = row.properties["body"] ?? null;
          if (note.locked && body !== null)
            problems.push(`locked note ${note.id} holds a body`);
          if (
            !note.locked &&
            !note.unreadable.includes("body") &&
            body !== (note.body === "" ? null : note.body)
          )
            problems.push(`note ${note.id} holds a different body`);
        }
        if (problems.length > 0)
          throw new Error(problems.slice(0, 5).join("; "));
        const locked = view.notes.filter((one) => one.locked).length;
        return `${String(notes.size)} notes (${String(locked)} locked) and ${String(folders.size)} folders (${report})`;
      },
    );

    await statement(
      "the folders nest, each note is in its folder and the links between notes are references",
      async () => {
        const notes = await rows("apple.notes.note");
        const folders = await rows("apple.notes.folder");
        const problems: string[] = [];
        const present = new Set(view.notes.map((one) => one.id));
        for (const folder of view.folders) {
          const parent = view.folders.find((one) => one.id === folder.parent);
          if (parent === undefined) continue;
          const parentRow = must(folders.get(folderKey(parent.id)), "parent");
          const below = await sources(await targets(parentRow, "parent-of"));
          if (!below.includes(folderKey(folder.id)))
            problems.push(`folder ${folder.id} is not under ${parent.id}`);
        }
        for (const note of view.notes) {
          const row = must(notes.get(noteKey(note.id)), "note row");
          const into = await sources(await targets(row, "in-collection"));
          if (into.join() !== folderKey(note.folder))
            problems.push(`note ${note.id} is in ${into.join()}`);
          const linked = (
            await sources(await targets(row, "references"))
          ).join();
          const wanted = note.links
            .filter((id) => id !== note.id && present.has(id))
            .map(noteKey)
            .sort()
            .join();
          if (linked !== wanted)
            problems.push(`note ${note.id} references ${linked}`);
        }
        if (problems.length > 0)
          throw new Error(problems.slice(0, 5).join("; "));
        return `${String(view.notes.length)} notes and ${String(view.folders.length)} folders connected`;
      },
    );

    await statement(
      "each file comes in with the bytes the bridge listed, attached to its note",
      async () => {
        const files = await rows("apple.notes.file");
        const notes = await rows("apple.notes.note");
        const problems: string[] = [];
        for (const one of view.attachments) {
          const row = files.get(fileKey(one.id));
          if (row === undefined) {
            problems.push(`no row for file ${one.id}`);
            continue;
          }
          if (row.properties["blob_ref"] !== `sha256:${one.sha256}`)
            problems.push(`file ${one.id} holds other bytes`);
          if (row.properties["mime_type"] !== one.mimeType)
            problems.push(
              `file ${one.id} is ${String(row.properties["mime_type"])}`,
            );
          const noteRow = must(notes.get(noteKey(one.note)), "its note");
          if ((await targets(row, "attached-to")).join() !== noteRow.id)
            problems.push(`file ${one.id} is not attached to its note`);
        }
        if (problems.length > 0)
          throw new Error(problems.slice(0, 5).join("; "));
        return `${String(view.attachments.length)} files`;
      },
    );

    await statement(
      "a second run moves no row, and the bridge's revision is the one the first run read",
      async () => {
        const before = {
          notes: await rows("apple.notes.note"),
          folders: await rows("apple.notes.folder"),
          files: await rows("apple.notes.file"),
        };
        const second = await run();
        const after = {
          notes: await rows("apple.notes.note"),
          folders: await rows("apple.notes.folder"),
          files: await rows("apple.notes.file"),
        };
        const moved = [
          ...proof.moved(before.notes, after.notes),
          ...proof.moved(before.folders, after.folders),
          ...proof.moved(before.files, after.files),
        ];
        const revision = await readRevision(bridge);
        if (moved.length > 0)
          throw new Error(`moved ${moved.slice(0, 5).join(", ")} (${second})`);
        if (revision !== library.revision)
          throw new Error(
            "Notes changed while the check ran, so its expectations are out of date; run it again",
          );
        return second;
      },
    );
    if (writing) await writes(bridge, marfa, run, restart, rows, folders);
  } finally {
    if (connector !== undefined) {
      connector.kill("SIGTERM");
      await connector.exited;
    }
    await server.stop();
  }
  say(
    failures === 0
      ? `All ${String(statements)} statements held.`
      : `${String(failures)} of ${String(statements)} statements failed.`,
  );
  return failures === 0 ? 0 : 1;
}

async function writes(
  bridge: ReturnType<BridgeModule["connectBridge"]>,
  marfa: MarfaClient,
  run: () => Promise<string>,
  restart: () => Promise<void>,
  rows: (type: string) => Promise<Map<string, Item>>,
  folders: Folders,
): Promise<void> {
  const { readLibrary } = await load<LibraryModule>(
    "connectors/apple-notes/dist/library.js",
  );
  const { folderKey } = await load<RowsModule>(
    "connectors/apple-notes/dist/rows.js",
  );
  const proof = await load<ProofConnectorModule>(
    "scripts/dist/proof/connector.js",
  );
  const { sameBody } = await load<DiffModule>(
    "connectors/apple-notes/dist/diff.js",
  );
  const stamp = randomUUID().slice(0, 8);
  const title = `Check note ${stamp}`;
  const name = await folders.make(`Marfa live check ${stamp}`);
  const noteOf = async () => {
    const library = await readLibrary(bridge);
    const folder = library.folders.find((one) => one.name === name);
    return {
      folder,
      note: library.notes.find(
        (one) => one.folder === folder?.id && one.title === title,
      ),
    };
  };
  // A note made in Marfa keeps its own row, linked by `note_id`.
  let made: string | undefined;
  const rowOf = (): Promise<Item> => proof.item(marfa, must(made, "made note"));
  const still = async (): Promise<void> => {
    say(
      `   waiting ${String(quietMs / 1000)} seconds, as the connector does for text`,
    );
    await pause(quietMs);
  };
  try {
    await statement(
      "a note made in Marfa is made in the check's folder with its text, tag and pin",
      async () => {
        await run();
        const { folder } = await noteOf();
        const folderRow = must(
          (await rows("apple.notes.folder")).get(
            folderKey(must(folder, "the check's folder").id),
          ),
          "the folder's row",
        );
        const row = await proof.create(marfa, "apple.notes.note", {
          title,
          body: "Made by the live check.\n\n- [ ] First item",
        });
        made = row.id;
        await proof.setTags(marfa, row.id, ["favorite", "marfacheck"]);
        const { error, response } = await marfa.POST("/edges", {
          body: {
            from_id: row.id,
            to_id: folderRow.id,
            edge_type: "in-collection",
          },
        });
        if (!response.ok)
          throw new Error(`the edge was refused: ${JSON.stringify(error)}`);
        await still();
        await run();
        // Shortcuts can't find a note in its first seconds, so the tag and pin
        // follow at a later run, once the bridge stops answering note_settling.
        let held = must((await noteOf()).note, "note in the check's folder");
        for (let tries = 0; tries < 3; tries += 1) {
          if (held.pinned && held.tags.includes("marfacheck")) break;
          await pause(6_000);
          await run();
          held = must((await noteOf()).note, "note in the check's folder");
        }
        if (
          !held.pinned ||
          !held.tags.includes("marfacheck") ||
          !(held.body ?? "").includes("Made by the live check.") ||
          !(held.body ?? "").includes("First item")
        )
          throw new Error(`Notes holds ${JSON.stringify(held)}`);
        return `made, pinned and tagged, with ${JSON.stringify(held.body)}`;
      },
    );

    await statement(
      "a tag added in Marfa, then text added at the end, reaches Notes with no copy",
      async () => {
        const tagged = await rowOf();
        await proof.setTags(marfa, tagged.id, [
          "favorite",
          "marfacheck",
          "marfalater",
        ]);
        await run();
        const row = await rowOf();
        const wanted = `${bodyOf(row)}\n\nAfter the tag`;
        await proof.edit(marfa, row, { body: wanted });
        await still();
        const report = await run();
        const held = must((await noteOf()).note, "note");
        const text = held.body ?? "";
        const { data } = await marfa.GET("/items", {
          params: {
            query: { type: "apple.notes.note", tags: "conflicted-copy" },
          },
        });
        const copies = (data?.data ?? []).length;
        if (
          !held.tags.includes("marfalater") ||
          !text.includes("#marfalater") ||
          text.indexOf("After the tag") < text.indexOf("#marfalater") ||
          copies !== 0
        )
          throw new Error(
            `Notes holds ${JSON.stringify(text)} with ${JSON.stringify(held.tags)}, and ${String(copies)} copies (${report})`,
          );
        const before = (await readLibrary(bridge)).revision;
        await run();
        if ((await readLibrary(bridge)).revision !== before)
          throw new Error("the run after changed Notes again");
        return `the row read ${JSON.stringify(bodyOf(row))} before the edit; Notes holds ${JSON.stringify(text)}`;
      },
    );

    await statement(
      "text added at the start, the end and as a checklist item reaches the note, and the run after writes nothing",
      async () => {
        const row = await rowOf();
        const body = bodyOf(row);
        const lines = body.split("\n");
        const last = lines.findLastIndex((line) =>
          /^\s*- \[[ x]\]/u.test(line),
        );
        lines.splice(last + 1, 0, "- [ ] Second item");
        await proof.edit(marfa, row, {
          body: `Top line\n\n${lines.join("\n")}\n\nEnd line`,
        });
        await still();
        await run();
        const { note } = await noteOf();
        const text = must(note, "note").body ?? "";
        const order = [
          "Top line",
          "Made by the live check.",
          "First item",
          "Second item",
          "End line",
        ].map((one) => text.indexOf(one));
        if (
          order.some(
            (at, index) =>
              at < 0 || (index > 0 && at < (order[index - 1] ?? 0)),
          )
        )
          throw new Error(`Notes holds ${JSON.stringify(text)}`);
        const before = (await readLibrary(bridge)).revision;
        await run();
        if ((await readLibrary(bridge)).revision !== before)
          throw new Error("the run after changed Notes again");
        return JSON.stringify(text);
      },
    );

    for (const [what, added] of [
      [
        "a checklist item first",
        "- [ ] Item first in the append\n\nText after it",
      ],
      ["a table", "| Day | Plan |\n| --- | --- |\n| Monday | Rest |"],
    ] as const)
      await statement(
        `text added at the end that starts with ${what} reaches Notes as written, and the run after writes nothing`,
        async () => {
          const row = await rowOf();
          const wanted = `${bodyOf(row)}\n\n${added}`;
          await proof.edit(marfa, row, { body: wanted });
          await still();
          const report = await run();
          const text = must((await noteOf()).note, "note").body ?? "";
          if (!sameBody(text, wanted))
            throw new Error(`Notes holds ${JSON.stringify(text)} (${report})`);
          const before = (await readLibrary(bridge)).revision;
          await run();
          if ((await readLibrary(bridge)).revision !== before)
            throw new Error("the run after changed Notes again");
          return `Notes holds ${JSON.stringify(text)}`;
        },
      );

    await statement(
      "text added at the end while the connector waits reaches Notes from a connector started again",
      async () => {
        const row = await rowOf();
        const wanted = `${bodyOf(row)}\n\nAdded before a restart`;
        await proof.edit(marfa, row, { body: wanted });
        await run();
        const waited = must((await noteOf()).note, "note").body ?? "";
        if (waited.includes("Added before a restart"))
          throw new Error("the edit did not wait");
        await restart();
        await still();
        const report = await run();
        const text = must((await noteOf()).note, "note").body ?? "";
        if (!sameBody(text, wanted))
          throw new Error(`Notes holds ${JSON.stringify(text)} (${report})`);
        const after = (await readLibrary(bridge)).revision;
        await run();
        if ((await readLibrary(bridge)).revision !== after)
          throw new Error("the run after changed Notes again");
        return `waited, then a new process wrote it: Notes holds ${JSON.stringify(text)}`;
      },
    );

    await statement(
      "a change inside the text is declined, Notes keeps its text and Marfa keeps a copy",
      async () => {
        const row = await rowOf();
        const before = (await readLibrary(bridge)).revision;
        const edited = bodyOf(row).replace(
          "Made by the live check.",
          "Changed by the live check.",
        );
        await proof.edit(marfa, row, { body: edited });
        await still();
        await run();
        const { data } = await marfa.GET("/items", {
          params: {
            query: { type: "apple.notes.note", tags: "conflicted-copy" },
          },
        });
        const copies = (data?.data ?? [])
          .map((row) => ("item" in row ? row.item : row))
          .filter((one) => one.properties["body"] === edited);
        if (
          (await readLibrary(bridge)).revision !== before ||
          copies.length !== 1
        )
          throw new Error(
            `Notes changed: ${String((await readLibrary(bridge)).revision !== before)}, copies ${String(copies.length)}`,
          );
        return "no write, and one copy";
      },
    );

    await statement(
      "a trash moves the note to Recently Deleted, and a restore brings it back",
      async () => {
        const row = await rowOf();
        const id = String(row.properties["note_id"]);
        await proof.trash(marfa, row.id);
        await run();
        const gone = !(await readLibrary(bridge)).notes.some(
          (one) => one.id === id,
        );
        await proof.restore(marfa, row.id);
        await run();
        await run();
        const back = (await readLibrary(bridge)).notes.some(
          (one) => one.id === id,
        );
        if (!gone || !back)
          throw new Error(`gone ${String(gone)}, back ${String(back)}`);
        return "gone, then the same note back";
      },
    );
  } finally {
    say(`   ${await folders.remove(name, title)}`);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  say(
    `The check stopped: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
