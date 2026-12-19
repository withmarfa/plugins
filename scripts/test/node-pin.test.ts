import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  archiveAddress,
  checkMacSignature,
  checkArchive,
  clearSignedText,
  fetchNode,
  majorOf,
  nodeCache,
  nodeFor,
  nodeTarget,
  parsePin,
  parseShasums,
  platformOf,
  platforms,
  readPin,
  verifiedShasums,
  type Pin,
} from "../node-pin.js";

const fixtures = join(import.meta.dirname, "fixtures", "node-pin");
const fixtureKey = "42DB1760FA6B38592F38A2D528A00036256BA311";
const made: string[] = [];

afterAll(async () => {
  for (const folder of made) await rm(folder, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "node-pin-test-"));
  made.push(folder);
  return folder;
}

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

async function archiveOf(platform: string, version: string): Promise<Buffer> {
  const folder = await scratch();
  const top = join(folder, `node-v${version}-${platform}`);
  await mkdir(join(top, "bin"), { recursive: true });
  await mkdir(join(top, "include"), { recursive: true });
  await writeFile(join(top, "bin", "node"), "#!/bin/sh\necho node\n");
  await writeFile(join(top, "bin", "npm"), "npm");
  await writeFile(join(top, "LICENSE"), "licence");
  await writeFile(join(top, "README.md"), "readme");
  await writeFile(join(top, "include", "node.h"), "header");
  const file = join(folder, "archive.tar.gz");
  execFileSync("tar", [
    "-czf",
    file,
    "-C",
    folder,
    `node-v${version}-${platform}`,
  ]);
  return readFileSync(file);
}

function pinFor(version: string, archive: Buffer, platform: string): Pin {
  const held = Object.fromEntries(
    platforms.map((name) => [
      name,
      {
        file: `node-v${version}-${name}.tar.gz`,
        sha256: name === platform ? sha256(archive) : "f".repeat(64),
      },
    ]),
  ) as Pin["platforms"];
  return { version, platforms: held };
}

const serving =
  (body: Uint8Array, status = 200): typeof fetch =>
  () =>
    Promise.resolve(new Response(body, { status }));

describe("host/node.json", () => {
  it("is a Node 26 release with the file and SHA-256 of every platform", async () => {
    const pin = await readPin();
    expect(majorOf(pin.version)).toBe(26);
    expect(Object.keys(pin.platforms).sort()).toEqual([...platforms]);
    expect(nodeTarget(pin)).toBe(`node${pin.version}`);
  });

  it("is refused when a platform is missing or names another release's file", () => {
    const text = readFileSync(
      resolve(fixtures, "../../../../host/node.json"),
      "utf8",
    );
    const pin = JSON.parse(text) as Pin;
    const rest: Record<string, unknown> = { ...pin.platforms };
    delete rest["linux-x64"];
    expect(() => parsePin(JSON.stringify({ ...pin, platforms: rest }))).toThrow(
      /exactly/,
    );
    const wrongFile = {
      ...pin,
      platforms: {
        ...pin.platforms,
        "linux-x64": {
          file: "node-v26.0.0-linux-x64.tar.gz",
          sha256: "a".repeat(64),
        },
      },
    };
    expect(() => parsePin(JSON.stringify(wrongFile))).toThrow(/linux-x64/);
    const shortHash = {
      ...pin,
      platforms: {
        ...pin.platforms,
        "linux-x64": { file: pin.platforms["linux-x64"].file, sha256: "abc" },
      },
    };
    expect(() => parsePin(JSON.stringify(shortHash))).toThrow(/SHA-256/);
  });
});

