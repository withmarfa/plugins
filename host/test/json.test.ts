import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  status,
  statusJson,
  updateCheck,
  type Io,
  type UpdateCheckOptions,
} from "../src/commands.js";
import { writeSecret } from "../src/files.js";
import { Home } from "../src/home.js";
import { takeLock } from "../src/lock.js";
import {
  hostProgram,
  launchAgent,
  serviceFor,
  type Service,
} from "../src/service.js";
import { UpdateRefused } from "../src/update.js";
import { scratch } from "./helpers.js";
import { fakeManagers, printedPath } from "./managers.js";

function printed(): Io & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return {
    outs,
    errs,
    out: (line) => outs.push(line),
    err: (line) => errs.push(line),
  };
}

function linkedHome(updates?: false): Home {
  const home = new Home(join(scratch(), "Connector Host"));
  mkdirSync(home.root, { recursive: true });
  writeFileSync(
    home.hostJson,
    JSON.stringify({
      origin: "https://marfa.example.com",
      id: "host-1",
      name: "Studio Mac",
      ...(updates === false && { updates }),
    }),
  );
  writeSecret(home.hostKey, "marfa_k1_host_secret");
  return home;
}

// The module a release's copy runs from, which is what names its release.
function releaseModule(home: Home, version: string): string {
  const lib = join(home.root, "versions", version, "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "host.mjs"), "");
  return pathToFileURL(join(lib, "host.mjs")).href;
}

function serviceAt(installed: boolean): Service {
  const file = join(scratch(), "so.marfa.connector-host.plist");
  if (installed) writeFileSync(file, "service");
  return {
    name: "so.marfa.connector-host",
    file,
    installed: () => existsSync(file),
    other: () => undefined,
    usesFolder: () => undefined,
    check: () => undefined,
    install: () => [],
    stop: () => false,
    start: () => undefined,
    remove: () => undefined,
    pid: () => undefined,
  };
}

function reported(
  home: Home,
  service: Service | undefined,
  moduleUrl?: string,
): unknown {
  const io = printed();
  statusJson(home, io, service, moduleUrl);
  expect(io.outs).toHaveLength(1);
  expect(io.errs).toEqual([]);
  expect(io.outs[0]).not.toContain("marfa_k1");
  return JSON.parse(io.outs[0] ?? "");
}

function whileRunning<T>(home: Home, state: object, look: () => T): T {
  writeFileSync(
    home.status,
    JSON.stringify({ pid: process.pid, connectors: [], ...state }),
  );
  const taken = takeLock(home.lock);
  if (!("lock" in taken)) throw new Error("the lock is held");
  try {
    return look();
  } finally {
    taken.lock.release();
  }
}

describe("status as JSON", () => {
  it("reports a linked, running host", () => {
    const home = linkedHome();
    const module = releaseModule(home, "0.0.7");
    const service = serviceAt(true);
    const report = whileRunning(
      home,
      { polledAt: "2026-11-23T09:00:00.000Z" },
      () => reported(home, service, module),
    );
    expect(report).toStrictEqual({
      linked: true,
      name: "Studio Mac",
      id: "host-1",
      origin: "https://marfa.example.com",
      release: "0.0.7",
      files: home.root,
      daily_updates: true,
      service: { installed: true, file: service.file },
      running: true,
      pid: process.pid,
      polled_at: "2026-11-23T09:00:00.000Z",
      poll_error: null,
    });
  });

  it("reports a linked, stopped host, whatever status file was left behind", () => {
    const home = linkedHome(false);
    writeFileSync(
      home.status,
      JSON.stringify({
        pid: 4242,
        polledAt: "2026-11-23T09:00:00.000Z",
        connectors: [],
      }),
    );
    expect(reported(home, serviceAt(false))).toStrictEqual({
      linked: true,
      name: "Studio Mac",
      id: "host-1",
      origin: "https://marfa.example.com",
      release: null,
      files: home.root,
      daily_updates: false,
      service: { installed: false, file: null },
      running: false,
      pid: null,
      polled_at: null,
      poll_error: null,
    });
  });

  it("reports a fresh home as not linked, and creates nothing in it", () => {
    const home = new Home(join(scratch(), "Connector Host"));
    expect(reported(home, serviceAt(false))).toStrictEqual({
      linked: false,
      name: null,
      id: null,
      origin: null,
      release: null,
      files: home.root,
      daily_updates: true,
      service: { installed: false, file: null },
      running: false,
      pid: null,
      polled_at: null,
      poll_error: null,
    });
    expect(existsSync(home.root)).toBe(false);
  });

  it.each([
    ["another host's", false],
    ["its own", true],
  ] as const)(
    "reports the service file as installed only when it is %s, and the process from its own lock",
    (_whose, own) => {
      const home = linkedHome();
      const userHome = scratch();
      const root = own ? home.root : join(scratch(), "Real Host");
      const file = join(
        userHome,
        "Library",
        "LaunchAgents",
        "so.marfa.connector-host.plist",
      );
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(
        file,
        launchAgent({ args: [hostProgram(root)], home: root }),
      );
      const service = serviceFor(
        "darwin",
        {},
        userHome,
        501,
        home.root,
        () =>
          `gui/501/so.marfa.connector-host = {\n\tpath = ${realpathSync(file)}\n\tprogram = ${hostProgram(root)}\n\tpid = 4242\n}\n`,
      );
      expect(reported(home, service)).toMatchObject({
        service: own
          ? { installed: true, file }
          : { installed: false, file: null },
        running: false,
        pid: null,
      });
      const io = printed();
      status(home, io, service);
      expect(io.outs).toContain(`Service: ${own ? file : "not installed"}`);
      expect(io.outs).toContain("Not running.");
    },
  );

  it.each([
    ["its own file, with nothing loaded", "file", true],
    [
      "its own job, loaded from its file after the file was deleted",
      "job",
      true,
    ],
    [
      "its own file, while the job loaded from it shows no program",
      "unknown",
      false,
    ],
  ] as const)(
    "reports the service as installed from launchd's record and the file: %s",
    (_what, state, installed) => {
      const home = linkedHome();
      const userHome = scratch();
      const fake = fakeManagers(scratch());
      const file = join(
        userHome,
        "Library",
        "LaunchAgents",
        "so.marfa.connector-host.plist",
      );
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(
        file,
        launchAgent({ args: [hostProgram(home.root)], home: home.root }),
      );
      if (state !== "file")
        fake.load("so.marfa.connector-host", {
          path: printedPath(file),
          ...(state === "job" ? { program: hostProgram(home.root) } : {}),
          pid: 4242,
        });
      if (state === "job") rmSync(file);
      const service = serviceFor(
        "darwin",
        {},
        userHome,
        501,
        home.root,
        fake.run,
      );
      expect(reported(home, service)).toMatchObject({
        service: installed ? { installed, file } : { installed, file: null },
      });
    },
  );

  it("gives a null service where the platform has no service manager it knows", () => {
    expect(reported(linkedHome(), undefined)).toMatchObject({ service: null });
  });

  it("reports a poll error beside the last time Marfa answered", () => {
    const home = linkedHome();
    const report = whileRunning(
      home,
      { polledAt: "2026-11-23T09:00:00.000Z", pollError: "fetch failed" },
      () => reported(home, undefined),
    );
    expect(report).toMatchObject({
      running: true,
      polled_at: "2026-11-23T09:00:00.000Z",
      poll_error: "fetch failed",
    });
  });

  it("prints the release in the text form from the same place", () => {
    const home = linkedHome();
    const io = printed();
    status(home, io, undefined, releaseModule(home, "0.0.7"));
    expect(io.outs).toEqual([
      'Host "Studio Mac" (host-1) for https://marfa.example.com',
      `Files: ${home.root}`,
      "Release: 0.0.7",
      "Daily update check: on",
      "Not running.",
    ]);
  });
});

const repository = "withmarfa/plugins";

async function releaseServer(
  latest: (response: ServerResponse) => void,
): Promise<{ origin: string; paths: string[]; close: () => void }> {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    paths.push(path);
    if (path === `/${repository}/releases/latest`) latest(response);
    else response.writeHead(200).end("release");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    paths,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

const tagged = (version: string) => (response: ServerResponse) => {
  response
    .writeHead(302, { Location: `/${repository}/releases/tag/v${version}` })
    .end();
};

async function checked(
  latest: (response: ServerResponse) => void,
  installed: string | undefined,
  over: Partial<UpdateCheckOptions> = {},
) {
  const server = await releaseServer(latest);
  const home = linkedHome();
  const moduleUrl =
    installed === undefined ? undefined : releaseModule(home, installed);
  const before = readdirSync(home.root, { recursive: true }).sort();
  const io = printed();
  let refused: unknown;
  try {
    await updateCheck(home, io, {
      json: true,
      repository,
      origin: server.origin,
      ...(moduleUrl !== undefined && { moduleUrl }),
      ...over,
    });
  } catch (error) {
    refused = error;
  } finally {
    server.close();
  }
  expect(readdirSync(home.root, { recursive: true }).sort()).toEqual(before);
  return { io, refused, paths: server.paths, home };
}

describe("checking for a newer release", () => {
  it("says one is available, downloading and changing nothing", async () => {
    const { io, paths } = await checked(tagged("0.0.8"), "0.0.7");
    expect(io.outs.map((line) => JSON.parse(line) as unknown)).toStrictEqual([
      { release: "0.0.7", newest: "0.0.8", available: true },
    ]);
    expect(paths.filter((path) => path.includes("download"))).toEqual([]);
  });

  it.each(["0.0.7", "0.0.6"])(
    "says none is available when the newest is %s",
    async (newest) => {
      const { io } = await checked(tagged(newest), "0.0.7");
      expect(io.outs.map((line) => JSON.parse(line) as unknown)).toStrictEqual([
        { release: "0.0.7", newest, available: false },
      ]);
    },
  );

  it("offers nothing to a copy that is not an installed release", async () => {
    const { io } = await checked(tagged("0.0.8"), undefined);
    expect(io.outs.map((line) => JSON.parse(line) as unknown)).toStrictEqual([
      { release: null, newest: "0.0.8", available: false },
    ]);
  });

  it.each([
    ["an error answer", (r: ServerResponse) => r.writeHead(503).end()],
    [
      "an answer naming no version",
      (r: ServerResponse) => r.writeHead(200).end(),
    ],
    ["no answer", (r: ServerResponse) => r.destroy()],
  ])("fails on %s and prints nothing", async (_what, latest) => {
    const { io, refused } = await checked(latest, "0.0.7");
    expect(refused).toBeInstanceOf(UpdateRefused);
    expect(io.outs).toEqual([]);
  });

  it("says the answer in words without --json", async () => {
    const newer = await checked(tagged("0.0.8"), "0.0.7", { json: false });
    expect(newer.io.outs).toEqual([
      "Release 0.0.8 is available, and this host is 0.0.7. Run `marfa-connector-host update` to install it.",
    ]);
    const same = await checked(tagged("0.0.7"), "0.0.7", { json: false });
    expect(same.io.outs).toEqual([
      "This host is already the newest release, 0.0.7.",
    ]);
    const none = await checked(tagged("0.0.8"), undefined, { json: false });
    expect(none.io.outs).toEqual([
      `The newest release is 0.0.8. This copy is not a release installed in ${none.home.root}, so it cannot update itself.`,
    ]);
  });
});

describe("the command line's JSON forms", () => {
  const command = (...args: string[]) => {
    const root = scratch();
    return spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, "../dist/main.js"), ...args],
      {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          HOME: root,
          MARFA_CONNECTOR_HOST_HOME: join(root, "host"),
        },
      },
    );
  };

  it("prints status as JSON and exits 0 on a machine with no host", () => {
    const ran = command("status", "--json");
    expect(ran.status).toBe(0);
    expect(JSON.parse(ran.stdout)).toMatchObject({
      linked: false,
      running: false,
    });
  });

  // A build that is not a release's has no repository to ask.
  it("puts a failed check on standard error, with nothing on standard output", () => {
    const ran = command("update", "--check", "--json");
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("cannot update");
  });

  it("refuses --json on an update that would install", () => {
    const ran = command("update", "--json");
    expect(ran.status).toBe(2);
    expect(ran.stdout).toBe("");
  });
});
