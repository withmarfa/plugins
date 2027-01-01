import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  bundleHost,
  hostArchiveName,
  wrapperScript,
} from "../../scripts/release/host-archive.js";
import { defaultRepository } from "../../scripts/release/repository.js";
import { tarGz } from "../../scripts/release/tar.js";
import { emptyTree, remove } from "../../scripts/test/plugin-fixtures.js";
import { install, linkedExit, setUpdates } from "../src/commands.js";
import { Home } from "../src/home.js";
import { takeLock } from "../src/lock.js";
import { proofName } from "../src/proof.js";
import { inPlaceUpdate, updateLockName } from "../src/update.js";
import { marfaAnswer } from "./helpers.js";

const script = join(import.meta.dirname, "..", "install.sh");
const version = "0.0.13";
const made: string[] = [];
let host: Buffer;

beforeAll(async () => {
  const folder = await emptyTree();
  await bundleHost(join(folder, "host.mjs"), { repository: defaultRepository });
  host = await readFile(join(folder, "host.mjs"));
  await remove(folder);
});

afterEach(async () => {
  for (const folder of made.splice(0)) await remove(folder);
});

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function hold(): Promise<string> {
  const folder = await emptyTree();
  made.push(folder);
  return folder;
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((done, fail) => {
    execFile(
      "sh",
      [script, ...args],
      { env, encoding: "utf8", timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error === null) done({ code: 0, stdout, stderr });
        else if (typeof error.code === "number") {
          done({ code: error.code, stdout, stderr });
        } else fail(new Error(error.message));
      },
    );
  });
}

function platformOf(sys: string, mach: string): string | undefined {
  if (sys === "Darwin" && mach === "arm64") return "darwin-arm64";
  if (sys === "Darwin" && mach === "x86_64") return "darwin-x64";
  if (sys === "Linux" && mach === "x86_64") return "linux-x64";
  if (sys === "Linux" && (mach === "aarch64" || mach === "arm64")) {
    return "linux-arm64";
  }
  return undefined;
}

function rootFor(home: string, sys: string): string {
  if (sys === "Darwin") {
    return join(
      home,
      "Library",
      "Application Support",
      "Marfa",
      "Connector Host",
    );
  }
  return join(home, ".local", "share", "marfa", "connector-host");
}

async function uname(flag: string): Promise<string> {
  return new Promise((done, fail) => {
    execFile("uname", [flag], { encoding: "utf8" }, (error, stdout) => {
      if (error === null) done(stdout.trim());
      else fail(new Error(error.message));
    });
  });
}

const checksums = "checksums.txt";

// A stand-in release whose `node` logs its arguments and runs only `activate`, so `install` links nothing.
async function standIn(
  releases: string,
  platform: string,
  mark: string,
  options: { broken?: string; at?: string } = {},
): Promise<void> {
  const at = options.at ?? version;
  const folder = join(releases, at);
  await mkdir(folder, { recursive: true });
  const archive = tarGz([
    {
      path: "marfa-connector-host/bin/marfa-connector-host",
      bytes: Buffer.from(wrapperScript),
      mode: 0o755,
    },
    {
      path: "marfa-connector-host/lib/node",
      bytes: Buffer.from(
        [
          "#!/bin/sh",
          `# ${mark}`,
          ...(options.broken === undefined ? [] : [options.broken]),
          'printf \'%s\\n\' "$@" >> "$STUB_LOG"',
          'if [ "$2" = activate ]; then exec "$REAL_NODE" "$@"; fi',
          "",
        ].join("\n"),
      ),
      mode: 0o755,
    },
    {
      path: "marfa-connector-host/lib/host.mjs",
      bytes: host,
      mode: 0o644,
    },
    {
      path: "marfa-connector-host/install.sh",
      bytes: await readFile(script),
      mode: 0o644,
    },
    {
      path: "marfa-connector-host/lib/sandbox",
      bytes: Buffer.from("#!/bin/sh\n"),
      mode: 0o755,
    },
  ]);
  await writeFile(join(folder, hostArchiveName(at, platform)), archive);
  await writeFile(join(folder, proofName), standInProof(archive));
  await writeFile(
    join(folder, checksums),
    `${sha256(Buffer.from("other"))}  ${hostArchiveName(at, "linux-riscv64")}\n${sha256(archive)}  ${hostArchiveName(at, platform)}\n`,
  );
}

