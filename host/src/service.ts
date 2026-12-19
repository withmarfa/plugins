import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readIfThere, writeWhole } from "./files.js";
import { homeFolder, type Home } from "./home.js";
import { installedVersion } from "./update.js";

const launchdLabel = "so.marfa.connector-host";
const systemdUnit = "marfa-connector-host";

export interface Program {
  args: string[];
  // The folder's real path, written into the service file so the host can read back which folder a service runs.
  home: string;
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

const launcher = join("current", "bin", "marfa-connector-host");

// The `current` link, never one version's path, so an update does not rewrite the service file.
export function installedProgram(root: string, moduleUrl: string): Program {
  if (installedVersion(root, moduleUrl) === undefined)
    throw new ServiceRefused(
      `This copy is not a release installed in ${root}, so a service could not start it. Install with --no-service and run \`marfa-connector-host run\` under your own supervisor, or install a release with the installer, host/install.sh.`,
    );
  const real = realpathSync.native(root);
  return { args: [join(real, launcher)], home: real };
}

export function launchAgent(label: string, program: Program): string {
  const strings = (values: string[]): string =>
    values.map((value) => `    <string>${xml(value)}</string>`).join("\n");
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
  <key>EnvironmentVariables</key>
  <dict>
    <key>MARFA_CONNECTOR_HOST_HOME</key>
    <string>${xml(program.home)}</string>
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
  return `[Unit]
Description=Marfa connector host
After=network-online.target

[Service]
ExecStart=${[...program.args, "run"].map(quoted).join(" ")}
Environment=${quoted(`MARFA_CONNECTOR_HOST_HOME=${program.home}`)}
Restart=on-failure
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

// `launchctl bootout` exits 3 (ESRCH) for a label that is not loaded, 112 for "Could not find domain for user gui" (no GUI login, as over SSH) and 113 for "Could not find specified service" (macOS 27); `systemctl stop` exits 5 for a unit systemd does not know (`translate_bus_error_to_exit_status` in systemd's src/systemctl/systemctl-util.c).
const notLoaded: Record<string, number[]> = {
  launchctl: [3, 112, 113],
  systemctl: [5],
};

function stopped(
  run: Exec,
  manager: string,
  label: string,
  file: string,
  args: string[],
): void {
  const failed = failure(run, file, args);
  if (
    failed === undefined ||
    (failed.status !== undefined && notLoaded[file]?.includes(failed.status))
  )
    return;
  throw new ServiceRefused(
    `${manager} did not stop the service ${label} (${failed.detail}). Run: ${[file, ...args].join(" ")}`,
  );
}

export interface Service {
  // The launchd label, or the systemd unit's name.
  label: string;
  file: string;
  // The commands that stop and remove this service by hand.
  byHand: string;
  // `install` asks before it spends the one-time link; `own` when the service this folder owns is this one, which `install` stops itself.
  check(own: boolean): void;
  install(program: Program): string[];
  // Throws `ServiceRefused` when the service manager refuses to stop a service it holds.
  stop(): void;
  start(): void;
  remove(): void;
  pid(): number | undefined;
  // The folder its file runs, `null` when the file does not say, or `undefined` with no file.
  runs(): string | null | undefined;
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

function statIfThere(path: string): { dev: number; ino: number } | undefined {
  try {
    return statSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

// By device and inode, since one file or folder has more than one path (a firmlink under `/System/Volumes/Data` names the same folder); by resolved path only when neither exists.
function samePath(one: string, other: string): boolean {
  const a = statIfThere(one);
  const b = statIfThere(other);
  if (a !== undefined && b !== undefined)
    return a.dev === b.dev && a.ino === b.ino;
  return (
    a === undefined &&
    b === undefined &&
    resolvedFolder(one) === resolvedFolder(other)
  );
}

export interface Place {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  // `HOME`, which the service file goes under.
  userHome: string;
  // The account's home from the password database, which decides the default folder: a host run with another `HOME` is not the default host.
  accountHome: string;
  uid: number;
  run?: Exec;
  wait?: (ms: number) => void;
  // A test names the default folder's label, so it never acts on the real one.
  defaultLabel?: string;
}

// From the account's home alone, as `homeFolder` places it with no variable set: a host whose `HOME`, `XDG_DATA_HOME` or `MARFA_CONNECTOR_HOST_HOME` moves its folder elsewhere is not the default host.
function isDefaultFolder(root: string, place: Place): boolean {
  return samePath(root, homeFolder({}, place.platform, place.accountHome));
}

function labelled(place: Place, label: string): ServiceRecord {
  if (place.platform === "darwin")
    return {
      label,
      file: join(
        place.userHome,
        "Library",
        "LaunchAgents",
        fileName(place.platform, label),
      ),
    };
  const config = place.env["XDG_CONFIG_HOME"];
  const base = config?.startsWith("/")
    ? config
    : join(place.userHome, ".config");
  return { label, file: join(base, "systemd", "user", label) };
}

function defaultService(place: Place): ServiceRecord {
  return labelled(
    place,
    place.defaultLabel ??
      (place.platform === "darwin" ? launchdLabel : `${systemdUnit}.service`),
  );
}

function hashedService(root: string, place: Place): ServiceRecord {
  const hash = createHash("sha256")
    .update(resolvedFolder(root))
    .digest("hex")
    .slice(0, 12);
  return labelled(
    place,
    place.platform === "darwin"
      ? `${launchdLabel}.${hash}`
      : `${systemdUnit}-${hash}.service`,
  );
}

// The default folder's service is `so.marfa.connector-host` (`marfa-connector-host.service`); any other folder's adds a hash of its resolved path, so hosts in different folders never share a service.
export function serviceRecord(
  root: string,
  place: Place,
): ServiceRecord | undefined {
  if (place.platform !== "darwin" && place.platform !== "linux")
    return undefined;
  return isDefaultFolder(root, place)
    ? defaultService(place)
    : hashedService(root, place);
}

function byHand(
  platform: NodeJS.Platform,
  uid: number,
  { label, file }: ServiceRecord,
): string {
  const target = `gui/${String(uid)}/${label}`;
  const removed = `rm -f ${shellQuoted(file)}`;
  // Another host, such as the owner's own beside a test HOME, can hold the label, so the job is stopped only when it was loaded from this file.
  return platform === "darwin"
    ? `[ "$(launchctl print ${target} 2>/dev/null | sed -n 's/^[[:space:]]*path = //p')" = ${shellQuoted(file)} ] && launchctl bootout ${target}; ${removed}`
    : `[ "$(systemctl --user show --property=FragmentPath --value ${label})" = ${shellQuoted(file)} ] && systemctl --user disable --now ${label}; ${removed}; systemctl --user daemon-reload`;
}

function fromXml(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function unquoted(text: string): string {
  return text.replace(
    /\\(.)|%%|\$\$/g,
    (whole, escaped: string | undefined) => escaped ?? whole.charAt(0),
  );
}

function launcherFolder(path: string): string | undefined {
  const suffix = `/${launcher}`;
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) : undefined;
}

// A file written before every one named `MARFA_CONNECTOR_HOST_HOME` names the folder only in the program it starts.
function servedFolder(
  platform: NodeJS.Platform,
  file: string,
): string | null | undefined {
  const text = readIfThere(file);
  if (text === undefined) return undefined;
  const quotedValue = String.raw`"((?:[^"\\]|\\.)*)"`;
  const [home, program, decode] =
    platform === "darwin"
      ? [
          /<key>MARFA_CONNECTOR_HOST_HOME<\/key>\s*<string>([^<]*)<\/string>/,
          /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/,
          fromXml,
        ]
      : [
          new RegExp(
            String.raw`^Environment="MARFA_CONNECTOR_HOST_HOME=((?:[^"\\]|\\.)*)"$`,
            "m",
          ),
          new RegExp(`^ExecStart=${quotedValue}`, "m"),
          unquoted,
        ];
  const named = home.exec(text)?.[1];
  if (named !== undefined) return decode(named);
  const started = program.exec(text)?.[1];
  return (
    (started === undefined ? undefined : launcherFolder(decode(started))) ??
    null
  );
}

