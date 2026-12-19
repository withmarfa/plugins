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
import { takeLock } from "../../host/src/lock.js";
import { proofName } from "../../host/src/proof.js";
import { updateLockName } from "../../host/src/update.js";
import {
  bundleHost,
  hostArchiveName,
  renderInstallHost,
  wrapperScript,
} from "../release/host-archive.js";
import { defaultRepository } from "../release/repository.js";
import { tarGz } from "../release/tar.js";
import { emptyTree, remove } from "./plugin-fixtures.js";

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

function run(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<Ran> {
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

// A stand-in release whose `node` logs its arguments and runs only `activate`, so `install` links nothing.
async function standIn(
  base: string,
  platform: string,
  mark: string,
  broken?: string,
): Promise<void> {
  const name = hostArchiveName(version, platform);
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
          ...(broken === undefined ? [] : [broken]),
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
      path: "marfa-connector-host/lib/sandbox",
      bytes: Buffer.from("#!/bin/sh\n"),
      mode: 0o755,
    },
  ]);
  await writeFile(join(base, name), archive);
  await writeFile(join(base, proofName), standInProof(archive));
  await writeFile(
    join(base, "install-host.sh"),
    await renderInstallHost(version, "withmarfa/plugins"),
  );
}

// Stands in for the bundle, which only a release run can make: it names the archive's digest.
function standInProof(archive: Buffer): string {
  return `${JSON.stringify({ subject: sha256(archive) })}\n`;
}

const digestOf =
  'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$file"; else shasum -a 256 "$file"; fi | cut -d" " -f1';