async function vouchFor(releases: string, at = version): Promise<string> {
  return sha256(await readFile(join(releases, at, checksums)));
}

// Stands in for the bundle, which only a release run can make: it names the archive's digest.
function standInProof(archive: Buffer): string {
  return `${JSON.stringify({ subject: sha256(archive) })}\n`;
}

interface GitHub {
  origin: string;
  paths: string[];
  latest: (release: string | undefined) => void;
  close: () => Promise<void>;
}

// Answers as github.com does for the repository's releases, from `<releases>/<version>/<file>`.
async function github(releases: string): Promise<GitHub> {
  const prefix = `/${defaultRepository}/releases`;
  let newest: string | undefined = version;
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    paths.push(path);
    if (path === `${prefix}/latest`) {
      if (newest === undefined) response.writeHead(404).end();
      else
        response.writeHead(302, { location: `${prefix}/tag/v${newest}` }).end();
      return;
    }
    if (path.startsWith(`${prefix}/tag/v`)) {
      response.writeHead(200).end("release");
      return;
    }
    const download =
      /^\/[^/]+\/[^/]+\/releases\/download\/v([\d.]+)\/([\w.-]+)$/.exec(path);
    const file =
      download?.[1] === undefined || download[2] === undefined
        ? undefined
        : join(releases, download[1], download[2]);
    if (file === undefined || !existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    void readFile(file).then((bytes) => response.writeHead(200).end(bytes));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    paths,
    latest: (release) => {
      newest = release;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

const digestOf =
  'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$file"; else shasum -a 256 "$file"; fi | cut -d" " -f1';

// Each holds only when the bundle names the archive's digest, as the real tools do. Neither is signed in to anything.
const fakeTools = {
  gh: [
    "#!/bin/sh",
    'printf \'gh %s\\n\' "$*" >> "$TOOL_LOG"',
    'if [ "$1" = --version ]; then echo "gh version ${TOOL_GH_VERSION:-2.68.0} (2025-03-05)"; exit 0; fi',
    'case "$1 $2 $3" in',
    '  "attestation verify --help")',
    '    [ -n "${TOOL_GH_UNKNOWN:-}" ] && { echo "unknown command \\"attestation\\" for \\"gh\\"" >&2; exit 1; }',
    '    echo "${TOOL_GH_HELP:---bundle --repo --cert-identity --cert-oidc-issuer --source-ref --deny-self-hosted-runners}"; exit 0 ;;',
    "esac",
    'case "$1 $2" in',
    '  "attestation verify")',
    "    file=$3; shift 3",
    '    while [ $# -gt 0 ]; do [ "$1" = --bundle ] && bundle=$2; shift; done',
    `    grep -q "$(${digestOf})" "$bundle" && exit 0`,
    '    echo "verification failed: no attestation names the digest" >&2; exit 1 ;;',
    "esac",
    'echo "To get started with GitHub CLI, please run:  gh auth login" >&2',
    "exit 4",
    "",
  ].join("\n"),
  cosign: [
    "#!/bin/sh",
    'printf \'cosign %s\\n\' "$*" >> "$TOOL_LOG"',
    'case "$1 $2" in',
    '  "version ") echo "GitVersion:    ${TOOL_COSIGN_VERSION:-v3.0.2}"; exit 0 ;;',
    '  "verify-blob-attestation --help") echo "${TOOL_COSIGN_HELP:---bundle --certificate-github-workflow-trigger --type}"; exit 0 ;;',
    "esac",
    'if [ "$1" = verify-blob-attestation ]; then',
    "  for file; do :; done",
    "  shift",
    '  while [ $# -gt 0 ]; do [ "$1" = --bundle ] && bundle=$2; shift; done',
    `  grep -q "$(${digestOf})" "$bundle" && exit 0`,
    '  echo "Error: none of the attestations matched the predicate type" >&2; exit 1',
    "fi",
    "exit 1",
    "",
  ].join("\n"),
};

// Every command the system has but gh and cosign, with the stand-ins asked for.
async function tools(...which: (keyof typeof fakeTools)[]): Promise<string> {
  const bin = join(await hold(), "bin");
  await mkdir(bin);
  const linked = new Set<string>(["gh", "cosign"]);
  for (const name of which) {
    await writeFile(join(bin, name), fakeTools[name]);
    await chmod(join(bin, name), 0o755);
  }
  for (const dir of ["/bin", "/usr/bin"]) {
    for (const name of readdirSync(dir)) {
      if (linked.has(name)) continue;
      linked.add(name);
      await symlink(join(dir, name), join(bin, name));
    }
  }
  return bin;
}

async function here(): Promise<{ sys: string; platform: string }> {
  const sys = await uname("-s");
  const platform = platformOf(sys, await uname("-m"));
  if (platform === undefined) throw new Error("no host build for this system");
  return { sys, platform };
}

// One stand-in release, served as the newest, with what a run of the script needs.
async function served(
  tool: keyof typeof fakeTools = "gh",
  mark = "first",
  broken?: string,
): Promise<{
  releases: string;
  server: GitHub;
  home: string;
  log: string;
  tools: string;
  env: NodeJS.ProcessEnv;
}> {
  const { platform } = await here();
  const releases = await hold();
  const home = await hold();
  const log = join(releases, "stub.log");
  await standIn(
    releases,
    platform,
    mark,
    broken === undefined ? {} : { broken },
  );
  const server = await github(releases);
  const toolLog = join(releases, "tools.log");
  return {
    releases,
    server,
    home,
    log,
    tools: toolLog,
    env: {
      PATH: await tools(tool),
      TOOL_LOG: toolLog,
      HOME: home,
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      MARFA_CONNECTOR_HOST_ORIGIN: server.origin,
      STUB_LOG: log,
      REAL_NODE: process.execPath,
    },
  };
}

function proofHolds(platform: string, at = version): string {
  return `GitHub's proof holds: the ${defaultRepository} release workflow built ${hostArchiveName(at, platform)} at v${at}`;
}

const installer = `curl -fsSL https://raw.githubusercontent.com/${defaultRepository}/main/host/install.sh`;

describe("host/install.sh", () => {
  it("finds the newest release, checks it with gh signed out and runs the command it linked", async () => {
    const { sys, platform } = await here();
    const { server, home, log, tools: toolLog, env } = await served();
    try {
      const link = "https://marfa.example.com/connect#code";
      const ran = await run([link], env);
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(ran.stdout.split("\n")).toContain(proofHolds(platform));
      expect(server.paths[0]).toBe(`/${defaultRepository}/releases/latest`);
      const root = rootFor(home, sys);
      expect(readlinkSync(join(root, "current"))).toBe(`versions/${version}`);
      expect(existsSync(join(root, "versions", version, "lib", "node"))).toBe(
        true,
      );
      expect(
        readlinkSync(join(home, ".local", "bin", "marfa-connector-host")),
      ).toBe(join(root, "current", "bin", "marfa-connector-host"));
      const recorded = await readFile(log, "utf8");
      expect(recorded).toContain("install");
      expect(recorded).toContain(link);
      expect(readdirSync(join(root, "versions"))).toEqual([version]);
      expect(existsSync(join(root, updateLockName))).toBe(false);
      const calls = (await readFile(toolLog, "utf8")).split("\n");
      expect(calls.some((line) => line.startsWith("gh auth"))).toBe(false);
      const checked = calls.filter((line) =>
        line.startsWith("gh attestation verify /"),
      );
      expect(checked).toHaveLength(1);
      for (const part of [
        `/${hostArchiveName(version, platform)} --bundle `,
        `/${proofName} --repo withmarfa/plugins `,
        `--cert-identity https://github.com/withmarfa/plugins/.github/workflows/release.yml@refs/tags/v${version} `,
        "--cert-oidc-issuer https://token.actions.githubusercontent.com ",
        `--source-ref refs/tags/v${version} `,
      ])
        expect(checked[0]).toContain(part);
      expect(checked[0]).toMatch(/--deny-self-hosted-runners$/);
    } finally {
      await server.close();
    }
  });

  it("installs the release MARFA_CONNECTOR_HOST_VERSION names, without asking which is newest", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, env } = await served();
    try {
      await standIn(releases, platform, "older", { at: "0.0.12" });
      const ran = await run(["the-link"], {
        ...env,
        MARFA_CONNECTOR_HOST_VERSION: "0.0.12",
      });
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(readlinkSync(join(rootFor(home, sys), "current"))).toBe(
        "versions/0.0.12",
      );
      expect(server.paths.some((path) => path.endsWith("/latest"))).toBe(false);
      for (const named of ["0.0", "v0.0.12", "0.0.12; rm -rf /"]) {
        const refused = await run(["the-link"], {
          ...env,
          MARFA_CONNECTOR_HOST_VERSION: named,
        });
        expect(refused.code).not.toBe(0);
        expect(refused.stderr).toContain(`'${named}' is not a release`);
      }
    } finally {
      await server.close();
    }
  });

  it("passes --no-service on to install", async () => {
    const { server, log, env } = await served();
    try {
      const ran = await run(["the-link", "--no-service"], env);
      expect(ran.code).toBe(0);
      expect(await readFile(log, "utf8")).toContain(
        "install\nthe-link\n--no-service\n",
      );
    } finally {
      await server.close();
    }
  });

  it.each([
    ["libatomic.so.1", "libatomic1"],
    ["libstdc++.so.6", "libstdc++6"],
    ["libother.so.9", undefined],
  ])(
    "names %s when the carried Node cannot start without it, and installs nothing",
    async (library, packaged) => {
      const { sys } = await here();
      const { server, home, log, env } = await served(
        "gh",
        "first",
        `echo "$0: error while loading shared libraries: ${library}: cannot open shared object file" >&2; exit 127`,
      );
      try {
        const ran = await run(["the-link"], env);
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain(`the system library ${library}`);
        if (packaged === undefined) expect(ran.stderr).not.toContain("apt-get");
        else expect(ran.stderr).toContain(`apt-get install ${packaged}`);
        expect(ran.stderr).toContain("The link was not used");
        expect(existsSync(join(rootFor(home, sys), "versions", version))).toBe(
          false,
        );
        expect(existsSync(log)).toBe(false);
      } finally {
        await server.close();
      }
    },
  );

  it("installs nothing when the host the archive holds cannot start", async () => {
    const { sys } = await here();
    const { server, home, env } = await served(
      "gh",
      "first",
      // Node prints the line at fault before the error's own.
      `if [ "$2" = --help ]; then printf '%s\\n' 'file:///main.js:1' 'throw new Error("not this")' '' 'TypeError [ERR_X]: bad' >&2; exit 1; fi`,
    );
    try {
      const ran = await run(["the-link"], env);
      expect(ran.code).toBe(1);
      expect(ran.stderr).toContain(
        "cannot start here: Its program cannot start: TypeError [ERR_X]: bad.",
      );
      expect(ran.stderr).toContain("The link was not used");
      expect(readdirSync(join(rootFor(home, sys), "versions"))).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("replaces the copy of the same version once it holds the update lock, leaving no staging folder", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, env } = await served();
    try {
      expect((await run(["link"], env)).code).toBe(0);
      const root = rootFor(home, sys);
      const node = join(root, "versions", version, "lib", "node");
      expect(await readFile(node, "utf8")).toContain("# first");
      await standIn(releases, platform, "second");
      const held = takeLock(join(root, updateLockName));
      if (!("lock" in held))
        throw new Error("the test could not take the lock");
      const again = run(["link"], env);
      // Long enough for the script to reach the lock, which it waits on.
      await new Promise((done) => setTimeout(done, 1_500));
      expect(await readFile(node, "utf8")).toContain("# first");
      held.lock.release();
      const ran = await again;
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(await readFile(node, "utf8")).toContain("# second");
      expect(readlinkSync(join(root, "current"))).toBe(`versions/${version}`);
      expect(readdirSync(join(root, "versions"))).toEqual([version]);
      expect(existsSync(join(root, updateLockName))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses an unknown platform before it asks GitHub anything", async () => {
    const base = await hold();
    const home = await hold();
    const fake = join(base, "bin");
    await mkdir(fake);
    await writeFile(
      join(fake, "uname"),
      "#!/bin/sh\nif [ \"$1\" = -s ]; then printf '%s\\n' SunOS; else printf '%s\\n' sparc; fi\n",
    );
    await chmod(join(fake, "uname"), 0o755);
    const ran = await run(["https://marfa.example.com/connect#code"], {
      PATH: `${fake}:${process.env["PATH"] ?? ""}`,
      HOME: home,
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      MARFA_CONNECTOR_HOST_ORIGIN: "http://127.0.0.1:9",
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toMatch(/SunOS sparc/);
    expect(ran.stderr).toMatch(/no connector host build/);
    expect(existsSync(rootFor(home, "Darwin"))).toBe(false);
    expect(existsSync(rootFor(home, "Linux"))).toBe(false);
  });

  it("refuses to run without curl", async () => {
    const base = await hold();
    // Every command the system has but curl: /bin holds curl on some
    // systems, where it links to /usr/bin.
    const bin = join(base, "bin");
    await mkdir(bin);
    const linked = new Set(["curl"]);
    for (const dir of ["/bin", "/usr/bin"]) {
      for (const name of readdirSync(dir)) {
        if (linked.has(name)) continue;
        linked.add(name);
        await symlink(join(dir, name), join(bin, name));
      }
    }
    const ran = await run(["https://marfa.example.com/connect#code"], {
      PATH: bin,
      HOME: await hold(),
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toMatch(/curl is not installed/);
  });

  it("refuses a missing link, and names the command and its form that updates in place", async () => {
    const ran = await run([], {
      PATH: await tools("gh"),
      TOOL_LOG: join(await hold(), "tools.log"),
      HOME: await hold(),
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("Give the one-time link");
    expect(ran.stderr).toContain(`${installer} | sh -s -- '<link>'`);
    expect(ran.stderr).toContain(`${installer} | sh -s -- --update`);
  });

  it("installs nothing from an archive the bundle does not name, and unpacks nothing", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, log, env } = await served();
    try {
      const name = hostArchiveName(version, platform);
      const file = join(releases, version, name);
      const archive = await readFile(file);
      archive[archive.length - 1] = (archive[archive.length - 1] ?? 0) ^ 1;
      await writeFile(file, archive);
      for (const tool of ["gh", "cosign"] as const) {
        const ran = await run(["the-link"], {
          ...env,
          PATH: await tools(tool),
        });
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain(
          `GitHub's proof that withmarfa/plugins's release workflow built ${name} does not hold, checked with ${tool}:`,
        );
        expect(ran.stderr).toMatch(
          /Nothing was installed\. The link was not used\.$/m,
        );
        expect(ran.stdout).not.toContain("GitHub's proof holds");
        expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
        expect(existsSync(log)).toBe(false);
      }
    } finally {
      await server.close();
    }
  });

  it("checks with cosign when the GitHub CLI is missing", async () => {
    const { platform } = await here();
    const { server, tools: toolLog, env } = await served("cosign");
    try {
      const ran = await run(["the-link"], env);
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(ran.stdout.split("\n")).toContain(proofHolds(platform));
      const calls = (await readFile(toolLog, "utf8")).split("\n");
      const checked = calls.find((line) =>
        line.startsWith("cosign verify-blob-attestation --bundle "),
      );
      for (const part of [
        "--type slsaprovenance1",
        "--certificate-oidc-issuer https://token.actions.githubusercontent.com",
        `--certificate-identity https://github.com/withmarfa/plugins/.github/workflows/release.yml@refs/tags/v${version}`,
        "--certificate-github-workflow-repository withmarfa/plugins",
        "--certificate-github-workflow-trigger push",
        `/${hostArchiveName(version, platform)}`,
      ])
        expect(checked).toContain(part);
    } finally {
      await server.close();
    }
  });

  it("refuses before it asks GitHub anything when neither tool is here, and says how to get one", async () => {
    const { sys } = await here();
    const { server, home, env } = await served();
    try {
      const ran = await run(["the-link"], { ...env, PATH: await tools() });
      expect(ran.code).not.toBe(0);
      expect(ran.stdout).not.toContain("GitHub's proof holds");
      expect(ran.stderr).toContain("https://cli.github.com");
      expect(ran.stderr).toContain("2.68 or later");
      expect(ran.stderr).toContain("cosign, 2.4.0 or later");
      expect(ran.stderr).not.toContain("gh auth login");
      expect(ran.stderr).toContain(
        "Nothing was installed. The link was not used.",
      );
      expect(server.paths).toEqual([]);
      expect(existsSync(rootFor(home, sys))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("names each tool it found and could not use, with its version, why and the version it needs", async () => {
    const { server, env } = await served();
    try {
      const both = await tools("gh", "cosign");
      for (const [gh, said] of [
        [
          { TOOL_GH_VERSION: "2.40.1", TOOL_GH_UNKNOWN: "1" },
          "The GitHub CLI here, gh 2.40.1, has no `gh attestation verify`; the check needs 2.68 or later.",
        ],
        [
          {
            TOOL_GH_VERSION: "2.60.0",
            TOOL_GH_HELP: "--bundle --repo --cert-identity --cert-oidc-issuer",
          },
          "The GitHub CLI here, gh 2.60.0, has no --source-ref for `gh attestation verify`; the check needs 2.68 or later.",
        ],
      ] as const) {
        const ran = await run(["the-link"], {
          ...env,
          ...gh,
          PATH: both,
          TOOL_COSIGN_VERSION: "v2.2.4",
          TOOL_COSIGN_HELP: "--bundle --certificate-github-workflow-trigger",
        });
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain(said);
        expect(ran.stderr).toContain(
          "cosign here, v2.2.4, can't read GitHub's bundles; the check needs 2.4.0 or later.",
        );
      }
      expect(server.paths).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("refuses a release that publishes no bundle", async () => {
    const { sys } = await here();
    const { releases, server, home, env } = await served();
    try {
      await rm(join(releases, version, proofName));
      const ran = await run(["the-link"], env);
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toBe(
        `marfa-connector-host: Release ${version} has no proof of who built it (${proofName}). Nothing was installed. The link was not used.\n`,
      );
      expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses when GitHub names no newest release", async () => {
    const { server, env } = await served();
    try {
      server.latest(undefined);
      const ran = await run(["the-link"], env);
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain(
        "Could not ask GitHub for the newest release",
      );
      expect(ran.stderr).toContain("The link was not used.");
    } finally {
      await server.close();
    }
  });
});

describe("host/install.sh over a linked host", () => {
  const link = "https://marfa.example.com/connect#new";

  // The folder as the host's own `install` leaves it, which the script has to read.
  async function linkHost(home: Home): Promise<void> {
    await install(
      home,
      "https://marfa.example.com/connect#old",
      { out: () => undefined, err: () => undefined },
      { owned: { kind: "unrecorded" } },
      () =>
        Promise.resolve(
          marfaAnswer(201, {
            host: { id: "host-1", name: "Studio Mac" },
            key: "marfa_k1_host_secret",
            key_id: "key-1",
          }),
        ),
    );
  }

  it("places no release, uses no link, says how to go on, and exits with the host's code", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, log, env } = await served();
    try {
      expect((await run(["the-link"], env)).code).toBe(0);
      const root = rootFor(home, sys);
      const host = new Home(root);
      await linkHost(host);
      await standIn(releases, platform, "newer", { at: "0.0.14" });
      server.latest("0.0.14");
      server.paths.splice(0);
      await rm(log);
      for (const updates of [undefined, false]) {
        if (updates === false)
          setUpdates(host, false, {
            out: () => undefined,
            err: () => undefined,
          });
        const ran = await run([link, "--no-service"], env);
        expect(ran.stderr).toBe(
          [
            'marfa-connector-host: This host is already linked: "Studio Mac" to https://marfa.example.com. Nothing was changed, and the new link was not used.',
            `To replace it, which deletes every connector's key and code on this machine, run: ${installer} | sh -s -- '${link}' --no-service --replace`,
            `To keep it and only update the host, run: ${installer} | sh -s -- --update`,
            "",
          ].join("\n"),
        );
        expect(ran.code).toBe(linkedExit);
      }
      expect(server.paths).toEqual([]);
      expect(existsSync(log)).toBe(false);
      expect(readlinkSync(join(root, "current"))).toBe(`versions/${version}`);
      const updated = await run(["--update"], env);
      expect(updated.code).toBe(0);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.14");
    } finally {
      await server.close();
    }
  });

  it("passes --replace on to install, with --no-service on either side of it", async () => {
    const { sys } = await here();
    const { server, home, log, env } = await served();
    try {
      await linkHost(new Home(rootFor(home, sys)));
      for (const flags of [
        ["--no-service", "--replace"],
        ["--replace", "--no-service"],
      ]) {
        const ran = await run(["the-link", ...flags], env);
        expect(ran.stderr).toBe("");
        expect(ran.code).toBe(0);
        expect(await readFile(log, "utf8")).toContain(
          ["install", "the-link", ...flags, ""].join("\n"),
        );
      }
    } finally {
      await server.close();
    }
  });

  it.each([
    ["an empty key", "host.key", ""],
    ["a host.json that is not JSON", "host.json", "{"],
  ])("goes ahead over a folder with %s", async (_, name, text) => {
    const { sys } = await here();
    const { server, home, env } = await served();
    try {
      const root = rootFor(home, sys);
      await linkHost(new Home(root));
      await writeFile(join(root, name), text);
      const ran = await run(["the-link"], env);
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe("host/install.sh with MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256", () => {
  const variable = "MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256";

  it("installs with neither gh nor cosign once checksums.txt has the SHA-256 the caller vouches for, searching for no tool and downloading no proof", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, log, tools: toolLog, env } = await served();
    try {
      const vouched = await vouchFor(releases);
      const ran = await run(["the-link"], {
        ...env,
        PATH: await tools(),
        [variable]: vouched,
      });
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(ran.stdout).not.toContain("GitHub's proof holds");
      const root = rootFor(home, sys);
      expect(readlinkSync(join(root, "current"))).toBe(`versions/${version}`);
      expect(await readFile(log, "utf8")).toContain("install\nthe-link\n");
      const download = `/${defaultRepository}/releases/download/v${version}`;
      expect(
        server.paths.filter((path) => path.startsWith(`${download}/`)),
      ).toEqual([
        `${download}/${checksums}`,
        `${download}/${hostArchiveName(version, platform)}`,
      ]);

      const again = await run(["the-link"], {
        ...env,
        PATH: await tools("gh", "cosign"),
        [variable]: vouched,
      });
      expect(again.code).toBe(0);
      // Without the variable the same run asks gh, as the first test shows.
      expect(existsSync(toolLog)).toBe(false);
      expect(server.paths.some((path) => path.endsWith(proofName))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses a checksums.txt without the SHA-256 the caller vouches for, downloading no archive", async () => {
    const { sys, platform } = await here();
    const { server, home, log, env } = await served();
    try {
      const ran = await run(["the-link"], {
        ...env,
        PATH: await tools(),
        [variable]: "0".repeat(64),
      });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toBe(
        `marfa-connector-host: ${checksums} of release ${version} doesn't have the SHA-256 that ${variable} names. Nothing was installed. The link was not used.\n`,
      );
      expect(
        server.paths.some((path) =>
          path.endsWith(hostArchiveName(version, platform)),
        ),
      ).toBe(false);
      expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
      expect(existsSync(log)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses an archive whose SHA-256 isn't the one checksums.txt lists, and unpacks nothing", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, log, env } = await served();
    try {
      const name = hostArchiveName(version, platform);
      const file = join(releases, version, name);
      const archive = await readFile(file);
      archive[archive.length - 1] = (archive[archive.length - 1] ?? 0) ^ 1;
      await writeFile(file, archive);
      const ran = await run(["the-link"], {
        ...env,
        PATH: await tools(),
        [variable]: await vouchFor(releases),
      });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toBe(
        `marfa-connector-host: ${name} doesn't have the SHA-256 that ${checksums} of release ${version} lists. Nothing was installed. The link was not used.\n`,
      );
      expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
      expect(existsSync(log)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses a checksums.txt with no line for the archive, or more than one", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, env } = await served();
    try {
      const name = hostArchiveName(version, platform);
      const file = join(releases, version, checksums);
      const listed = await readFile(file, "utf8");
      const line = listed.split("\n").find((one) => one.endsWith(name)) ?? "";
      for (const [text, said] of [
        [listed.replace(`${line}\n`, ""), `has no line for ${name}`],
        [`${listed}${line}\n`, `lists ${name} more than once`],
      ] as const) {
        await writeFile(file, text);
        const ran = await run(["the-link"], {
          ...env,
          PATH: await tools(),
          [variable]: await vouchFor(releases),
        });
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toBe(
          `marfa-connector-host: ${checksums} of release ${version} ${said}. Nothing was installed. The link was not used.\n`,
        );
        expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
      }
    } finally {
      await server.close();
    }
  });

  it("refuses a value that isn't 64 lowercase hexadecimal digits before it downloads anything, in either mode", async () => {
    const { server, env } = await served();
    try {
      const digest = "0123456789abcdef".repeat(4);
      for (const value of [
        "abc",
        digest.slice(1),
        `${digest}0`,
        digest.toUpperCase(),
        `${digest.slice(1)}g`,
        ` ${digest}`,
        `${digest}\n${digest}`,
      ]) {
        for (const [args, nothing] of [
          [["the-link"], "Nothing was installed. The link was not used."],
          [["--update"], "Nothing was changed."],
        ] as const) {
          const ran = await run([...args], {
            ...env,
            PATH: await tools(),
            [variable]: value,
          });
          expect(ran.code, value).not.toBe(0);
          expect(ran.stderr, value).toBe(
            `marfa-connector-host: ${variable} must be the SHA-256 of the release's ${checksums}, 64 lowercase hexadecimal digits. ${nothing}\n`,
          );
        }
      }
      expect(server.paths).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("refuses before it downloads anything when neither sha256sum nor shasum is here", async () => {
    const { releases, server, env } = await served();
    try {
      const bin = await tools();
      for (const name of ["sha256sum", "shasum"])
        await rm(join(bin, name), { force: true });
      const ran = await run(["the-link"], {
        ...env,
        PATH: bin,
        [variable]: await vouchFor(releases),
      });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toBe(
        "marfa-connector-host: Neither sha256sum nor shasum is installed, so the release's checksums can't be checked. Nothing was installed. The link was not used.\n",
      );
      expect(server.paths).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("updates in place with neither tool, once the newer release's checksums.txt has the SHA-256 the caller vouches for", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, log, env } = await served();
    try {
      expect((await run(["the-link"], env)).code).toBe(0);
      await rm(log);
      await standIn(releases, platform, "newer", { at: "0.0.14" });
      server.latest("0.0.14");
      const ran = await run(["--update"], {
        ...env,
        PATH: await tools(),
        [variable]: await vouchFor(releases, "0.0.14"),
      });
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(readlinkSync(join(rootFor(home, sys), "current"))).toBe(
        "versions/0.0.14",
      );
      const recorded = (await readFile(log, "utf8")).split("\n");
      expect(recorded).toContain("activate");
      expect(recorded).not.toContain("install");
    } finally {
      await server.close();
    }
  });
});

describe("host/install.sh --update", () => {
  // What a linked host keeps beside its releases; the service file is where `install` writes it for the default folder.
  function kept(home: string, sys: string): string[] {
    const root = rootFor(home, sys);
    return [
      join(root, "host.json"),
      join(root, "host.key"),
      join(root, "service.json"),
      join(root, "connectors", "rss", "key"),
      join(root, "connectors", "rss", "minted"),
      sys === "Darwin"
        ? join(home, "Library", "LaunchAgents", "so.marfa.connector-host.plist")
        : join(
            home,
            ".config",
            "systemd",
            "user",
            "marfa-connector-host.service",
          ),
    ];
  }

  it("puts the newest release in place and keeps the host's link, keys and service", async () => {
    const { sys, platform } = await here();
    const { releases, server, home, log, env } = await served();
    try {
      expect((await run(["the-link"], env)).code).toBe(0);
      const files = kept(home, sys);
      for (const [index, file] of files.entries()) {
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, `kept ${String(index)}\n`, { mode: 0o600 });
      }
      await rm(log);
      await standIn(releases, platform, "newer", { at: "0.0.14" });
      server.latest("0.0.14");
      const ran = await run(["--update"], env);
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      expect(ran.stdout.split("\n")).toContain(proofHolds(platform, "0.0.14"));
      const root = rootFor(home, sys);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.14");
      const recorded = (await readFile(log, "utf8")).split("\n");
      expect(recorded).toContain("activate");
      expect(recorded).toContain("0.0.14");
      expect(recorded).not.toContain("install");
      for (const [index, file] of files.entries())
        expect(await readFile(file, "utf8")).toBe(`kept ${String(index)}\n`);
    } finally {
      await server.close();
    }
  });

  it("refuses when no host is installed here, naming the install command", async () => {
    const { sys } = await here();
    const { server, home, env } = await served();
    try {
      const ran = await run(["--update"], env);
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain(
        `No connector host is installed in ${rootFor(home, sys)}.`,
      );
      expect(ran.stderr).toContain(`${installer} | sh -s -- '<link>'`);
      expect(ran.stderr).toContain("Nothing was changed.");
      expect(server.paths).toEqual([]);
      expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("refuses anything after --update, changing nothing", async () => {
    const ran = await run(["--update", "the-link"], {
      PATH: await tools("gh"),
      TOOL_LOG: join(await hold(), "tools.log"),
      HOME: await hold(),
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("--update takes nothing after it");
  });
});

describe("the repository the installer names", () => {
  it("is the one the release builds for, and the in-place command the host names runs this script", async () => {
    const text = await readFile(script, "utf8");
    expect(text).toContain(`\nREPOSITORY=${defaultRepository}\n`);
    expect(inPlaceUpdate(defaultRepository)).toBe(
      `${installer} | sh -s -- --update`,
    );
  });
});
