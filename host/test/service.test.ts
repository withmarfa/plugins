import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { homeFolder } from "../src/home.js";
import {
  installedProgram,
  launchAgent,
  ServiceRefused,
  serviceFor,
  serviceRecord,
  systemdService,
  updateExit,
  type Exec,
} from "../src/service.js";
import { scratch } from "./helpers.js";

// The service of the default folder under `userHome`.
function serviceIn(
  platform: NodeJS.Platform,
  userHome: string,
  uid: number,
  run?: Exec,
  wait?: (ms: number) => void,
) {
  const place = {
    platform,
    env: {},
    userHome,
    accountHome: userHome,
    uid,
    ...(run === undefined ? {} : { run }),
    ...(wait === undefined ? {} : { wait }),
  };
  return serviceFor(
    platform,
    serviceRecord(homeFolder({}, platform, userHome), place),
    place,
  );
}

const program = {
  args: [
    "/opt/Marfa Host/node",
    "--disable-sigusr1",
    "/opt/Marfa Host/main.js",
  ],
  home: "/srv/Marfa Host",
};

describe("the connector host's service", () => {
  it("is a LaunchAgent that starts at load, restarts only after a failure and runs in the background", () => {
    expect(launchAgent("so.marfa.connector-host", program))
      .toBe(`<?xml version="1.0" encoding="UTF-8"?>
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
  <key>EnvironmentVariables</key>
  <dict>
    <key>MARFA_CONNECTOR_HOST_HOME</key>
    <string>/srv/Marfa Host</string>
  </dict>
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

  it("names the folder in the LaunchAgent, escaped", () => {
    expect(
      launchAgent("so.marfa.connector-host", { ...program, home: "/srv/a&b" }),
    ).toContain(`  <key>EnvironmentVariables</key>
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
    const service = serviceIn("darwin", home, 501, (file, args) => {
      ran.push([file, ...args].join(" "));
      return "";
    });
    const file = join(
      home,
      "Library",
      "LaunchAgents",
      "so.marfa.connector-host.plist",
    );
    expect(service?.file).toBe(file);
    expect(service?.install(program)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(
      launchAgent("so.marfa.connector-host", program),
    );
    expect(ran).toEqual([`launchctl bootstrap gui/501 ${file}`]);
    service?.remove();
    expect(existsSync(file)).toBe(false);
  });

  it("enables the systemd unit and prints the linger line rather than running it", () => {
    const home = scratch();
    const ran: string[] = [];
    const service = serviceIn("linux", home, 1000, (file, args) => {
      ran.push([file, ...args].join(" "));
      return "";
    });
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
    expect(serviceIn("win32", home, 0)).toBeUndefined();
  });

  it("tries launchctl bootstrap again when it fails", () => {
    const home = scratch();
    const ran: string[] = [];
    let failures = 2;
    const waits: number[] = [];
    const service = serviceIn(
      "darwin",
      home,
      501,
      (file, args) => {
        ran.push(args[0] ?? "");
        if (args[0] === "bootstrap" && failures-- > 0)
          throw new Error("Bootstrap failed: 5: Input/output error");
        return "";
      },
      (ms) => waits.push(ms),
    );
    service?.install(program);
    expect(ran).toEqual(["bootstrap", "bootstrap", "bootstrap"]);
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
    const service = serviceIn(
      "darwin",
      home,
      501,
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
      `This machine is linked, but launchd did not load the service so.marfa.connector-host (Bootstrap failed: 5: Input/output error), so ${file} was removed. launchd already has a job named so.marfa.connector-host: if no host should run as so.marfa.connector-host, run launchctl bootout gui/501/so.marfa.connector-host first. Install again with a new link and --replace, or run \`marfa-connector-host run\` under your own supervisor.`,
    );
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a Linux machine whose systemd user manager cannot be reached, and asks macOS only whether the label is loaded", () => {
    const home = scratch();
    const asked: string[] = [];
    const missing = (file: string, args: string[]): string => {
      asked.push([file, ...args].join(" "));
      throw new Error("spawnSync systemctl ENOENT");
    };
    expect(() => serviceIn("linux", home, 1000, missing)?.check(false)).toThrow(
      ServiceRefused,
    );
    expect(() => serviceIn("linux", home, 1000, missing)?.check(false)).toThrow(
      "--no-service",
    );
    expect(asked[0]).toBe("systemctl --user show-environment");
    asked.length = 0;
    const mac = serviceIn("darwin", home, 501, missing);
    mac?.check(true);
    expect(asked).toEqual([`launchctl print gui/501/${String(mac?.label)}`]);
  });

  it.each(["daemon-reload", "enable", "restart"])(
    "leaves no unit file behind when systemctl %s fails, and keeps one that was there",
    (step) => {
      const home = scratch();
      const failing = (_file: string, args: string[]): string => {
        if (args[1] === step) throw new Error(`${step} failed`);
        return "";
      };
      const service = serviceIn("linux", home, 1000, failing);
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
    serviceIn("darwin", home, 501, exec("darwin"), () => undefined)?.start();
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
    serviceIn("linux", home, 1000, exec("linux"))?.start();
    expect(ran).toEqual([
      "systemctl --user start marfa-connector-host.service",
    ]);
    failing.linux = 1;
    expect(() =>
      serviceIn("linux", home, 1000, exec("linux"))?.start(),
    ).toThrow(
      "systemd did not start the service again. Run: systemctl --user start marfa-connector-host.service",
    );
    failing.darwin = 5;
    expect(() =>
      serviceIn("darwin", home, 501, exec("darwin"), () => undefined)?.start(),
    ).toThrow(
      `launchd did not load the service again. Run: launchctl bootstrap gui/501 '${file}'`,
    );
  });

  it("names the process the service runs, or none", () => {
    const home = scratch();
    const answers: Record<string, string> = {
      launchctl:
        "gui/501/so.marfa.connector-host = {\n\tactive count = 1\n\tpid = 4242\n\tstate = running\n}\n",
      systemctl: "4343\n",
    };
    const answering = (file: string): string => answers[file] ?? "";
    expect(serviceIn("darwin", home, 501, answering)?.pid()).toBe(4242);
    expect(serviceIn("linux", home, 1000, answering)?.pid()).toBe(4343);
    answers["systemctl"] = "0\n";
    expect(serviceIn("linux", home, 1000, answering)?.pid()).toBeUndefined();
    const failing = (): string => {
      throw new Error("Could not find service");
    };
    expect(serviceIn("darwin", home, 501, failing)?.pid()).toBeUndefined();
  });

  it("runs the current link, and a newer release exits non-zero", () => {
    const root = scratch();
    const file = join(root, "versions", "0.0.3", "lib", "host.mjs");
    mkdirSync(join(root, "versions", "0.0.3", "lib"), { recursive: true });
    writeFileSync(file, "export {}\n");
    const self = pathToFileURL(file).href;
    const program = installedProgram(root, self);
    const real = realpathSync(root);
    expect(program.args).toEqual([
      join(real, "current", "bin", "marfa-connector-host"),
    ]);
    expect(program.args.join(" ")).not.toContain("versions");
    expect(program.home).toBe(real);
    expect(updateExit).not.toBe(0);
  });

  it("refuses a service for a copy that is not a release installed in the host's folder", () => {
    const root = scratch();
    const built = join(scratch(), "dist", "main.js");
    mkdirSync(join(built, ".."), { recursive: true });
    writeFileSync(built, "export {}\n");
    expect(() => installedProgram(root, pathToFileURL(built).href)).toThrow(
      ServiceRefused,
    );
    expect(() => installedProgram(root, pathToFileURL(built).href)).toThrow(
      /--no-service/,
    );
  });
});
