import { execFileSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { readIfThere, writeWhole } from "./files.js";
import { installedVersion } from "./update.js";

export const launchdLabel = "so.marfa.connector-host";
export const systemdUnit = "marfa-connector-host.service";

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

// The `current` link, never one version's path, so an update does not rewrite the service file. It is also what tells one host's service from another's.
export function hostProgram(root: string): string {
  return join(root, "current", "bin", "marfa-connector-host");
}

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
    args: [hostProgram(root)],
    home: chosen === undefined || chosen === "" ? undefined : root,
  };
}

export function launchAgent(
  program: Program,
  label: string = launchdLabel,
): string {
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
    stdio: ["ignore", "pipe", "ignore"],
  });

export class ServiceRefused extends Error {
  override name = "ServiceRefused";
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function shellQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// launchd can refuse `bootstrap` for a moment just after `bootout`, with "Bootstrap failed: 5: Input/output error".
const bootstrapTries = 5;
const bootstrapWaitMs = 1_000;

function tried(run: Exec, file: string, args: string[]): boolean {
  try {
    run(file, args);
    return true;
  } catch {
    return false;
  }
}

// The service's label and file name are fixed, so another host of the same user (another `HOME`, another `MARFA_CONNECTOR_HOST_HOME`, or one installed with `--no-service`) finds the same name. A host acts only on a job that the service manager's own record shows running its program, loaded from its own file: never on the file alone.
export interface Service {
  name: string;
  file: string;
  // `install` asks before it spends the one-time link.
  check(): void;
  install(program: Program): string[];
  installed(): boolean;
  other(): string | undefined;
  usesFolder(): { what: string; certain: boolean } | undefined;
  // Unloads this host's own job; true only when it had a process, which `start` starts again.
  stop(): boolean;
  start(): void;
  remove(): void;
  pid(): number | undefined;
}

interface Job {
  path: string | undefined;
  program: string | undefined;
  pid: number | undefined;
}

function positive(text: string | undefined): number | undefined {
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

// `launchctl print` (macOS 27) gives a plist's path with symlinks resolved, also after the file was deleted.
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b) || real(a) === real(b);
}

function inside(path: string, folder: string): boolean {
  return [
    [resolve(path), resolve(folder)],
    [real(path), real(folder)],
  ].some(
    ([one = "", root = ""]) =>
      one === root ||
      one.startsWith(root.endsWith(sep) ? root : `${root}${sep}`),
  );
}

function unxml(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function unquoted(text: string): string {
  return text
    .replace(/\\(.)/g, "$1")
    .replaceAll("%%", "%")
    .replaceAll("$$", "$");
}

function launchdJob(print: string): Job {
  // Top-level keys sit one tab in; nested blocks such as `endpoints` have their own `path`.
  const key = (name: string): string | undefined =>
    new RegExp(`^\\t${name} = (.+)$`, "m").exec(print)?.[1];
  return {
    path: key("path"),
    program: key("program"),
    pid: positive(key("pid")),
  };
}

function systemdJob(show: string): Job | undefined {
  const key = (name: string): string | undefined =>
    new RegExp(`^${name}=(.*)$`, "m").exec(show)?.[1];
  const pid = positive(key("MainPID"));
  // A running unit whose file was removed is `not-found` with its `MainPID` (systemd 256).
  if (key("LoadState") !== "loaded" && pid === undefined) return undefined;
  const path = key("FragmentPath");
  return {
    path: path === "" ? undefined : path,
    program: / path=(.*?) ; argv\[\]=/.exec(key("ExecStart") ?? "")?.[1],
    pid,
  };
}

type Judged =
  { kind: "own"; job: Job } | { kind: "other"; job: Job; what: string };
type Loaded = { kind: "none" } | Judged;

interface Manager {
  // What prints a job, for a person to read.
  shows: string;
  read(name: string): Job | undefined;
  unloadCommand(name: string): string;
}

function ownership(
  name: string,
  file: string,
  root: string,
  manager: Manager,
  fileProgram: () => string | undefined,
  // Read for the folder too: the real host's names when a test gives the service another.
  names: string[],
) {
  const program = hostProgram(root);
  const ours = (found: string | undefined): boolean =>
    found !== undefined && samePath(found, program);
  const judge = (named: string, job: Job): Judged => {
    const from = job.path ?? `a file ${manager.shows} does not show`;
    // `launchctl print` is not API: a job whose program it does not show could be any host's, so it is never this host's.
    if (job.program === undefined)
      return {
        kind: "other",
        job,
        what: `a service whose program ${manager.shows} does not show, loaded from ${from} (to unload it yourself, run: ${manager.unloadCommand(named)})`,
      };
    if (!ours(job.program))
      return {
        kind: "other",
        job,
        what: `another host's service, which runs ${job.program}`,
      };
    if (named === name && job.path !== undefined && samePath(job.path, file))
      return { kind: "own", job };
    return {
      kind: "other",
      job,
      what: `a service that runs this host's program from ${from}`,
    };
  };
  const loaded = (): Loaded => {
    const job = manager.read(name);
    return job === undefined ? { kind: "none" } : judge(name, job);
  };
  const fileOurs = (): boolean => ours(fileProgram());
  const other = (): string | undefined => {
    const found = loaded();
    if (found.kind === "other") return found.what;
    if (found.kind === "own") return undefined;
    const written = fileProgram();
    return written !== undefined && !ours(written)
      ? `another host's service, which runs ${written}`
      : undefined;
  };
  return {
    loaded,
    fileOurs,
    other,
    installed: (): boolean => {
      const found = loaded();
      return found.kind === "own" || (found.kind === "none" && fileOurs());
    },
    usesFolder: (): { what: string; certain: boolean } | undefined => {
      for (const named of names) {
        const job = manager.read(named);
        if (job === undefined) continue;
        const found = judge(named, job);
        if (found.kind === "own") continue;
        if (job.program === undefined)
          return { what: `${named}, ${found.what}`, certain: false };
        if (inside(job.program, root))
          return { what: `${named}, ${found.what}`, certain: true };
      }
      return undefined;
    },
    refuseOther: (): void => {
      const found = other();
      if (found !== undefined)
        throw new ServiceRefused(
          `A service named ${name} is already in place: ${found}. Uninstall it first, or install this host with --no-service. The link was not used.`,
        );
    },
  };
}

// For tests only: a label of their own, so a test never acts on the real host's service.
export const serviceLabelVariable = "MARFA_CONNECTOR_HOST_SERVICE_LABEL";

function chosenLabel(env: NodeJS.ProcessEnv): string | undefined {
  const chosen = env[serviceLabelVariable];
  if (chosen === undefined || chosen === "") return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(chosen))
    throw new ServiceRefused(
      `${serviceLabelVariable} holds only letters, digits, dots and hyphens.`,
    );
  return chosen;
}

