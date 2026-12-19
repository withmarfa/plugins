// The shell program in an archive is what a service runs, so an update moves `current` and leaves the service file alone.
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { build, type Metafile } from "esbuild";
import {
  fetchNode,
  nodeTarget,
  platforms,
  readPin,
  type Pin,
  type Platform,
} from "../node-pin.ts";
import { root } from "./plugins.ts";
import { compileLauncher } from "./compile-launcher.ts";
import type { ReleaseIdentity } from "./repository.ts";
import { tarGz, type TarFile } from "./tar.ts";

export const installHostName = "install-host.sh";

export const archiveDirectory = "marfa-connector-host";

export function hostArchiveName(version: string, platform: string): string {
  return `${archiveDirectory}-${version}-${platform}.tar.gz`;
}

// Follows this file when it is a symlink, then changes to its real directory,
// so `current` resolves before `../lib` is read.
export const wrapperScript = [
  "#!/bin/sh",
  "set -eu",
  "self=$0",
  'while [ -L "$self" ]; do',
  '  dir=$(dirname "$self")',
  '  target=$(readlink "$self")',
  "  case $target in",
  "    /*) self=$target ;;",
  '    *) self="$dir/$target" ;;',
  "  esac",
  "done",
  'cd -P "$(dirname "$self")"',
  'exec ../lib/node ../lib/host.mjs "$@"',
  "",
].join("\n");

export async function nodeFor(
  platform: Platform,
  pin?: Pin,
): Promise<{ node: string; license: string }> {
  const held = pin ?? (await readPin());
  const chosen = process.env["MARFA_NODE_CACHE"];
  const cache =
    chosen !== undefined && chosen !== ""
      ? chosen
      : join(tmpdir(), "marfa-node-cache");
  const dir = join(cache, held.version, platform);
  const marker = join(dir, "archive.sha256");
  const node = join(dir, "bin", "node");
  const license = join(dir, "LICENSE");
  const wanted = held.platforms[platform].sha256;
  const recorded = await readFile(marker, "utf8").catch(() => "");
  if (recorded.trim() === wanted && existsSync(node) && existsSync(license)) {
    return { node, license };
  }
  const fetched = await fetchNode(platform, dir, held);
  await writeFile(marker, `${wanted}\n`);
  return { node: fetched.node, license: fetched.license };
}

function packageFolder(input: string): string | undefined {
  const parts = resolve(root, input).split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at === -1) return undefined;
  const scoped = parts[at + 1]?.startsWith("@") === true;
  return parts.slice(0, at + (scoped ? 3 : 2)).join(sep);
}

const licenseFile = /^(licen[cs]e|copying)(\.|$)/i;

async function thirdPartyLicenses(metafile: Metafile): Promise<string> {
  const folders = new Set<string>();
  for (const input of Object.keys(metafile.inputs)) {
    const folder = packageFolder(input);
    if (folder !== undefined) folders.add(folder);
  }
  const entries: { title: string; text: string }[] = [];
  for (const folder of folders) {
    const manifest = JSON.parse(
      await readFile(join(folder, "package.json"), "utf8"),
    ) as { name?: string; version?: string; license?: string };
    const files = (await readdir(folder)).filter((name) =>
      licenseFile.test(name),
    );
    const texts = await Promise.all(
      files.sort().map((name) => readFile(join(folder, name), "utf8")),
    );
    // The archive's LICENSE is the Apache License 2.0, so a package under it that ships no copy is still covered.
    if (texts.length === 0 && manifest.license !== "Apache-2.0")
      throw new Error(
        `${relative(root, folder)} carries no license text, so the host cannot carry it`,
      );
    entries.push({
      title: `${String(manifest.name)} ${String(manifest.version)} (${String(manifest.license)})`,
      text:
        texts.length === 0
          ? "The text of the Apache License 2.0 is in LICENSE, beside this file."
          : texts.join("\n").trim(),
    });
  }
  return entries
    .sort((a, b) => a.title.localeCompare(b.title))
    .map(({ title, text }) => `${title}\n\n${text}`.trim())
    .join(`\n\n${"-".repeat(72)}\n\n`)
    .concat("\n");
}

const defined = (value: string | undefined): string =>
  value === undefined ? "undefined" : JSON.stringify(value);

