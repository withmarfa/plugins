// A stand-in for `launchctl` and `systemctl` that keeps its jobs in a file, so a test sees a job really unloaded or still there. Tests call `fakeManagers().run` in-process; the command line finds `launchctl` and `systemctl` in `bin`, which run this file.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface FakeJob {
  path: string;
  program?: string;
  pid?: number;
  // Prints left before a booted-out job leaves `launchctl print`.
  leaving?: number;
}

interface State {
  jobs: Record<string, FakeJob>;
  // Prints a booted-out job stays listed for, by label: a process slow to exit.
  slow: Record<string, number>;
  // Units systemd finds on `daemon-reload`, by name.
  units: Record<string, string>;
  refuse: string[];
  acted: string[];
}

function load(file: string): State {
  return JSON.parse(readFileSync(file, "utf8")) as State;
}

function save(file: string, state: State): void {
  writeFileSync(file, JSON.stringify(state));
}

// `launchctl print` gives a plist's path with symlinks resolved.
export function printedPath(file: string): string {
  return join(realpathSync(dirname(file)), basename(file));
}

function unxml(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function plistProgram(text: string): string | undefined {
  const first =
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
      text,
    )?.[1];
  return first === undefined ? undefined : unxml(first);
}

function unitProgram(text: string): string | undefined {
  const first = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(text)?.[1];
  return first
    ?.replace(/\\(.)/g, "$1")
    .replaceAll("%%", "%")
    .replaceAll("$$", "$");
}

class Failed extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function launchctl(state: State, args: string[]): string {
  const [verb, target = "", file = ""] = args;
  const label = target.slice(target.lastIndexOf("/") + 1);
  const job = state.jobs[label];
  if (verb === "print") {
    if (job?.leaving === 0) Reflect.deleteProperty(state.jobs, label);
    else if (job?.leaving !== undefined) job.leaving -= 1;
    if (state.jobs[label] === undefined || job === undefined)
      throw new Failed(`Could not find service "${label}"`, 113);
    return `${target} = {\n\tactive count = 1\n\tpath = ${job.path}\n\ttype = LaunchAgent\n\tstate = ${job.leaving !== undefined ? "SIGTERMed" : job.pid === undefined ? "not running" : "running"}\n\n${job.program === undefined ? "" : `\tprogram = ${job.program}\n\targuments = {\n\t\t${job.program}\n\t\trun\n\t}\n`}\n${job.pid === undefined ? "" : `\tpid = ${String(job.pid)}\n`}\tendpoints = {\n\t\tpath = /elsewhere\n\t}\n}\n`;
  }
  state.acted.push(["launchctl", ...args].join(" "));
  if (verb === "bootout") {
    if (job === undefined)
      throw new Failed("Boot-out failed: 3: No such process", 3);
    if (state.refuse.includes(label))
      throw new Failed("Boot-out failed: 5: Input/output error", 5);
    const slow = state.slow[label];
    if (slow !== undefined && job.pid !== undefined) job.leaving ??= slow;
    else Reflect.deleteProperty(state.jobs, label);
    return "";
  }
  if (verb === "bootstrap") {
    const text = readFileSync(file, "utf8");
    const named = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(
      text,
    )?.[1];
    if (named === undefined || state.jobs[named] !== undefined)
      throw new Failed("Bootstrap failed: 5: Input/output error", 5);
    const program = plistProgram(text);
    state.jobs[named] = {
      path: printedPath(file),
      ...(program === undefined ? {} : { program }),
      pid: 4242,
    };
    return "";
  }
  throw new Failed(`Unrecognized subcommand: ${String(verb)}`, 64);
}

