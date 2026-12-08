import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { leftAlone } from "../src/commands.js";
import {
  hostProgram,
  installedProgram,
  launchAgent,
  ServiceRefused,
  serviceFor,
  systemdService,
  updateExit,
} from "../src/service.js";
import { scratch } from "./helpers.js";
import { fakeManagers, printedPath, type FakeManagers } from "./managers.js";

const program = {
  args: [
    "/opt/Marfa Host/node",
    "--disable-sigusr1",
    "/opt/Marfa Host/main.js",
  ],
  home: undefined,
};

const hostRoot = "/srv/Connector Host";
const ownProgram = { args: [hostProgram(hostRoot)], home: undefined };
const otherRoot = "/srv/Real Connector Host";

// What a service manager answers for a job that is not loaded.
function notLoaded(file: string, args: string[]): string {
  if (args[0] === "print" || args[1] === "show")
    throw new Error("Could not find service");
  return "";
}

function launchdFile(userHome: string): string {
  return join(
    userHome,
    "Library",
    "LaunchAgents",
    "so.marfa.connector-host.plist",
  );
}

function systemdFile(userHome: string): string {
  return join(
    userHome,
    ".config",
    "systemd",
    "user",
    "marfa-connector-host.service",
  );
}

function written(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const managers = [
  {
    platform: "darwin",
    uid: 501,
    name: "so.marfa.connector-host",
    file: launchdFile,
    printed: printedPath,
    pid: 4242,
    shows: "launchctl print",
    unload: (name: string) => `launchctl bootout gui/501/${name}`,
    text: (root: string, label?: string) =>
      launchAgent({ args: [hostProgram(root)], home: root }, label),
    load(
      fake: FakeManagers,
      file: string,
      root: string | undefined,
      { pid = true, name = "so.marfa.connector-host", program = true } = {},
    ) {
      fake.load(name, {
        path: printedPath(file),
        ...(program && root !== undefined
          ? { program: hostProgram(root) }
          : {}),
        ...(pid ? { pid: 4242 } : {}),
      });
    },
    stop: ["launchctl bootout gui/501/so.marfa.connector-host"],
    remove: ["launchctl bootout gui/501/so.marfa.connector-host"],
    refused:
      "launchd still lists gui/501/so.marfa.connector-host 75 seconds after launchctl bootout, so nothing more was changed. launchctl bootout failed, so so.marfa.connector-host is still loaded. Run: launchctl bootout gui/501/so.marfa.connector-host",
  },
  {
    platform: "linux",
    uid: 1000,
    name: "marfa-connector-host.service",
    file: systemdFile,
    printed: (file: string) => file,
    pid: 4343,
    shows: "systemctl show",
    unload: (name: string) => `systemctl --user disable --now ${name}`,
    text: (root: string) =>
      systemdService({ args: [hostProgram(root)], home: root }),
    load(
      fake: FakeManagers,
      file: string,
      root: string | undefined,
      {
        pid = true,
        name = "marfa-connector-host.service",
        program = true,
      } = {},
    ) {
      fake.unit(name, file);
      fake.load(name, {
        path: file,
        ...(program && root !== undefined
          ? { program: hostProgram(root) }
          : {}),
        ...(pid ? { pid: 4343 } : {}),
      });
    },
    stop: ["systemctl --user stop marfa-connector-host.service"],
    remove: [
      "systemctl --user disable --now marfa-connector-host.service",
      "systemctl --user daemon-reload",
    ],
    refused:
      "systemd still runs marfa-connector-host.service after systemctl --user stop, so nothing more was changed. Run: systemctl --user stop marfa-connector-host.service",
  },
] as const;

function refusal(act: () => unknown): string {
  try {
    act();
  } catch (error) {
    expect(error).toBeInstanceOf(ServiceRefused);
    return (error as Error).message;
  }
  throw new Error("nothing was refused");
}

describe("the connector host's service", () => {
  it("is a LaunchAgent that starts at load, restarts only after a failure and runs in the background", () => {
    expect(launchAgent(program)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>so.marfa.connector-host</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/Marfa Host/node</string>
    <string>--disable-sigusr1</string>
    <string>/opt/Marfa Host/main.js</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ExitTimeOut</key>
  <integer>70</integer>
</dict>
</plist>
`);
  });

  it("names a chosen folder in the LaunchAgent, escaped", () => {
    expect(launchAgent({ ...program, home: "/srv/a&b" }))
      .toContain(`  <key>EnvironmentVariables</key>
  <dict>
    <key>MARFA_CONNECTOR_HOST_HOME</key>
    <string>/srv/a&amp;b</string>
  </dict>`);
  });

  it("is a systemd user unit that restarts on failure, every argument quoted", () => {
    expect(systemdService({ ...program, home: "/srv/50%" })).toBe(`[Unit]
Description=Marfa connector host
After=network-online.target

[Service]
ExecStart="/opt/Marfa Host/node" "--disable-sigusr1" "/opt/Marfa Host/main.js" "run"
Environment="MARFA_CONNECTOR_HOST_HOME=/srv/50%%"
Restart=on-failure
KillMode=mixed
TimeoutStopSec=70

[Install]
WantedBy=default.target
`);
  });

  it("loads the LaunchAgent with launchctl bootstrap in the user's GUI domain", () => {
    const home = scratch();
    const ran: string[] = [];
    const service = serviceFor(
      "darwin",
      {},
      home,
      501,
      hostRoot,
      (file, args) => {
        ran.push([file, ...args].join(" "));
        return notLoaded(file, args);
      },
    );
    const file = join(
      home,
      "Library",
      "LaunchAgents",
      "so.marfa.connector-host.plist",
    );
    expect(service?.file).toBe(file);
    expect(service?.install(ownProgram)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(launchAgent(ownProgram));
    expect(ran).toEqual([
      "launchctl print gui/501/so.marfa.connector-host",
      `launchctl bootstrap gui/501 ${file}`,
    ]);
    service?.remove();
    expect(existsSync(file)).toBe(false);
  });

  it("enables the systemd unit and prints the linger line rather than running it", () => {
    const home = scratch();
    const ran: string[] = [];
    const service = serviceFor(
      "linux",
      {},
      home,
      1000,
      hostRoot,
      (file, args) => {
        ran.push([file, ...args].join(" "));
        return "";
      },
    );
    const file = join(
      home,
      ".config",
      "systemd",
      "user",
      "marfa-connector-host.service",
    );
    expect(service?.file).toBe(file);
    expect(service?.install(program)).toEqual([
      "To keep the host running while you are logged out, run:",
      '  loginctl enable-linger "$USER"',
    ]);
    expect(ran).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable marfa-connector-host.service",
      "systemctl --user restart marfa-connector-host.service",
    ]);
    expect(serviceFor("win32", {}, home, 0, hostRoot)).toBeUndefined();
  });

  it("tries launchctl bootstrap again when it fails just after bootout", () => {
    const home = scratch();
    const ran: string[] = [];
    let failures = 2;
    const waits: number[] = [];
    const service = serviceFor(
      "darwin",
      {},
      home,
      501,
      hostRoot,
      (file, args) => {
        ran.push(args[0] ?? "");
        if (args[0] === "bootstrap" && failures-- > 0)
          throw new Error("Bootstrap failed: 5: Input/output error");
        return notLoaded(file, args);
      },
      (ms) => waits.push(ms),
    );
    service?.install(program);
    expect(ran).toEqual(["print", "bootstrap", "bootstrap", "bootstrap"]);
    expect(waits).toHaveLength(2);
  });

  it("names the command to run in one line when launchctl bootstrap keeps failing", () => {
    const home = scratch();
    const file = join(
      home,
      "Library",
      "LaunchAgents",
      "so.marfa.connector-host.plist",
    );
    const service = serviceFor(
      "darwin",
      {},
      home,
      501,
      hostRoot,
      (file, args) => {
        if (args[0] === "bootstrap")
          throw new Error("Bootstrap failed: 5: Input/output error");
        return notLoaded(file, args);
      },
      () => undefined,
    );
    let refusal: unknown;
    try {
      service?.install(program);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ServiceRefused);
    expect((refusal as Error).message).toBe(
      `The service is written but launchd did not load it. Run: launchctl bootstrap gui/501 '${file}'`,
    );
  });

  it("refuses a Linux machine whose systemd user manager cannot be reached, and asks macOS only which service is loaded", () => {
    const home = scratch();
    const asked: string[] = [];
    const missing = (file: string, args: string[]): string => {
      asked.push([file, ...args].join(" "));
      throw new Error("spawnSync systemctl ENOENT");
    };
    expect(() =>
      serviceFor("linux", {}, home, 1000, hostRoot, missing)?.check(),
    ).toThrow(ServiceRefused);
    expect(() =>
      serviceFor("linux", {}, home, 1000, hostRoot, missing)?.check(),
    ).toThrow("--no-service");
    expect(asked[0]).toBe("systemctl --user show-environment");
    asked.length = 0;
    serviceFor("darwin", {}, home, 501, hostRoot, missing)?.check();
    expect(asked).toEqual(["launchctl print gui/501/so.marfa.connector-host"]);
  });

  it.each(["daemon-reload", "enable", "restart"])(
    "leaves no unit file behind when systemctl %s fails, and keeps one that was there",
    (step) => {
      const home = scratch();
      const failing = (_file: string, args: string[]): string => {
        if (args[1] === step) throw new Error(`${step} failed`);
        return "";
      };
      const service = serviceFor("linux", {}, home, 1000, hostRoot, failing);
      const file = service?.file ?? "";
      expect(() => service?.install(program)).toThrow(ServiceRefused);
      expect(existsSync(file)).toBe(false);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "the earlier unit");
      expect(() => service?.install(program)).toThrow(ServiceRefused);
      expect(readFileSync(file, "utf8")).toBe("the earlier unit");
    },
  );

  it("starts a stopped service again from its file, naming the command when it cannot", () => {
    const home = scratch();
    const ran: string[] = [];
    const failing = { darwin: 1, linux: 0 };
    const exec =
      (platform: "darwin" | "linux") =>
      (file: string, args: string[]): string => {
        ran.push(`${file} ${args.join(" ")}`);
        if (failing[platform]-- > 0) throw new Error("failed");
        return "";
      };
    serviceFor(
      "darwin",
      {},
      home,
      501,
      hostRoot,
      exec("darwin"),
      () => undefined,
    )?.start();
    const file = join(
      home,
      "Library",
      "LaunchAgents",
      "so.marfa.connector-host.plist",
    );
    expect(ran).toEqual([
      `launchctl bootstrap gui/501 ${file}`,
      `launchctl bootstrap gui/501 ${file}`,
    ]);
    ran.length = 0;
    serviceFor("linux", {}, home, 1000, hostRoot, exec("linux"))?.start();
    expect(ran).toEqual([
      "systemctl --user start marfa-connector-host.service",
    ]);
    failing.linux = 1;
    expect(() =>
      serviceFor("linux", {}, home, 1000, hostRoot, exec("linux"))?.start(),
    ).toThrow(
      "systemd did not start the service again. Run: systemctl --user start marfa-connector-host.service",
    );
    failing.darwin = 5;
    expect(() =>
      serviceFor(
        "darwin",
        {},
        home,
        501,
        hostRoot,
        exec("darwin"),
        () => undefined,
      )?.start(),
    ).toThrow(
      `launchd did not load the service again. Run: launchctl bootstrap gui/501 '${file}'`,
    );
  });

  it("names the process the service runs, or none", () => {
    for (const manager of managers) {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const fake = fakeManagers(scratch());
      const service = () =>
        serviceFor(
          manager.platform,
          {},
          userHome,
          manager.uid,
          hostRoot,
          fake.run,
        );
      expect(service()?.pid()).toBeUndefined();
      manager.load(fake, file, hostRoot);
      expect(service()?.pid()).toBe(manager.pid);
      manager.load(fake, file, hostRoot, { pid: false });
      expect(service()?.pid()).toBeUndefined();
    }
  });

  it("runs the current link, and a newer release exits non-zero", () => {
    const root = scratch();
    const file = join(root, "versions", "0.0.3", "lib", "host.mjs");
    mkdirSync(join(root, "versions", "0.0.3", "lib"), { recursive: true });
    writeFileSync(file, "export {}\n");
    const self = pathToFileURL(file).href;
    const program = installedProgram(root, {}, self);
    expect(program.args).toEqual([
      join(root, "current", "bin", "marfa-connector-host"),
    ]);
    expect(program.args.join(" ")).not.toContain("versions");
    expect(program.home).toBeUndefined();
    expect(
      installedProgram(root, { MARFA_CONNECTOR_HOST_HOME: "" }, self).home,
    ).toBe(undefined);
    expect(
      installedProgram(root, { MARFA_CONNECTOR_HOST_HOME: root }, self).home,
    ).toBe(root);
    expect(updateExit).not.toBe(0);
  });

  it("refuses a service for a copy that is not a release installed in the host's folder", () => {
    const root = scratch();
    const built = join(scratch(), "dist", "main.js");
    mkdirSync(join(built, ".."), { recursive: true });
    writeFileSync(built, "export {}\n");
    expect(() => installedProgram(root, {}, pathToFileURL(built).href)).toThrow(
      ServiceRefused,
    );
    expect(() => installedProgram(root, {}, pathToFileURL(built).href)).toThrow(
      /--no-service/,
    );
  });
});

describe("a host's own service", () => {
  describe.each(managers)("on $platform", (manager) => {
    const serviceIn = (
      userHome: string,
      fake: FakeManagers,
      env: NodeJS.ProcessEnv = {},
    ) =>
      serviceFor(
        manager.platform,
        env,
        userHome,
        manager.uid,
        hostRoot,
        fake.run,
        fake.wait,
        fake.now,
      );

    // Another home: the host was installed with --no-service under another HOME, and the user's real host is loaded from its own file.
    // The same home: MARFA_CONNECTOR_HOST_HOME names another folder, and the file at this host's path is the real host's.
    it.each(["another home", "the same home"])(
      "leaves another host's service loaded and its file in place when its file is in %s",
      (where) => {
        const userHome = scratch();
        const otherFile =
          where === "the same home"
            ? manager.file(userHome)
            : manager.file(scratch());
        written(otherFile, manager.text(otherRoot));
        const fake = fakeManagers(scratch());
        manager.load(fake, otherFile, otherRoot);
        const service = serviceIn(userHome, fake);
        expect(service?.stop()).toBe(false);
        service?.remove();
        expect(fake.acted()).toEqual([]);
        expect(Object.keys(fake.jobs())).toEqual([manager.name]);
        expect(existsSync(otherFile)).toBe(true);
        expect(service?.pid()).toBeUndefined();
        expect(service?.installed()).toBe(false);
        expect(service?.usesFolder()).toBeUndefined();
        const described = `another host's service, which runs ${hostProgram(otherRoot)}`;
        expect(service?.other()).toBe(described);
        expect(() => service?.check()).toThrow(
          `A service named ${manager.name} is already in place: ${described}. Uninstall it first, or install this host with --no-service. The link was not used.`,
        );
      },
    );

    it("leaves a service that runs its program from another home's file alone, names it, and keeps its folder", () => {
      const otherFile = written(
        manager.file(scratch()),
        manager.text(hostRoot),
      );
      const fake = fakeManagers(scratch());
      manager.load(fake, otherFile, hostRoot);
      const service = serviceIn(scratch(), fake);
      expect(service?.stop()).toBe(false);
      service?.remove();
      expect(fake.acted()).toEqual([]);
      expect(Object.keys(fake.jobs())).toEqual([manager.name]);
      expect(existsSync(otherFile)).toBe(true);
      expect(service?.pid()).toBeUndefined();
      expect(service?.installed()).toBe(false);
      const described = `a service that runs this host's program from ${manager.printed(otherFile)}`;
      expect(service?.other()).toBe(described);
      expect(leftAlone(service)).toBe(
        `Left alone: ${manager.name}, ${described}.`,
      );
      expect(service?.usesFolder()).toEqual({
        what: `${manager.name}, ${described}`,
        certain: true,
      });
      expect(() => service?.check()).toThrow(
        `A service named ${manager.name} is already in place: ${described}. Uninstall it first, or install this host with --no-service. The link was not used.`,
      );
    });

    // The real host was loaded from this path, then the file was replaced with this host's: only the manager's record says whose the job is.
    it("never acts on a loaded job whose program the manager does not show, even from its own file", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const fake = fakeManagers(scratch());
      manager.load(fake, file, undefined);
      const service = serviceIn(userHome, fake);
      expect(service?.stop()).toBe(false);
      service?.remove();
      expect(fake.acted()).toEqual([]);
      expect(Object.keys(fake.jobs())).toEqual([manager.name]);
      expect(existsSync(file)).toBe(true);
      expect(service?.pid()).toBeUndefined();
      expect(service?.installed()).toBe(false);
      const described = `a service whose program ${manager.shows} does not show, loaded from ${manager.printed(file)} (to unload it yourself, run: ${manager.unload(manager.name)})`;
      expect(service?.other()).toBe(described);
      expect(leftAlone(service)).toBe(
        `Left alone: ${manager.name}, ${described}.`,
      );
      expect(service?.usesFolder()).toEqual({
        what: `${manager.name}, ${described}`,
        certain: false,
      });
      expect(() => service?.check()).toThrow(ServiceRefused);
    });

    it("refuses to install over another host's service file that is not loaded", () => {
      const userHome = scratch();
      written(manager.file(userHome), manager.text(otherRoot));
      const service = serviceIn(userHome, fakeManagers(scratch()));
      expect(service?.installed()).toBe(false);
      expect(service?.other()).toBe(
        `another host's service, which runs ${hostProgram(otherRoot)}`,
      );
      expect(() => service?.check()).toThrow(ServiceRefused);
    });

    it("stops and removes its own service, loaded from its own file, until the manager shows it gone", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const fake = fakeManagers(scratch());
      manager.load(fake, file, hostRoot);
      const service = serviceIn(userHome, fake);
      expect(service?.installed()).toBe(true);
      expect(service?.other()).toBeUndefined();
      expect(service?.usesFolder()).toBeUndefined();
      expect(service?.pid()).toBe(manager.pid);
      service?.check();
      expect(service?.stop()).toBe(true);
      expect(fake.acted()).toEqual(manager.stop);
      expect(service?.pid()).toBeUndefined();
      fake.clearActed();
      manager.load(fake, file, hostRoot);
      service?.remove();
      expect(fake.acted()).toEqual(manager.remove);
      expect(fake.jobs()).toEqual({});
      expect(existsSync(file)).toBe(false);
      expect(service?.installed()).toBe(false);
    });

    it("says it stopped nothing to start again when its own job is loaded with no process, and still unloads it on remove", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const fake = fakeManagers(scratch());
      manager.load(fake, file, hostRoot, { pid: false });
      const service = serviceIn(userHome, fake);
      expect(service?.installed()).toBe(true);
      expect(service?.stop()).toBe(false);
      expect(fake.acted()).toEqual(manager.stop);
      fake.clearActed();
      manager.load(fake, file, hostRoot, { pid: false });
      service?.remove();
      expect(fake.acted()).toEqual(manager.remove);
      expect(fake.jobs()).toEqual({});
      expect(existsSync(file)).toBe(false);
    });

    it("fails, naming its job, when the manager still has it after it is unloaded, and keeps its file", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const fake = fakeManagers(scratch());
      manager.load(fake, file, hostRoot);
      fake.refuse(manager.name);
      const service = serviceIn(userHome, fake);
      expect(refusal(() => service?.stop())).toBe(manager.refused);
      expect(fake.acted()).toEqual(manager.stop);
      expect(() => service?.remove()).toThrow(ServiceRefused);
      expect(Object.keys(fake.jobs())).toEqual([manager.name]);
      expect(existsSync(file)).toBe(true);
      expect(service?.installed()).toBe(true);
    });

    it("removes its own file when nothing is loaded", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const service = serviceIn(userHome, fakeManagers(scratch()));
      expect(service?.installed()).toBe(true);
      expect(service?.pid()).toBeUndefined();
      service?.remove();
      expect(existsSync(file)).toBe(false);
    });

    it("takes another name for tests, and still keeps a folder the real name runs from", () => {
      const label =
        manager.platform === "darwin"
          ? "so.marfa.connector-host.test"
          : "marfa-connector-host-test";
      const named = manager.platform === "darwin" ? label : `${label}.service`;
      const userHome = scratch();
      const fake = fakeManagers(scratch());
      const service = serviceIn(userHome, fake, {
        MARFA_CONNECTOR_HOST_SERVICE_LABEL: label,
      });
      expect(service?.name).toBe(named);
      expect(basename(service?.file ?? "")).toBe(
        manager.platform === "darwin" ? `${label}.plist` : named,
      );
      const realFile = written(manager.file(scratch()), manager.text(hostRoot));
      manager.load(fake, realFile, hostRoot);
      expect(service?.other()).toBeUndefined();
      expect(service?.stop()).toBe(false);
      expect(service?.usesFolder()).toEqual({
        what: `${manager.name}, a service that runs this host's program from ${manager.printed(realFile)}`,
        certain: true,
      });
      const ownFile = written(
        service?.file ?? "",
        manager.text(hostRoot, label),
      );
      manager.load(fake, ownFile, hostRoot, { name: named });
      expect(service?.pid()).toBe(manager.pid);
      expect(service?.stop()).toBe(true);
      expect(fake.jobs()[manager.name]?.pid).toBe(manager.pid);
      expect(fake.acted()).toEqual([
        manager.stop[0].replace(manager.name, named),
      ]);
      expect(() =>
        serviceIn(userHome, fake, {
          MARFA_CONNECTOR_HOST_SERVICE_LABEL: "../elsewhere",
        }),
      ).toThrow(ServiceRefused);
    });
  });

  it("still acts on its own LaunchAgent, loaded from a home under a symlink, after its file was deleted", () => {
    const manager = managers[0];
    const userHome = join(scratch(), "home");
    symlinkSync(scratch(), userHome);
    const file = written(launchdFile(userHome), launchAgent(ownProgram));
    const fake = fakeManagers(scratch());
    manager.load(fake, file, hostRoot);
    rmSync(file);
    const service = serviceFor(
      "darwin",
      {},
      userHome,
      501,
      hostRoot,
      fake.run,
      fake.wait,
      fake.now,
    );
    expect(service?.pid()).toBe(4242);
    expect(service?.installed()).toBe(true);
    expect(service?.other()).toBeUndefined();
    service?.remove();
    expect(fake.acted()).toEqual(manager.remove);
    expect(fake.jobs()).toEqual({});
    fake.clearActed();
    manager.load(fake, file, hostRoot);
    service?.install(ownProgram);
    expect(fake.acted()).toEqual([
      "launchctl bootout gui/501/so.marfa.connector-host",
      `launchctl bootstrap gui/501 ${file}`,
    ]);
    expect(service?.pid()).toBe(4242);
  });

  it("reads the program from a service file with characters each format escapes", () => {
    const root = `/srv/a&b "50%" $HOME`;
    for (const manager of managers) {
      const userHome = scratch();
      written(manager.file(userHome), manager.text(root));
      const service = serviceFor(
        manager.platform,
        {},
        userHome,
        manager.uid,
        root,
        notLoaded,
      );
      expect(service?.installed()).toBe(true);
    }
  });
});

