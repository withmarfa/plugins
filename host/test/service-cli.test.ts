import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONTRACT_VERSION } from "@withmarfa/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleHost } from "../../scripts/release/host-archive.js";
import { writeSecret } from "../src/files.js";
import { Home } from "../src/home.js";
import {
  hostProgram,
  launchAgent,
  launchdLabel,
  systemdService,
  systemdUnit,
} from "../src/service.js";
import { scratch } from "./helpers.js";
import { fakeManagers, printedPath, type FakeManagers } from "./managers.js";

// The command line acts on the service manager of the machine it runs on.
const darwin = process.platform === "darwin";
const name = darwin ? launchdLabel : systemdUnit;
const uid = process.getuid?.() ?? 0;
const unload = darwin
  ? `launchctl bootout gui/${String(uid)}/${name}`
  : `systemctl --user disable --now ${name}`;
const shows = darwin ? "launchctl print" : "systemctl show";
const printed = darwin ? printedPath : (file: string) => file;
// launchd lists a job it does not unload for the whole 75-second wait, in real time here.
const neverUnloadsMs = darwin ? 120_000 : undefined;

function serviceFile(userHome: string): string {
  return darwin
    ? join(userHome, "Library", "LaunchAgents", `${name}.plist`)
    : join(userHome, ".config", "systemd", "user", name);
}

function serviceText(root: string): string {
  const program = { args: [hostProgram(root)], home: root };
  return darwin ? launchAgent(program) : systemdService(program);
}

// The service manager's record of a job loaded from `file`, running the host in `root` when it shows a program.
function loaded(
  fake: FakeManagers,
  file: string,
  root: string | undefined,
): void {
  fake.unit(name, file);
  fake.load(name, {
    path: printed(file),
    ...(root === undefined ? {} : { program: hostProgram(root) }),
    pid: 4242,
  });
}

function writtenService(userHome: string, root: string): string {
  const file = serviceFile(userHome);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serviceText(root));
  return file;
}

function linkedHome(root = join(scratch(), "Connector Host")): Home {
  const home = new Home(root);
  mkdirSync(home.root, { recursive: true });
  writeFileSync(
    home.hostJson,
    JSON.stringify({
      origin: "https://marfa.example.com",
      id: "host-1",
      name: "Studio Mac",
    }),
  );
  writeSecret(home.hostKey, "marfa_k1_host_secret");
  return home;
}

let bundle = "";
let bundles = "";

beforeAll(async () => {
  bundles = mkdtempSync(join(tmpdir(), "connector-host-bundle-"));
  bundle = join(bundles, "host.mjs");
  await bundleHost(bundle, "withmarfa/plugins");
}, 120_000);

afterAll(() => {
  rmSync(bundles, { recursive: true, force: true });
});

// A release in place in the host's folder, as install-host.sh leaves it, so `install` can write a service.
function released(root: string): string {
  const lib = join(root, "versions", "0.0.1", "lib");
  mkdirSync(lib, { recursive: true });
  copyFileSync(bundle, join(lib, "host.mjs"));
  symlinkSync(join("versions", "0.0.1"), join(root, "current"));
  return join(lib, "host.mjs");
}

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

function host(
  program: string,
  args: string[],
  env: { home: string; root: string; fake: FakeManagers },
): Promise<Ran> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [program, ...args],
      {
        env: {
          PATH: `${env.fake.bin}:${process.env["PATH"] ?? ""}`,
          HOME: env.home,
          MARFA_CONNECTOR_HOST_HOME: env.root,
        },
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        done({
          status: error === null ? 0 : (error.code as number | null),
          stdout,
          stderr,
        });
      },
    );
  });
}

const built = resolve(import.meta.dirname, "../dist/main.js");

