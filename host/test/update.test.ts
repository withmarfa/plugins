import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/commands.js";
import { writeSecret } from "../src/files.js";
import { Home } from "../src/home.js";
import { heldVersion, takeLock } from "../src/lock.js";
import { updateExit } from "../src/service.js";
import {
  activateRelease,
  checkProof,
  dailyUpdate,
  dayMs,
  hostArchiveName,
  installedVersion,
  updateLockName,
  UpdateRefused,
  updateRelease,
  UpdateWaits,
  type UpdateRequest,
} from "../src/update.js";
import {
  maxProofBytes,
  ProofRefused,
  proofName,
  type ReleaseProof,
} from "../src/proof.js";
import { tarGz } from "../../scripts/release/tar.js";
import { marfaAnswer, scratch, until } from "./helpers.js";
import { fixture, released } from "./proof-fixtures.js";

const repo = "withmarfa/plugins";

afterEach(() => {
  vi.unstubAllEnvs();
});

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Stands in for GitHub's proof, which only a release run can make: it names the files it vouches for.
function standInProof(
  version: string,
  subjects: { name: string; sha256: string }[],
): Buffer {
  return Buffer.from(JSON.stringify({ version, subjects }));
}

const standIn: ReleaseProof = {
  vouch(bundle, expected) {
    const read = JSON.parse(bundle.toString()) as {
      version: string;
      subjects: { name: string; sha256: string }[];
    };
    if (read.version !== expected.version)
      throw new ProofRefused("its tag is not the release's");
    return {
      names: (name, sha256) =>
        read.subjects.some(
          (subject) => subject.name === name && subject.sha256 === sha256,
        ),
    };
  },
};

const vouched = { publisher: released.publisher, proof: standIn };

interface Route {
  // 0 never answers.
  status: number;
  body?: Buffer;
  location?: string;
}

function listen(): Promise<{
  origin: string;
  paths: string[];
  routes: Map<string, Route>;
  close: () => Promise<void>;
}> {
  const paths: string[] = [];
  const routes = new Map<string, Route>();
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse) => {
      const path = (request.url ?? "/").split("?")[0] ?? "/";
      paths.push(path);
      const route = routes.get(path);
      if (route === undefined) {
        response.writeHead(404);
        response.end();
        return;
      }
      if (route.status === 0) return;
      if (route.location !== undefined) {
        response.writeHead(route.status, { Location: route.location });
        response.end();
        return;
      }
      response.writeHead(route.status);
      response.end(route.body ?? Buffer.alloc(0));
    },
  );
  return new Promise((done, fail) => {
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        fail(new Error("the update server has no port"));
        return;
      }
      done({
        origin: `http://127.0.0.1:${String(address.port)}`,
        paths,
        routes,
        close: () =>
          new Promise((closed, reject) => {
            server.close((error) => {
              if (error) reject(error);
              else closed();
            });
            server.closeAllConnections();
          }),
      });
    });
  });
}

const starts = "#!/bin/sh\n";

function archiveFor(
  version: string,
  platform: string,
  runs: { node?: string; program?: string } = {},
): {
  name: string;
  bytes: Buffer;
  proof: Buffer;
} {
  const name = hostArchiveName(version, platform);
  const bytes = tarGz([
    {
      path: "marfa-connector-host/bin/marfa-connector-host",
      bytes: Buffer.from(runs.program ?? starts),
      mode: 0o755,
    },
    {
      path: "marfa-connector-host/lib/node",
      bytes: Buffer.from(runs.node ?? starts),
      mode: 0o755,
    },
    {
      path: "marfa-connector-host/install.sh",
      bytes: Buffer.from(starts),
      mode: 0o644,
    },
    {
      path: "marfa-connector-host/lib/host.mjs",
      bytes: Buffer.from("export {}\n"),
      mode: 0o644,
    },
    {
      path: "marfa-connector-host/lib/sandbox",
      bytes: Buffer.from("#!/bin/sh\n"),
      mode: 0o755,
    },
  ]);
  return {
    name,
    bytes,
    proof: standInProof(version, [{ name, sha256: sha256(bytes) }]),
  };
}

function plant(root: string, versions: string[], current: string): void {
  const dir = join(root, "versions");
  mkdirSync(dir, { recursive: true });
  for (const version of versions) {
    mkdirSync(join(dir, version));
    writeFileSync(join(dir, version, "marker"), version);
  }
  symlinkSync(join("versions", current), join(root, "current"));
}

function versionsOf(root: string): string[] {
  return readdirSync(join(root, "versions"))
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort();
}

function linked(): Home {
  const home = new Home(join(scratch(), "Connector Host"));
  writeSecret(home.hostKey, "marfa_k1_host_secret");
  writeFileSync(
    home.hostJson,
    `${JSON.stringify(
      {
        origin: "https://marfa.example.com",
        id: "host-1",
        name: "Studio Mac",
      },
      null,
      2,
    )}\n`,
  );
  return home;
}

function leftovers(root: string): string[] {
  const dir = join(root, "versions");
  return [
    ...(existsSync(dir) ? readdirSync(dir) : []).filter((name) =>
      name.startsWith("."),
    ),
    ...readdirSync(root).filter((name) => name.startsWith(".current-")),
  ];
}

