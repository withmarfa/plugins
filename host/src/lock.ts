import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

let bootId: string | undefined | null = null;

function systemBootId(): string | undefined {
  try {
    const id =
      process.platform === "linux"
        ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
        : process.platform === "darwin"
          ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            })
          : "";
    return id.trim() === "" ? undefined : id.trim();
  } catch {
    return undefined;
  }
}

// The boot ID on Linux and the boot session UUID on macOS, which no step of the wall clock moves; elsewhere the start time worked out from `wall`, which one does move.
export function thisBoot(wall: () => number = Date.now): string | number {
  if (bootId === null) bootId = systemBootId();
  return bootId ?? Math.round(wall() - uptime() * 1000);
}

// Two start times this close are one boot: they differ by rounding and drift.
const bootTolerance = 10_000;

function sameBoot(a: string | number, b: string | number): boolean {
  if (typeof a === "number" && typeof b === "number")
    return Math.abs(a - b) <= bootTolerance;
  return a === b;
}

// When the process started, as this system writes it, which tells it from a later one given the same ID. No step of the wall clock changes it.
function startOf(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      // Field 22 of proc_pid_stat(5). The second field, the program's name, can hold spaces and parentheses.
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    }
    if (process.platform !== "darwin") return undefined;
    const said = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return said === "" ? undefined : said;
  } catch {
    return undefined;
  }
}

let ownStart: string | undefined;

const unreadableHeldMs = 5_000;

const takeoverHeldMs = 10_000;

interface Written {
  pid: number;
  boot: string | number;
  started?: string;
  version?: string;
}

function holds(written: Written, wall: () => number): boolean {
  if (!sameBoot(written.boot, thisBoot(wall)) || !alive(written.pid))
    return false;
  const started =
    written.started === undefined ? undefined : startOf(written.pid);
  return started === undefined || started === written.started;
}

function parse(text: string): Written | undefined {
  try {
    const value = JSON.parse(text) as Partial<Written>;
    if (
      typeof value.pid === "number" &&
      Number.isInteger(value.pid) &&
      value.pid > 0 &&
      (typeof value.boot === "number" || typeof value.boot === "string")
    )
      return {
        pid: value.pid,
        boot: value.boot,
        ...(typeof value.started === "string"
          ? { started: value.started }
          : {}),
        ...(typeof value.version === "string"
          ? { version: value.version }
          : {}),
      };
  } catch {
    // Not whole.
  }
  return undefined;
}

type Seen =
  | { kind: "none" }
  | { kind: "live"; pid: number; version?: string; ino: number }
  | { kind: "starting"; ino: number }
  | { kind: "stale"; ino: number };

function look(path: string, wall: () => number): Seen {
  let text: string;
  let ino: number;
  let mtime: number;
  try {
    const stat = statSync(path);
    ino = stat.ino;
    mtime = stat.mtimeMs;
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { kind: "none" };
    throw error;
  }
  const written = parse(text);
  if (written === undefined)
    return wall() - mtime < unreadableHeldMs
      ? { kind: "starting", ino }
      : { kind: "stale", ino };
  if (holds(written, wall))
    return {
      kind: "live",
      pid: written.pid,
      ...(written.version === undefined ? {} : { version: written.version }),
      ino,
    };
  return { kind: "stale", ino };
}

export function holder(
  path: string,
  wall: () => number = Date.now,
): number | undefined {
  const seen = look(path, wall);
  return seen.kind === "live" ? seen.pid : undefined;
}

export function heldVersion(
  path: string,
  wall: () => number = Date.now,
): string | undefined {
  const seen = look(path, wall);
  return seen.kind === "live" ? seen.version : undefined;
}

// Written whole beside `path`, then linked into place, so no reader sees part of it.
function place(path: string, text: string): boolean {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface Lock {
  // Whether another process has taken it, as one that cannot see this one does, such as in another container.
  lost(): boolean;
  release(): void;
}

// Only one process at a time may take over a stale lock, under a lock of its own, so none removes a lock another just took.
export function takeLock(
  path: string,
  wall: () => number = Date.now,
  version?: string,
): { lock: Lock } | { holder: number | undefined } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  ownStart ??= startOf(process.pid);
  const mine = `${JSON.stringify({
    pid: process.pid,
    boot: thisBoot(wall),
    ...(ownStart === undefined ? {} : { started: ownStart }),
    ...(version === undefined ? {} : { version }),
  })}\n`;
  const lock: Lock = {
    lost: () => {
      try {
        return readFileSync(path, "utf8") !== mine;
      } catch {
        return false;
      }
    },
    release: () => {
      try {
        if (readFileSync(path, "utf8") === mine) rmSync(path, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
  const takeover = `${path}.takeover`;
  for (let tries = 0; tries < 200; tries++) {
    if (place(path, mine)) return { lock };
    const seen = look(path, wall);
    if (seen.kind === "live") return { holder: seen.pid };
    if (seen.kind === "starting") return { holder: undefined };
    if (seen.kind === "none") continue;
    if (!place(takeover, `${String(process.pid)}\n`)) {
      try {
        if (wall() - statSync(takeover).mtimeMs > takeoverHeldMs)
          rmSync(takeover, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      pause(5);
      continue;
    }
    try {
      // Only a takeover removes a lock it did not write, so while this one
      // holds `takeover`, a lock still stale and still the same file is safe
      // to remove.
      const again = look(path, wall);
      if (again.kind === "stale" && again.ino === seen.ino)
        rmSync(path, { force: true });
    } finally {
      rmSync(takeover, { force: true });
    }
  }
  throw new Error(`could not take the lock ${path}`);
}
