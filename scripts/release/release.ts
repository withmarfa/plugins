//   node --experimental-strip-types scripts/release/release.ts build --version 0.0.13 --out <folder>
//   node --experimental-strip-types scripts/release/release.ts absent --tag v0.0.13
//   node --experimental-strip-types scripts/release/release.ts publish --tag v0.0.13 --dir <folder> --proof <bundle> [--dry-run]
// `build` needs `marfa` (`scripts/monorepo.sh`, or `MARFA_BIN`). `absent` and `publish` need `gh`, with `GH_TOKEN` and `GH_REPO` set where it has no checkout.
// Publishing creates a draft, uploads every asset and the attestation's bundle, checks the checksums, the installer and each host archive the draft holds against the bundle it holds with gh, runs this release's host and the previous one's on that bundle, and then publishes it, so the release is never left without its files and an immutable release can take them.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPlugins } from "../check-plugins.ts";
import { platforms, readPin, type Pin } from "../node-pin.ts";
import type { ReleaseParts } from "./host-archive.ts";
import {
  compareVersions,
  readPublished,
  type Index as PublishedIndex,
} from "./only-adds.ts";
import { findPlugins, root, runMarfa, type Plugin } from "./plugins.ts";
import { downloadUrl, releaseIdentity, repository } from "./repository.ts";
import type { Index } from "./only-adds.ts";

export const checksumsFile = "checksums.txt";

// Apps fetch the installer from a release by this name.
export const installerFile = "install-host.sh";

// The host's update reads this name; it is neither a subject of the attestation nor in the checksums.
export const proofFile = "attestation.sigstore.json";

export type { ReleaseParts };

export function versionOf(text: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(text)) {
    throw new Error(`${text} is not a version such as 1.2.3`);
  }
  return text;
}

export function versionOfTag(tag: string): string {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`${tag} is not a tag such as v1.2.3`);
  }
  return tag.slice(1);
}

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

async function checksumLines(dir: string): Promise<string[]> {
  const lines: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (name === checksumsFile) continue;
    lines.push(`${sha256(await readFile(join(dir, name)))}  ${name}`);
  }
  return lines;
}

async function verifyIndex(
  out: string,
  version: string,
  plugins: readonly Plugin[],
): Promise<void> {
  const index = JSON.parse(
    await readFile(join(out, "plugins.json"), "utf8"),
  ) as Index;
  const listed = index.plugins.map((entry) => entry.name).sort();
  const expected = plugins.map((plugin) => plugin.name).sort();
  if (JSON.stringify(listed) !== JSON.stringify(expected)) {
    throw new Error(
      `plugins.json lists ${listed.join(", ") || "nothing"}, and the plugins are ${expected.join(", ") || "none"}`,
    );
  }
  for (const entry of index.plugins) {
    const bytes = await readFile(join(out, entry.bundle));
    if (sha256(bytes) !== entry.sha256) {
      throw new Error(`plugins.json lists another SHA-256 for ${entry.bundle}`);
    }
    const stamped = (
      JSON.parse(bytes.toString("utf8")) as { version?: unknown }
    ).version;
    if (entry.version !== version || stamped !== version) {
      throw new Error(
        `${entry.bundle} is version ${String(stamped)}, and the release is ${version}`,
      );
    }
  }
}

interface Manifest {
  connector?: Record<string, unknown>;
}