// Returns the licenses of the packages the bundle carries.
export async function bundleHost(
  file: string,
  identity: ReleaseIdentity,
): Promise<string> {
  const pin = await readPin();
  await mkdir(dirname(file), { recursive: true });
  const result = await build({
    entryPoints: [join(root, "host/src/main.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: nodeTarget(pin),
    outfile: file,
    logLevel: "silent",
    legalComments: "none",
    metafile: true,
    // The CommonJS packages it carries (Sigstore's) call `require`, which an ES module lacks: https://github.com/evanw/esbuild/issues/1921
    banner: {
      js: 'import { createRequire as hostRequire } from "node:module";\nconst require = hostRequire(import.meta.url);',
    },
    define: {
      MARFA_PLUGINS_REPOSITORY: JSON.stringify(identity.repository),
      MARFA_PLUGINS_REPOSITORY_ID: defined(identity.repositoryId),
      MARFA_PLUGINS_OWNER_ID: defined(identity.ownerId),
    },
    plugins: [
      {
        name: "resolve-typescript",
        setup(esbuild) {
          esbuild.onResolve({ filter: /^\.{1,2}\// }, (args) => {
            if (!args.path.endsWith(".js")) return undefined;
            const source = resolve(
              args.resolveDir,
              args.path.replace(/\.js$/, ".ts"),
            );
            if (!existsSync(source)) return undefined;
            return { path: source };
          });
        },
      },
    ],
  });
  return thirdPartyLicenses(result.metafile);
}

function quote(value: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) {
    throw new Error(`${value} cannot be written into install-host.sh`);
  }
  return `'${value}'`;
}

export async function renderInstallHost(
  version: string,
  repo: string,
): Promise<string> {
  const template = await readFile(
    join(root, "scripts", "release", "install-host.sh"),
    "utf8",
  );
  if (!template.includes("@VERSION@") || !template.includes("@REPOSITORY@")) {
    throw new Error("install-host.sh has no version or repository to fill in");
  }
  const rendered = template
    .replaceAll("@VERSION@", quote(version))
    .replaceAll("@REPOSITORY@", quote(repo));
  if (rendered.includes("@VERSION@") || rendered.includes("@REPOSITORY@")) {
    throw new Error("install-host.sh still has a placeholder");
  }
  return rendered;
}

export interface ReleaseParts {
  node?: (platform: Platform) => Promise<{ node: string; license: string }>;
  bundleHost?: (file: string, identity: ReleaseIdentity) => Promise<string>;
  launcher?: Buffer;
}

export async function writeHostRelease(
  version: string,
  out: string,
  identity: ReleaseIdentity,
  parts: ReleaseParts = {},
  targets: readonly Platform[] = platforms,
): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "host-bundle-"));
  try {
    const bundled = join(scratch, "host.mjs");
    const licenses = Buffer.from(
      await (parts.bundleHost ?? bundleHost)(bundled, identity),
    );
    const hostBytes = await readFile(bundled);
    const license = await readFile(join(root, "LICENSE"));
    const wrapper = Buffer.from(wrapperScript);
    const nodeOf = parts.node ?? ((platform: Platform) => nodeFor(platform));
    for (const platform of targets) {
      const fetched = await nodeOf(platform);
      const files: TarFile[] = [
        {
          path: `${archiveDirectory}/bin/${archiveDirectory}`,
          bytes: wrapper,
          mode: 0o755,
        },
        {
          path: `${archiveDirectory}/lib/node`,
          bytes: await readFile(fetched.node),
          mode: 0o755,
        },
        {
          path: `${archiveDirectory}/lib/host.mjs`,
          bytes: hostBytes,
          mode: 0o644,
        },
      ];
      if (platform === "linux-x64" || platform === "linux-arm64") {
        files.push({
          path: `${archiveDirectory}/lib/sandbox`,
          bytes: parts.launcher ?? (await compileLauncher(platform)),
          mode: 0o755,
        });
      }
      files.push(
        {
          path: `${archiveDirectory}/LICENSE`,
          bytes: license,
          mode: 0o644,
        },
        {
          path: `${archiveDirectory}/LICENSE.node`,
          bytes: await readFile(fetched.license),
          mode: 0o644,
        },
        {
          path: `${archiveDirectory}/LICENSE.third-party`,
          bytes: licenses,
          mode: 0o644,
        },
      );
      const archive = tarGz(files);
      await writeFile(join(out, hostArchiveName(version, platform)), archive);
    }
    await writeFile(
      join(out, installHostName),
      await renderInstallHost(version, identity.repository),
      {
        mode: 0o755,
      },
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