describe("updating the connector host", () => {
  it("switches current only once the proof names the archive, and drops older copies", async () => {
    const platform = "darwin-arm64";
    const newest = "0.0.4";
    const packed = archiveFor(newest, platform);
    const server = await listen();
    try {
      const prefix = `/${repo}`;
      server.routes.set(`${prefix}/releases/latest`, {
        status: 302,
        location: `${prefix}/releases/tag/v${newest}`,
      });
      server.routes.set(`${prefix}/releases/tag/v${newest}`, {
        status: 200,
        body: Buffer.from("release"),
      });
      server.routes.set(
        `${prefix}/releases/download/v${newest}/${packed.name}`,
        {
          status: 200,
          body: packed.bytes,
        },
      );
      server.routes.set(`${prefix}/releases/download/v${newest}/${proofName}`, {
        status: 200,
        body: packed.proof,
      });
      const root = scratch();
      plant(root, ["0.0.0", "0.0.1", "0.0.2"], "0.0.1");
      const outcome = await updateRelease({
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
      });
      expect(outcome).toEqual({ kind: "updated", version: newest });
      expect(readlinkSync(join(root, "current"))).toBe(`versions/${newest}`);
      expect(versionsOf(root)).toEqual(["0.0.1", "0.0.2", "0.0.4"]);
      expect(server.paths.some((path) => path.endsWith("/checksums.txt"))).toBe(
        false,
      );
      expect(leftovers(root)).toEqual([]);
      expect(
        readFileSync(join(root, "versions", newest, "lib", "host.mjs"), "utf8"),
      ).toBe("export {}\n");
    } finally {
      await server.close();
    }
  });

  it("leaves current where it is when the proof does not name the archive", async () => {
    const platform = "linux-x64";
    const newest = "0.0.4";
    const packed = archiveFor(newest, platform);
    const server = await listen();
    try {
      const prefix = `/${repo}`;
      server.routes.set(`${prefix}/releases/latest`, {
        status: 302,
        location: `${prefix}/releases/tag/v${newest}`,
      });
      server.routes.set(`${prefix}/releases/tag/v${newest}`, {
        status: 200,
        body: Buffer.from("release"),
      });
      server.routes.set(
        `${prefix}/releases/download/v${newest}/${packed.name}`,
        {
          status: 200,
          body: packed.bytes,
        },
      );
      server.routes.set(`${prefix}/releases/download/v${newest}/${proofName}`, {
        status: 200,
        body: standInProof(newest, [
          { name: packed.name, sha256: "ab".repeat(32) },
        ]),
      });
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      const request: UpdateRequest = {
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
      };
      await expect(updateRelease(request)).rejects.toThrow(UpdateRefused);
      await expect(updateRelease(request)).rejects.toThrow(
        /does not name marfa-connector-host-0\.0\.4-linux-x64\.tar\.gz/,
      );
      await expect(updateRelease(request)).rejects.toThrow(
        /Nothing was changed\.$/,
      );
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
      expect(existsSync(join(root, "versions", newest))).toBe(false);
      expect(leftovers(root)).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("leaves current where it is when the archive cannot be downloaded", async () => {
    const platform = "linux-arm64";
    const newest = "0.0.4";
    const name = hostArchiveName(newest, platform);
    const server = await listen();
    try {
      const prefix = `/${repo}`;
      server.routes.set(`${prefix}/releases/latest`, {
        status: 302,
        location: `${prefix}/releases/tag/v${newest}`,
      });
      server.routes.set(`${prefix}/releases/tag/v${newest}`, {
        status: 200,
        body: Buffer.from("release"),
      });
      server.routes.set(`${prefix}/releases/download/v${newest}/${name}`, {
        status: 500,
        body: Buffer.from("no"),
      });
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      await expect(
        updateRelease({
          root,
          version: "0.0.1",
          platform,
          repository: repo,
          ...vouched,
          ...vouched,
          origin: server.origin,
        }),
      ).rejects.toThrow(/Nothing was changed\.$/);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
      expect(existsSync(join(root, "versions", newest))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("downloads nothing when this release is the newest", async () => {
    const server = await listen();
    try {
      const prefix = `/${repo}`;
      server.routes.set(`${prefix}/releases/latest`, {
        status: 302,
        location: `${prefix}/releases/tag/v0.0.1`,
      });
      server.routes.set(`${prefix}/releases/tag/v0.0.1`, {
        status: 200,
        body: Buffer.from("release"),
      });
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      const outcome = await updateRelease({
        root,
        version: "0.0.1",
        platform: "darwin-x64",
        repository: repo,
        ...vouched,
        origin: server.origin,
      });
      expect(outcome).toEqual({ kind: "stay" });
      expect(
        server.paths.some((path) => path.includes("/releases/download/")),
      ).toBe(false);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
    } finally {
      await server.close();
    }
  });

  it("skips the daily check when it is turned off, and update still runs", async () => {
    const platform = "darwin-arm64";
    const newest = "0.0.4";
    const packed = archiveFor(newest, platform);
    const server = await listen();
    try {
      const prefix = `/${repo}`;
      server.routes.set(`${prefix}/releases/latest`, {
        status: 302,
        location: `${prefix}/releases/tag/v${newest}`,
      });
      server.routes.set(`${prefix}/releases/tag/v${newest}`, {
        status: 200,
        body: Buffer.from("release"),
      });
      server.routes.set(
        `${prefix}/releases/download/v${newest}/${packed.name}`,
        {
          status: 200,
          body: packed.bytes,
        },
      );
      server.routes.set(`${prefix}/releases/download/v${newest}/${proofName}`, {
        status: 200,
        body: packed.proof,
      });
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      const request = {
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
        env: { MARFA_CONNECTOR_HOST_NO_UPDATE: "1" },
      };
      expect(await dailyUpdate(request)).toEqual({ kind: "stay" });
      expect(server.paths).toEqual([]);
      expect(existsSync(join(root, "update-checked"))).toBe(false);
      writeFileSync(join(root, "host.json"), '{"updates": false}\n');
      expect(await dailyUpdate({ ...request, env: {} })).toEqual({
        kind: "stay",
      });
      expect(server.paths).toEqual([]);
      vi.stubEnv("MARFA_CONNECTOR_HOST_NO_UPDATE", "1");
      const outcome = await updateRelease(request);
      expect(outcome).toEqual({ kind: "updated", version: newest });
      expect(readlinkSync(join(root, "current"))).toBe(`versions/${newest}`);
    } finally {
      await server.close();
    }
  });

  it("asks once a day, and again after a day", async () => {
    const server = await listen();
    try {
      const prefix = `/${repo}`;
      server.routes.set(`${prefix}/releases/latest`, {
        status: 302,
        location: `${prefix}/releases/tag/v0.0.1`,
      });
      server.routes.set(`${prefix}/releases/tag/v0.0.1`, {
        status: 200,
        body: Buffer.from("release"),
      });
      const root = scratch();
      mkdirSync(root, { recursive: true });
      const now = 1_700_000_000_000;
      const request = {
        root,
        version: "0.0.1",
        platform: "darwin-arm64",
        repository: repo,
        ...vouched,
        origin: server.origin,
        env: {},
        now,
      };
      expect(await dailyUpdate(request)).toEqual({ kind: "stay" });
      expect(readFileSync(join(root, "update-checked"), "utf8")).toBe(
        `${String(now)}\n`,
      );
      const asked = server.paths.length;
      expect(asked).toBeGreaterThan(0);
      expect(await dailyUpdate({ ...request, now: now + 1_000 })).toEqual({
        kind: "stay",
      });
      expect(server.paths.length).toBe(asked);
      expect(await dailyUpdate({ ...request, now: now + dayMs })).toEqual({
        kind: "stay",
      });
      expect(server.paths.length).toBeGreaterThan(asked);
    } finally {
      await server.close();
    }
  });
});

// v0.0.41's real proof, served as the newest release beside a stand-in archive.
function releasedProof(
  server: Server,
  options: { proof?: Route; archive?: Buffer; repository?: string } = {},
): { root: string; request: UpdateRequest; archivePath: string } {
  const platform = "darwin-arm64";
  const version = released.version;
  const prefix = `/${options.repository ?? repo}`;
  const archivePath = `${prefix}/releases/download/v${version}/${hostArchiveName(version, platform)}`;
  server.routes.set(`${prefix}/releases/latest`, {
    status: 302,
    location: `${prefix}/releases/tag/v${version}`,
  });
  server.routes.set(`${prefix}/releases/tag/v${version}`, {
    status: 200,
    body: Buffer.from("release"),
  });
  server.routes.set(`${prefix}/releases/download/v${version}/${proofName}`, {
    status: 200,
    body: fixture("v0.0.41.sigstore.json"),
    ...options.proof,
  });
  server.routes.set(archivePath, {
    status: 200,
    body: options.archive ?? archiveFor(version, platform).bytes,
  });
  const root = scratch();
  plant(root, ["0.0.40"], "0.0.40");
  return {
    root,
    archivePath,
    request: {
      root,
      version: "0.0.40",
      platform,
      repository: options.repository ?? repo,
      origin: server.origin,
      publisher: released.publisher,
    },
  };
}

async function refusal(update: Promise<unknown>): Promise<Error> {
  try {
    await update;
  } catch (error) {
    expect(error).toBeInstanceOf(UpdateRefused);
    return error as Error;
  }
  throw new Error("the update went through");
}

function untouched(root: string): void {
  expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.40");
  expect(readdirSync(join(root, "versions"))).toEqual(["0.0.40"]);
}

describe("the proof of who built a release", () => {
  it("refuses the genuine proof beside a swapped archive", async () => {
    const server = await listen();
    try {
      const { root, request, archivePath } = releasedProof(server);
      const refused = await refusal(updateRelease(request));
      expect(refused).not.toBeInstanceOf(UpdateWaits);
      expect(refused.message).toBe(
        "GitHub's proof that withmarfa/plugins's release workflow built release 0.0.41 does not hold: it does not name marfa-connector-host-0.0.41-darwin-arm64.tar.gz at the SHA-256 downloaded. Nothing was changed.",
      );
      expect(server.paths).toContain(archivePath);
      untouched(root);
    } finally {
      await server.close();
    }
  });

  it("refuses a proof from another tag before it downloads the archive", async () => {
    const server = await listen();
    try {
      const { root, request, archivePath } = releasedProof(server, {
        proof: { status: 200, body: fixture("v0.0.40.sigstore.json") },
      });
      expect((await refusal(updateRelease(request))).message).toMatch(
        /^GitHub's proof that withmarfa\/plugins's release workflow built release 0\.0\.41 does not hold: its (signing workflow|tag) is not .*\. Nothing was changed\. If this host is too old to know the keys Sigstore signs with now, update it in place, keeping its link and connectors: curl -fsSL https:\/\/raw\.githubusercontent\.com\/withmarfa\/plugins\/main\/host\/install\.sh \| sh -s -- --update$/,
      );
      expect(server.paths).not.toContain(archivePath);
      untouched(root);
    } finally {
      await server.close();
    }
  });

  it("refuses the proof of another repository's release", async () => {
    const server = await listen();
    try {
      const { root, request, archivePath } = releasedProof(server, {
        repository: "someone/plugins",
      });
      expect((await refusal(updateRelease(request))).message).toMatch(
        /someone\/plugins's release workflow built release 0\.0\.41 does not hold/,
      );
      expect(server.paths).not.toContain(archivePath);
      untouched(root);
    } finally {
      await server.close();
    }
  });

  it("refuses a release with no proof, and never takes the checksums instead", async () => {
    const server = await listen();
    try {
      const { root, request, archivePath } = releasedProof(server, {
        proof: { status: 404 },
      });
      server.routes.set(`/${repo}/releases/download/v0.0.41/checksums.txt`, {
        status: 200,
        body: fixture("v0.0.41.sigstore.json"),
      });
      const refused = await refusal(updateRelease(request));
      expect(refused).not.toBeInstanceOf(UpdateWaits);
      expect(refused.message).toBe(
        `Release 0.0.41 has no proof of who built it (${proofName}), so it was refused. Nothing was changed.`,
      );
      expect(server.paths).not.toContain(archivePath);
      expect(server.paths.some((path) => path.endsWith("/checksums.txt"))).toBe(
        false,
      );
      untouched(root);
    } finally {
      await server.close();
    }
  });

  it("refuses a malformed proof and one larger than a proof is", async () => {
    const server = await listen();
    try {
      for (const body of [
        Buffer.from("{"),
        Buffer.alloc(maxProofBytes + 1, " "),
      ]) {
        const { root, request, archivePath } = releasedProof(server, {
          proof: { status: 200, body },
        });
        const refused = await refusal(updateRelease(request));
        expect(refused).not.toBeInstanceOf(UpdateWaits);
        expect(refused.message).toMatch(
          /does not hold: (it is not a Sigstore bundle|it is larger than 1048576 bytes)/,
        );
        expect(server.paths).not.toContain(archivePath);
        untouched(root);
      }
    } finally {
      await server.close();
    }
  });

  it("waits on a proof that does not arrive within its deadline", async () => {
    const server = await listen();
    try {
      const { root, request } = releasedProof(server, {
        proof: { status: 0 },
      });
      const waited = await refusal(
        updateRelease({ ...request, deadlines: { firstByteMs: 100 } }),
      );
      expect(waited).toBeInstanceOf(UpdateWaits);
      expect(waited.message).toMatch(
        /^Release 0\.0\.41 waits, since the proof of who built it could not be checked: .*did not answer within 0\.1 seconds\. Nothing was changed\.$/,
      );
      untouched(root);
    } finally {
      await server.close();
    }
  });

  it("records why a check did not go through, and clears it once one does", async () => {
    const server = await listen();
    try {
      const { root, request, archivePath } = releasedProof(server, {
        proof: { status: 0 },
      });
      const waited = await refusal(
        updateRelease({ ...request, deadlines: { firstByteMs: 100 } }),
      );
      expect(server.paths).not.toContain(archivePath);
      untouched(root);
      const recorded = new Home(root).updateError;
      expect(readFileSync(recorded, "utf8")).toBe(`${waited.message}\n`);
      server.routes.set(`/${repo}/releases/latest`, {
        status: 302,
        location: `/${repo}/releases/tag/v0.0.40`,
      });
      server.routes.set(`/${repo}/releases/tag/v0.0.40`, {
        status: 200,
        body: Buffer.from("release"),
      });
      expect(await updateRelease(request)).toEqual({ kind: "stay" });
      expect(existsSync(recorded)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("cannot update a copy built outside a release", async () => {
    const server = await listen();
    try {
      const { root, request, archivePath } = releasedProof(server);
      const unbuilt = { ...request, publisher: undefined };
      expect((await refusal(updateRelease(unbuilt))).message).toBe(
        "This copy was not built by a release, so it cannot update. Nothing was changed.",
      );
      expect(server.paths).not.toContain(archivePath);
      untouched(root);
    } finally {
      await server.close();
    }
  });
});

describe("the check the release runs before it publishes", () => {
  const checksums = fixture("v0.0.41/checksums.txt");
  const named = { name: "checksums.txt", sha256: sha256(checksums) };
  const built = {
    repository: released.repository,
    publisher: released.publisher,
  };

  function refused(check: () => unknown): string {
    try {
      check();
    } catch (error) {
      expect(error).toBeInstanceOf(ProofRefused);
      return (error as Error).message;
    }
    throw new Error("the proof held");
  }

  it("holds for v0.0.41's proof and a file it names, with the root the host carries", () => {
    expect(() => {
      checkProof("0.0.41", fixture("v0.0.41.sigstore.json"), [named], built);
    }).not.toThrow();
  });

  it("is refused for a file the proof does not name, another tag's proof, and a copy built outside a release", () => {
    expect(
      refused(() => {
        checkProof(
          "0.0.41",
          fixture("v0.0.41.sigstore.json"),
          [named, { name: "checksums.txt", sha256: "0".repeat(64) }],
          built,
        );
      }),
    ).toBe("it does not name checksums.txt at its SHA-256");
    expect(
      refused(() => {
        checkProof("0.0.41", fixture("v0.0.40.sigstore.json"), [named], built);
      }),
    ).toMatch(/signing workflow|tag/);
    expect(
      refused(() => {
        checkProof("0.0.41", fixture("v0.0.41.sigstore.json"), [named]);
      }),
    ).toBe(
      "this copy was not built by a release, so it has no repository to hold the proof to",
    );
  });
});

describe("run and a newer release", () => {
  it("exits so the service starts the release it installed", async () => {
    const home = linked();
    let asked = 0;
    const exit = await run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      version: "0.0.1",
      tickMs: 10,
      send: () => {
        asked += 1;
        return Promise.reject(new Error("asked Marfa"));
      },
      maintain: () => Promise.resolve({ kind: "updated", version: "0.0.2" }),
    });
    expect(exit).toBe(updateExit);
    // The check runs beside the loop, so one step may ask Marfa first.
    expect(asked).toBeLessThanOrEqual(1);
  });

  it("exits when current already names another release, without asking", async () => {
    const home = linked();
    mkdirSync(join(home.root, "versions", "0.0.2"), { recursive: true });
    symlinkSync(join("versions", "0.0.2"), join(home.root, "current"));
    let maintained = 0;
    const exit = await run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      version: "0.0.1",
      tickMs: 10,
      maintain: () => {
        maintained += 1;
        return Promise.resolve({ kind: "stay" });
      },
    });
    expect(exit).toBe(updateExit);
    expect(maintained).toBe(0);
    expect(updateExit).not.toBe(0);
  });

  it("stays up when the daily check fails", async () => {
    const home = linked();
    const exit = await run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      version: "0.0.1",
      tickMs: 10,
      maintain: () => Promise.reject(new Error("offline")),
      send: () =>
        Promise.resolve(marfaAnswer(401, { error: { code: "unauthorized" } })),
    });
    expect(exit).toBe(0);
    expect(readFileSync(home.hostLog, "utf8")).toContain(
      "could not check for an update",
    );
  });
});

type Server = Awaited<ReturnType<typeof listen>>;

function serveRelease(
  server: Server,
  version: string,
  platform: string,
  runs?: { node?: string; program?: string },
): void {
  const packed = archiveFor(version, platform, runs);
  const prefix = `/${repo}`;
  server.routes.set(`${prefix}/releases/latest`, {
    status: 302,
    location: `${prefix}/releases/tag/v${version}`,
  });
  server.routes.set(`${prefix}/releases/tag/v${version}`, {
    status: 200,
    body: Buffer.from("release"),
  });
  server.routes.set(`${prefix}/releases/download/v${version}/${packed.name}`, {
    status: 200,
    body: packed.bytes,
  });
  server.routes.set(`${prefix}/releases/download/v${version}/${proofName}`, {
    status: 200,
    body: packed.proof,
  });
}

describe("a release that cannot start here", () => {
  const platform = "darwin-arm64";
  const hangs = "#!/bin/sh\nexec sleep 600\n";

  function updating(server: Server): { root: string; request: UpdateRequest } {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    return {
      root,
      request: {
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
      },
    };
  }

  it.each([
    [
      "its Node exits 1",
      { node: "#!/bin/sh\nexit 1\n" },
      "Its Node ended with exit code 1.",
    ],
    [
      "its Node lacks a library",
      {
        node: '#!/bin/sh\necho "$0: error while loading shared libraries: libatomic.so.1: cannot open shared object file" >&2\nexit 127\n',
      },
      "Its Node needs the system library libatomic.so.1. On Debian and Ubuntu: apt-get install libatomic1. Install it, then try again.",
    ],
    [
      "its Node hangs",
      { node: hangs },
      "Its Node did not end within 1 seconds.",
    ],
    [
      "its program fails",
      { program: "#!/bin/sh\necho 'SyntaxError: bad' >&2\nexit 1\n" },
      "Its program cannot start: SyntaxError: bad",
    ],
    [
      "its program hangs",
      { program: hangs },
      "Its program did not end within 1 seconds.",
    ],
  ])("is refused when %s, and current stays", async (_, runs, why) => {
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform, runs);
      const { root, request } = updating(server);
      const refused = await refusal(
        updateRelease({ ...request, startSeconds: 1 }),
      );
      expect(refused.message).toContain(
        `Release 0.0.4 cannot start here, so it was refused. ${why}`,
      );
      expect(readFileSync(new Home(root).updateError, "utf8")).toBe(
        `${refused.message}\n`,
      );
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
      expect(readdirSync(join(root, "versions"))).toEqual(["0.0.1"]);
    } finally {
      await server.close();
    }
  });

  it("is downloaded once by the daily check, which still installs the next one", async () => {
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform, { node: "#!/bin/sh\nexit 1\n" });
      const { root, request } = updating(server);
      const downloads = (): number =>
        server.paths.filter((path) => path.endsWith(".tar.gz")).length;
      const now = 1_700_000_000_000;
      const daily = { ...request, env: {}, now };
      const refused = await refusal(dailyUpdate(daily));
      expect(await dailyUpdate({ ...daily, now: now + 3_600_000 })).toEqual({
        kind: "stay",
      });
      writeFileSync(new Home(root).updateError, "offline\n");
      const again = await refusal(dailyUpdate({ ...daily, now: now + dayMs }));
      expect(again.message).toBe(refused.message);
      expect(readFileSync(new Home(root).updateError, "utf8")).toBe(
        `${refused.message}\n`,
      );
      expect(downloads()).toBe(1);
      // The owner's own `update` tries it again.
      await refusal(updateRelease(request));
      expect(downloads()).toBe(2);
      serveRelease(server, "0.0.5", platform);
      expect(await dailyUpdate({ ...daily, now: now + 2 * dayMs })).toEqual({
        kind: "updated",
        version: "0.0.5",
      });
      expect(existsSync(new Home(root).updateError)).toBe(false);
      expect(existsSync(new Home(root).updateRefused)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("is no refusal when the host stops during the try", async () => {
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform, { node: hangs });
      const { root, request } = updating(server);
      const stop = new AbortController();
      const update = updateRelease({ ...request, signal: stop.signal });
      await until(() =>
        readdirSync(join(root, "versions")).some(
          (name) =>
            name.startsWith(".stage-") &&
            existsSync(join(root, "versions", name, "install.sh")),
        ),
      );
      stop.abort();
      expect((await refusal(update)).message).toContain(
        "The update was stopped.",
      );
      expect(existsSync(new Home(root).updateRefused)).toBe(false);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
    } finally {
      await server.close();
    }
  });
});

function stageRelease(root: string, name: string, marker: string): string {
  const stage = join(root, "versions", name);
  mkdirSync(join(stage, "bin"), { recursive: true });
  mkdirSync(join(stage, "lib"));
  writeFileSync(join(stage, "bin", "marfa-connector-host"), "#!/bin/sh\n");
  writeFileSync(join(stage, "lib", "node"), "node\n");
  writeFileSync(join(stage, "install.sh"), "#!/bin/sh\n");
  writeFileSync(join(stage, "lib", "host.mjs"), marker);
  writeFileSync(join(stage, "lib", "sandbox"), "#!/bin/sh\n");
  return stage;
}

describe("one update at a time", () => {
  it("gives up on a release server that does not answer, within its deadline", async () => {
    const server = await listen();
    try {
      server.routes.set(`/${repo}/releases/latest`, { status: 0 });
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      await expect(
        updateRelease({
          root,
          version: "0.0.1",
          platform: "darwin-arm64",
          repository: repo,
          ...vouched,
          ...vouched,
          origin: server.origin,
          deadlines: { firstByteMs: 100 },
        }),
      ).rejects.toThrow(/did not answer.*Nothing was changed\.$/);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
    } finally {
      await server.close();
    }
  });

  it("stops a download that runs past its whole deadline, and when asked to stop", async () => {
    const platform = "darwin-arm64";
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform);
      server.routes.set(
        `/${repo}/releases/download/v0.0.4/${hostArchiveName("0.0.4", platform)}`,
        { status: 0 },
      );
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      const request: UpdateRequest = {
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
        deadlines: { archiveTotalMs: 150 },
      };
      await expect(updateRelease(request)).rejects.toThrow(
        /took longer than.*Nothing was changed\.$/,
      );
      const stop = new AbortController();
      const asked = updateRelease({
        ...request,
        deadlines: {},
        signal: stop.signal,
      });
      setTimeout(() => {
        stop.abort();
      }, 100);
      await expect(asked).rejects.toThrow(/stopped.*Nothing was changed\.$/);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
      expect(readdirSync(join(root, "versions"))).toEqual(["0.0.1"]);
    } finally {
      await server.close();
    }
  });

  it("leaves a folder another updater is staging into alone", async () => {
    const platform = "darwin-arm64";
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform);
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      for (const other of [
        "0.0.4.partial",
        `.stage-${String(process.pid)}-a`,
      ]) {
        mkdirSync(join(root, "versions", other));
        writeFileSync(join(root, "versions", other, "marker"), "another's");
      }
      await updateRelease({
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
      });
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.4");
      expect(existsSync(join(root, "versions", "0.0.4", "marker"))).toBe(false);
      for (const other of ["0.0.4.partial", `.stage-${String(process.pid)}-a`])
        expect(
          readFileSync(join(root, "versions", other, "marker"), "utf8"),
        ).toBe("another's");
    } finally {
      await server.close();
    }
  });

  it("changes nothing while another process holds the update lock", async () => {
    const platform = "darwin-arm64";
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform);
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      const held = takeLock(join(root, updateLockName));
      if (!("lock" in held))
        throw new Error("the test could not take the lock");
      try {
        await expect(
          updateRelease({
            root,
            version: "0.0.1",
            platform,
            repository: repo,
            ...vouched,
            ...vouched,
            ...vouched,
            origin: server.origin,
            lockWaitMs: 100,
          }),
        ).rejects.toThrow(/Another update.*Nothing was changed\.$/);
      } finally {
        held.lock.release();
      }
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
      expect(readdirSync(join(root, "versions"))).toEqual(["0.0.1"]);
    } finally {
      await server.close();
    }
  });

  it("installs one copy when two updates run at once", async () => {
    const platform = "linux-x64";
    const server = await listen();
    try {
      serveRelease(server, "0.0.4", platform);
      const root = scratch();
      plant(root, ["0.0.1"], "0.0.1");
      const request = {
        root,
        version: "0.0.1",
        platform,
        repository: repo,
        ...vouched,
        origin: server.origin,
      };
      const outcomes = await Promise.all([
        updateRelease(request),
        updateRelease(request),
      ]);
      expect(outcomes).toEqual([
        { kind: "updated", version: "0.0.4" },
        { kind: "updated", version: "0.0.4" },
      ]);
      expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.4");
      expect(readdirSync(join(root, "versions")).sort()).toEqual([
        "0.0.1",
        "0.0.4",
      ]);
    } finally {
      await server.close();
    }
  });

  it("replaces an installed copy of the same version, and puts it back when switching fails", async () => {
    const root = scratch();
    plant(root, ["0.0.1", "0.0.5"], "0.0.1");
    const first = stageRelease(root, ".stage-1-a", "new");
    await activateRelease(
      root,
      "0.0.5",
      pathToFileURL(join(first, "lib", "host.mjs")).href,
    );
    expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.5");
    expect(
      readFileSync(join(root, "versions", "0.0.5", "lib", "host.mjs"), "utf8"),
    ).toBe("new");
    expect(readdirSync(join(root, "versions")).sort()).toEqual([
      "0.0.1",
      "0.0.5",
    ]);
    rmSync(join(root, "current"));
    mkdirSync(join(root, "current", "in-the-way"), { recursive: true });
    const second = stageRelease(root, ".stage-1-b", "newer");
    await expect(
      activateRelease(
        root,
        "0.0.5",
        pathToFileURL(join(second, "lib", "host.mjs")).href,
      ),
    ).rejects.toThrow(/Nothing was changed\.$/);
    expect(
      readFileSync(join(root, "versions", "0.0.5", "lib", "host.mjs"), "utf8"),
    ).toBe("new");
    expect(readdirSync(join(root, "versions")).sort()).toEqual([
      "0.0.1",
      "0.0.5",
    ]);
  });

  it("puts in place only a copy staged in this host's own versions folder", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    const elsewhere = stageRelease(scratch(), ".stage-1-a", "new");
    await expect(
      activateRelease(
        root,
        "0.0.5",
        pathToFileURL(join(elsewhere, "lib", "host.mjs")).href,
      ),
    ).rejects.toThrow(UpdateRefused);
    expect(readlinkSync(join(root, "current"))).toBe("versions/0.0.1");
  });
});