// Longer than the 70 seconds the service gives `run` to stop.
export const runEndsMs = 75_000;
// `systemctl stop` and `disable --now` return once the unit's process has exited (systemd 256); this allows for a record that lags.
const systemdGoneMs = 4_000;
const goneCheckMs = 500;

function untilGone(
  gone: () => boolean,
  wait: (ms: number) => void,
  now: () => number,
  ms: number,
): boolean {
  const until = now() + ms;
  for (;;) {
    if (gone()) return true;
    if (now() >= until) return false;
    wait(goneCheckMs);
  }
}

export function serviceFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  userHome: string,
  uid: number,
  root: string,
  run: Exec = exec,
  wait: (ms: number) => void = pause,
  now: () => number = () => performance.now(),
): Service | undefined {
  const chosen = chosenLabel(env);
  if (platform === "darwin") {
    const label = chosen ?? launchdLabel;
    const file = join(userHome, "Library", "LaunchAgents", `${label}.plist`);
    const domain = `gui/${String(uid)}`;
    const target = (name: string): string => `${domain}/${name}`;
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
    const manager: Manager = {
      shows: "launchctl print",
      read(name) {
        try {
          return launchdJob(run("launchctl", ["print", target(name)]));
        } catch {
          return undefined;
        }
      },
      unloadCommand: (name) => `launchctl bootout ${target(name)}`,
    };
    const own = ownership(
      label,
      file,
      root,
      manager,
      () => {
        const text = readIfThere(file);
        const first =
          text === undefined
            ? undefined
            : /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
                text,
              )?.[1];
        return first === undefined ? undefined : unxml(first);
      },
      [...new Set([label, launchdLabel])],
    );
    // `launchctl bootout` answers before the job's process exits, and `launchctl print` lists the job until it does (macOS 27.0.1).
    const stop = (): boolean => {
      const found = own.loaded();
      if (found.kind !== "own") return false;
      const running = found.job.pid !== undefined;
      const bootedOut = tried(run, "launchctl", ["bootout", target(label)]);
      if (
        untilGone(() => manager.read(label) === undefined, wait, now, runEndsMs)
      )
        return running;
      const still = `launchd still lists ${target(label)} ${String(runEndsMs / 1_000)} seconds after launchctl bootout, so nothing more was changed.`;
      const left = own.loaded();
      if (left.kind === "other")
        throw new ServiceRefused(
          `${still} ${label} is now ${left.what}, so this host started nothing.`,
        );
      if (!bootedOut && left.kind === "own")
        throw new ServiceRefused(
          `${still} launchctl bootout failed, so ${label} is still loaded. Run: launchctl bootout ${target(label)}`,
        );
      if (!running || !own.fileOurs())
        throw new ServiceRefused(
          `${still} Run: launchctl bootout ${target(label)}`,
        );
      try {
        load("launchd did not load the service again.");
      } catch {
        throw new ServiceRefused(
          `${still} launchd did not load the service again while it was listed. Once launchctl print ${target(label)} finds nothing, run: launchctl bootstrap ${domain} ${shellQuoted(file)}`,
        );
      }
      throw new ServiceRefused(`${still} The service was started again.`);
    };
    return {
      name: label,
      file,
      check: own.refuseOther,
      installed: own.installed,
      other: own.other,
      usesFolder: own.usesFolder,
      install(program) {
        writeWhole(file, launchAgent(program, label));
        stop();
        load("The service is written but launchd did not load it.");
        return [];
      },
      stop,
      start() {
        load("launchd did not load the service again.");
      },
      remove() {
        if (own.loaded().kind === "other") return;
        stop();
        if (own.fileOurs()) rmSync(file, { force: true });
      },
      pid() {
        const found = own.loaded();
        return found.kind === "own" ? found.job.pid : undefined;
      },
    };
  }
  if (platform === "linux") {
    const unit = chosen === undefined ? systemdUnit : `${chosen}.service`;
    const config = env["XDG_CONFIG_HOME"];
    const base = config?.startsWith("/") ? config : join(userHome, ".config");
    const file = join(base, "systemd", "user", unit);
    const manager: Manager = {
      shows: "systemctl show",
      read(name) {
        try {
          return systemdJob(
            run("systemctl", [
              "--user",
              "show",
              "--property=LoadState,FragmentPath,ExecStart,MainPID",
              name,
            ]),
          );
        } catch {
          return undefined;
        }
      },
      unloadCommand: (name) => `systemctl --user disable --now ${name}`,
    };
    const own = ownership(
      unit,
      file,
      root,
      manager,
      () => {
        const first = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(
          readIfThere(file) ?? "",
        )?.[1];
        return first === undefined ? undefined : unquoted(first);
      },
      [...new Set([unit, systemdUnit])],
    );
    const stopped = (): boolean =>
      untilGone(
        () => manager.read(unit)?.pid === undefined,
        wait,
        now,
        systemdGoneMs,
      );
    return {
      name: unit,
      file,
      check() {
        // Missing `systemctl` and a session with no user manager (a
        // container, `su`) both fail here.
        if (!tried(run, "systemctl", ["--user", "show-environment"]))
          throw new ServiceRefused(
            "This machine has no systemd user manager the host can use (`systemctl --user` fails here), so no service can be installed. The link was not used. Run marfa-connector-host install with the same link and --no-service, then run `marfa-connector-host run` under your own supervisor.",
          );
        own.refuseOther();
      },
      installed: own.installed,
      other: own.other,
      usesFolder: own.usesFolder,
      install(program) {
        const earlier = readIfThere(file);
        writeWhole(file, systemdService(program));
        try {
          run("systemctl", ["--user", "daemon-reload"]);
          run("systemctl", ["--user", "enable", unit]);
          run("systemctl", ["--user", "restart", unit]);
        } catch (error) {
          if (earlier === undefined) {
            tried(run, "systemctl", ["--user", "disable", unit]);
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
        const found = own.loaded();
        if (found.kind !== "own") return false;
        tried(run, "systemctl", ["--user", "stop", unit]);
        if (!stopped())
          throw new ServiceRefused(
            `systemd still runs ${unit} after systemctl --user stop, so nothing more was changed. Run: systemctl --user stop ${unit}`,
          );
        return found.job.pid !== undefined;
      },
      start() {
        if (!tried(run, "systemctl", ["--user", "start", unit]))
          throw new ServiceRefused(
            `systemd did not start the service again. Run: systemctl --user start ${unit}`,
          );
      },
      remove() {
        if (!own.installed()) return;
        tried(run, "systemctl", ["--user", "disable", "--now", unit]);
        if (!stopped())
          throw new ServiceRefused(
            `systemd still runs ${unit} after systemctl --user disable --now, so nothing more was changed. Run: systemctl --user disable --now ${unit}`,
          );
        const removing = own.fileOurs();
        if (removing) rmSync(file, { force: true });
        tried(run, "systemctl", ["--user", "daemon-reload"]);
        if (own.loaded().kind === "own")
          throw new ServiceRefused(
            `systemd still has ${unit} loaded after ${removing ? "its file was removed and " : ""}systemctl --user daemon-reload. Run: systemctl --user daemon-reload`,
          );
      },
      pid() {
        const found = own.loaded();
        return found.kind === "own" ? found.job.pid : undefined;
      },
    };
  }
  return undefined;
}
