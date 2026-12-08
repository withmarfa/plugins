import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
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

// `launchctl print` gives the plist's path with symlinks resolved, and the program as written.
function printedPath(file: string): string {
  return join(realpathSync(dirname(file)), basename(file));
}

function launchdJob(path: string, root: string): string {
  const program = hostProgram(root);
  return `gui/501/so.marfa.connector-host = {\n\tactive count = 1\n\tpath = ${printedPath(path)}\n\ttype = LaunchAgent\n\tstate = running\n\n\tprogram = ${program}\n\targuments = {\n\t\t${program}\n\t\trun\n\t}\n\n\tpid = 4242\n\tendpoints = {\n\t\tpath = /elsewhere\n\t}\n}\n`;
}

function systemdJob(path: string, root: string): string {
  const program = hostProgram(root);
  return `LoadState=loaded\nFragmentPath=${path}\nMainPID=4343\nExecStart={ path=${program} ; argv[]=${program} run ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n`;
}

// Answers `launchctl print` and `systemctl show` with `job`, and records every command that changes a service.
function fakeManager(job: string | undefined): {
  run: (file: string, args: string[]) => string;
  acted: string[];
} {
  const acted: string[] = [];
  return {
    acted,
    run(file, args) {
      if (args[0] === "print" || args[1] === "show") {
        if (job === undefined) throw new Error("Could not find service");
        return job;
      }
      if (args[1] !== "show-environment") acted.push([file, ...args].join(" "));
      return "";
    },
  };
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
        return "";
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
        return "";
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
      (_file, args) => {
        if (args[0] === "bootstrap")
          throw new Error("Bootstrap failed: 5: Input/output error");
        return "";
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
    const home = scratch();
    mkdirSync(dirname(launchdFile(home)), { recursive: true });
    const answers: Record<string, string> = {
      launchctl: launchdJob(launchdFile(home), hostRoot),
      systemctl: systemdJob(systemdFile(home), hostRoot),
    };
    const answering = (file: string): string => answers[file] ?? "";
    expect(
      serviceFor("darwin", {}, home, 501, hostRoot, answering)?.pid(),
    ).toBe(4242);
    expect(
      serviceFor("linux", {}, home, 1000, hostRoot, answering)?.pid(),
    ).toBe(4343);
    answers["systemctl"] = systemdJob(systemdFile(home), hostRoot).replace(
      "MainPID=4343",
      "MainPID=0",
    );
    expect(
      serviceFor("linux", {}, home, 1000, hostRoot, answering)?.pid(),
    ).toBeUndefined();
    const failing = (): string => {
      throw new Error("Could not find service");
    };
    expect(
      serviceFor("darwin", {}, home, 501, hostRoot, failing)?.pid(),
    ).toBeUndefined();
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
  const managers = [
    {
      platform: "darwin",
      uid: 501,
      file: launchdFile,
      job: launchdJob,
      printed: printedPath,
      // `launchctl print` is not API, so a release may not show the program.
      withoutProgram: (job: string) => job.replace(/^\tprogram = .*\n/m, ""),
      text: (root: string) =>
        launchAgent({ args: [hostProgram(root)], home: root }),
      stop: ["launchctl bootout gui/501/so.marfa.connector-host"],
      remove: ["launchctl bootout gui/501/so.marfa.connector-host"],
    },
    {
      platform: "linux",
      uid: 1000,
      file: systemdFile,
      job: systemdJob,
      printed: (file: string) => file,
      withoutProgram: (job: string) => job.replace(/^ExecStart=.*\n/m, ""),
      text: (root: string) =>
        systemdService({ args: [hostProgram(root)], home: root }),
      stop: ["systemctl --user stop marfa-connector-host.service"],
      remove: [
        "systemctl --user disable --now marfa-connector-host.service",
        "systemctl --user daemon-reload",
      ],
    },
  ] as const;

  describe.each(managers)("on $platform", (manager) => {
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
        const { run, acted } = fakeManager(manager.job(otherFile, otherRoot));
        const service = serviceFor(
          manager.platform,
          {},
          userHome,
          manager.uid,
          hostRoot,
          run,
          () => undefined,
        );
        service?.stop();
        service?.remove();
        expect(acted).toEqual([]);
        expect(existsSync(otherFile)).toBe(true);
        expect(service?.pid()).toBeUndefined();
        expect(service?.installed()).toBe(false);
        const described = `another host's service, which runs ${hostProgram(otherRoot)}`;
        expect(service?.other()).toBe(described);
        expect(() => service?.check()).toThrow(ServiceRefused);
        expect(() => service?.check()).toThrow(
          `A service named ${service?.name ?? ""} is already in place: ${described}. Uninstall it first, or install this host with --no-service. The link was not used.`,
        );
      },
    );

    it("leaves a service that runs its program from another home's file alone, and names it", () => {
      const otherFile = written(
        manager.file(scratch()),
        manager.text(hostRoot),
      );
      const { run, acted } = fakeManager(manager.job(otherFile, hostRoot));
      const service = serviceFor(
        manager.platform,
        {},
        scratch(),
        manager.uid,
        hostRoot,
        run,
        () => undefined,
      );
      service?.stop();
      service?.remove();
      expect(acted).toEqual([]);
      expect(existsSync(otherFile)).toBe(true);
      expect(service?.pid()).toBeUndefined();
      expect(service?.installed()).toBe(false);
      const described = `a service that runs this host's program from ${manager.printed(otherFile)}`;
      expect(service?.other()).toBe(described);
      expect(leftAlone(service)).toBe(
        `Left alone: ${service?.name ?? ""}, ${described}.`,
      );
      expect(() => service?.check()).toThrow(
        `A service named ${service?.name ?? ""} is already in place: ${described}. Uninstall it first, or install this host with --no-service. The link was not used.`,
      );
    });

    it("decides by its file alone when the loaded job's program cannot be read", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const own = fakeManager(
        manager.withoutProgram(manager.job(file, hostRoot)),
      );
      const service = serviceFor(
        manager.platform,
        {},
        userHome,
        manager.uid,
        hostRoot,
        own.run,
      );
      expect(service?.other()).toBeUndefined();
      expect(service?.pid()).toBe(manager.platform === "darwin" ? 4242 : 4343);
      service?.stop();
      expect(own.acted).toEqual(manager.stop);
      own.acted.length = 0;
      service?.remove();
      expect(own.acted).toEqual(manager.remove);
      expect(existsSync(file)).toBe(false);

      const otherFile = written(
        manager.file(scratch()),
        manager.text(hostRoot),
      );
      const other = fakeManager(
        manager.withoutProgram(manager.job(otherFile, hostRoot)),
      );
      const elsewhere = serviceFor(
        manager.platform,
        {},
        scratch(),
        manager.uid,
        hostRoot,
        other.run,
      );
      elsewhere?.stop();
      elsewhere?.remove();
      expect(other.acted).toEqual([]);
      expect(existsSync(otherFile)).toBe(true);
      expect(elsewhere?.pid()).toBeUndefined();
      expect(elsewhere?.other()).toBe(
        `another host's service, loaded from ${manager.printed(otherFile)}`,
      );
      expect(() => elsewhere?.check()).toThrow(ServiceRefused);
    });

    it("refuses to install over another host's service file that is not loaded", () => {
      const userHome = scratch();
      written(manager.file(userHome), manager.text(otherRoot));
      const service = serviceFor(
        manager.platform,
        {},
        userHome,
        manager.uid,
        hostRoot,
        fakeManager(undefined).run,
      );
      expect(service?.other()).toBe(
        `another host's service, which runs ${hostProgram(otherRoot)}`,
      );
      expect(() => service?.check()).toThrow(ServiceRefused);
    });

    it("stops and removes its own service, loaded from its own file", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const { run, acted } = fakeManager(manager.job(file, hostRoot));
      const service = serviceFor(
        manager.platform,
        {},
        userHome,
        manager.uid,
        hostRoot,
        run,
      );
      expect(service?.installed()).toBe(true);
      expect(service?.other()).toBeUndefined();
      expect(service?.pid()).toBe(manager.platform === "darwin" ? 4242 : 4343);
      service?.check();
      service?.stop();
      expect(acted).toEqual(manager.stop);
      acted.length = 0;
      service?.remove();
      expect(acted).toEqual(manager.remove);
      expect(existsSync(file)).toBe(false);
    });

    it("removes its own file when no service is loaded", () => {
      const userHome = scratch();
      const file = written(manager.file(userHome), manager.text(hostRoot));
      const { run } = fakeManager(undefined);
      const service = serviceFor(
        manager.platform,
        {},
        userHome,
        manager.uid,
        hostRoot,
        run,
      );
      expect(service?.installed()).toBe(true);
      expect(service?.pid()).toBeUndefined();
      service?.remove();
      expect(existsSync(file)).toBe(false);
    });
  });

  it("still acts on its own LaunchAgent, loaded from a home under a symlink, after its file was deleted", () => {
    const userHome = join(scratch(), "home");
    symlinkSync(scratch(), userHome);
    const file = written(launchdFile(userHome), launchAgent(ownProgram));
    const { run, acted } = fakeManager(launchdJob(file, hostRoot));
    rmSync(file);
    const service = serviceFor(
      "darwin",
      {},
      userHome,
      501,
      hostRoot,
      run,
      () => undefined,
    );
    expect(service?.pid()).toBe(4242);
    expect(service?.other()).toBeUndefined();
    service?.remove();
    expect(acted).toEqual([
      "launchctl bootout gui/501/so.marfa.connector-host",
    ]);
    acted.length = 0;
    service?.install(ownProgram);
    expect(acted).toEqual([
      "launchctl bootout gui/501/so.marfa.connector-host",
      `launchctl bootstrap gui/501 ${file}`,
    ]);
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
        fakeManager(undefined).run,
      );
      expect(service?.installed()).toBe(true);
    }
  });
});
