import { execFileSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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

export function launchAgent(program: Program): string {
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
  <string>${launchdLabel}</string>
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

function shellQuoted(value: string): string {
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

// The service's label and file name are fixed, so another host of the same user (another `HOME`, another `MARFA_CONNECTOR_HOST_HOME`, or one installed with `--no-service`) finds the same name. A host acts only on a service that runs its own program, loaded from its own file.
export interface Service {
  name: string;
  file: string;
  // `install` asks before it spends the one-time link.
  check(): void;
  install(program: Program): string[];
  installed(): boolean;
  other(): string | undefined;
  stop(): void;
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

// `launchctl print` gives a plist's path with symlinks resolved, also after the file was deleted.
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
  if (key("LoadState") !== "loaded") return undefined;
  return {
    path: key("FragmentPath"),
    program: / path=(.*?) ; argv\[\]=/.exec(key("ExecStart") ?? "")?.[1],
    pid: positive(key("MainPID")),
  };
}

function ownership(
  name: string,
  file: string,
  root: string,
  job: () => Job | undefined,
  fileProgram: () => string | undefined,
): {
  installed: () => boolean;
  other: () => string | undefined;
  loadedOwn: () => Job | undefined;
  refuseOther: () => void;
} {
  const program = hostProgram(root);
  const ours = (found: string | undefined): boolean =>
    found !== undefined && samePath(found, program);
  const installed = (): boolean => ours(fileProgram());
  const stranger = (loaded: Job): string | undefined => {
    const fromOwnFile =
      loaded.path !== undefined && samePath(loaded.path, file);
    // `launchctl print` is not API: a job whose program it does not show is judged by its file.
    if (loaded.program === undefined) {
      if (fromOwnFile && installed()) return undefined;
      return loaded.path === undefined
        ? "a service whose program and file could not be read"
        : `another host's service, loaded from ${loaded.path}`;
    }
    if (!ours(loaded.program))
      return `another host's service, which runs ${loaded.program}`;
    if (fromOwnFile) return undefined;
    return `a service that runs this host's program from ${loaded.path ?? "a file that could not be read"}`;
  };
  const other = (): string | undefined => {
    const loaded = job();
    const found = loaded === undefined ? undefined : stranger(loaded);
    if (found !== undefined) return found;
    const written = fileProgram();
    if (written !== undefined && !ours(written))
      return `another host's service, which runs ${written}`;
    return undefined;
  };
  return {
    installed,
    other,
    loadedOwn() {
      const loaded = job();
      return loaded !== undefined && stranger(loaded) === undefined
        ? loaded
        : undefined;
    },
    refuseOther() {
      const found = other();
      if (found !== undefined)
        throw new ServiceRefused(
          `A service named ${name} is already in place: ${found}. Uninstall it first, or install this host with --no-service. The link was not used.`,
        );
    },
  };
}

export function serviceFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  userHome: string,
  uid: number,
  root: string,
  run: Exec = exec,
  wait: (ms: number) => void = pause,
): Service | undefined {
  if (platform === "darwin") {
    const file = join(
      userHome,
      "Library",
      "LaunchAgents",
      `${launchdLabel}.plist`,
    );
    const domain = `gui/${String(uid)}`;
    const target = `${domain}/${launchdLabel}`;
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
    const own = ownership(
      launchdLabel,
      file,
      root,
      () => {
        try {
          return launchdJob(run("launchctl", ["print", target]));
        } catch {
          return undefined;
        }
      },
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
    );
    const stop = (): void => {
      if (own.loadedOwn() !== undefined)
        tried(run, "launchctl", ["bootout", target]);
    };
    return {
      name: launchdLabel,
      file,
      check: own.refuseOther,
      installed: own.installed,
      other: own.other,
      install(program) {
        writeWhole(file, launchAgent(program));
        stop();
        load("The service is written but launchd did not load it.");
        return [];
      },
      stop,
      start() {
        load("launchd did not load the service again.");
      },
      remove() {
        stop();
        if (own.installed()) rmSync(file, { force: true });
      },
      pid: () => own.loadedOwn()?.pid,
    };
  }
  if (platform === "linux") {
    const config = env["XDG_CONFIG_HOME"];
    const base = config?.startsWith("/") ? config : join(userHome, ".config");
    const file = join(base, "systemd", "user", systemdUnit);
    const own = ownership(
      systemdUnit,
      file,
      root,
      () => {
        try {
          return systemdJob(
            run("systemctl", [
              "--user",
              "show",
              "--property=LoadState,FragmentPath,ExecStart,MainPID",
              systemdUnit,
            ]),
          );
        } catch {
          return undefined;
        }
      },
      () => {
        const first = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(
          readIfThere(file) ?? "",
        )?.[1];
        return first === undefined ? undefined : unquoted(first);
      },
    );
    return {
      name: systemdUnit,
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
      install(program) {
        const earlier = readIfThere(file);
        writeWhole(file, systemdService(program));
        try {
          run("systemctl", ["--user", "daemon-reload"]);
          run("systemctl", ["--user", "enable", systemdUnit]);
          run("systemctl", ["--user", "restart", systemdUnit]);
        } catch (error) {
          if (earlier === undefined) {
            tried(run, "systemctl", ["--user", "disable", systemdUnit]);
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
        if (own.loadedOwn() !== undefined)
          tried(run, "systemctl", ["--user", "stop", systemdUnit]);
      },
      start() {
        if (!tried(run, "systemctl", ["--user", "start", systemdUnit]))
          throw new ServiceRefused(
            `systemd did not start the service again. Run: systemctl --user start ${systemdUnit}`,
          );
      },
      remove() {
        if (
          own.loadedOwn() !== undefined ||
          (own.installed() && own.other() === undefined)
        )
          tried(run, "systemctl", ["--user", "disable", "--now", systemdUnit]);
        if (!own.installed()) return;
        rmSync(file, { force: true });
        tried(run, "systemctl", ["--user", "daemon-reload"]);
      },
      pid: () => own.loadedOwn()?.pid,
    };
  }
  return undefined;
}