function activate(root: string, version: string, stage: string): Promise<void> {
  return activateRelease(
    root,
    version,
    pathToFileURL(join(stage, "lib", "host.mjs")).href,
  );
}

function hostFile(root: string, name: string): string {
  return readFileSync(join(root, "versions", name, "lib", "host.mjs"), "utf8");
}

describe("a placement that stopped part way", () => {
  it("keeps the installed copy when undoing a failed switch cannot delete the new one", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    await activate(root, "0.0.5", stageRelease(root, ".stage-1-a", "good"));
    rmSync(join(root, "current"));
    mkdirSync(join(root, "current", "in-the-way"), { recursive: true });
    const stage = stageRelease(root, ".stage-1-b", "newer");
    // A folder whose contents cannot be removed stops a delete part way, as
    // a crash would.
    const stuck = join(stage, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o500);
    const unstick = (): void => {
      for (const name of readdirSync(join(root, "versions"))) {
        const folder = join(root, "versions", name, "stuck");
        if (existsSync(folder)) chmodSync(folder, 0o700);
      }
    };
    try {
      await expect(activate(root, "0.0.5", stage)).rejects.toThrow(
        /Could not switch to 0\.0\.5.*Nothing was changed\.$/,
      );
      expect(hostFile(root, "0.0.5")).toBe("good");
      rmSync(join(root, "current"), { recursive: true });
      symlinkSync(join("versions", "0.0.1"), join(root, "current"));
      // The next placement clears what the stopped one left.
      await activate(root, "0.0.6", stageRelease(root, ".stage-1-c", "next"));
      expect(hostFile(root, "0.0.5")).toBe("good");
    } finally {
      unstick();
    }
  });

  it("undoes a failed switch when an earlier copy to discard would not go", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    await activate(root, "0.0.5", stageRelease(root, ".stage-1-a", "good"));
    // What an older placement of 0.0.5 left and could not delete.
    const left = stageRelease(root, ".0.0.5.discard", "left");
    const stuck = join(left, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o500);
    rmSync(join(root, "current"));
    mkdirSync(join(root, "current", "in-the-way"), { recursive: true });
    try {
      await expect(
        activate(root, "0.0.5", stageRelease(root, ".stage-1-b", "newer")),
      ).rejects.toThrow(/Could not switch to 0\.0\.5.*Nothing was changed\.$/);
      expect(hostFile(root, "0.0.5")).toBe("good");
    } finally {
      chmodSync(stuck, 0o700);
    }
  });

  it("never puts back a copy set aside that a delete stopped part way through", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    const first = stageRelease(root, ".stage-1-a", "first");
    const stuck = join(first, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o500);
    try {
      await activate(root, "0.0.5", first);
      // Installing 0.0.5 again sets the first copy aside and deletes it,
      // which stops at the folder that will not go.
      await activate(root, "0.0.5", stageRelease(root, ".stage-1-b", "again"));
      expect(leftovers(root).filter((name) => name.endsWith(".aside"))).toEqual(
        [],
      );
      await activate(root, "0.0.6", stageRelease(root, ".stage-1-c", "6"));
      await activate(root, "0.0.7", stageRelease(root, ".stage-1-d", "7"));
      await activate(root, "0.0.8", stageRelease(root, ".stage-1-e", "8"));
      expect(versionsOf(root)).toEqual(["0.0.7", "0.0.8"]);
    } finally {
      for (const name of readdirSync(join(root, "versions")))
        if (existsSync(join(root, "versions", name, "stuck")))
          chmodSync(join(root, "versions", name, "stuck"), 0o700);
    }
  });

  it("puts a copy set aside back when no copy took its place", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    stageRelease(root, ".0.0.5.aside", "set aside");
    await activate(root, "0.0.6", stageRelease(root, ".stage-1-a", "next"));
    expect(hostFile(root, "0.0.5")).toBe("set aside");
    expect(leftovers(root)).toEqual([]);
  });

  it("deletes a copy set aside once a whole copy took its place", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    stageRelease(root, "0.0.5", "placed");
    stageRelease(root, ".0.0.5.aside", "set aside");
    await activate(root, "0.0.6", stageRelease(root, ".stage-1-a", "next"));
    expect(hostFile(root, "0.0.5")).toBe("placed");
    expect(leftovers(root)).toEqual([]);
  });

  it("deletes a copy left to discard, and puts back the copy it replaced", async () => {
    const root = scratch();
    plant(root, ["0.0.1"], "0.0.1");
    stageRelease(root, "0.0.7", "kept");
    stageRelease(root, ".discard-0a1b2c", "failed");
    stageRelease(root, ".discard-3d4e5f", "failed");
    stageRelease(root, ".0.0.5.aside", "set aside");
    await activate(root, "0.0.3", stageRelease(root, ".stage-1-a", "next"));
    expect(hostFile(root, "0.0.7")).toBe("kept");
    expect(hostFile(root, "0.0.5")).toBe("set aside");
    expect(leftovers(root)).toEqual([]);
  });
});

