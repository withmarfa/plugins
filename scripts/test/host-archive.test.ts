import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hostPlatforms,
  hostArchiveName as hostNamesIt,
} from "../../host/src/update.js";
import { bundleName } from "../bundle-files.js";
import {
  bundleHost,
  hostArchiveName,
  writeHostRelease,
} from "../release/host-archive.js";
import { nodeFor, platforms, type Platform } from "../node-pin.js";
import {
  downloadUrl,
  defaultRepository,
  releaseIdentity,
} from "../release/repository.js";
import { build, checksumsFile } from "../release/release.js";
import { emptyTree, remove, writePlugin } from "./plugin-fixtures.js";

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const made: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const folder of made.splice(0)) await remove(folder);
});

async function standInNode(
  platform: Platform,
): Promise<{ node: string; license: string }> {
  const dir = await emptyTree();
  made.push(dir);
  await mkdir(join(dir, "bin"), { recursive: true });
  const node = join(dir, "bin", "node");
  await writeFile(node, `node ${platform}\n`);
  const license = join(dir, "LICENSE");
  await writeFile(license, `license ${platform}\n`);
  return { node, license };
}

const standInLauncher = Buffer.from("#!/bin/sh\nexit 0\n");

const parts = {
  node: standInNode,
  async bundleHost(file: string): Promise<string> {
    await writeFile(file, "console.log('host')\n");
    return "stand-in licenses\n";
  },
  launcher: standInLauncher,
};

function thisPlatform(): Platform {
  const name = `${process.platform}-${process.arch}`;
  const found = platforms.find((platform) => platform === name);
  if (found === undefined) {
    throw new Error(`${name} is not a platform the host carries`);
  }
  return found;
}

describe("a connector's code in the release", () => {
  it("names the code file's SHA-256, size and tag, and leaves the source untouched", async () => {
    const base = await emptyTree();
    const out = join(await emptyTree(), "release");
    made.push(base, out);
    const plugin = await writePlugin(base, "connectors/beta/plugin", {
      manifest: {
        connector: {
          source: "beta",
          source_name: "Beta",
          kinds: [{ name: "item", type: "common.beta", direction: "in" }],
          runs: { on: "host" },
        },
      },
    });
    await mkdir(join(base, "connectors", "beta", "dist"), { recursive: true });
    await writeFile(
      join(base, "connectors", "beta", "dist", "main.js"),
      "console.log('beta')\n",
    );
    const manifest = join(plugin, "plugin.json");
    const before = await readFile(manifest);
    const version = "0.0.13";
    const files = await build(version, out, base, parts);
    const code = bundleName("beta", version);
    expect(files).toContain(code);
    expect(await readFile(manifest)).toEqual(before);
    const bytes = await readFile(join(out, code));
    const bundled = JSON.parse(
      await readFile(join(out, "beta.plugin.json"), "utf8"),
    ) as { connector: { code: { url: string; sha256: string; size: number } } };
    expect(bundled.connector.code).toEqual({
      url: downloadUrl(defaultRepository, version, code),
      sha256: sha256(bytes),
      size: bytes.byteLength,
    });
    const index = JSON.parse(
      await readFile(join(out, "plugins.json"), "utf8"),
    ) as { plugins: { bundle: string; sha256: string }[] };
    for (const entry of index.plugins) {
      expect(entry.sha256).toBe(
        sha256(await readFile(join(out, entry.bundle))),
      );
    }
    const listed = (await readFile(join(out, checksumsFile), "utf8"))
      .trim()
      .split("\n")
      .map((line) => line.split("  ")[1]);
    expect(listed).toContain(code);
    expect(listed).not.toContain(checksumsFile);
  });

  it("names the repository GH_REPO sets", async () => {
    vi.stubEnv("GH_REPO", "example/plugins");
    const base = await emptyTree();
    const out = join(await emptyTree(), "release");
    made.push(base, out);
    await writePlugin(base, "connectors/beta/plugin", {
      manifest: {
        connector: {
          source: "beta",
          source_name: "Beta",
          kinds: [{ name: "item", type: "common.beta", direction: "in" }],
          runs: { on: "host" },
        },
      },
    });
    await mkdir(join(base, "connectors", "beta", "dist"), { recursive: true });
    await writeFile(
      join(base, "connectors", "beta", "dist", "main.js"),
      "console.log('beta')\n",
    );
    const version = "0.0.13";
    await build(version, out, base, parts);
    const code = bundleName("beta", version);
    const bundled = JSON.parse(
      await readFile(join(out, "beta.plugin.json"), "utf8"),
    ) as { connector: { code: { url: string } } };
    expect(bundled.connector.code.url).toBe(
      downloadUrl("example/plugins", version, code),
    );
  });
});

