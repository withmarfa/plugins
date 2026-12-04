import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  edgeTypesOf,
  shippedConnection,
  type Connector,
} from "@withmarfa/connector";
import { marfaRelease } from "../connector-plugins.ts";
import { runMarfa } from "../release/plugins.ts";

const root = resolve(import.meta.dirname, "../../..");

const installers = new Map<string, string>();
const installed = new Set<string>();

export function rememberInstaller(url: string, key: string): void {
  installers.set(url, key);
}

// Marfa registers a connector only on the key a connector host mints for an installed plugin's connector, and gives settings only to that key.
function connectorSection(connector: Connector): Record<string, unknown> {
  const edgeTypes = [...edgeTypesOf(connector.connections ?? [])];
  return {
    source: connector.source,
    source_name: connector.sourceName ?? connector.name,
    kinds: connector.types.map((kind) => ({
      name: kind.name ?? kind.type.id.split(".").at(-1),
      type: kind.type.id,
      direction: kind.direction ?? "in",
      ...(kind.tags === true && { tags: true }),
      ...(kind.favorite === true && { favorite: true }),
    })),
    ...(edgeTypes.length > 0 && { edge_types: edgeTypes }),
    settings: (connector.settings ?? []).map((setting) => ({
      name: setting.name,
      label: setting.label,
      kind: setting.kind,
      ...(setting.secret === true && { secret: true }),
      ...(setting.default !== undefined && { default: setting.default }),
      required: setting.required === true,
      ...(setting.choices !== undefined && { choices: [...setting.choices] }),
    })),
    runs: { on: "host" },
  };
}

async function folderOf(connector: Connector, into: string): Promise<string> {
  const folder = join(into, connector.name);
  await mkdir(join(folder, "types"), { recursive: true });
  await mkdir(join(folder, "edge-types"), { recursive: true });
  await writeFile(
    join(folder, "plugin.json"),
    JSON.stringify({
      name: connector.name,
      title: connector.title ?? connector.name,
      description: connector.description ?? "A connector the proof makes up.",
      mark: connector.mark ?? "lucide:box",
      maker: connector.maker ?? "WithMarfa",
      marfa: marfaRelease,
      connector: connectorSection(connector),
    }),
  );
  for (const kind of connector.types) {
    await writeFile(
      join(folder, "types", `${kind.type.id}.json`),
      JSON.stringify(kind.type),
    );
    await writeFile(
      join(folder, "types", `${kind.type.id}.md`),
      "A type the proof's own connector writes.\n",
    );
  }
  for (const connection of connector.connections ?? []) {
    if (shippedConnection(connection.id) === undefined) {
      await writeFile(
        join(folder, "edge-types", `${connection.id}.json`),
        JSON.stringify(connection),
      );
    }
  }
  return folder;
}

async function shippedFolder(name: string, into: string): Promise<string> {
  const folder = join(into, name);
  await cp(join(root, "connectors", name, "plugin"), folder, {
    recursive: true,
  });
  return folder;
}

let imports = 0;

async function definitionAt(
  entry: string,
  env: Record<string, string> = {},
): Promise<Connector> {
  const was = Object.fromEntries(
    Object.keys(env).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, env);
  let held: { connector?: Connector };
  try {
    // A query makes each import read the environment again.
    imports += 1;
    held = (await import(
      `${pathToFileURL(entry).href}?import=${String(imports)}`
    )) as typeof held;
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
  if (held.connector === undefined) {
    throw new Error(`${entry} exports no connector, so it has no plugin`);
  }
  return held.connector;
}

// Both versions sit at or below the first release the repository makes, so a group that installs the same plugin later is never refused for being older.
const currentVersion = "0.0.1";
export const olderVersion = "0.0.0";

export interface InstallOptions {
  version?: string;
  edit?: (folder: string) => Promise<void>;
  env?: Record<string, string>;
}

export async function installPlugin(
  url: string,
  name: string,
  entry: string | undefined,
  options: InstallOptions = {},
): Promise<void> {
  const version = options.version ?? currentVersion;
  const mark = `${url} ${name} ${entry ?? ""} ${version}`;
  if (installed.has(mark)) return;
  const key = installers.get(url);
  if (key === undefined) throw new Error(`no key installs plugins at ${url}`);
  const work = await mkdtemp(join(tmpdir(), "plugins-proof-install-"));
  try {
    const folder =
      entry === undefined
        ? await shippedFolder(name, work)
        : await folderOf(await definitionAt(entry, options.env), work);
    await options.edit?.(folder);
    const ran = await runMarfa(
      ["plugins", "install", folder, "--version", version],
      { env: { MARFA_API_URL: url, MARFA_API_KEY: key } },
    );
    if (ran.code !== 0) {
      throw new Error(
        `marfa plugins install ${name} exited ${String(ran.code)}: ${ran.stderr.trim() || ran.stdout.trim()}`,
      );
    }
    installed.add(mark);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function reinstallPlugin(
  url: string,
  name: string,
  entry: string | undefined,
): Promise<void> {
  const key = installers.get(url);
  if (key === undefined) throw new Error(`no key installs plugins at ${url}`);
  // The install record outlives a type deleted from the instance, so it goes
  // too, and the install makes the types again.
  const removed = await runMarfa(["plugins", "remove", name], {
    env: { MARFA_API_URL: url, MARFA_API_KEY: key },
  });
  if (removed.code !== 0) {
    throw new Error(
      `marfa plugins remove ${name} exited ${String(removed.code)}: ${removed.stderr.trim() || removed.stdout.trim()}`,
    );
  }
  installed.delete(`${url} ${name} ${entry ?? ""} ${currentVersion}`);
  await installPlugin(url, name, entry);
}

export async function installTypes(url: string, name: string): Promise<void> {
  const mark = `${url} types/${name}`;
  if (installed.has(mark)) return;
  const key = installers.get(url);
  if (key === undefined) throw new Error(`no key installs plugins at ${url}`);
  const ran = await runMarfa(
    [
      "plugins",
      "install",
      join(root, "types", name),
      "--version",
      currentVersion,
    ],
    { env: { MARFA_API_URL: url, MARFA_API_KEY: key } },
  );
  if (ran.code !== 0) {
    throw new Error(
      `marfa plugins install types/${name} exited ${String(ran.code)}: ${ran.stderr.trim() || ran.stdout.trim()}`,
    );
  }
  installed.add(mark);
}

export function installerKeyAt(url: string): string {
  const key = installers.get(url);
  if (key === undefined) throw new Error(`no key installs plugins at ${url}`);
  return key;
}