describe("what pruning deletes", () => {
  it("never leaves a partial copy at a release's name when a delete stops part way", async () => {
    const root = scratch();
    plant(root, ["0.0.1", "0.0.2"], "0.0.2");
    const stuck = join(root, "versions", "0.0.1", "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o500);
    try {
      await activate(root, "0.0.3", stageRelease(root, ".stage-1-a", "3"));
      await activate(root, "0.0.4", stageRelease(root, ".stage-1-b", "4"));
      expect(versionsOf(root)).toEqual(["0.0.3", "0.0.4"]);
    } finally {
      for (const name of readdirSync(join(root, "versions")))
        if (existsSync(join(root, "versions", name, "stuck")))
          chmodSync(join(root, "versions", name, "stuck"), 0o700);
    }
  });
});

describe("what pruning keeps", () => {
  it("keeps the release a live run uses, whatever current names", async () => {
    const root = scratch();
    plant(root, ["0.0.1", "0.0.2"], "0.0.2");
    const held = takeLock(new Home(root).lock, Date.now, "0.0.1");
    if (!("lock" in held)) throw new Error("the test could not take the lock");
    try {
      await activate(root, "0.0.3", stageRelease(root, ".stage-1-a", "3"));
      await activate(root, "0.0.4", stageRelease(root, ".stage-1-b", "4"));
      expect(versionsOf(root)).toEqual(["0.0.1", "0.0.3", "0.0.4"]);
    } finally {
      held.lock.release();
    }
    await activate(root, "0.0.5", stageRelease(root, ".stage-1-c", "5"));
    expect(versionsOf(root)).toEqual(["0.0.4", "0.0.5"]);
  });

  it("is told by run which release it runs", async () => {
    const home = linked();
    let recorded: string | undefined;
    const exit = await run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      version: "0.0.1",
      tickMs: 10,
      maintain: () => {
        recorded = heldVersion(home.lock);
        return Promise.resolve({ kind: "stay" });
      },
      send: () =>
        Promise.resolve(marfaAnswer(401, { error: { code: "unauthorized" } })),
    });
    expect(exit).toBe(0);
    expect(recorded).toBe("0.0.1");
    expect(heldVersion(home.lock)).toBeUndefined();
  });
});

