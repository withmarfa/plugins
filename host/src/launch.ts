import { spawn, type StdioOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import type { Readable } from "node:stream";
import { probeOperatingSystem, type ProbeReport } from "./probe.js";
import { planConnector, type SandboxMode } from "./sandbox-plan.js";
import { launcherFor } from "./sandbox-paths.js";

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface Launched {
  readonly pid: number | undefined;
  /** The executable `spawn` was given. */
  readonly launch: string;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  readonly exited: Promise<Exit>;
}

export interface LaunchInput {
  node: string;
  /** The code file. A path through a symlink is made real before the start. */
  file: string;
  /** Node's arguments, the script included. */
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  stdio?: StdioOptions;
  /** Skips the probe and starts with the fallback. */
  mode?: "off";
}

/** A proof is one short run that fails without the sandbox, so it probes
 *  once. The host probes for each start. */
const probed = new Map<string, Promise<ProbeReport>>();

/**
 * Starts one connector for the proof. Resolves once the process is spawned. An
 * explicit `off` does not probe. Without `--permission` the call is not
 * sandboxed.
 */
export async function launchConnector(input: LaunchInput): Promise<Launched> {
  let mode: SandboxMode;
  if (input.mode === "off") mode = "off";
  else if (input.args.includes("--permission")) {
    const node = realpathSync(input.node);
    const pending = probed.get(node) ?? probeOperatingSystem(node);
    probed.set(node, pending);
    const report = await pending;
    if (report.mode === "off")
      throw new Error(
        `The operating-system sandbox was unavailable for this proof: ${report.reason ?? "the probe gave no reason"}`,
      );
    mode = "on";
  } else mode = "plain";
  const { child, launch } = startConnector(input, mode);
  const exited = new Promise<Exit>((resolve) => {
    child.once("error", () => {
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });
  return {
    pid: child.pid,
    launch,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: (signal = "SIGTERM") => child.kill(signal),
    exited,
  };
}

/** The host and the proof both spawn the executable recorded on status. */
export function startConnector(input: LaunchInput, mode: SandboxMode) {
  const node = realpathSync(input.node);
  const file = realpathSync(input.file);
  const args = realArguments(input.args, file);
  const launcher = mode === "on" ? launcherFor(node) : undefined;
  const plan = planConnector({
    mode,
    platform: process.platform,
    node,
    file,
    args,
    env: input.env,
    ...(input.cwd !== undefined && { cwd: input.cwd }),
    ...(launcher !== undefined && { launcher }),
  });
  const child = spawn(plan.executable, plan.args, {
    env: plan.env,
    stdio: input.stdio ?? ["ignore", "pipe", "pipe"],
    ...(plan.cwd !== undefined && { cwd: plan.cwd }),
  });
  return { child, launch: plan.executable };
}

/** The script and any read of it name the real path, never a symlink. */
function realArguments(args: readonly string[], file: string): string[] {
  const next = [...args];
  const script = next.findIndex((arg) => !arg.startsWith("-"));
  if (script >= 0) next[script] = file;
  return next.map((arg) => {
    if (!arg.startsWith("--allow-fs-read=")) return arg;
    const named = arg.slice("--allow-fs-read=".length);
    try {
      return realpathSync(named) === file ? `--allow-fs-read=${file}` : arg;
    } catch {
      return arg;
    }
  });
}
