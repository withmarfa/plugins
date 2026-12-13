import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readIfThere, writeWhole } from "./files.js";
import { homeFolder, type Home } from "./home.js";
import { installedVersion } from "./update.js";

const launchdLabel = "so.marfa.connector-host";
const systemdUnit = "marfa-connector-host";

export interface Program {
  args: string[];
  home: string | undefined;
}

function xml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// `KeepAlive` and systemd's `Restart=on-failure` restart only a non-zero exit: an update restarts the host, a clean stop does not.
export const updateExit = 75;

// The `current` link, never one version's path, so an update does not rewrite the service file.
export function installedProgram(
  root: string,
  env: NodeJS.ProcessEnv,
  moduleUrl: string,
): Program {
  if (installedVersion(root, moduleUrl) === undefined)
    throw new ServiceRefused(
      `This copy is not a release installed in ${root}, so a service could not start it. Install with --no-service and run \`marfa-connector-host run\` under your own supervisor, or install a release with install-host.sh.`,
    );
  const chosen = env["MARFA_CONNECTOR_HOST_HOME"];
  return {
    args: [join(root, "current", "bin", "marfa-connector-host")],
    home: chosen === undefined || chosen === "" ? undefined : root,
  };
}

export function launchAgent(label: string, program: Program): string {
  const strings = (values: string[]): string =>
    values.map((value) => `    <string>${xml(value)}</string>`).join("\n");
  const environment =
    program.home === undefined
      ? ""
      : `  <key>EnvironmentVariables</key>
  <dict>
    <key>MARFA_CONNECTOR_HOST_HOME</key>
    <string>${xml(program.home)}</string>
  </dict>
`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings([...program.args, "run"])}
  </array>
${environment}  <key>RunAtLoad</key>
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
`;
}

function quoted(value: string): string {
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", "$$$$")}"`;
}

export function systemdService(program: Program): string {
  const environment =
    program.home === undefined
      ? ""
      : `Environment=${quoted(`MARFA_CONNECTOR_HOST_HOME=${program.home}`)}\n`;
  return `[Unit]
Description=Marfa connector host
After=network-online.target

[Service]
ExecStart=${[...program.args, "run"].map(quoted).join(" ")}
${environment}Restart=on-failure
KillMode=mixed
TimeoutStopSec=70

[Install]
WantedBy=default.target
`;
}

export type Exec = (file: string, args: string[]) => string;