describe("the release this process is", () => {
  it("is the folder of this host's versions that holds the running file, whatever the path above it", () => {
    const outer = join(scratch(), "versions", "1.2.3");
    const root = join(outer, "Connector Host");
    const file = join(root, "versions", "0.0.3", "lib", "host.mjs");
    mkdirSync(join(root, "versions", "0.0.3", "lib"), { recursive: true });
    writeFileSync(file, "export {}\n");
    mkdirSync(join(outer, "dist"), { recursive: true });
    writeFileSync(join(outer, "dist", "main.js"), "export {}\n");
    expect(installedVersion(root, pathToFileURL(file).href)).toBe("0.0.3");
    expect(
      installedVersion(
        root,
        pathToFileURL(join(outer, "dist", "main.js")).href,
      ),
    ).toBeUndefined();
    expect(
      installedVersion(join(outer, "other"), pathToFileURL(file).href),
    ).toBeUndefined();
  });
});

describe("the daily check in run", () => {
  it("keeps supervising while the check waits, and stops the check when run ends", async () => {
    const home = linked();
    let signal: AbortSignal | undefined;
    const exit = await run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise(() => undefined),
      version: "0.0.1",
      tickMs: 10,
      maintain: (_version, given) => {
        signal = given;
        return new Promise((_done, fail) => {
          given.addEventListener("abort", () => {
            fail(new Error("stopped"));
          });
        });
      },
      send: () =>
        Promise.resolve(marfaAnswer(401, { error: { code: "unauthorized" } })),
    });
    expect(exit).toBe(0);
    expect(signal?.aborted).toBe(true);
  });

  it("starts one check at a time, and stops it when the host is asked to stop", async () => {
    const home = linked();
    let stop = (): void => undefined;
    let started = 0;
    let signal: AbortSignal | undefined;
    const running = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise((done) => {
        stop = done;
      }),
      version: "0.0.1",
      tickMs: 10,
      checkEveryMs: 0,
      maintain: (_version, given) => {
        started += 1;
        signal = given;
        return new Promise((_done, fail) => {
          given.addEventListener("abort", () => {
            fail(new Error("stopped"));
          });
        });
      },
      send: () =>
        Promise.resolve(
          marfaAnswer(200, {
            id: "host-1",
            name: "Studio Mac",
            connectors: [],
          }),
        ),
    });
    await new Promise((done) => setTimeout(done, 200));
    expect(started).toBe(1);
    stop();
    await expect(running).resolves.toBe(0);
    expect(signal?.aborted).toBe(true);
  });
  it("tries a check that failed again after the retry interval while it runs", async () => {
    const home = linked();
    let stop = (): void => undefined;
    let started = 0;
    const running = run({
      home,
      env: {},
      execPath: process.execPath,
      stopped: new Promise((done) => {
        stop = done;
      }),
      version: "0.0.1",
      tickMs: 10,
      checkEveryMs: dayMs,
      retryMs: 50,
      maintain: () => {
        started += 1;
        return started === 1
          ? Promise.reject(new UpdateWaits("offline"))
          : Promise.resolve({ kind: "stay" });
      },
      send: () =>
        Promise.resolve(
          marfaAnswer(200, {
            id: "host-1",
            name: "Studio Mac",
            connectors: [],
          }),
        ),
    });
    await new Promise((done) => setTimeout(done, 400));
    // Once a check goes through, the next waits a day.
    expect(started).toBe(2);
    stop();
    await expect(running).resolves.toBe(0);
  });
});