// A connector's code is built first and named on a copy of the plugin, never on the plugin in the repository.
async function bundlePlugin(
  plugin: Plugin,
  version: string,
  out: string,
  base: string,
  repo: string,
  pin: Pin,
): Promise<void> {
  const source = join(base, plugin.folder);
  const manifestPath = join(source, "plugin.json");
  const before = await readFile(manifestPath);
  const manifest = JSON.parse(before.toString("utf8")) as Manifest;
  let folder = source;
  const temps: string[] = [];
  let failure: unknown;
  try {
    if (manifest.connector !== undefined) {
      // Loaded here, since `absent` and `publish` run before anything is
      // installed and these bring in esbuild.
      const { bundleConnector } = await import("../bundle-connectors.ts");
      const bundled = await bundleConnector(
        plugin.name,
        version,
        out,
        pin,
        base,
      );
      const bytes = await readFile(bundled.file);
      const parent = await mkdtemp(join(tmpdir(), "plugin-release-"));
      temps.push(parent);
      folder = join(parent, "plugin");
      await cp(source, folder, { recursive: true });
      const copyPath = join(folder, "plugin.json");
      const copy = JSON.parse(await readFile(copyPath, "utf8")) as Manifest;
      if (copy.connector === undefined) {
        throw new Error(`${plugin.folder} lost its connector`);
      }
      copy.connector["code"] = {
        url: downloadUrl(repo, version, basename(bundled.file)),
        sha256: sha256(bytes),
        size: bytes.byteLength,
      };
      await writeFile(copyPath, `${JSON.stringify(copy, null, 2)}\n`);
    }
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
        `marfa plugins bundle ${plugin.folder} exited ${String(ran.code)}: ${ran.stdout}${ran.stderr}`.trim(),
      );
    }
  } catch (error) {
    failure = error;
  } finally {
    for (const temp of temps) await rm(temp, { recursive: true, force: true });
  }
  const after = await readFile(manifestPath);
  if (!before.equals(after)) {
    throw new Error(`the build wrote into ${plugin.folder}/plugin.json`, {
      cause: failure,
    });
  }
  if (failure instanceof Error) throw failure;
  if (failure !== undefined)
    throw new Error("the build failed", { cause: failure });
}

const installerSource = join(root, "host", "install.sh");

// install.sh is served from the default branch, so it cannot learn the release's repository: a fork changes its line before it releases.
export async function assertInstallerNames(
  repo: string,
  file: string = installerSource,
): Promise<void> {
  const lines = (await readFile(file, "utf8")).split("\n");
  if (!lines.includes(`REPOSITORY=${repo}`))
    throw new Error(
      `${file} does not name REPOSITORY=${repo}: change the REPOSITORY line of host/install.sh, so its installs and in-place updates come from ${repo}`,
    );
}