function readServiceRecord(
  home: Home,
  place: Place,
): ServiceRecord | "none" | "unreadable" | undefined {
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
    (ownLabel[place.platform]?.test(label) === true ||
      label === place.defaultLabel) &&
    isAbsolute(file) &&
    basename(file) === fileName(place.platform, label)
  )
    return { label, file };
  return "unreadable";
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
  // No record, and not the default folder, or the default folder with no service file to show its service runs it.
  | { kind: "unrecorded" }
  // The host cannot tell that the service it would act on is its own; `reason` says why.
  | { kind: "refused"; reason: string }
  | { kind: "unsupported" };

const again = "run the command again";

// Unreadable or looping paths make the service unknown, not a crash: the owner fixes the path and runs the command again.
const unreadable = new Set(["EACCES", "EPERM", "ELOOP"]);

// A host acts on a service only when its `service.json` names it, or it is the default folder with no record, and the service's own file says it runs this folder. Labels are global and `service.json` moves with a copied, restored or renamed folder, so neither is enough alone. The one service acted on with no file to read is the one the record names when it is this folder's own label: the file of a service this folder installed is gone. Every refusal names a way out the owner can take.
export function ownedService(home: Home, place: Place): Owned {
  try {
    return judged(home, place);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === undefined || !unreadable.has(code)) throw error;
    return {
      kind: "refused",
      reason: `The host could not read what tells it which service is its own (${(error as Error).message}). Fix that path, then ${again}.`,
    };
  }
}

