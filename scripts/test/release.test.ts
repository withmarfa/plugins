import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { parse } from "yaml";
import type { Platform } from "../node-pin.js";
import { nodeFor, platforms } from "../node-pin.js";
import { hostArchiveName, writeHostRelease } from "../release/host-archive.js";
import type { Index } from "../release/only-adds.js";
import {
  assertAbsent,
  assertInstallerNames,
  build,
  checksumsFile,
  hostCheck,
  installerFile,
  proofFile,
  publish,
  versionOf,
  versionOfTag,
  type HostCheck,
} from "../release/release.js";
import { emptyTree, remove, writePlugin } from "./plugin-fixtures.js";

const root = resolve(import.meta.dirname, "../..");

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

interface Listed {
  name: string;
  version: string;
  bundle: string;
  sha256: string;
}

let base: string;
let out: string;
const made: string[] = [];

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

const parts = {
  node: standInNode,
  async bundleHost(file: string): Promise<string> {
    await writeFile(file, "console.log('host')\n");
    return "";
  },
  launcher: Buffer.from("#!/bin/sh\nexit 0\n"),
};

function releaseBuild(
  version = "0.0.13",
  folder = out,
  tree = base,
): Promise<string[]> {
  return build(version, folder, tree, parts);
}

async function writeChecksums(folder: string): Promise<void> {
  const lines: string[] = [];
  for (const name of (await readdir(folder)).sort()) {
    if (name === checksumsFile) continue;
    lines.push(`${sha256(await readFile(join(folder, name)))}  ${name}`);
  }
  await writeFile(join(folder, checksumsFile), `${lines.join("\n")}\n`);
}

function releaseFiles(version = "0.0.13"): string[] {
  return [
    "alpha.plugin.json",
    "beta.plugin.json",
    checksumsFile,
    installerFile,
    ...platforms.map((platform) => hostArchiveName(version, platform)),
    "plugins.json",
  ];
}

beforeEach(async () => {
  base = await emptyTree();
  out = join(await emptyTree(), "release");
  made.push(base, out);
  await writePlugin(base, "types/alpha", {
    guidance: { "common.alpha": "Use alpha well.\n" },
  });
  await writePlugin(base, "connectors/beta/plugin");
});

afterEach(async () => {
  for (const folder of made.splice(0)) await remove(folder);
});

describe("the build", () => {
  it("writes a bundle for each plugin, an index and a checksums file, and nothing else", async () => {
    const files = await releaseBuild();
    expect(files).toEqual(releaseFiles());
    expect((await readdir(out)).sort()).toEqual(files);
  });

  it("lists each bundle with the SHA-256 of the file, and stamps the version of the tag in the index and the bundle", async () => {
    await releaseBuild();
    const index = JSON.parse(
      await readFile(join(out, "plugins.json"), "utf8"),
    ) as {
      format: number;
      plugins: Listed[];
    };
    expect(index.format).toBe(1);
    expect(index.plugins.map((entry) => entry.name).sort()).toEqual([
      "alpha",
      "beta",
    ]);
    for (const entry of index.plugins) {
      const bytes = await readFile(join(out, entry.bundle));
      expect(entry.sha256).toBe(sha256(bytes));
      expect(entry.version).toBe("0.0.13");
      const bundle = JSON.parse(bytes.toString("utf8")) as {
        version: string;
        types: { guidance?: string }[];
      };
      expect(bundle.version).toBe("0.0.13");
    }
    const alpha = JSON.parse(
      await readFile(join(out, "alpha.plugin.json"), "utf8"),
    ) as { types: { guidance?: string }[] };
    expect(alpha.types[0]?.guidance).toBe("Use alpha well.");
  });

  it("lists every file but itself in the checksums, each with the SHA-256 of its bytes", async () => {
    await releaseBuild();
    const lines = (await readFile(join(out, checksumsFile), "utf8"))
      .trim()
      .split("\n");
    const names = lines.map((line) => line.split("  ")[1]);
    expect(names).toEqual(
      releaseFiles().filter((name) => name !== checksumsFile),
    );
    for (const line of lines) {
      const [sha, name] = line.split("  ");
      expect(sha).toBe(sha256(await readFile(join(out, name ?? ""))));
    }
  });

  it("carries host/install.sh as the release's installer, byte for byte", async () => {
    await releaseBuild();
    expect(installerFile).toBe("install-host.sh");
    expect(await readFile(join(out, installerFile))).toEqual(
      await readFile(join(root, "host", "install.sh")),
    );
  });

  it("fails a plugin.json that names a version, naming the folder, and builds once it is gone", async () => {
    await writePlugin(base, "types/versioned", {
      manifest: { version: "1.0.0" },
    });
    await expect(releaseBuild()).rejects.toThrow(/types\/versioned[^]*version/);
    expect(await readdir(out).catch(() => [])).toEqual([]);

    await writePlugin(base, "types/versioned");
    expect(await releaseBuild()).toContain("versioned.plugin.json");
  });

  it("fails a folder of types that is no plugin, since it would never be released", async () => {
    await mkdir(join(base, "types", "forgotten"), { recursive: true });
    await expect(releaseBuild()).rejects.toThrow("types/forgotten");
  });

  it("fails into a folder that is not empty, never mixing two releases", async () => {
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "left-behind.plugin.json"), "{}");
    await expect(releaseBuild()).rejects.toThrow("is not empty");
  });

  it("refuses what is not a version or a tag", () => {
    for (const text of ["", "1.2", "v1.2.3", "1.2.3-rc1"]) {
      expect(() => versionOf(text), text).toThrow("is not a version");
    }
    for (const text of ["1.2.3", "v1.2", "v1.2.3-rc1", "refs/tags/v1.2.3"]) {
      expect(() => versionOfTag(text), text).toThrow("is not a tag");
    }
    expect(versionOfTag("v1.2.3")).toBe("1.2.3");
  });

  it("fails a tree with no plugin, so no empty release is made", async () => {
    const empty = await emptyTree();
    made.push(empty);
    await expect(build("0.0.1", out, empty)).rejects.toThrow(
      "there is no plugin to release",
    );
  });
});