export async function build(
  version: string,
  out: string,
  base: string = root,
  parts: ReleaseParts = {},
): Promise<string[]> {
  versionOf(version);
  const { failures } = await checkPlugins(base);
  if (failures.length > 0) {
    throw new Error(
      `the plugins do not pass their check:\n${failures.join("\n")}`,
    );
  }
  const { plugins } = findPlugins(base);
  if (plugins.length === 0) {
    throw new Error("there is no plugin to release");
  }
  await mkdir(out, { recursive: true });
  if ((await readdir(out)).length > 0) {
    throw new Error(`${out} is not empty`);
  }
  const pin = await readPin();
  const identity = releaseIdentity();
  for (const plugin of plugins) {
    await bundlePlugin(plugin, version, out, base, identity.repository, pin);
  }
  const { writeHostRelease } = await import("./host-archive.ts");
  await writeHostRelease(version, out, identity, parts);
  const indexed = await runMarfa(["plugins", "index", out]);
  if (indexed.code !== 0) {
    throw new Error(
      `marfa plugins index exited ${String(indexed.code)}: ${indexed.stdout}${indexed.stderr}`.trim(),
    );
  }
  await verifyIndex(out, version, plugins);
  await cp(installerSource, join(out, installerFile));
  await writeFile(
    join(out, checksumsFile),
    `${(await checksumLines(out)).join("\n")}\n`,
  );
  return (await readdir(out)).sort();
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

function runProgram(
  program: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<Ran> {
  return new Promise((done, fail) => {
    execFile(
      program,
      [...args],
      {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 300_000,
        ...(env ? { env } : {}),
      },
      (error, stdout, stderr) => {
        if (error === null) done({ code: 0, stdout, stderr });
        else if (typeof error.code === "number") {
          done({ code: error.code, stdout, stderr });
        } else {
          fail(
            new Error(`${program} did not run: ${error.message}`, {
              cause: error,
            }),
          );
        }
      },
    );
  });
}

async function releaseState(
  tag: string,
  program: string,
): Promise<"none" | "draft" | "published" | { unknown: string }> {
  const ran = await runProgram(program, [
    "release",
    "view",
    tag,
    "--json",
    "isDraft",
  ]);
  if (ran.code !== 0) {
    return /release not found/i.test(ran.stderr)
      ? "none"
      : {
          unknown: `gh exited ${String(ran.code)}: ${ran.stderr.trim()}`,
        };
  }
  try {
    const { isDraft } = JSON.parse(ran.stdout) as { isDraft?: unknown };
    if (isDraft === true) return "draft";
    if (isDraft === false) return "published";
  } catch {
    // Answered below.
  }
  return { unknown: `gh printed ${ran.stdout.trim()}` };
}

// Fails when a published release exists for `tag`, or when the release
// cannot be asked about: nothing is published on a guess. A draft was never
// public, so it does not block: with `deleteDrafts`, which needs a token that
// may write, it is deleted, as a run that was stopped halfway leaves one.
export async function assertAbsent(
  tag: string,
  program = "gh",
  options: { deleteDrafts?: boolean } = {},
): Promise<void> {
  versionOfTag(tag);
  for (let tries = 0; tries < 5; tries += 1) {
    const state = await releaseState(tag, program);
    if (state === "none") return;
    if (state === "published") {
      throw new Error(
        `a release for ${tag} exists; it is never overwritten: publish a later tag`,
      );
    }
    if (typeof state === "object") {
      throw new Error(
        `could not ask whether a release for ${tag} exists (${state.unknown})`,
      );
    }
    if (options.deleteDrafts !== true) return;
    const deleted = await runProgram(program, [
      "release",
      "delete",
      tag,
      "--yes",
    ]);
    if (deleted.code !== 0) {
      throw new Error(
        `could not delete the draft release for ${tag} (gh exited ${String(deleted.code)}): ${deleted.stderr.trim()}`,
      );
    }
  }
  throw new Error(`drafts for ${tag} are still there after deleting five`);
}

async function withdraw(tag: string, program: string): Promise<string> {
  const state = await releaseState(tag, program);
  if (state === "draft") {
    const deleted = await runProgram(program, [
      "release",
      "delete",
      tag,
      "--yes",
    ]);
    return deleted.code === 0
      ? `the draft for ${tag} was deleted`
      : `the draft for ${tag} could not be deleted: ${deleted.stderr.trim()}`;
  }
  if (state === "published") {
    return `${tag} is published and was kept: check its assets and that it is marked latest`;
  }
  if (state === "none") return `no release for ${tag} is left`;
  return `${tag} was left as it is, since it could not be read (${state.unknown})`;
}

export function assertNewer(
  version: string,
  published: PublishedIndex | undefined,
): void {
  for (const entry of published?.plugins ?? []) {
    if (compareVersions(version, entry.version) <= 0) {
      throw new Error(
        `the latest release lists ${entry.name} at ${entry.version}, and ${version} is not later`,
      );
    }
  }
}

const hostArchives = /^marfa-connector-host-\d+\.\d+\.\d+-[a-z0-9-]+\.tar\.gz$/;

export type HostCheck = (
  archive: string,
  version: string,
  bundle: string,
  files: readonly string[],
) => Promise<void>;

// The host an archive carries checks the proof as its update will, under Node's permission model, so it reads only these files and reaches no network, process or token of this job.
export const hostCheck: HostCheck = async (archive, version, bundle, files) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "release-host-")));
  try {
    const unpacked = await runProgram("tar", [
      "-xzf",
      archive,
      "-C",
      folder,
      "--strip-components=1",
    ]);
    if (unpacked.code !== 0)
      throw new Error(
        `could not unpack ${basename(archive)}: ${unpacked.stderr.trim()}`,
      );
    // Node's permission model compares paths as given, without following links.
    const [proof = "", ...named] = await Promise.all(
      [bundle, ...files].map((file) => realpath(file)),
    );
    const readable = new Set([folder, ...[proof, ...named].map(dirname)]);
    const ran = await runProgram(
      join(folder, "lib", "node"),
      [
        "--permission",
        ...[...readable].map((path) => `--allow-fs-read=${path}`),
        join(folder, "lib", "host.mjs"),
        "check-proof",
        version,
        proof,
        ...named,
      ],
      { HOME: folder },
    );
    if (ran.code !== 0)
      throw new Error(
        `the host in ${basename(archive)} refuses ${basename(bundle)}: ${(ran.stderr || ran.stdout).trim()}`,
      );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

function attestationVerify(
  program: string,
  file: string,
  bundle: string,
  tag: string,
): Promise<Ran> {
  const repo = repository();
  return runProgram(program, [
    "attestation",
    "verify",
    file,
    "--bundle",
    bundle,
    "--repo",
    repo,
    "--cert-identity",
    `https://github.com/${repo}/.github/workflows/release.yml@refs/tags/${tag}`,
    "--cert-oidc-issuer",
    "https://token.actions.githubusercontent.com",
    "--source-ref",
    `refs/tags/${tag}`,
    "--deny-self-hosted-runners",
  ]);
}

async function download(
  program: string,
  tag: string,
  into: string,
  patterns: readonly string[],
): Promise<void> {
  const downloaded = await runProgram(program, [
    "release",
    "download",
    tag,
    "--dir",
    into,
    ...patterns.flatMap((pattern) => ["--pattern", pattern]),
  ]);
  if (downloaded.code !== 0)
    throw new Error(
      `gh release download ${tag} exited ${String(downloaded.code)}: ${downloaded.stderr.trim()}`,
    );
}

function thisPlatform(): string {
  const name = `${process.platform}-${process.arch}`;
  if (!platforms.some((platform) => platform === name))
    throw new Error(
      `this machine (${name}) has no host build, so no host can check the release here`,
    );
  return name;
}

// The host of the release before, which published a bundle only once it could check one; a release that host cannot verify would strand every host on it.
async function previousHost(
  program: string,
  into: string,
  platform: string,
): Promise<string | undefined> {
  const viewed = await runProgram(program, [
    "release",
    "view",
    "--json",
    "tagName,assets",
  ]);
  if (viewed.code !== 0)
    throw new Error(
      `could not read the latest release (gh exited ${String(viewed.code)}): ${viewed.stderr.trim()}`,
    );
  const latest = JSON.parse(viewed.stdout) as {
    tagName: string;
    assets: { name: string }[];
  };
  const names = latest.assets.map((asset) => asset.name);
  if (!names.includes(proofFile)) return undefined;
  const archive = `marfa-connector-host-${versionOfTag(latest.tagName)}-${platform}.tar.gz`;
  await download(program, latest.tagName, into, [proofFile, archive]);
  const verified = await attestationVerify(
    program,
    join(into, archive),
    join(into, proofFile),
    latest.tagName,
  );
  if (verified.code !== 0)
    throw new Error(
      `${latest.tagName}'s ${archive} does not hold up against its own ${proofFile} (gh exited ${String(verified.code)}): ${verified.stderr.trim()}`,
    );
  return join(into, archive);
}

// Read from the draft, not the folder, so what is checked is what the release holds.
async function verifyHeld(
  tag: string,
  program: string,
  expected: readonly string[],
  check: HostCheck,
  hasPrevious: boolean,
): Promise<void> {
  const held = await mkdtemp(join(tmpdir(), "release-held-"));
  try {
    await download(program, tag, held, [
      proofFile,
      checksumsFile,
      installerFile,
      "marfa-connector-host-*.tar.gz",
    ]);
    const names = (await readdir(held)).sort();
    const archives = names.filter((name) => hostArchives.test(name));
    const attested = [checksumsFile, installerFile, ...expected];
    if (names.join() !== [...attested, proofFile].sort().join())
      throw new Error(
        `the draft for ${tag} holds ${names.join(", ") || "nothing"}, and it should hold ${[...attested, proofFile].join(", ")}`,
      );
    const bundle = join(held, proofFile);
    for (const name of attested) {
      const verified = await attestationVerify(
        program,
        join(held, name),
        bundle,
        tag,
      );
      if (verified.code !== 0)
        throw new Error(
          `${name} does not hold up against ${proofFile} (gh exited ${String(verified.code)}): ${verified.stderr.trim()}`,
        );
    }
    const platform = thisPlatform();
    const version = versionOfTag(tag);
    const paths = archives.map((archive) => join(held, archive));
    const mine = paths.find((path) => path.endsWith(`-${platform}.tar.gz`));
    if (mine === undefined)
      throw new Error(`the draft for ${tag} holds no host for ${platform}`);
    await check(mine, version, bundle, paths);
    if (!hasPrevious) return;
    const before = join(held, "previous");
    await mkdir(before);
    const theirs = await previousHost(program, before, platform);
    if (theirs !== undefined) await check(theirs, version, bundle, paths);
  } finally {
    await rm(held, { recursive: true, force: true });
  }
}

export async function publish(
  tag: string,
  dir: string,
  options: {
    dryRun?: boolean;
    gh?: string;
    proof?: string;
    published?: () => Promise<PublishedIndex | undefined>;
    check?: HostCheck;
  } = {},
): Promise<string[]> {
  const version = versionOfTag(tag);
  await assertInstallerNames(repository());
  if (options.proof === undefined && options.dryRun !== true)
    throw new Error(
      "--proof names nothing: give the bundle the attestation step wrote",
    );
  const proof =
    options.proof === undefined ? undefined : await readFile(options.proof);
  const files = (await readdir(dir)).sort();
  for (const needed of ["plugins.json", checksumsFile, installerFile]) {
    if (!files.includes(needed)) throw new Error(`${dir} holds no ${needed}`);
  }
  const written = (await readFile(join(dir, checksumsFile), "utf8"))
    .trim()
    .split("\n");
  const actual = await checksumLines(dir);
  if (JSON.stringify(written) !== JSON.stringify(actual)) {
    throw new Error(
      `the files of ${dir} are not the ones ${checksumsFile} lists`,
    );
  }
  await assertInstallerNames(repository(), join(dir, installerFile));
  const index = JSON.parse(
    await readFile(join(dir, "plugins.json"), "utf8"),
  ) as Index;
  for (const entry of index.plugins) {
    if (entry.version !== version) {
      throw new Error(
        `${entry.name} is version ${entry.version}, and the tag is ${tag}`,
      );
    }
  }
  if (files.includes(proofFile))
    throw new Error(`${dir} holds ${proofFile}, which the release adds itself`);
  const program = options.gh ?? "gh";
  await assertAbsent(tag, program, { deleteDrafts: options.dryRun !== true });
  const published = await (options.published ?? readPublished)();
  assertNewer(version, published);
  if (options.dryRun === true || proof === undefined) return files;
  const proofFolder = await mkdtemp(join(tmpdir(), "release-proof-"));
  try {
    await writeFile(join(proofFolder, proofFile), proof);
    await createAndPublish(tag, dir, files, join(proofFolder, proofFile), {
      program,
      check: options.check ?? hostCheck,
      hasPrevious: published !== undefined,
    });
  } finally {
    await rm(proofFolder, { recursive: true, force: true });
  }
  return [...files, proofFile];
}

async function createAndPublish(
  tag: string,
  dir: string,
  files: readonly string[],
  proof: string,
  checking: { program: string; check: HostCheck; hasPrevious: boolean },
): Promise<void> {
  const { program } = checking;
  const version = versionOfTag(tag);
  const notes = `Plugin bundles at ${version}, each connector's code, the connector host and its installer ${installerFile}, plugins.json, ${checksumsFile} and ${proofFile}, the Sigstore bundle of the release's build attestation.`;
  const created = await runProgram(program, [
    "release",
    "create",
    tag,
    "--draft",
    "--title",
    tag,
    "--notes",
    notes,
    "--verify-tag",
  ]);
  if (created.code !== 0) {
    throw new Error(
      `gh release create ${tag} exited ${String(created.code)}: ${created.stderr.trim()}; ${await withdraw(tag, program)}`,
    );
  }
  const uploaded = await runProgram(program, [
    "release",
    "upload",
    tag,
    ...files.map((name) => join(dir, name)),
    proof,
  ]);
  if (uploaded.code !== 0) {
    throw new Error(
      `gh release upload ${tag} exited ${String(uploaded.code)}: ${uploaded.stderr.trim()}; ${await withdraw(tag, program)}`,
    );
  }
  try {
    await verifyHeld(
      tag,
      program,
      files.filter((name) => hostArchives.test(name)),
      checking.check,
      checking.hasPrevious,
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; ${await withdraw(tag, program)}`,
      { cause: error },
    );
  }
  const edited = await runProgram(program, [
    "release",
    "edit",
    tag,
    "--draft=false",
    "--latest",
  ]);
  if (edited.code !== 0) {
    throw new Error(
      `gh release edit ${tag} exited ${String(edited.code)}: ${edited.stderr.trim()}; ${await withdraw(tag, program)}`,
    );
  }
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

function required(name: string): string {
  const value = option(name);
  if (value === undefined) throw new Error(`--${name} names nothing`);
  return value;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command === "build") {
      const files = await build(
        versionOf(required("version")),
        required("out"),
      );
      console.log(`built ${files.join(", ")}`);
    } else if (command === "absent") {
      await assertAbsent(required("tag"));
      console.log(`no published release for ${required("tag")}`);
    } else if (command === "publish") {
      const dryRun = process.argv.includes("--dry-run");
      const proof = option("proof");
      const files = await publish(required("tag"), required("dir"), {
        dryRun,
        ...(proof === undefined ? {} : { proof }),
      });
      console.log(
        `${dryRun ? "would publish" : "published"} ${required("tag")}: ${files.join(", ")}`,
      );
    } else {
      throw new Error("usage: release.ts build | absent | publish");
    }
  } catch (error) {
    console.log(
      `FAIL ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