describe("the host archives", () => {
  it("uses the same archive names the host updates from", () => {
    expect([...hostPlatforms]).toEqual([...platforms]);
    expect(hostNamesIt("1.2.3", "linux-x64")).toBe(
      hostArchiveName("1.2.3", "linux-x64"),
    );
  });

  it("writes the same bytes for the same files", async () => {
    const version = "0.0.13";
    const first = join(await emptyTree(), "a");
    const second = join(await emptyTree(), "b");
    made.push(first, second);
    await mkdir(first);
    await mkdir(second);
    await writeHostRelease(
      version,
      first,
      { repository: defaultRepository },
      parts,
    );
    await writeHostRelease(
      version,
      second,
      { repository: defaultRepository },
      parts,
    );
    const names = (await readdir(first)).sort();
    expect(names).toEqual((await readdir(second)).sort());
    for (const platform of platforms) {
      const file = join(first, hostArchiveName(version, platform));
      const members = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
        .trim()
        .split("\n");
      expect(members.includes("marfa-connector-host/lib/sandbox")).toBe(
        platform.startsWith("linux-"),
      );
      expect(members).toContain("marfa-connector-host/LICENSE.third-party");
    }
    for (const name of names) {
      expect(await readFile(join(first, name))).toEqual(
        await readFile(join(second, name)),
      );
    }
  });

  it("packs this platform's pinned node, and the host prints its usage", async () => {
    const platform = thisPlatform();
    const real = await nodeFor(platform);
    const out = join(await emptyTree(), "release");
    made.push(out);
    await mkdir(out);
    await writeHostRelease(
      "0.0.0",
      out,
      { repository: defaultRepository },
      {
        node: (asked) =>
          asked === platform ? Promise.resolve(real) : standInNode(asked),
        launcher: standInLauncher,
      },
    );
    const archive = hostArchiveName("0.0.0", platform);
    const unpacked = join(out, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", [
      "-xzf",
      join(out, archive),
      "-C",
      unpacked,
      "--strip-components=1",
    ]);
    const packed = await readFile(join(unpacked, "lib", "node"));
    const original = await readFile(real.node);
    expect(packed.length).toBe(original.length);
    expect(packed.equals(original)).toBe(true);
    const host = await readFile(join(unpacked, "lib", "host.mjs"), "utf8");
    expect(host).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
    expect(host).not.toMatch(/\/home\/[A-Za-z0-9._-]+/);
    const home = join(out, "home");
    const help = execFileSync(
      join(unpacked, "lib", "node"),
      [join(unpacked, "lib", "host.mjs"), "--help"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: home,
          MARFA_CONNECTOR_HOST_HOME: home,
          MARFA_NO_KEYCHAIN: "1",
        },
      },
    );
    expect(help).toContain("Usage:");
    expect(help).toContain("marfa-connector-host update");
    const checkStart = (): { status: number | null; stderr: string } =>
      spawnSync(
        "sh",
        [join(unpacked, "install.sh"), "--check-start", unpacked],
        { encoding: "utf8" },
      );
    expect(checkStart()).toMatchObject({ status: 0, stderr: "" });
    await writeFile(join(unpacked, "lib", "host.mjs"), "import 'absent';\n");
    const refused = checkStart();
    expect(refused.status).toBe(3);
    expect(refused.stderr).toMatch(
      /^Its program cannot start: .*Error.*absent.*\.\n$/,
    );
    const licenses = await readFile(
      join(unpacked, "LICENSE.third-party"),
      "utf8",
    );
    for (const name of ["@sigstore/verify", "@sigstore/tuf"])
      expect(licenses).toContain(`${name} `);
    // The host checks a proof against the root it carries, so it holds no TUF client.
    expect(licenses).not.toContain("tuf-js ");
  }, 180_000);
});