describe("publishing", () => {
  let fake: string;
  let log: string;
  let state: string;
  let proof: string;
  let previous: string;

  // Logs beside gh's calls, so the order shows, and refuses when FAKE_CHECK_FAIL names the archive's version.
  const check: HostCheck = (archive, version, bundle, files) => {
    appendFileSync(
      log,
      `check ${archive} ${version} ${bundle} ${files.join(" ")}\n`,
    );
    return process.env["FAKE_CHECK_FAIL"] !== undefined &&
      archive.includes(`-${process.env["FAKE_CHECK_FAIL"]}-`)
      ? Promise.reject(new Error("the host refuses the proof"))
      : Promise.resolve();
  };

  function fakeGh(view: "absent" | "draft" | "published" | "error"): void {
    writeFileSync(state, `${view}\n`);
  }

  beforeEach(async () => {
    const folder = await emptyTree();
    made.push(folder);
    fake = join(folder, "gh");
    log = join(folder, "calls.log");
    state = join(folder, "state");
    proof = join(folder, "attestation.jsonl");
    await writeFile(proof, '{"mediaType":"bundle"}\n');
    const assets = join(folder, "assets");
    await mkdir(assets);
    previous = join(folder, "previous");
    await mkdir(previous);
    await writeFile(
      fake,
      [
        "#!/bin/sh",
        'echo "$@" >> "$FAKE_GH_LOG"',
        'state=$(cat "$FAKE_GH_STATE")',
        'case "$1 $2" in',
        '  "release view")',
        '    case "$*" in *tagName*) printf "%s\\n" "$FAKE_GH_LATEST"; exit 0 ;; esac',
        '    case "$state" in',
        "      draft) echo '{\"isDraft\":true}' ;;",
        "      published) echo '{\"isDraft\":false}' ;;",
        '      error) echo "error connecting to api.github.com" >&2; exit 1 ;;',
        '      *) echo "release not found" >&2; exit 1 ;;',
        "    esac ;;",
        '  "release create") echo draft > "$FAKE_GH_STATE" ;;',
        '  "release delete") echo absent > "$FAKE_GH_STATE" ;;',
        '  "release upload") shift 3; cp "$@" "$FAKE_GH_ASSETS/" ;;',
        '  "release download")',
        "    shift 2; tag=$1; shift",
        '    from=$FAKE_GH_ASSETS; [ "$tag" = v0.0.12 ] && from=$FAKE_GH_PREVIOUS',
        "    while [ $# -gt 0 ]; do",
        '      case "$1" in',
        "        --dir) dir=$2; shift 2 ;;",
        '        --pattern) for file in "$from"/$2; do [ -e "$file" ] && cp "$file" "$dir/"; done; shift 2 ;;',
        "        *) shift ;;",
        "      esac",
        "    done ;;",
        '  "attestation verify")',
        '    case "${FAKE_GH_FAIL:-}" in',
        '      verify) echo "verification failed" >&2; exit 1 ;;',
        '      verify-previous) case "$3" in *-0.0.12-*) echo "verification failed" >&2; exit 1 ;; esac ;;',
        "    esac ;;",
        '  "release edit")',
        '    case "${FAKE_GH_FAIL:-}" in',
        '      edit) echo "edit failed" >&2; exit 1 ;;',
        '      edit-after-publishing) echo published > "$FAKE_GH_STATE"; echo "edit failed" >&2; exit 1 ;;',
        "    esac",
        '    echo published > "$FAKE_GH_STATE" ;;',
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    );
    await chmod(fake, 0o755);
    vi.stubEnv("FAKE_GH_STATE", state);
    vi.stubEnv("FAKE_GH_LOG", log);
    vi.stubEnv("FAKE_GH_ASSETS", assets);
    vi.stubEnv("FAKE_GH_PREVIOUS", previous);
    vi.stubEnv(
      "FAKE_GH_LATEST",
      JSON.stringify({ tagName: "v0.0.9", assets: [{ name: "plugins.json" }] }),
    );
    fakeGh("absent");
    await releaseBuild();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const none = (): Promise<undefined> => Promise.resolve(undefined);
  const listing = (version: string) => (): Promise<Index> =>
    Promise.resolve({
      format: 1,
      plugins: [
        {
          name: "alpha",
          version,
          has_connector: false,
          bundle: "alpha.plugin.json",
          sha256: "0".repeat(64),
        },
      ],
    });

  it("refuses a tag no later than the latest release, creating nothing, and publishes a later one", async () => {
    for (const version of ["0.0.13", "0.0.20"]) {
      await expect(
        publish("v0.0.13", out, {
          gh: fake,
          check,
          proof,
          published: listing(version),
        }),
      ).rejects.toThrow(`alpha at ${version}`);
    }
    expect(
      (await calls()).filter((call) => call.startsWith("release create")),
    ).toEqual([]);
    await publish("v0.0.13", out, {
      gh: fake,
      check,
      proof,
      published: listing("0.0.9"),
    });
    expect(
      (await calls()).some((call) => call.startsWith("release create")),
    ).toBe(true);
  });

  const calls = async (): Promise<string[]> =>
    (await readFile(log, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean);

  it("creates the release of the tag with every asset, marked latest, never overwriting", async () => {
    const files = await publish("v0.0.13", out, {
      gh: fake,
      check,
      proof,
      published: none,
    });
    expect(files).toEqual([...releaseFiles(), proofFile]);
    const all = await calls();
    expect(all[0]).toBe("release view v0.0.13 --json isDraft");
    const create = all[1] ?? "";
    expect(create).toMatch(/^release create v0\.0\.13 /);
    expect(create).toContain("--draft");
    expect(create).toContain("--verify-tag");
    expect(create).not.toContain("--latest");
    expect(create).not.toContain("--clobber");
    for (const file of files) expect(create).not.toContain(join(out, file));
    const upload = all[2] ?? "";
    expect(upload).toMatch(/^release upload v0\.0\.13 /);
    for (const file of releaseFiles())
      expect(upload).toContain(join(out, file));
    expect(upload).toMatch(new RegExp(`/${proofFile} |/${proofFile}$`));
    expect(all.at(-1)).toBe("release edit v0.0.13 --draft=false --latest");
  });

  it("publishes the attestation's bundle outside the checksums, and checks the checksums, the installer and each host archive the draft holds against the copy it holds first", async () => {
    await publish("v0.0.13", out, { gh: fake, check, proof, published: none });
    const all = await calls();
    const download = all.findIndex((call) =>
      call.startsWith("release download"),
    );
    expect(all[download]).toContain(`--pattern ${proofFile}`);
    expect(all[download]).toContain(`--pattern ${checksumsFile}`);
    expect(all[download]).toContain(`--pattern ${installerFile}`);
    expect(all[download]).toContain("--pattern marfa-connector-host-*.tar.gz");
    const verified = all.filter((call) =>
      call.startsWith("attestation verify"),
    );
    const attested = [
      checksumsFile,
      installerFile,
      ...platforms.map((platform) => hostArchiveName("0.0.13", platform)),
    ];
    expect(verified).toHaveLength(attested.length);
    for (const [index, name] of attested.entries()) {
      const call = verified[index] ?? "";
      expect(call).toContain(`/${name} `);
      expect(call).toMatch(new RegExp(`--bundle \\S+/${proofFile} `));
      expect(call).toContain("--repo withmarfa/plugins");
      expect(call).toContain(
        "--cert-identity https://github.com/withmarfa/plugins/.github/workflows/release.yml@refs/tags/v0.0.13",
      );
      expect(call).toContain(
        "--cert-oidc-issuer https://token.actions.githubusercontent.com",
      );
      expect(call).toContain("--source-ref refs/tags/v0.0.13");
      expect(call).toContain("--deny-self-hosted-runners");
    }
    expect(download).toBeGreaterThan(
      all.findIndex((call) => call.startsWith("release upload")),
    );
    expect(
      all.findIndex((call) => call.startsWith("release edit")),
    ).toBeGreaterThan(
      all.findLastIndex((call) => call.startsWith("attestation verify")),
    );
    expect(await readFile(join(out, checksumsFile), "utf8")).not.toContain(
      proofFile,
    );
  });

  it("deletes the draft when a host archive does not hold up against the bundle, publishing nothing", async () => {
    vi.stubEnv("FAKE_GH_FAIL", "verify");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow(/does not hold up against .*attestation\.sigstore\.json/);
    const all = await calls();
    expect(all.some((call) => call.startsWith("release edit"))).toBe(false);
    expect(all.slice(-2)).toEqual([
      "release view v0.0.13 --json isDraft",
      "release delete v0.0.13 --yes",
    ]);
  });

  const here = platforms.find(
    (platform) => platform === `${process.platform}-${process.arch}`,
  );
  const checks = async (): Promise<string[]> =>
    (await calls()).filter((call) => call.startsWith("check "));

  it("runs this release's own host on the bundle and every host archive the draft holds, before it publishes", async () => {
    await publish("v0.0.13", out, { gh: fake, check, proof, published: none });
    const all = await calls();
    const [ran, ...more] = await checks();
    expect(more).toEqual([]);
    const [, archive, version, bundle, ...files] = (ran ?? "").split(" ");
    expect(archive).toMatch(
      new RegExp(`/${hostArchiveName("0.0.13", here ?? "linux-x64")}$`),
    );
    expect(version).toBe("0.0.13");
    expect(bundle).toMatch(new RegExp(`/${proofFile}$`));
    expect(files.map((file) => file.split("/").at(-1))).toEqual(
      platforms.map((platform) => hostArchiveName("0.0.13", platform)),
    );
    expect(all.indexOf(ran ?? "")).toBeGreaterThan(
      all.findLastIndex((call) => call.startsWith("attestation verify")),
    );
    expect(all.at(-1)).toBe("release edit v0.0.13 --draft=false --latest");
  });

  it("deletes the draft when this release's host refuses the bundle, publishing nothing", async () => {
    vi.stubEnv("FAKE_CHECK_FAIL", "0.0.13");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("the host refuses the proof");
    const all = await calls();
    expect(all.some((call) => call.startsWith("release edit"))).toBe(false);
    expect(all.slice(-2)).toEqual([
      "release view v0.0.13 --json isDraft",
      "release delete v0.0.13 --yes",
    ]);
  });

  async function previousRelease(withProof: boolean): Promise<string> {
    const name = hostArchiveName("0.0.12", here ?? "linux-x64");
    await writeFile(join(previous, name), "the host at 0.0.12\n");
    if (withProof) await writeFile(join(previous, proofFile), "{}\n");
    vi.stubEnv(
      "FAKE_GH_LATEST",
      JSON.stringify({
        tagName: "v0.0.12",
        assets: [
          { name },
          ...(withProof ? [{ name: proofFile }] : []),
          { name: "plugins.json" },
        ],
      }),
    );
    return name;
  }

  it("also runs the previous release's host, once its archive holds up against its own bundle at its own tag", async () => {
    const name = await previousRelease(true);
    await publish("v0.0.13", out, {
      gh: fake,
      check,
      proof,
      published: listing("0.0.12"),
    });
    const all = await calls();
    const download = all.find((call) =>
      call.startsWith("release download v0.0.12 "),
    );
    expect(download).toContain(`--pattern ${proofFile}`);
    expect(download).toContain(`--pattern ${name}`);
    const verified = all.find(
      (call) =>
        call.startsWith(`attestation verify `) && call.includes(`/${name} `),
    );
    expect(verified).toMatch(new RegExp(`--bundle \\S+/${proofFile} `));
    expect(verified).toContain(
      "--cert-identity https://github.com/withmarfa/plugins/.github/workflows/release.yml@refs/tags/v0.0.12",
    );
    expect(verified).toContain("--source-ref refs/tags/v0.0.12");
    const [mine, theirs, ...more] = await checks();
    expect(more).toEqual([]);
    expect(mine).toContain("0.0.13");
    const [, archive, version, bundle, ...files] = (theirs ?? "").split(" ");
    expect(archive).toMatch(new RegExp(`/${name}$`));
    expect(version).toBe("0.0.13");
    expect(bundle).toBe((mine ?? "").split(" ")[3]);
    expect(files).toEqual((mine ?? "").split(" ").slice(4));
    expect(all.indexOf(theirs ?? "")).toBeGreaterThan(
      all.indexOf(verified ?? ""),
    );
    expect(all.at(-1)).toBe("release edit v0.0.13 --draft=false --latest");
  });

  it("runs no previous host when the previous release publishes no bundle, as v0.0.41 and earlier", async () => {
    await previousRelease(false);
    await publish("v0.0.13", out, {
      gh: fake,
      check,
      proof,
      published: listing("0.0.12"),
    });
    const all = await calls();
    expect(all).toContain("release view --json tagName,assets");
    expect(
      all.some((call) => call.startsWith("release download v0.0.12")),
    ).toBe(false);
    expect(await checks()).toHaveLength(1);
    expect(all.at(-1)).toBe("release edit v0.0.13 --draft=false --latest");
  });

  it("deletes the draft when the previous release's host refuses the bundle, or its archive does not hold up", async () => {
    await previousRelease(true);
    for (const fail of ["FAKE_CHECK_FAIL", "FAKE_GH_FAIL"]) {
      vi.stubEnv(
        fail,
        fail === "FAKE_CHECK_FAIL" ? "0.0.12" : "verify-previous",
      );
      await expect(
        publish("v0.0.13", out, {
          gh: fake,
          check,
          proof,
          published: listing("0.0.12"),
        }),
      ).rejects.toThrow(
        fail === "FAKE_CHECK_FAIL"
          ? "the host refuses the proof"
          : /0\.0\.12.*does not hold up against/,
      );
      const all = await calls();
      expect(all.some((call) => call.startsWith("release edit"))).toBe(false);
      expect(all.at(-1)).toBe("release delete v0.0.13 --yes");
      vi.unstubAllEnvs();
      vi.stubEnv("FAKE_GH_STATE", state);
      vi.stubEnv("FAKE_GH_LOG", log);
      vi.stubEnv("FAKE_GH_ASSETS", join(log, "..", "assets"));
      vi.stubEnv("FAKE_GH_PREVIOUS", previous);
      await previousRelease(true);
    }
  });

  it("refuses to publish without the attestation's bundle, creating nothing", async () => {
    await expect(
      publish("v0.0.13", out, {
        gh: fake,
        check,
        proof: join(out, "missing.json"),
        published: none,
      }),
    ).rejects.toThrow("missing.json");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, published: none }),
    ).rejects.toThrow("--proof");
    expect(await calls()).toEqual([]);
  });

  it("deletes the draft when publishing it fails, and leaves nothing published", async () => {
    vi.stubEnv("FAKE_GH_FAIL", "edit");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("gh release edit v0.0.13 exited");
    expect((await calls()).slice(-3)).toEqual([
      "release edit v0.0.13 --draft=false --latest",
      "release view v0.0.13 --json isDraft",
      "release delete v0.0.13 --yes",
    ]);
  });

  it("keeps a release the failed edit published, and says it is published", async () => {
    vi.stubEnv("FAKE_GH_FAIL", "edit-after-publishing");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow(/v0\.0\.13 is published/);
    const all = await calls();
    expect(all.some((call) => call.startsWith("release delete"))).toBe(false);
    expect(all.at(-1)).toBe("release view v0.0.13 --json isDraft");
  });

  it("deletes a draft a stopped run left for the tag, then publishes", async () => {
    fakeGh("draft");
    await publish("v0.0.13", out, { gh: fake, check, proof, published: none });
    const all = await calls();
    expect(all.slice(0, 5)).toEqual([
      "release view v0.0.13 --json isDraft",
      "release delete v0.0.13 --yes",
      "release view v0.0.13 --json isDraft",
      expect.stringMatching(/^release create v0\.0\.13 /),
      expect.stringMatching(/^release upload v0\.0\.13 /),
    ]);
    expect(all.at(-1)).toBe("release edit v0.0.13 --draft=false --latest");
  });

  it("lets a draft through without deleting it when it only asks, or in a dry run", async () => {
    fakeGh("draft");
    await expect(assertAbsent("v0.0.13", fake)).resolves.toBeUndefined();
    await publish("v0.0.13", out, {
      gh: fake,
      check,
      dryRun: true,
      published: none,
    });
    expect(await calls()).toEqual([
      "release view v0.0.13 --json isDraft",
      "release view v0.0.13 --json isDraft",
    ]);
  });

  it("publishes nothing in a dry run, which still checks everything", async () => {
    const files = await publish("v0.0.13", out, {
      gh: fake,
      check,
      dryRun: true,
      published: none,
    });
    expect(files).toContain("plugins.json");
    expect(await calls()).toEqual(["release view v0.0.13 --json isDraft"]);
  });

  it("fails when a release exists for the tag, and creates nothing", async () => {
    fakeGh("published");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("a release for v0.0.13 exists; it is never overwritten");
    expect(await calls()).toEqual(["release view v0.0.13 --json isDraft"]);
  });

  it("fails when it cannot ask whether the release exists, and creates nothing", async () => {
    fakeGh("error");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("could not ask whether a release for v0.0.13 exists");
    expect(await calls()).toEqual(["release view v0.0.13 --json isDraft"]);
  });

  it("asks alone whether a release exists", async () => {
    await expect(assertAbsent("v0.0.13", fake)).resolves.toBeUndefined();
    fakeGh("published");
    await expect(assertAbsent("v0.0.13", fake)).rejects.toThrow("exists");
  });

  it("refuses a folder whose files are not the ones the checksums list, creating nothing", async () => {
    await writeFile(join(out, "alpha.plugin.json"), "{}");
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("are not the ones checksums.txt lists");
    expect(await calls()).toEqual([]);
  });

  it("refuses an installer that names another repository, or none, creating nothing", async () => {
    const installer = join(out, installerFile);
    const text = await readFile(installer, "utf8");
    await writeFile(
      installer,
      text.replace(
        "\nREPOSITORY=withmarfa/plugins\n",
        "\nREPOSITORY=someone/plugins\n",
      ),
    );
    await writeChecksums(out);
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow(
      `${installer} does not name REPOSITORY=withmarfa/plugins`,
    );
    await rm(installer);
    await writeChecksums(out);
    await expect(
      publish("v0.0.13", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow(`holds no ${installerFile}`);
    expect(await calls()).toEqual([]);
  });

  it("refuses a tag other than the version the plugins were built at, creating nothing", async () => {
    await expect(
      publish("v0.0.14", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("is version 0.0.13, and the tag is v0.0.14");
    expect(await calls()).toEqual([]);
  });

  it("refuses a folder that holds no index, and a name that is no tag", async () => {
    const bare = await emptyTree();
    made.push(bare);
    await expect(
      publish("v0.0.13", bare, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("holds no plugins.json");
    await expect(
      publish("main", out, { gh: fake, check, proof, published: none }),
    ).rejects.toThrow("is not a tag");
    expect(await calls()).toEqual([]);
  });
});

describe("the host check the release runs", () => {
  const fixtures = join(root, "host", "test", "fixtures", "release-proof");
  let folder: string;
  let archive: string;

  // v0.0.41's host as the release builds it, with GitHub's numbers for this repository and its owner.
  beforeAll(async () => {
    const platform = platforms.find(
      (one) => one === `${process.platform}-${process.arch}`,
    );
    if (platform === undefined)
      throw new Error("no host build for this system");
    folder = await emptyTree();
    await writeHostRelease(
      "0.0.41",
      folder,
      {
        repository: "withmarfa/plugins",
        repositoryId: "1386397592",
        ownerId: "271266828",
      },
      { node: nodeFor, launcher: Buffer.from("#!/bin/sh\n") },
      [platform],
    );
    archive = join(folder, hostArchiveName("0.0.41", platform));
  }, 180_000);

  afterAll(async () => {
    await remove(folder);
  });

  it("holds for v0.0.41's real proof and a file it names, with the network closed to the host", async () => {
    await expect(
      hostCheck(archive, "0.0.41", join(fixtures, "v0.0.41.sigstore.json"), [
        join(fixtures, "v0.0.41", "checksums.txt"),
      ]),
    ).resolves.toBeUndefined();
    // The witness: the Node the host carries, under the same permission flag, reaches no network.
    const unpacked = await emptyTree();
    made.push(unpacked);
    execFileSync("tar", [
      "-xzf",
      archive,
      "-C",
      unpacked,
      "--strip-components=1",
    ]);
    const tried = execFileSync(
      join(unpacked, "lib", "node"),
      [
        "--permission",
        "--eval",
        "require('node:net').connect(9, '127.0.0.1').on('error', (error) => console.log(error.code))",
      ],
      { encoding: "utf8", env: {} },
    );
    expect(tried.trim()).toBe("ERR_ACCESS_DENIED");
  });

  it("refuses what the host refuses: another tag's proof, and a file the proof does not name", async () => {
    await expect(
      hostCheck(archive, "0.0.41", join(fixtures, "v0.0.40.sigstore.json"), [
        join(fixtures, "v0.0.41", "checksums.txt"),
      ]),
    ).rejects.toThrow(
      /refuses .*does not hold: its (signing workflow|tag) is not/,
    );
    const changed = join(await emptyTree(), "checksums.txt");
    made.push(join(changed, ".."));
    await writeFile(
      changed,
      `${await readFile(join(fixtures, "v0.0.41", "checksums.txt"), "utf8")} `,
    );
    await expect(
      hostCheck(archive, "0.0.41", join(fixtures, "v0.0.41.sigstore.json"), [
        changed,
      ]),
    ).rejects.toThrow(
      "does not hold: it does not name checksums.txt at its SHA-256",
    );
  });
});

describe("what release.ts loads before anything is installed", () => {
  // `absent` and `publish` run before `pnpm install`, so every module they
  // load at start comes with Node; the build loads the rest itself.
  it("reaches no package but Node's own through its static imports", () => {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const found of source.matchAll(
        /^import\s+(?!type\b)[^;]*?\sfrom\s+"([^"]+)";/gms,
      )) {
        const specifier = found[1] ?? "";
        if (specifier.startsWith(".")) visit(resolve(file, "..", specifier));
        else if (!specifier.startsWith("node:")) packages.add(specifier);
      }
    };
    visit(join(root, "scripts", "release", "release.ts"));
    expect(seen.size).toBeGreaterThan(3);
    expect([...packages]).toEqual([]);
  });
});

describe("the release workflow", () => {
  interface Job {
    needs?: string | string[];
    if?: string;
    uses?: string;
    "runs-on": string;
    permissions?: Record<string, string>;
    steps: {
      id?: string;
      name?: string;
      uses?: string;
      run?: string;
      env?: Record<string, string>;
      with?: Record<string, string>;
    }[];
  }
  interface Workflow {
    on: {
      push?: { tags?: string[]; branches?: string[] };
      workflow_dispatch?: unknown;
    };
    permissions?: Record<string, string>;
    jobs: Record<string, Job>;
  }
  const workflow = parse(
    readFileSync(join(root, ".github/workflows/release.yml"), "utf8"),
  ) as Workflow;

  // What a release's proof is checked against, in `host/src/proof.ts` and in
  // `PLUGINS_RELEASES` of withmarfa/marfa's `marfa-proof` crate: this file at
  // the tag as signer, a `push` event and a GitHub-hosted runner. Shipped
  // verifiers cannot be changed, so the workflow is what has to hold.
  function breaksProof(held: Workflow): string[] {
    const broken: string[] = [];
    if (JSON.stringify(held.on.push) !== '{"tags":["v*"]}')
      broken.push("a push other than of a v* tag");
    if (Object.keys(held.on).sort().join() !== "push,workflow_dispatch")
      broken.push("triggers other than a push and a manual run");
    let attesting = 0;
    for (const [name, job] of Object.entries(held.jobs)) {
      // A called workflow would be the signer in this one's place.
      if (job.uses !== undefined) broken.push(`${name} calls a workflow`);
      const attests = job.steps.some((step) =>
        /^actions\/attest(-build-provenance)?@/.test(step.uses ?? ""),
      );
      if (!attests) continue;
      attesting += 1;
      if (job.if !== "${{ github.event_name == 'push' }}")
        broken.push(`${name} attests for more than a push`);
      const hosted = /^(ubuntu|macos|windows)-(latest|[\d.]+)(-arm)?$/;
      if (typeof job["runs-on"] !== "string" || !hosted.test(job["runs-on"]))
        broken.push(`${name} attests off a GitHub-hosted runner`);
    }
    if (attesting === 0) broken.push("no job attests");
    return broken;
  }

  it("holds to what every verifier checks of a release's proof", () => {
    expect(breaksProof(workflow)).toEqual([]);
  });

  it.each<[string, (copy: Workflow, publish: Job) => void]>([
    ["a branch push", (copy) => (copy.on.push = { branches: ["main"] })],
    ["a manual run that attests", (_, publish) => delete publish.if],
    ["a self-hosted runner", (_, job) => (job["runs-on"] = "self-hosted")],
    [
      "an attestation moved to a called workflow",
      (copy) =>
        (copy.jobs["publish"] = {
          uses: "./.github/workflows/attest.yml",
          "runs-on": "",
          steps: [],
        } as Job),
    ],
  ])("would not hold with %s", (_, change) => {
    const copy = structuredClone(workflow);
    change(copy, copy.jobs["publish"] ?? expect.fail("no publish job"));
    expect(breaksProof(copy)).not.toEqual([]);
  });

  it("holds no permission by default, and each job only the ones it uses", () => {
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs["build"]?.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs["sign"]?.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs["publish"]?.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });
  });

  it("publishes only for a pushed tag, after the build, so a manual run publishes nothing", () => {
    const job = workflow.jobs["publish"];
    expect(job?.needs).toEqual(["build", "sign"]);
    expect(job?.if).toBe("${{ github.event_name == 'push' }}");
    expect(workflow.jobs["build"]?.if).toBeUndefined();
    expect(workflow.jobs["sign"]?.needs).toBe("build");
    expect(workflow.jobs["sign"]?.if).toBeUndefined();
  });

  it("attests the assets before it publishes them, with the attestation's bundle beside them", () => {
    const steps = workflow.jobs["publish"]?.steps ?? [];
    const attest = steps.findIndex((step) =>
      step.uses?.startsWith("actions/attest-build-provenance@"),
    );
    const create = steps.findIndex((step) =>
      step.run?.includes("release.ts publish"),
    );
    expect(attest).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(attest);
    expect(steps[attest]?.with?.["subject-path"]).toBe("release-assets/*");
    const id = steps[attest]?.id ?? "";
    expect(id).not.toBe("");
    expect(steps[create]?.env?.["BUNDLE"]).toBe(
      `\${{ steps.${id}.outputs.bundle-path }}`,
    );
    expect(steps[create]?.run).toContain('--proof "${BUNDLE}"');
  });

  it("builds the host for the repository the run releases, whose numbers the run gives it", () => {
    const step = workflow.jobs["build"]?.steps.find((one) =>
      one.run?.includes("release.ts build"),
    );
    expect(step?.env?.["GH_REPO"]).toBe("${{ github.repository }}");
  });

  it("builds on the Node the connector host carries, read from the pin and not written here", () => {
    const steps = workflow.jobs["build"]?.steps ?? [];
    const read = steps.findIndex((step) => step.id === "node");
    const setup = steps.findIndex((step) =>
      step.uses?.startsWith("actions/setup-node@"),
    );
    expect(steps[read]?.run).toContain("host/node.json");
    expect(read).toBeGreaterThan(-1);
    expect(setup).toBeGreaterThan(read);
    expect(steps[setup]?.with?.["node-version"]).toBe(
      "${{ steps.node.outputs.version }}",
    );
  });

  it("checks each darwin node signature before it publishes, and still proves the plugins", () => {
    const prove = workflow.jobs["build"]?.steps.find((step) =>
      step.run?.includes("pnpm proof --group plugins"),
    );
    expect(prove).toBeDefined();
    const check = workflow.jobs["sign"]?.steps.find((step) =>
      step.run?.includes("codesign --verify --strict"),
    );
    expect(check?.run).toContain("HX7739G8FX");
    expect(check?.run).toContain("runtime");
    expect(check?.run).toContain(
      'spctl --assess --type open --context context:primary-signature -v "$node"',
    );
    expect(check?.run).not.toContain("--type execute");
    expect(check?.run).not.toContain("--type install");
    expect(workflow.jobs["sign"]?.["runs-on"]).toBe("macos-latest");
  });

  it("starts the host of the macOS runner's own platform before it publishes", () => {
    const start = workflow.jobs["sign"]?.steps.find((step) =>
      step.run?.includes("--check-start"),
    );
    expect(start?.run).toContain(
      'release-assets/marfa-connector-host-*-darwin-"$arch".tar.gz',
    );
    expect(start?.run?.trimEnd().split("\n").at(-1)).toBe(
      'sh "$dir/install.sh" --check-start "$dir"',
    );
  });

  it("runs on standard GitHub-hosted runners", () => {
    for (const job of Object.values(workflow.jobs)) {
      expect(["ubuntu-latest", "macos-latest"]).toContain(job["runs-on"]);
    }
  });
});

describe("the installer's repository", () => {
  it("is the one the release is for", async () => {
    await expect(
      assertInstallerNames("withmarfa/plugins"),
    ).resolves.toBeUndefined();
  });

  it("refuses a release for another repository until install.sh names it", async () => {
    await expect(assertInstallerNames("someone/plugins")).rejects.toThrow(
      "host/install.sh does not name REPOSITORY=someone/plugins",
    );
  });
});