describe.runIf(darwin || process.platform === "linux")(
  "uninstall through the command line",
  () => {
    it("unloads its own job that the service manager still has once its folder, command and service file are gone", async () => {
      const fake = fakeManagers(scratch());
      const userHome = scratch();
      const root = join(scratch(), "Connector Host");
      const file = writtenService(userHome, root);
      loaded(fake, file, root);
      rmSync(file);
      const ran = await host(built, ["uninstall", "--yes"], {
        home: userHome,
        root,
        fake,
      });
      expect(ran.stderr).toBe("");
      expect(ran.stdout).toContain(
        `This removes:\n  the service ${name}, whose file is already gone\n`,
      );
      expect(ran.status).toBe(0);
      expect(fake.jobs()).toEqual({});
    });

    it("uninstalls once the service manager lets go of its own job, which is slow to exit", async () => {
      const fake = fakeManagers(scratch());
      const userHome = scratch();
      const home = linkedHome();
      const file = writtenService(userHome, home.root);
      loaded(fake, file, home.root);
      // launchd lists the job for 10 more reads, 5 seconds; `systemctl stop` returns once it has exited.
      fake.slowExit(name, 10);
      const ran = await host(built, ["uninstall", "--yes"], {
        home: userHome,
        root: home.root,
        fake,
      });
      expect(ran.stderr).toBe("");
      expect(ran.status).toBe(0);
      expect(fake.jobs()).toEqual({});
      expect(existsSync(file)).toBe(false);
      expect(existsSync(home.root)).toBe(false);
    });

    it(
      "fails, naming its job, when the service manager keeps it loaded, and removes nothing",
      async () => {
        const fake = fakeManagers(scratch());
        const userHome = scratch();
        const home = linkedHome();
        const file = writtenService(userHome, home.root);
        loaded(fake, file, home.root);
        fake.refuse(name);
        const ran = await host(built, ["uninstall", "--yes"], {
          home: userHome,
          root: home.root,
          fake,
        });
        expect(ran.status).toBe(1);
        expect(ran.stderr).toContain(
          darwin
            ? `launchd still lists gui/${String(uid)}/${name} 75 seconds after launchctl bootout, so nothing more was changed.`
            : `Run: systemctl --user stop ${name}`,
        );
        expect(ran.stdout).not.toContain("Removed.");
        expect(Object.keys(fake.jobs())).toEqual([name]);
        expect(existsSync(file)).toBe(true);
        expect(existsSync(home.hostKey)).toBe(true);
      },
      neverUnloadsMs,
    );

    // MARFA_CONNECTOR_HOST_HOME names a live install, and HOME is another, with no run holding the folder's lock.
    it("keeps a live install's folder that a job loaded from another home runs from", async () => {
      const fake = fakeManagers(scratch());
      const home = linkedHome();
      const realFile = writtenService(scratch(), home.root);
      loaded(fake, realFile, home.root);
      const ran = await host(built, ["uninstall", "--yes"], {
        home: scratch(),
        root: home.root,
        fake,
      });
      expect(ran.status).toBe(1);
      expect(ran.stderr).toBe(
        `Nothing was removed: ${home.root} is in use by ${name}, a service that runs this host's program from ${printed(realFile)}.\n`,
      );
      expect(existsSync(home.hostKey)).toBe(true);
      expect(existsSync(realFile)).toBe(true);
      expect(fake.acted()).toEqual([]);
    });

    // The real host was loaded from this path, then the file was replaced with this host's, and the manager does not show the job's program.
    it("leaves a job whose program it cannot see, and its file, and says how to unload it", async () => {
      const fake = fakeManagers(scratch());
      const userHome = scratch();
      const root = join(scratch(), "Connector Host");
      const file = writtenService(userHome, root);
      loaded(fake, file, undefined);
      const described = `${name}, a service whose program ${shows} does not show, loaded from ${printed(file)} (to unload it yourself, run: ${unload})`;
      const gone = await host(built, ["uninstall", "--yes"], {
        home: userHome,
        root,
        fake,
      });
      expect(gone.status).toBe(0);
      expect(gone.stdout).toBe(
        `Nothing to remove: the host is not installed here.\nLeft alone: ${described}.\n`,
      );
      const home = linkedHome(root);
      const kept = await host(built, ["uninstall", "--yes"], {
        home: userHome,
        root,
        fake,
      });
      expect(kept.status).toBe(1);
      expect(kept.stderr).toBe(
        `Nothing was removed: ${root} may be in use by ${described}.\n`,
      );
      expect(existsSync(home.hostKey)).toBe(true);
      expect(existsSync(file)).toBe(true);
      expect(fake.acted()).toEqual([]);
      expect(Object.keys(fake.jobs())).toEqual([name]);
    });
  },
);

describe.runIf(darwin || process.platform === "linux")(
  "install through the command line",
  () => {
    async function marfa(): Promise<{
      origin: string;
      asked: () => number;
      close: () => void;
    }> {
      let asked = 0;
      const server = createServer((_request, response) => {
        asked += 1;
        response
          .writeHead(201, {
            "Content-Type": "application/json",
            "X-Marfa-Contract": String(CONTRACT_VERSION),
          })
          .end(
            JSON.stringify({
              host: { id: "host-1", name: "Studio Mac" },
              key: "marfa_k1_host_secret",
              key_id: "key-1",
            }),
          );
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      return {
        origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
        asked: () => asked,
        close: () => server.close(),
      };
    }

    it("installs its service, then uninstall unloads it and removes everything", async () => {
      const server = await marfa();
      try {
        const fake = fakeManagers(scratch());
        const userHome = scratch();
        const root = join(scratch(), "Connector Host");
        const program = released(root);
        const file = serviceFile(userHome);
        fake.unit(name, file);
        const installed = await host(
          program,
          ["install", `${server.origin}/connect#code`],
          { home: userHome, root, fake },
        );
        expect(installed.stderr).toBe("");
        expect(installed.stdout).toContain(
          `The host runs as a service: ${file}`,
        );
        expect(server.asked()).toBe(1);
        expect(fake.jobs()[name]?.program).toBe(hostProgram(root));
        const removed = await host(program, ["uninstall", "--yes"], {
          home: userHome,
          root,
          fake,
        });
        expect(removed.stderr).toBe("");
        expect(removed.status).toBe(0);
        expect(fake.jobs()).toEqual({});
        expect(existsSync(file)).toBe(false);
        expect(existsSync(root)).toBe(false);
      } finally {
        server.close();
      }
    });

    it.each([
      ["another host's job holds the name", false],
      ["its own job does not unload", true],
    ])(
      "uses no link when %s",
      async (_when, own) => {
        const server = await marfa();
        try {
          const fake = fakeManagers(scratch());
          const userHome = scratch();
          const root = join(scratch(), "Connector Host");
          const program = released(root);
          const holder = own ? root : join(scratch(), "Real Host");
          const file = writtenService(userHome, holder);
          loaded(fake, file, holder);
          if (own) fake.refuse(name);
          const ran = await host(
            program,
            ["install", `${server.origin}/connect#code`],
            { home: userHome, root, fake },
          );
          expect(ran.status).toBe(1);
          expect(ran.stderr).toContain("The link was not used.");
          expect(ran.stderr).toContain(
            own
              ? darwin
                ? "75 seconds after launchctl bootout"
                : "Run: "
              : `A service named ${name} is already in place: another host's service, which runs ${hostProgram(holder)}.`,
          );
          expect(server.asked()).toBe(0);
          expect(existsSync(join(root, "host.key"))).toBe(false);
          expect(Object.keys(fake.jobs())).toEqual([name]);
        } finally {
          server.close();
        }
      },
      neverUnloadsMs,
    );
  },
);