function judged(home: Home, place: Place): Owned {
  const expected = serviceRecord(home.root, place);
  if (expected === undefined) return { kind: "unsupported" };
  const record = readServiceRecord(home, place);
  const steps = (service: ServiceRecord): string =>
    byHand(place.platform, place.uid, service);
  if (record === "unreadable")
    return {
      kind: "refused",
      reason: `${home.serviceRecord} does not name a service this host installs, so the host cannot tell which service is its own. To go on, delete ${home.serviceRecord} and ${again}.`,
    };
  const stray = (owned: Owned): Owned =>
    strayService(home, place, owned) ?? owned;
  if (record === "none") return stray({ kind: "none" });
  if (record === undefined && !isDefaultFolder(home.root, place))
    return stray({ kind: "unrecorded" });
  const named = record ?? expected;
  const own = (): Owned => {
    const service = serviceFor(place.platform, named, place);
    return service === undefined
      ? { kind: "unsupported" }
      : stray({ kind: "service", service });
  };
  const folder = servedFolder(place.platform, named.file);
  if (folder === undefined) {
    if (record === undefined) return stray({ kind: "unrecorded" });
    if (named.label === expected.label)
      return heldElsewhere(home, place, named, steps(named)) ?? own();
    return {
      kind: "refused",
      reason: `${home.serviceRecord} names the service ${named.label}, but this folder's service is ${expected.label} and ${named.file} is gone, so the host cannot tell which folder ${named.label} runs. If this folder was copied or moved here, stop ${named.label} if it still runs (${place.platform === "darwin" ? `launchctl bootout gui/${String(place.uid)}/${named.label}` : `systemctl --user disable --now ${named.label}`}), then delete ${home.serviceRecord} and ${again}.`,
    };
  }
  if (folder === null)
    return {
      kind: "refused",
      reason: `${named.file} does not say which folder the service ${named.label} runs, so the host cannot tell whether it is this folder's, ${home.root}. If no host should run as ${named.label}, remove it yourself, then ${again}: ${steps(named)}`,
    };
  if (samePath(folder, home.root)) return own();
  const ways =
    statIfThere(folder) === undefined
      ? `If you moved this host from ${folder}, move it back and uninstall it there. If no host should run as ${named.label}, remove it yourself, then ${again}: ${steps(named)}`
      : `${record === undefined ? "" : `If this folder is a copy of that host, delete ${home.serviceRecord} and ${again}, or delete this folder; that host keeps its service. `}If no host should run as ${named.label}, remove it yourself, then ${again}: ${steps(named)}`;
  return {
    kind: "refused",
    reason: `The service ${named.label} (${named.file}) runs the host in ${folder}, not the one in this folder, ${home.root}. ${ways}`,
  };
}