const exec: Exec = (file, args) =>
  execFileSync(file, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

export class ServiceRefused extends Error {
  override name = "ServiceRefused";
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function shellQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// launchd can refuse `bootstrap` for a moment just after `bootout`, with "Bootstrap failed: 5: Input/output error".
const bootstrapTries = 5;
const bootstrapWaitMs = 1_000;

function tried(run: Exec, file: string, args: string[]): boolean {
  return failure(run, file, args) === undefined;
}

interface Failure {
  status: number | undefined;
  detail: string;
}

function failure(run: Exec, file: string, args: string[]): Failure | undefined {
  try {
    run(file, args);
    return undefined;
  } catch (error) {
    const { status, stderr, message } = error as {
      status?: number | null;
      stderr?: string;
      message?: string;
    };
    const said = (typeof stderr === "string" ? stderr : "").trim();
    return {
      status: typeof status === "number" ? status : undefined,
      detail:
        said !== ""
          ? said
          : typeof status === "number"
            ? `exit ${String(status)}`
            : (message ?? String(error)),
    };
  }
}

// `launchctl bootout` exits 3 (ESRCH) for a label that is not loaded and 113 for "Could not find specified service" (macOS 27); `systemctl stop` exits 5 for a unit systemd does not know (`translate_bus_error_to_exit_status` in systemd's src/systemctl/systemctl-util.c).
const notLoaded = { launchctl: [3, 113], systemctl: [5] };

export interface Service {
  // The launchd label, or the systemd unit's name.
  label: string;
  file: string;
  // `install` asks before it spends the one-time link.
  check(): void;
  install(program: Program): string[];
  // Throws `ServiceRefused` when the service manager refuses to stop a service it holds.
  stop(): void;
  start(): void;
  remove(): void;
  pid(): number | undefined;
}

function positive(text: string | undefined): number | undefined {
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

export interface ServiceRecord {
  label: string;
  file: string;
}

const ownLabel: Partial<Record<NodeJS.Platform, RegExp>> = {
  darwin: /^so\.marfa\.connector-host(\.[0-9a-f]{12})?$/,
  linux: /^marfa-connector-host(-[0-9a-f]{12})?\.service$/,
};

function fileName(platform: NodeJS.Platform, label: string): string {
  return platform === "darwin" ? `${label}.plist` : label;
}

// The real path of `path`, or of its nearest parent that exists with the rest joined on, so a folder not made yet resolves as it will once made.
function resolvedFolder(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parent = dirname(absolute);
  return parent === absolute
    ? absolute
    : join(resolvedFolder(parent), basename(absolute));
}

export interface Place {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  userHome: string;
  uid: number;
  run?: Exec;
  wait?: (ms: number) => void;
}

function defaultFolder(place: Place): string {
  return homeFolder(
    { ...place.env, MARFA_CONNECTOR_HOST_HOME: "" },
    place.platform,
    place.userHome,
  );
}

function isDefaultFolder(root: string, place: Place): boolean {
  return resolvedFolder(root) === resolvedFolder(defaultFolder(place));
}

// The default folder's service is `so.marfa.connector-host` (`marfa-connector-host.service`); any other folder's adds a hash of its resolved path, so hosts in different folders never share a service.
export function serviceRecord(
  root: string,
  place: Place,
): ServiceRecord | undefined {
  const { platform, env, userHome } = place;
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const hash = isDefaultFolder(root, place)
    ? undefined
    : createHash("sha256")
        .update(resolvedFolder(root))
        .digest("hex")
        .slice(0, 12);
  const label =
    platform === "darwin"
      ? hash === undefined
        ? launchdLabel
        : `${launchdLabel}.${hash}`
      : `${hash === undefined ? systemdUnit : `${systemdUnit}-${hash}`}.service`;
  if (platform === "darwin")
    return {
      label,
      file: join(
        userHome,
        "Library",
        "LaunchAgents",
        fileName(platform, label),
      ),
    };
  const config = env["XDG_CONFIG_HOME"];
  const base = config?.startsWith("/") ? config : join(userHome, ".config");
  return { label, file: join(base, "systemd", "user", label) };
}

function readServiceRecord(
  home: Home,
  platform: NodeJS.Platform,
): ServiceRecord | "none" | undefined {
  const text = readIfThere(home.serviceRecord);
  if (text === undefined) return undefined;
  let held: unknown;
  try {
    held = (JSON.parse(text) as { service?: unknown }).service;
  } catch {
    held = undefined;
  }
  if (held === "none") return "none";
  const { label, file } = (held ?? {}) as Partial<ServiceRecord>;
  if (
    typeof label === "string" &&
    typeof file === "string" &&
    ownLabel[platform]?.test(label) === true &&
    isAbsolute(file) &&
    basename(file) === fileName(platform, label)
  )
    return { label, file };
  throw new ServiceRefused(
    `${home.serviceRecord} does not name a service this host installs, so the host cannot tell which service is its own. Nothing was changed.`,
  );
}

export function writeServiceRecord(
  home: Home,
  record: ServiceRecord | "none",
): void {
  writeWhole(
    home.serviceRecord,
    `${JSON.stringify({ service: record }, null, 2)}\n`,
  );
}

export type Owned =
  | { kind: "service"; service: Service }
  // Installed with `--no-service`.
  | { kind: "none" }
  // A folder other than the default with no record names no service.
  | { kind: "unrecorded" }
  | { kind: "unsupported" };

// What `uninstall`, `status` and a new `install` act on: only the service the folder's record names, or the default folder's own service when that folder has no record.
export function ownedService(home: Home, place: Place): Owned {
  if (place.platform !== "darwin" && place.platform !== "linux")
    return { kind: "unsupported" };
  const record = readServiceRecord(home, place.platform);
  if (record === "none") return { kind: "none" };
  if (record === undefined && !isDefaultFolder(home.root, place))
    return { kind: "unrecorded" };
  const service = serviceFor(
    place.platform,
    record ?? serviceRecord(home.root, place),
    place,
  );
  return service === undefined
    ? { kind: "unsupported" }
    : { kind: "service", service };
}

export function newService(home: Home, place: Place): Service | undefined {
  return serviceFor(place.platform, serviceRecord(home.root, place), place);
}

export function serviceFor(
  platform: NodeJS.Platform,
  record: ServiceRecord | undefined,
  { uid, run = exec, wait = pause }: Pick<Place, "uid" | "run" | "wait">,
): Service | undefined {
  if (record === undefined) return undefined;
  const { label, file } = record;
  if (platform === "darwin") {
    const domain = `gui/${String(uid)}`;
    const target = `${domain}/${label}`;
    const load = (refusal: string): void => {
      for (let attempt = 1; ; attempt++) {
        if (tried(run, "launchctl", ["bootstrap", domain, file])) return;
        if (attempt === bootstrapTries)
          throw new ServiceRefused(
            `${refusal} Run: launchctl bootstrap ${domain} ${shellQuoted(file)}`,
          );
        wait(bootstrapWaitMs);
      }
    };
    return {
      label,
      file,
      check: () => undefined,
      install(program) {
        writeWhole(file, launchAgent(label, program));
        tried(run, "launchctl", ["bootout", target]);
        load("The service is written but launchd did not load it.");
        return [];
      },
      stop() {
        const failed = failure(run, "launchctl", ["bootout", target]);
        if (
          failed === undefined ||
          (failed.status !== undefined &&
            notLoaded.launchctl.includes(failed.status))
        )
          return;
        throw new ServiceRefused(
          `launchd did not stop the service ${label} (${failed.detail}). Run: launchctl bootout ${target}`,
        );
      },
      start() {
        load("launchd did not load the service again.");
      },
      remove() {
        tried(run, "launchctl", ["bootout", target]);
        rmSync(file, { force: true });
      },
      pid() {
        try {
          return positive(
            /^\s*pid = (\d+)$/m.exec(run("launchctl", ["print", target]))?.[1],
          );
        } catch {
          return undefined;
        }
      },
    };
  }
  if (platform === "linux") {
    return {
      label,
      file,
      check() {
        // Missing `systemctl` and a session with no user manager (a
        // container, `su`) both fail here.
        if (!tried(run, "systemctl", ["--user", "show-environment"]))
          throw new ServiceRefused(
            "This machine has no systemd user manager the host can use (`systemctl --user` fails here), so no service can be installed. The link was not used. Run marfa-connector-host install with the same link and --no-service, then run `marfa-connector-host run` under your own supervisor.",
          );
      },
      install(program) {
        const earlier = readIfThere(file);
        writeWhole(file, systemdService(program));
        try {
          run("systemctl", ["--user", "daemon-reload"]);
          run("systemctl", ["--user", "enable", label]);
          run("systemctl", ["--user", "restart", label]);
        } catch (error) {
          if (earlier === undefined) {
            tried(run, "systemctl", ["--user", "disable", label]);
            rmSync(file, { force: true });
          } else writeWhole(file, earlier);
          tried(run, "systemctl", ["--user", "daemon-reload"]);
          throw new ServiceRefused(
            `This machine is linked, but systemd did not start the service (${error instanceof Error ? error.message : String(error)}). Run \`marfa-connector-host run\` under your own supervisor.`,
          );
        }
        return [
          "To keep the host running while you are logged out, run:",
          '  loginctl enable-linger "$USER"',
        ];
      },
      stop() {
        const failed = failure(run, "systemctl", ["--user", "stop", label]);
        if (
          failed === undefined ||
          (failed.status !== undefined &&
            notLoaded.systemctl.includes(failed.status))
        )
          return;
        throw new ServiceRefused(
          `systemd did not stop the service ${label} (${failed.detail}). Run: systemctl --user stop ${label}`,
        );
      },
      start() {
        if (!tried(run, "systemctl", ["--user", "start", label]))
          throw new ServiceRefused(
            `systemd did not start the service again. Run: systemctl --user start ${label}`,
          );
      },
      remove() {
        tried(run, "systemctl", ["--user", "disable", "--now", label]);
        rmSync(file, { force: true });
        tried(run, "systemctl", ["--user", "daemon-reload"]);
      },
      pid() {
        try {
          return positive(
            run("systemctl", [
              "--user",
              "show",
              "--property=MainPID",
              "--value",
              label,
            ]).trim(),
          );
        } catch {
          return undefined;
        }
      },
    };
  }
  return undefined;
}