describe("fetching an archive", () => {
  it("keeps bin/node and the license of an archive that matches the pin, and nothing else", async () => {
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    const out = join(await scratch(), "node");
    const made = await fetchNode("linux-x64", out, pin, {
      fetch: serving(archive),
    });
    expect(made.signed).toBe(false);
    expect(made.node).toBe(join(out, "bin", "node"));
    expect(readFileSync(made.license, "utf8")).toBe("licence");
    expect((await readdir(out)).sort()).toEqual(["LICENSE", "bin"]);
    expect(await readdir(join(out, "bin"))).toEqual(["node"]);
  });

  it("refuses an archive whose SHA-256 is not the pin's, and unpacks nothing", async () => {
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    const tampered = Buffer.concat([archive, Buffer.from("x")]);
    const out = join(await scratch(), "node");
    await expect(
      fetchNode("linux-x64", out, pin, { fetch: serving(tampered) }),
    ).rejects.toThrow(/pins/);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a platform the host carries no Node for", async () => {
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    await expect(
      fetchNode("win-x64", join(await scratch(), "node"), pin, {
        fetch: serving(archive),
      }),
    ).rejects.toThrow(/not a platform/);
    expect(() => platformOf("linux-riscv64")).toThrow(/not a platform/);
  });

  it("fails on an answer that is not a success", async () => {
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    await expect(
      fetchNode("linux-x64", join(await scratch(), "node"), pin, {
        fetch: serving(new Uint8Array(), 404),
      }),
    ).rejects.toThrow(/404/);
  });

  it("asks nodejs.org for the file the pin names", () => {
    const pin = pinFor("26.13.1", Buffer.from("a"), "linux-x64");
    expect(archiveAddress(pin, "linux-arm64")).toBe(
      "https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-arm64.tar.gz",
    );
    expect(() => {
      checkArchive(Buffer.from("a"), "linux-x64", pin);
    }).not.toThrow();
  });

  it("checks the signature of a macOS archive's node when the machine can", async () => {
    const archive = await archiveOf("darwin-arm64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "darwin-arm64");
    const calls: string[][] = [];
    const exec = (file: string, args: readonly string[]) => {
      if (file === "codesign") {
        calls.push([...args]);
        return Promise.resolve({
          stdout: "",
          stderr:
            "CodeDirectory v=20500 size=1142576 flags=0x10000(runtime) hashes=35695+7 location=embedded\nTeamIdentifier=HX7739G8FX\n",
        });
      }
      return Promise.resolve({
        stdout: execFileSync(file, [...args]).toString(),
        stderr: "",
      });
    };
    const made = await fetchNode(
      "darwin-arm64",
      join(await scratch(), "node"),
      pin,
      {
        fetch: serving(archive),
        exec,
        mac: true,
      },
    );
    expect(made.signed).toBe(true);
    expect(calls[0]).toEqual(["--verify", "--strict", made.node]);
    expect(calls[1]).toEqual(["-dvv", made.node]);
  });
});

describe("the cache of the pinned Node", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const identity = (file: string): string => {
    const held = statSync(file);
    return `${String(held.ino)} ${String(held.ctimeMs)}`;
  };

  async function cached(): Promise<{
    cache: string;
    archive: Buffer;
    pin: Pin;
    folder: string;
  }> {
    const cache = await scratch();
    vi.stubEnv("MARFA_NODE_CACHE", cache);
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    const folder = join(
      cache,
      `node-v26.13.1-linux-x64-${pin.platforms["linux-x64"].sha256}`,
    );
    return { cache, archive, pin, folder };
  }

  const refusing: typeof fetch = () =>
    Promise.reject(new Error("the cache was not used"));

  it("never rewrites a node it handed out when another fetch of it finishes later", async () => {
    const { cache, archive, pin, folder } = await cached();
    const first = nodeFor("linux-x64", pin, { fetch: serving(archive) });
    let laterFetched = false;
    // The later fetch misses the cache, then answers only once the first has
    // placed its node and handed it out.
    const later = nodeFor("linux-x64", pin, {
      fetch: async () => {
        laterFetched = true;
        await first;
        return new Response(archive);
      },
    });
    const handed = (await first).node;
    const before = identity(handed);
    expect(handed).toBe(join(folder, "bin", "node"));
    expect((await later).node).toBe(handed);
    expect(laterFetched).toBe(true);
    expect(identity(handed)).toBe(before);
    expect(await readdir(cache)).toEqual([basename(folder)]);
  });

  it.each([2, 8])(
    "hands %i calls that fetch at once on an empty cache one whole copy",
    async (calls) => {
      const { cache, archive, pin, folder } = await cached();
      const made = await Promise.all(
        Array.from({ length: calls }, () =>
          nodeFor("linux-x64", pin, { fetch: serving(archive) }),
        ),
      );
      expect(new Set(made.map((one) => one.node))).toEqual(
        new Set([join(folder, "bin", "node")]),
      );
      expect(readFileSync(join(folder, "bin", "node"), "utf8")).toBe(
        "#!/bin/sh\necho node\n",
      );
      expect(await readdir(cache)).toEqual([basename(folder)]);
      const again = await nodeFor("linux-x64", pin, { fetch: refusing });
      expect(again.node).toBe(made[0]?.node);
    },
  );

  it.each([1, 2, 8])(
    "refuses %i calls that meet a folder at the cache's name that is not a whole copy, and leaves it",
    async (calls) => {
      const { cache, pin, folder } = await cached();
      await mkdir(join(folder, "bin"), { recursive: true });
      await writeFile(join(folder, "bin", "node"), "half");
      const outcomes = await Promise.allSettled(
        Array.from({ length: calls }, () =>
          nodeFor("linux-x64", pin, { fetch: refusing }),
        ),
      );
      for (const outcome of outcomes) {
        expect(outcome.status).toBe("rejected");
        expect(String((outcome as PromiseRejectedResult).reason)).toContain(
          `${folder} is not a whole copy of the pinned Node`,
        );
      }
      expect(readFileSync(join(folder, "bin", "node"), "utf8")).toBe("half");
      expect(await readdir(cache)).toEqual([basename(folder)]);
    },
  );

  it("never meets a folder another pin or another archive left", async () => {
    const { cache, archive, pin, folder } = await cached();
    const old = join(cache, "26.13.1", "linux-x64");
    await mkdir(join(old, "bin"), { recursive: true });
    await writeFile(join(old, "bin", "node"), "half");
    const made = await nodeFor("linux-x64", pin, { fetch: serving(archive) });
    expect(made.node).toBe(join(folder, "bin", "node"));
    expect(readFileSync(join(old, "bin", "node"), "utf8")).toBe("half");
  });

  it("deletes the stage a stopped fetch left, and keeps one a running process fills", async () => {
    const { cache, archive, pin } = await cached();
    // A process that has ended stands in for the stopped fetch.
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    const stopped = join(cache, `.stage-${String(ended)}-abcdef`);
    const filling = join(cache, `.stage-${String(process.pid)}-ghijkl`);
    await mkdir(join(stopped, "bin"), { recursive: true });
    await mkdir(join(filling, "bin"), { recursive: true });
    await nodeFor("linux-x64", pin, { fetch: serving(archive) });
    expect(existsSync(stopped)).toBe(false);
    expect(existsSync(filling)).toBe(true);
  });

  it("keeps the Node in a folder only its user can open, in the user's cache folder by default", async () => {
    const home = await scratch();
    vi.stubEnv("HOME", home);
    vi.stubEnv("MARFA_NODE_CACHE", "");
    vi.stubEnv("XDG_CACHE_HOME", "relative/cache");
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    const made = await nodeFor("linux-x64", pin, { fetch: serving(archive) });
    const cache = nodeCache();
    expect(cache).toBe(
      process.platform === "darwin"
        ? join(home, "Library", "Caches", "withmarfa", "node")
        : join(home, ".cache", "withmarfa", "node"),
    );
    expect(made.node.startsWith(`${cache}/`)).toBe(true);
    expect(statSync(cache).mode & 0o777).toBe(0o700);
  });

  it("refuses a cache folder others can write to, before it uses any copy there", async () => {
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    const cache = await scratch();
    vi.stubEnv("MARFA_NODE_CACHE", cache);
    await nodeFor("linux-x64", pin, { fetch: serving(archive) });
    await chmod(cache, 0o777);
    await expect(
      nodeFor("linux-x64", pin, { fetch: serving(archive) }),
    ).rejects.toThrow(`${cache} keeps the pinned Node only as a folder`);
    await chmod(cache, 0o755);
    await expect(
      nodeFor("linux-x64", pin, { fetch: serving(archive) }),
    ).resolves.toBeDefined();
  });

  it("fetches even when a stopped fetch left a stage it cannot remove", async () => {
    const archive = await archiveOf("linux-x64", "26.13.1");
    const pin = pinFor("26.13.1", archive, "linux-x64");
    const cache = await scratch();
    vi.stubEnv("MARFA_NODE_CACHE", cache);
    const stuck = join(cache, ".stage-2147483646-stuck", "bin");
    await mkdir(join(stuck, "inner"), { recursive: true });
    await chmod(stuck, 0o000);
    try {
      await expect(
        nodeFor("linux-x64", pin, { fetch: serving(archive) }),
      ).resolves.toBeDefined();
    } finally {
      await chmod(stuck, 0o755);
    }
  });

  it("is MARFA_NODE_CACHE when set, else the platform's cache folder", () => {
    const home = "/u/someone";
    expect(
      nodeCache({ MARFA_NODE_CACHE: "/var/cache/node" }, "linux", home),
    ).toBe("/var/cache/node");
    expect(nodeCache({}, "darwin", home)).toBe(
      "/u/someone/Library/Caches/withmarfa/node",
    );
    expect(nodeCache({}, "linux", home)).toBe(
      "/u/someone/.cache/withmarfa/node",
    );
    expect(nodeCache({ XDG_CACHE_HOME: "/data/cache" }, "linux", home)).toBe(
      "/data/cache/withmarfa/node",
    );
    expect(nodeCache({ XDG_CACHE_HOME: "cache" }, "linux", home)).toBe(
      "/u/someone/.cache/withmarfa/node",
    );
  });
});