// The record's own label whose file is gone, while the service manager holds a job of that label the host cannot tell is the one it installed.
function heldElsewhere(
  home: Home,
  place: Place,
  { label, file }: ServiceRecord,
  steps: string,
): Owned | undefined {
  const run = place.run ?? exec;
  const gone = `${home.serviceRecord} names the service ${label}, but its file ${file} is gone`;
  const otherHost = `If another host runs as ${label}, delete ${home.serviceRecord} and ${again}.`;
  if (place.platform === "darwin") {
    if (
      !tried(run, "launchctl", ["print", `gui/${String(place.uid)}/${label}`])
    )
      return undefined;
    return {
      kind: "refused",
      reason: `${gone} and launchd has a job named ${label}, so the host cannot tell whether that job is this folder's. ${otherHost} If no host should run as ${label}, remove it yourself, then ${again}: ${steps}`,
    };
  }
  const fragment = fragmentPath(run, label);
  if (fragment === "" || samePath(fragment, file)) return undefined;
  return {
    kind: "refused",
    reason: `${gone} and systemd knows the unit ${label} from ${fragment}, so that unit is not this folder's. ${otherHost} If no host should run as ${label}, run systemctl --user disable --now ${label}, remove ${fragment}, run systemctl --user daemon-reload, then ${again}.`,
  };
}

function fragmentPath(run: Exec, label: string): string {
  try {
    return run("systemctl", [
      "--user",
      "show",
      "--property=FragmentPath",
      "--value",
      label,
    ]).trim();
  } catch {
    return "";
  }
}

// A service file at this folder's default or hashed label that runs this folder but is not the one it owns, such as one an install before every host had its own label wrote: acting beside it, or deleting the folder it runs, would leave it running a folder that is gone.
function strayService(
  home: Home,
  place: Place,
  owned: Owned,
): Owned | undefined {
  const ownFile = owned.kind === "service" ? owned.service.file : undefined;
  for (const candidate of [
    defaultService(place),
    hashedService(home.root, place),
  ]) {
    if (candidate.file === ownFile) continue;
    const folder = servedFolder(place.platform, candidate.file);
    if (typeof folder === "string" && samePath(folder, home.root))
      return {
        kind: "refused",
        reason: `${candidate.file} runs the host in this folder, ${home.root}, as the service ${candidate.label}, which ${home.serviceRecord} does not name. Nothing is changed while it runs this folder. If a host was moved out of this folder, move it back and uninstall it here. If no host should run as ${candidate.label}, remove it yourself, then ${again}: ${byHand(place.platform, place.uid, candidate)}`,
      };
  }
  return undefined;
}