describe("bundling the host", () => {
  it("writes one module", async () => {
    const file = join(await emptyTree(), "host.mjs");
    made.push(join(file, ".."));
    await bundleHost(file, { repository: defaultRepository });
    const text = await readFile(file, "utf8");
    expect(text.length).toBeGreaterThan(100);
    expect(text).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
  });

  it("writes the same module when started from another folder", async () => {
    const out = await emptyTree();
    made.push(out);
    const here = join(import.meta.dirname, "..", "..");
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        "--input-type=module",
        "--eval",
        `const { bundleHost } = await import(${JSON.stringify(join(here, "scripts", "release", "host-archive.ts"))}); await bundleHost(${JSON.stringify(join(out, "host.mjs"))}, { repository: ${JSON.stringify(defaultRepository)} });`,
      ],
      { cwd: join(here, "host"), stdio: "pipe" },
    );
    const inPlace = join(out, "in-place.mjs");
    await bundleHost(inPlace, { repository: defaultRepository });
    expect(await readFile(join(out, "host.mjs"))).toEqual(
      await readFile(inPlace),
    );
  }, 60_000);

  it("updates from the repository the release names, so a fork's build updates from the fork", async () => {
    const file = join(await emptyTree(), "host.mjs");
    made.push(join(file, ".."));
    await bundleHost(file, { repository: "example/plugins" });
    const text = await readFile(file, "utf8");
    expect(text).toContain('"example/plugins"');
    expect(text).not.toContain(defaultRepository);
  });

  it("carries the numbers of the repository and its owner that the release run gives it", async () => {
    const file = join(await emptyTree(), "host.mjs");
    made.push(join(file, ".."));
    await bundleHost(file, {
      repository: "example/plugins",
      repositoryId: "1234567",
      ownerId: "7654321",
    });
    const text = await readFile(file, "utf8");
    expect(text).toContain('"1234567"');
    expect(text).toContain('"7654321"');
  });

  it("lists the license of every package it carries, with each package's own license text", async () => {
    const file = join(await emptyTree(), "host.mjs");
    made.push(join(file, ".."));
    const licenses = await bundleHost(file, { repository: defaultRepository });
    const entries = new Map(
      licenses.split(`\n\n${"-".repeat(72)}\n\n`).map((entry) => {
        const [title = "", ...text] = entry.split("\n\n");
        return [title.split(" ")[0] ?? "", { title, text: text.join("\n\n") }];
      }),
    );
    for (const [name, words] of [
      ["@sigstore/bundle", "Apache License"],
      ["@sigstore/tuf", "Apache License"],
      ["@sigstore/core", "Apache License"],
      ["@sigstore/verify", "Apache License 2.0 is in LICENSE"],
      ["@sigstore/protobuf-specs", "Apache License"],
      ["@withmarfa/client", "Apache License"],
      ["openapi-fetch", "MIT"],
    ] as const)
      expect(entries.get(name)?.text, name).toContain(words);
    // The witness is `@sigstore/tuf`, listed above for the trusted root it ships.
    for (const name of ["tuf-js", "@tufjs/models", "make-fetch-happen"])
      expect(entries.has(name), name).toBe(false);
    for (const [name, entry] of entries)
      expect(entry.text.length, name).toBeGreaterThan(40);
  });
});

describe("the repository a release is built for", () => {
  const run = {
    GITHUB_REPOSITORY: "example/plugins",
    GITHUB_REPOSITORY_ID: "1234567",
    GITHUB_REPOSITORY_OWNER_ID: "7654321",
  };

  it("takes the numbers from the release run of that repository", () => {
    expect(releaseIdentity({ ...run, GH_REPO: "example/plugins" })).toEqual({
      repository: "example/plugins",
      repositoryId: "1234567",
      ownerId: "7654321",
    });
  });

  it("carries no numbers outside that run, so the copy cannot update", () => {
    expect(releaseIdentity({})).toEqual({ repository: defaultRepository });
    expect(releaseIdentity(run)).toEqual({ repository: defaultRepository });
    expect(
      releaseIdentity({
        ...run,
        GH_REPO: "example/plugins",
        GITHUB_REPOSITORY_ID: "",
      }),
    ).toEqual({ repository: "example/plugins" });
  });

  it("refuses numbers that are not numbers", () => {
    expect(() =>
      releaseIdentity({
        ...run,
        GH_REPO: "example/plugins",
        GITHUB_REPOSITORY_OWNER_ID: "owner",
      }),
    ).toThrow("GITHUB_REPOSITORY_OWNER_ID");
  });
});