describe("the macOS signature", () => {
  const exec =
    (stderr: string, fail = false) =>
    (_file: string, args: readonly string[]) =>
      fail && args[0] === "--verify"
        ? Promise.reject(new Error("invalid signature"))
        : Promise.resolve({ stdout: "", stderr });
  const good =
    "CodeDirectory v=20500 flags=0x10000(runtime) hashes=1+7\nTeamIdentifier=HX7739G8FX\n";

  it("passes a strict signature from the Foundation's team with the hardened runtime", async () => {
    await expect(
      checkMacSignature("node", exec(good)),
    ).resolves.toBeUndefined();
  });

  it("refuses another team, a missing hardened runtime and a signature that does not verify", async () => {
    await expect(
      checkMacSignature("node", exec(good.replace("HX7739G8FX", "ABCDE12345"))),
    ).rejects.toThrow(/HX7739G8FX/);
    await expect(
      checkMacSignature("node", exec(good.replace("(runtime)", "(none)"))),
    ).rejects.toThrow(/hardened runtime/);
    await expect(checkMacSignature("node", exec(good, true))).rejects.toThrow(
      /invalid signature/,
    );
  });
});

describe("the signed SHASUMS256.txt", () => {
  const signed = readFileSync(join(fixtures, "SHASUMS256.txt.asc"), "utf8");
  const key = readFileSync(join(fixtures, "key.asc"), "utf8");

  it("is read once a trusted key has signed it", async () => {
    const text = await verifiedShasums(signed, new Map([[fixtureKey, key]]), [
      fixtureKey,
    ]);
    const sums = parseShasums(text);
    expect(sums.get("node-v26.99.0-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(sums.size).toBe(2);
  });

  it("is refused when its text was changed after signing", async () => {
    const changed = signed.replace("a".repeat(64), "c".repeat(64));
    await expect(
      verifiedShasums(changed, new Map([[fixtureKey, key]]), [fixtureKey]),
    ).rejects.toThrow(/no valid signature/);
  });

  it("is refused when the key that signed it is not a trusted one", async () => {
    await expect(
      verifiedShasums(signed, new Map([[fixtureKey, key]]), [
        "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356",
      ]),
    ).rejects.toThrow(/not a Node.js release key/);
    await expect(
      verifiedShasums(signed, new Map(), [fixtureKey]),
    ).rejects.toThrow(/not signed by a Node.js release key|no valid signature/);
  });

  it("is refused when the key fetched for a fingerprint is another key", async () => {
    await expect(
      verifiedShasums(
        signed,
        new Map([["5BE8A3F6C8A5C01D106C0AD820B1A390B168D356", key]]),
        ["5BE8A3F6C8A5C01D106C0AD820B1A390B168D356"],
      ),
    ).rejects.toThrow(/is not the key with that fingerprint/);
  });

  it("reads the text of a clear-signed message, undoing its dash escaping", () => {
    const message =
      "-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\none\n- -two\n-----BEGIN PGP SIGNATURE-----\n\nx\n-----END PGP SIGNATURE-----\n";
    expect(clearSignedText(message)).toBe("one\n-two");
    expect(() => clearSignedText("plain text")).toThrow(/clear-signed/);
  });
});