function systemctl(state: State, args: string[]): string {
  const [, verb] = args;
  const unit = args.at(-1) ?? "";
  const job = state.jobs[unit];
  if (verb === "show-environment") return "PATH=/usr/bin\n";
  if (verb === "show") {
    if (job === undefined)
      return "LoadState=not-found\nFragmentPath=\nMainPID=0\nExecStart=\n";
    const program =
      job.program === undefined
        ? ""
        : `{ path=${job.program} ; argv[]=${job.program} run ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;
    return `LoadState=${existsSync(job.path) ? "loaded" : "not-found"}\nFragmentPath=${job.path}\nMainPID=${String(job.pid ?? 0)}\nExecStart=${program}\n`;
  }
  state.acted.push(["systemctl", ...args].join(" "));
  if (verb === "daemon-reload") {
    for (const [name, found] of Object.entries(state.jobs)) {
      if (existsSync(found.path)) {
        const program = unitProgram(readFileSync(found.path, "utf8"));
        state.jobs[name] = {
          path: found.path,
          ...(program === undefined ? {} : { program }),
          ...(found.pid === undefined ? {} : { pid: found.pid }),
        };
      } else if (found.pid === undefined)
        Reflect.deleteProperty(state.jobs, name);
    }
    for (const [name, path] of Object.entries(state.units))
      if (state.jobs[name] === undefined && existsSync(path)) {
        const program = unitProgram(readFileSync(path, "utf8"));
        state.jobs[name] = {
          path,
          ...(program === undefined ? {} : { program }),
        };
      }
    return "";
  }
  if (job === undefined)
    throw new Failed(`Unit ${unit} could not be found.`, 5);
  if (verb === "stop" || (verb === "disable" && args.includes("--now"))) {
    if (state.refuse.includes(unit))
      throw new Failed(`Failed to stop ${unit}: Access denied`, 1);
    Reflect.deleteProperty(job, "pid");
    return "";
  }
  if (verb === "start" || verb === "restart") {
    job.pid = 4343;
    return "";
  }
  return "";
}

export function answer(
  stateFile: string,
  manager: string,
  args: string[],
): string {
  const state = load(stateFile);
  try {
    return manager === "launchctl"
      ? launchctl(state, args)
      : systemctl(state, args);
  } finally {
    save(stateFile, state);
  }
}

export interface FakeManagers {
  run: (file: string, args: string[]) => string;
  // A folder holding `launchctl` and `systemctl`, to put first on `PATH`.
  bin: string;
  stateFile: string;
  acted: () => string[];
  clearActed: () => void;
  jobs: () => Record<string, FakeJob>;
  load: (name: string, job: FakeJob) => void;
  unit: (name: string, path: string) => void;
  refuse: (name: string) => void;
  // `launchctl bootout` answers at once, and the job stays listed with its process for this many prints.
  slowExit: (name: string, prints: number) => void;
  drop: (name: string) => void;
  // A clock for the service's waits: `wait` moves it on and runs what `after` set for that time.
  wait: (ms: number) => void;
  now: () => number;
  after: (ms: number, then: () => void) => void;
}

export function fakeManagers(
  folder = mkdtempSync(join(tmpdir(), "managers-")),
): FakeManagers {
  const stateFile = join(folder, "state.json");
  save(stateFile, { jobs: {}, slow: {}, units: {}, refuse: [], acted: [] });
  const bin = join(folder, "bin");
  mkdirSync(bin, { recursive: true });
  const self = fileURLToPath(import.meta.url);
  for (const manager of ["launchctl", "systemctl"]) {
    const script = join(bin, manager);
    writeFileSync(
      script,
      `#!/bin/sh\nexec '${process.execPath}' --experimental-strip-types --no-warnings '${self}' '${stateFile}' ${manager} "$@"\n`,
    );
    chmodSync(script, 0o755);
  }
  let time = 0;
  const timed: [number, () => void][] = [];
  const change = (edit: (state: State) => void): void => {
    const state = load(stateFile);
    edit(state);
    save(stateFile, state);
  };
  return {
    bin,
    stateFile,
    run: (file, args) => answer(stateFile, file, args),
    acted: () => load(stateFile).acted,
    clearActed: () => {
      change((state) => (state.acted = []));
    },
    jobs: () => load(stateFile).jobs,
    load: (name, job) => {
      change((state) => (state.jobs[name] = job));
    },
    unit: (name, path) => {
      change((state) => (state.units[name] = path));
    },
    refuse: (name) => {
      change((state) => state.refuse.push(name));
    },
    slowExit: (name, prints) => {
      change((state) => (state.slow[name] = prints));
    },
    drop: (name) => {
      change((state) => Reflect.deleteProperty(state.jobs, name));
    },
    wait: (ms) => {
      time += ms;
      for (const [index, [at, then]] of [...timed.entries()].reverse())
        if (at <= time) {
          timed.splice(index, 1);
          then();
        }
    },
    now: () => time,
    after: (ms, then) => {
      timed.push([time + ms, then]);
    },
  };
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [stateFile = "", manager = "", ...args] = process.argv.slice(2);
  try {
    process.stdout.write(answer(stateFile, manager, args));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = error instanceof Failed ? error.status : 1;
  }
}