// `install` writes a service file only where there is none, or where the service this folder owns already is; a file there that runs this folder is refused by `ownedService` before this.
export function claimRefusal(
  next: Service,
  owned: Owned,
  home: Home,
): string | undefined {
  if (owned.kind === "service" && owned.service.file === next.file)
    return undefined;
  const folder = next.runs();
  if (folder === undefined) return undefined;
  const runs =
    folder === null
      ? "does not say which folder it runs"
      : `runs the host in ${folder}`;
  return `${next.file} already holds the service ${next.label}, which ${home.serviceRecord} does not name, and it ${runs}. If no host should run as ${next.label}, remove it yourself, then ${again}: ${next.byHand}`;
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
  const manual = byHand(platform, uid, record);
  const restore = (earlier: string | undefined): string => {
    if (earlier === undefined) {
      rmSync(file, { force: true });
      return `${file} was removed`;
    }
    writeWhole(file, earlier);
    return `${file} was put back as it was`;
  };
  if (platform === "darwin") {
    const domain = `gui/${String(uid)}`;
    const target = `${domain}/${label}`;
    const loaded = (): boolean => tried(run, "launchctl", ["print", target]);
    const load = (): Failure | undefined => {
      for (let attempt = 1; ; attempt++) {
        const failed = failure(run, "launchctl", ["bootstrap", domain, file]);
        if (failed === undefined || attempt === bootstrapTries) return failed;
        wait(bootstrapWaitMs);
      }
    };
    return {
      label,
      file,
      byHand: manual,
      runs: () => servedFolder(platform, file),
      // The exit status of `print` says only whether the label is loaded; which folder it runs is read from its file, never from `print`.
      check(own) {
        const printed = failure(run, "launchctl", ["print", target]);
        if (printed?.status === 112)
          throw new ServiceRefused(
            `launchd has no GUI session for this user (${printed.detail}), as over SSH, and a LaunchAgent loads only in a logged-in session. The link was not used. Log in to this Mac and run the command again, or run marfa-connector-host install with the same link and --no-service, then run \`marfa-connector-host run\` under your own supervisor.`,
          );
        if (!own && printed === undefined)
          throw new ServiceRefused(
            `launchd already has a job named ${label}, and no service file says that job runs this folder. If no host should run as ${label}, run launchctl bootout ${target}, then run the command again. The link was not used.`,
          );
      },
      // `install` has already stopped the service this folder owns; the label may be loaded by a host this one cannot tell is its own, which `bootstrap` then refuses.
      install(program) {
        const earlier = readIfThere(file);
        writeWhole(file, launchAgent(label, program));
        const failed = load();
        if (failed === undefined) return [];
        const undone = restore(earlier);
        throw new ServiceRefused(
          `This machine is linked, but launchd did not load the service ${label} (${failed.detail}), so ${undone}. ${loaded() ? `launchd already has a job named ${label}: if no host should run as ${label}, run launchctl bootout ${target} first. ` : ""}Install again with a new link, or run \`marfa-connector-host run\` under your own supervisor.`,
        );
      },
      stop() {
        stopped(run, "launchd", label, "launchctl", ["bootout", target]);
      },
      start() {
        if (load() !== undefined)
          throw new ServiceRefused(
            `launchd did not load the service again. Run: launchctl bootstrap ${domain} ${shellQuoted(file)}`,
          );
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
      byHand: manual,
      runs: () => servedFolder(platform, file),
      check() {
        // Missing `systemctl` and a session with no user manager (a
        // container, `su`) both fail here.
        if (!tried(run, "systemctl", ["--user", "show-environment"]))
          throw new ServiceRefused(
            "This machine has no systemd user manager the host can use (`systemctl --user` fails here), so no service can be installed. The link was not used. Run marfa-connector-host install with the same link and --no-service, then run `marfa-connector-host run` under your own supervisor.",
          );
        // A unit of this name in another folder of the search path would be shadowed by this file, and `restart` would then stop the job it runs.
        const fragment = fragmentPath(run, label);
        if (fragment !== "" && !samePath(fragment, file))
          throw new ServiceRefused(
            `systemd already knows the unit ${label} from ${fragment}, not from ${file}. If no host should run as ${label}, run systemctl --user disable --now ${label}, remove ${fragment}, run systemctl --user daemon-reload, then run the command again.`,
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
          if (earlier === undefined)
            tried(run, "systemctl", ["--user", "disable", label]);
          const undone = restore(earlier);
          tried(run, "systemctl", ["--user", "daemon-reload"]);
          throw new ServiceRefused(
            `This machine is linked, but systemd did not start the service ${label} (${error instanceof Error ? error.message : String(error)}), so ${undone}. Install again with a new link, or run \`marfa-connector-host run\` under your own supervisor.`,
          );
        }
        return [
          "To keep the host running while you are logged out, run:",
          '  loginctl enable-linger "$USER"',
        ];
      },
      stop() {
        stopped(run, "systemd", label, "systemctl", ["--user", "stop", label]);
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