// Each holds only when the bundle names the archive's digest, as the real tools do.
const fakeTools = {
  gh: [
    "#!/bin/sh",
    'printf \'gh %s\\n\' "$*" >> "$TOOL_LOG"',
    'case "$1 $2 $3" in',
    '  "attestation verify --help") echo "--bundle --repo --cert-identity --cert-oidc-issuer --source-ref --deny-self-hosted-runners"; exit 0 ;;',
    "esac",
    'case "$1 $2" in',
    '  "auth token") [ "${TOOL_SIGNED_OUT:-}" = 1 ] && exit 1; echo token; exit 0 ;;',
    '  "attestation verify")',
    "    file=$3; shift 3",
    '    while [ $# -gt 0 ]; do [ "$1" = --bundle ] && bundle=$2; shift; done',
    `    grep -q "$(${digestOf})" "$bundle" && exit 0`,
    '    echo "verification failed: no attestation names the digest" >&2; exit 1 ;;',
    "esac",
    "exit 1",
    "",
  ].join("\n"),
  cosign: [
    "#!/bin/sh",
    'printf \'cosign %s\\n\' "$*" >> "$TOOL_LOG"',
    'case "$1 $2" in',
    '  "version ") echo "GitVersion:    v3.0.2"; exit 0 ;;',
    '  "verify-blob-attestation --help") echo "--bundle --certificate-github-workflow-trigger --type"; exit 0 ;;',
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

describe("install-host.sh", () => {
  it("installs a stand-in release and runs the command it linked", async () => {
    const { sys, platform } = await here();
    const base = await hold();
    const home = await hold();
    const log = join(base, "stub.log");
    await standIn(base, platform, "first");
    const link = "https://marfa.example.com/connect#code";
    const env = {
      PATH: await tools("gh"),
      TOOL_LOG: join(base, "tools.log"),
      HOME: home,
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${base}`,
      STUB_LOG: log,
      REAL_NODE: process.execPath,
    };
    const ran = await run(join(base, "install-host.sh"), [link], env);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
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
    const checked = (await readFile(join(base, "tools.log"), "utf8"))
      .split("\n")
      .filter((line) => line.startsWith("gh attestation verify /"));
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
  });

  it("passes --no-service on to install", async () => {
    const { platform } = await here();
    const base = await hold();
    const log = join(base, "stub.log");
    await standIn(base, platform, "first");
    const ran = await run(
      join(base, "install-host.sh"),
      ["the-link", "--no-service"],
      {
        PATH: await tools("gh"),
        TOOL_LOG: join(base, "tools.log"),
        HOME: await hold(),
        TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
        MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${base}`,
        STUB_LOG: log,
        REAL_NODE: process.execPath,
      },
    );
    expect(ran.code).toBe(0);
    expect(await readFile(log, "utf8")).toContain(
      "install\nthe-link\n--no-service\n",
    );
  });

  it.each([
    ["libatomic.so.1", "libatomic1"],
    ["libstdc++.so.6", "libstdc++6"],
    ["libother.so.9", undefined],
  ])(
    "names %s when the carried Node cannot start without it, and installs nothing",
    async (library, packaged) => {
      const { sys, platform } = await here();
      const base = await hold();
      const home = await hold();
      const log = join(base, "stub.log");
      await standIn(
        base,
        platform,
        "first",
        `echo "$0: error while loading shared libraries: ${library}: cannot open shared object file" >&2; exit 127`,
      );
      const ran = await run(join(base, "install-host.sh"), ["the-link"], {
        PATH: await tools("gh"),
        TOOL_LOG: join(base, "tools.log"),
        HOME: home,
        TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
        MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${base}`,
        STUB_LOG: log,
        REAL_NODE: process.execPath,
      });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain(`the system library ${library}`);
      if (packaged === undefined) expect(ran.stderr).not.toContain("apt-get");
      else expect(ran.stderr).toContain(`apt-get install ${packaged}`);
      expect(ran.stderr).toContain("The link was not used");
      expect(existsSync(join(rootFor(home, sys), "versions", version))).toBe(
        false,
      );
      expect(existsSync(log)).toBe(false);
    },
  );

  it("replaces the copy of the same version once it holds the update lock, leaving no staging folder", async () => {
    const { sys, platform } = await here();
    const base = await hold();
    const home = await hold();
    const env = {
      PATH: await tools("gh"),
      TOOL_LOG: join(base, "tools.log"),
      HOME: home,
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${base}`,
      STUB_LOG: join(base, "stub.log"),
      REAL_NODE: process.execPath,
    };
    await standIn(base, platform, "first");
    expect((await run(join(base, "install-host.sh"), ["link"], env)).code).toBe(
      0,
    );
    const root = rootFor(home, sys);
    const node = join(root, "versions", version, "lib", "node");
    expect(await readFile(node, "utf8")).toContain("# first");
    await standIn(base, platform, "second");
    const held = takeLock(join(root, updateLockName));
    if (!("lock" in held)) throw new Error("the test could not take the lock");
    const again = run(join(base, "install-host.sh"), ["link"], env);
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
  });

  it("refuses an unknown platform before it downloads", async () => {
    const base = await hold();
    const home = await hold();
    const fake = join(base, "bin");
    await mkdir(fake);
    await writeFile(
      join(fake, "uname"),
      "#!/bin/sh\nif [ \"$1\" = -s ]; then printf '%s\\n' SunOS; else printf '%s\\n' sparc; fi\n",
    );
    await chmod(join(fake, "uname"), 0o755);
    const script = join(base, "install-host.sh");
    await writeFile(
      script,
      await renderInstallHost(version, "withmarfa/plugins"),
    );
    const ran = await run(script, ["https://marfa.example.com/connect#code"], {
      PATH: `${fake}:${process.env["PATH"] ?? ""}`,
      HOME: home,
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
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
    const script = join(base, "install-host.sh");
    await writeFile(
      script,
      await renderInstallHost(version, "withmarfa/plugins"),
    );
    const ran = await run(script, ["https://marfa.example.com/connect#code"], {
      PATH: bin,
      HOME: await hold(),
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toMatch(/curl is not installed/);
  });

  it("refuses a missing link", async () => {
    const base = await hold();
    const script = join(base, "install-host.sh");
    await writeFile(
      script,
      await renderInstallHost(version, "withmarfa/plugins"),
    );
    const ran = await run(script, [], {
      PATH: await tools("gh"),
      TOOL_LOG: join(base, "tools.log"),
      HOME: await hold(),
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toMatch(/Give the one-time link/);
  });

  it("installs nothing from an archive the bundle does not name, and unpacks nothing", async () => {
    const { sys, platform } = await here();
    const base = await hold();
    const home = await hold();
    const log = join(base, "stub.log");
    await standIn(base, platform, "first");
    const name = hostArchiveName(version, platform);
    const archive = await readFile(join(base, name));
    archive[archive.length - 1] = (archive[archive.length - 1] ?? 0) ^ 1;
    await writeFile(join(base, name), archive);
    for (const tool of ["gh", "cosign"] as const) {
      const ran = await run(join(base, "install-host.sh"), ["the-link"], {
        PATH: await tools(tool),
        TOOL_LOG: join(base, "tools.log"),
        HOME: home,
        TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
        MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${base}`,
        STUB_LOG: log,
        REAL_NODE: process.execPath,
      });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain(
        `GitHub's proof that withmarfa/plugins's release workflow built ${name} does not hold, checked with ${tool}:`,
      );
      expect(ran.stderr).toMatch(
        /Nothing was installed\. The link was not used\.$/m,
      );
      expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
      expect(existsSync(log)).toBe(false);
    }
  });

  it("checks with cosign when the GitHub CLI is missing or signed out", async () => {
    const { platform } = await here();
    const base = await hold();
    const log = join(base, "tools.log");
    await standIn(base, platform, "first");
    for (const [path, signedOut] of [
      [await tools("cosign"), ""],
      [await tools("gh", "cosign"), "1"],
    ] as const) {
      await rm(log, { force: true });
      const ran = await run(join(base, "install-host.sh"), ["the-link"], {
        PATH: path,
        TOOL_LOG: log,
        TOOL_SIGNED_OUT: signedOut,
        HOME: await hold(),
        TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
        MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${base}`,
        STUB_LOG: join(base, "stub.log"),
        REAL_NODE: process.execPath,
      });
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(0);
      const calls = (await readFile(log, "utf8")).split("\n");
      expect(
        calls.some((line) => line.startsWith("gh attestation verify /")),
      ).toBe(false);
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
    }
  });

  it("refuses before it downloads when neither tool can check, and says how to get one", async () => {
    const { sys, platform } = await here();
    const base = await hold();
    const home = await hold();
    await standIn(base, platform, "first");
    const ran = await run(join(base, "install-host.sh"), ["the-link"], {
      PATH: await tools(),
      HOME: home,
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      MARFA_CONNECTOR_HOST_RELEASE_BASE: `file://${join(base, "nowhere")}`,
      STUB_LOG: join(base, "stub.log"),
      REAL_NODE: process.execPath,
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("https://cli.github.com");
    expect(ran.stderr).toContain("gh auth login");
    expect(ran.stderr).toContain("cosign");
    expect(ran.stderr).toContain(
      "Nothing was installed. The link was not used.",
    );
    expect(ran.stderr).not.toContain("Could not download");
    expect(existsSync(rootFor(home, sys))).toBe(false);
  });

  it("refuses a release that publishes no bundle", async () => {
    const { sys, platform } = await here();
    const base = await hold();
    const home = await hold();
    await standIn(base, platform, "first");
    await rm(join(base, proofName));
    const server = createServer((request, response) => {
      const name = (request.url ?? "/").slice(1);
      const file = join(base, name);
      if (!/^[\w.-]+$/.test(name) || !existsSync(file)) {
        response.writeHead(404).end();
        return;
      }
      void readFile(file).then((bytes) => response.writeHead(200).end(bytes));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const ran = await run(join(base, "install-host.sh"), ["the-link"], {
        PATH: await tools("gh"),
        TOOL_LOG: join(base, "tools.log"),
        HOME: home,
        TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
        MARFA_CONNECTOR_HOST_RELEASE_BASE: `http://127.0.0.1:${String(port)}`,
        STUB_LOG: join(base, "stub.log"),
        REAL_NODE: process.execPath,
      });
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toBe(
        `marfa-connector-host: Release ${version} has no proof of who built it (${proofName}). Nothing was installed. The link was not used.\n`,
      );
      expect(existsSync(join(rootFor(home, sys), "versions"))).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });
});
