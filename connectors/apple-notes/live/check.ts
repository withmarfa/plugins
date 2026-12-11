import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type ProofServerModule = typeof import("../../../scripts/proof/server.ts");
type ProofHostModule = typeof import("../../../scripts/proof/host.ts");
type ProofConnectorModule =
  typeof import("../../../scripts/proof/connector.ts");
type StubModule = typeof import("../../../scripts/proof/apple-notes-stub.ts");
type BridgeModule = typeof import("../../../shared/apple-bridge/src/index.ts");
type LibraryModule = typeof import("../src/library.ts");
type RowsModule = typeof import("../src/rows.ts");
type MarfaClient = Parameters<ProofConnectorModule["rowsOf"]>[0];
type Item = Awaited<ReturnType<ProofConnectorModule["item"]>>;

const root = resolve(import.meta.dirname, "../../..");
const plugin = "apple-notes";
const args = new Set(process.argv.slice(2));
const selfTest = args.has("--self-test");

const usage = `Usage: node --experimental-strip-types connectors/apple-notes/live/check.ts [--self-test]

  (no option)   Run the check against the Apple bridge on this Mac, with the
                apple-notes key in APPLE_BRIDGE_KEY (and the port in
                APPLE_BRIDGE_PORT where it isn't 47219).
  --self-test   Run the check against the stub bridge, with no key.`;

if (args.has("--help")) {
  console.log(usage);
  process.exit(0);
}
for (const arg of args) {
  if (arg !== "--self-test") {
    console.error(`Unknown option ${arg}.\n\n${usage}`);
    process.exit(2);
  }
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
    return await check(bridge, key, port);
  } finally {
    await stub?.close();
  }
}

async function check(
  bridge: ReturnType<BridgeModule["connectBridge"]>,
  key: string,
  port: number,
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
  try {
    const booted = await server.boot();
    secrets.push(booted.key, booted.managementKey);
    const marfa = client.createClient({
      baseUrl: booted.url,
      credential: booted.key,
    });
    const minted = await freshConnectorKey(booted.url, plugin);
    secrets.push(minted.key);
    const run = async (): Promise<string> => {
      await setSettings(booted.url, plugin, {
        apple_bridge_key: key,
        apple_bridge_port: port,
      });
      const launched = await proof.launchProof({
        entry,
        args: ["--once"],
        env: {
          PATH: process.env["PATH"],
          MARFA_API_URL: booted.url,
          MARFA_API_KEY: minted.key,
        },
      });
      let output = "";
      launched.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      const exit = await launched.exited;
      if (exit.code !== 0)
        throw new Error(
          `the run exited ${String(exit.code)}: ${output.trim().split("\n").slice(-4).join(" | ")}`,
        );
      return /run succeeded: ([^\n]*)/.exec(output)?.[1] ?? "succeeded";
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
  } finally {
    await server.stop();
  }
  say(
    failures === 0
      ? `All ${String(statements)} statements held.`
      : `${String(failures)} of ${String(statements)} statements failed.`,
  );
  return failures === 0 ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  say(
    `The check stopped: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
