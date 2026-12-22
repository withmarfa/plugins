// Marfa's server holds the rule that a newer version of a plugin may only add to its types (`plugins/update-only-adds`, answering `409 plugin_narrows`); this module only asks it, by installing the latest published bundle into a server and then the bundle built from the source at the next version.
// `MARFA_PLUGINS_URL` is the release address the `marfa` command line reads to install by name, so a test points both at a local server.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { root, runMarfa, type Plugin } from "./plugins.ts";

export const latestRelease =
  "https://github.com/withmarfa/plugins/releases/latest/download";

export function releaseAddress(): string {
  const named = process.env["MARFA_PLUGINS_URL"];
  return (named === undefined || named === "" ? latestRelease : named).replace(
    /\/+$/,
    "",
  );
}

export interface IndexEntry {
  name: string;
  version: string;
  has_connector: boolean;
  bundle: string;
  sha256: string;
}

export interface Index {
  format: number;
  plugins: IndexEntry[];
}

export interface Fetching {
  fetch?: typeof fetch;
  attempts?: number;
  retryDelayMs?: number;
}

// A file of a release, or `undefined` when the release answers 404 for it: no
// release yet, or a release without the file. Any other failure throws, naming
// the address, so an unreadable release is never taken for an empty one.
async function fetchFile(
  address: string,
  { fetch: get = fetch, attempts = 3, retryDelayMs = 1000 }: Fetching,
): Promise<Uint8Array | undefined> {
  let last = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1)
      await new Promise((done) => setTimeout(done, retryDelayMs));
    try {
      const response = await get(address, {
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 404) return undefined;
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      last = `answered ${String(response.status)}`;
      if (response.status < 500) break;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`${address} could not be read: ${last}`);
}

export async function readPublished(
  address: string = releaseAddress(),
  fetching: Fetching = {},
): Promise<Index | undefined> {
  const url = `${address}/plugins.json`;
  const bytes = await fetchFile(url, fetching);
  if (bytes === undefined) return undefined;
  let index: unknown;
  try {
    index = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`${url} is not JSON`);
  }
  const listed = (index as { format?: unknown; plugins?: unknown } | null)
    ?.plugins;
  if ((index as { format?: unknown }).format !== 1 || !Array.isArray(listed)) {
    throw new Error(`${url} is not an index of format 1`);
  }
  return index as Index;
}

export async function readBundle(
  address: string,
  entry: IndexEntry,
  fetching: Fetching = {},
): Promise<Uint8Array> {
  const url = `${address}/${entry.bundle}`;
  const bytes = await fetchFile(url, fetching);
  if (bytes === undefined) {
    throw new Error(`${url} is listed by plugins.json and is not there`);
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== entry.sha256) {
    throw new Error(
      `${url} has the SHA-256 ${actual}, and plugins.json lists ${entry.sha256}`,
    );
  }
  return bytes;
}

export function compareVersions(a: string, b: string): number {
  const parts = (version: string): number[] => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (match === null) {
      throw new Error(`${version} is not a version such as 1.2.3`);
    }
    return match.slice(1).map(Number);
  };
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function nextVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (
    match?.[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined
  ) {
    throw new Error(`${version} is not a version such as 1.2.3`);
  }
  return `${match[1]}.${match[2]}.${String(Number(match[3]) + 1)}`;
}

export class InstallRefused extends Error {
  readonly plugin: string;
  readonly code: string;
  readonly changes: unknown;

  constructor(plugin: string, code: string, changes: unknown, message: string) {
    super(message);
    this.plugin = plugin;
    this.code = code;
    this.changes = changes;
  }
}

// Marfa takes a newer version that changes its connector's code only through its private socket or after a recent sign-in, never from a key.
export type Target = { url: string; key: string } | { socket: string };

function refusal(stderr: string): {
  code?: string;
  message?: string;
  details?: { changes?: unknown };
} {
  const line = stderr.trim().split("\n").at(-1) ?? "";
  try {
    const error = (
      JSON.parse(line) as {
        error?: {
          code?: string;
          message?: string;
          server?: { code?: string; details?: { changes?: unknown } } | null;
        };
      }
    ).error;
    return {
      ...(error?.server?.code === undefined
        ? error?.code === undefined
          ? {}
          : { code: error.code }
        : { code: error.server.code }),
      ...(error?.message === undefined ? {} : { message: error.message }),
      ...(error?.server?.details === undefined
        ? {}
        : { details: error.server.details }),
    };
  } catch {
    return { message: stderr.trim() };
  }
}

export async function install(
  plugin: string,
  nameOrPath: string,
  target: Target,
  options: { version?: string; cwd?: string; address?: string } = {},
): Promise<{ outcome: string; version: string }> {
  const env: Record<string, string> =
    "socket" in target
      ? {}
      : { MARFA_API_URL: target.url, MARFA_API_KEY: target.key };
  if (options.address !== undefined) env["MARFA_PLUGINS_URL"] = options.address;
  const ran = await runMarfa(
    [
      "--json",
      ...("socket" in target ? ["--socket", target.socket] : []),
      "plugins",
      "install",
      nameOrPath,
      ...(options.version === undefined ? [] : ["--version", options.version]),
    ],
    { env, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) },
  );
  if (ran.code !== 0) {
    const said = refusal(ran.stderr);
    throw new InstallRefused(
      plugin,
      said.code ?? "unknown",
      said.details?.changes,
      `${plugin} was refused (${said.code ?? `exit ${String(ran.code)}`}): ${said.message ?? ran.stderr.trim()}${said.details?.changes === undefined ? "" : ` details.changes: ${JSON.stringify(said.details.changes)}`}`,
    );
  }
  const answer = JSON.parse(ran.stdout) as { outcome: string; version: string };
  return { outcome: answer.outcome, version: answer.version };
}

export async function bundle(
  folder: string,
  version: string,
  out: string,
): Promise<string> {
  await mkdir(out, { recursive: true });
  const ran = await runMarfa([
    "plugins",
    "bundle",
    folder,
    "--version",
    version,
    "--output",
    out,
  ]);
  if (ran.code !== 0) {
    throw new Error(
      `marfa plugins bundle ${folder} exited ${String(ran.code)}: ${ran.stderr.trim()}`,
    );
  }
  const name = (
    JSON.parse(await readFile(join(folder, "plugin.json"), "utf8")) as {
      name: string;
    }
  ).name;
  return join(out, `${name}.plugin.json`);
}

export async function proveAgainstPublished(
  plugin: Plugin,
  published: Index | undefined,
  address: string,
  target: Target,
  work: string,
  fetching: Fetching = {},
  base: string = root,
): Promise<string> {
  const folder = join(base, plugin.folder);
  const listed = published?.plugins.find((entry) => entry.name === plugin.name);
  if (listed === undefined) {
    const file = await bundle(
      folder,
      "0.0.1",
      join(work, plugin.name, "alone"),
    );
    const done = await install(plugin.name, file, target);
    return `${plugin.name} is not published, and installs alone as ${done.outcome}`;
  }
  const bytes = await readBundle(address, listed, fetching);
  const old = join(work, plugin.name, "published");
  await mkdir(old, { recursive: true });
  const oldFile = join(old, listed.bundle);
  await writeFile(oldFile, bytes);
  await install(plugin.name, oldFile, target);
  const next = nextVersion(listed.version);
  const file = await bundle(folder, next, join(work, plugin.name, "next"));
  const done = await install(plugin.name, file, target);
  return `${plugin.name} ${listed.version} installs, then the source at ${next} as ${done.outcome}`;
}