// launchd answers `bootout` at once and lists the job, with its process, until that exits.
describe("a LaunchAgent whose process is slow to exit", () => {
  const label = "so.marfa.connector-host";
  const target = `gui/501/${label}`;
  const setUp = (pid = true) => {
    const userHome = scratch();
    const file = written(
      launchdFile(userHome),
      launchAgent({ args: [hostProgram(hostRoot)], home: hostRoot }),
    );
    const fake = fakeManagers(scratch());
    fake.load(label, {
      path: printedPath(file),
      program: hostProgram(hostRoot),
      ...(pid ? { pid: 4242 } : {}),
    });
    const service = serviceFor(
      "darwin",
      {},
      userHome,
      501,
      hostRoot,
      fake.run,
      fake.wait,
      fake.now,
    );
    return { file, fake, service };
  };
  const still = `launchd still lists ${target} 75 seconds after launchctl bootout, so nothing more was changed.`;

  it("waits for its own job to leave the record, and then reports it stopped", () => {
    const { file, fake, service } = setUp();
    // 40 reads half a second apart: the 20 seconds a host may take to stop its connectors.
    fake.slowExit(label, 40);
    expect(service?.stop()).toBe(true);
    expect(fake.jobs()).toEqual({});
    expect(fake.acted()).toEqual([`launchctl bootout ${target}`]);
    expect(existsSync(file)).toBe(true);
  });

  it("removes its own file once the job has left the record", () => {
    const { file, fake, service } = setUp();
    fake.slowExit(label, 40);
    service?.remove();
    expect(fake.jobs()).toEqual({});
    expect(existsSync(file)).toBe(false);
  });

  it("gives up after 75 seconds and leaves a job still listed loaded, naming the command for once it has gone", () => {
    const { file, fake, service } = setUp();
    fake.slowExit(label, 1_000);
    expect(() => service?.stop()).toThrow(
      `${still} launchd did not load the service again while it was listed. Once launchctl print ${target} finds nothing, run: launchctl bootstrap gui/501 '${file}'`,
    );
    expect(fake.now()).toBeGreaterThanOrEqual(75_000);
    expect(fake.now()).toBeLessThan(85_000);
    expect(Object.keys(fake.jobs())).toEqual([label]);
    expect(existsSync(file)).toBe(true);
  });

  it("starts its own service again when the job leaves just after the wait ran out", () => {
    const { file, fake, service } = setUp();
    fake.slowExit(label, 1_000);
    fake.after(76_000, () => {
      fake.drop(label);
    });
    expect(() => service?.stop()).toThrow(
      `${still} The service was started again.`,
    );
    expect(fake.jobs()).toEqual({
      [label]: {
        path: printedPath(file),
        program: hostProgram(hostRoot),
        pid: 4242,
      },
    });
  });

  it("starts nothing when its file no longer runs this host's program", () => {
    const { file, fake, service } = setUp();
    fake.slowExit(label, 1_000);
    writeFileSync(
      file,
      launchAgent({ args: [hostProgram(otherRoot)], home: otherRoot }),
    );
    expect(refusal(() => service?.stop())).toBe(
      `${still} Run: launchctl bootout ${target}`,
    );
    expect(fake.acted()).toEqual([`launchctl bootout ${target}`]);
  });

  it.each([
    ["a running job", true],
    ["a job with no process", false],
  ])(
    "tries no bootstrap when launchctl bootout fails and %s stays loaded",
    (_what, pid) => {
      const { file, fake, service } = setUp(pid);
      fake.refuse(label);
      expect(refusal(() => service?.stop())).toBe(
        `${still} launchctl bootout failed, so ${label} is still loaded. Run: launchctl bootout ${target}`,
      );
      expect(fake.acted()).toEqual([`launchctl bootout ${target}`]);
      expect(fake.now()).toBeGreaterThanOrEqual(75_000);
      expect(fake.now()).toBeLessThan(85_000);
      expect(fake.jobs()).toEqual({
        [label]: {
          path: printedPath(file),
          program: hostProgram(hostRoot),
          ...(pid ? { pid: 4242 } : {}),
        },
      });
    },
  );

  // launchd may report an error from `launchctl bootout` for a job that is still exiting, so a failure alone decides nothing.
  it("still waits after launchctl bootout fails, and reports it stopped once the job leaves", () => {
    const { fake, service } = setUp();
    fake.refuse(label);
    fake.after(20_000, () => {
      fake.drop(label);
    });
    expect(service?.stop()).toBe(true);
    expect(fake.acted()).toEqual([`launchctl bootout ${target}`]);
    expect(fake.jobs()).toEqual({});
  });

  it("never starts another host's job that took the label meanwhile", () => {
    const { fake, service } = setUp();
    fake.slowExit(label, 1_000);
    fake.after(75_000, () => {
      fake.load(label, {
        path: "/elsewhere/so.marfa.connector-host.plist",
        program: hostProgram(otherRoot),
        pid: 5151,
      });
    });
    expect(() => service?.stop()).toThrow(
      `${still} ${label} is now another host's service, which runs ${hostProgram(otherRoot)}, so this host started nothing.`,
    );
    expect(fake.acted()).toEqual([`launchctl bootout ${target}`]);
  });
});
