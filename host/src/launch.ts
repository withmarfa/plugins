import { spawn, type StdioOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import type { Readable } from "node:stream";
import { probeOperatingSystem, type Shortfalls } from "./probe.js";
import { planConnector, type SandboxMode } from "./sandbox-plan.js";
import { launcherFor } from "./sandbox-paths.js";
import type { MachineReach } from "./this-machine.js";

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface Launched {
  readonly pid: number | undefined;
  readonly launch: string;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  readonly exited: Promise<Exit>;
}

export interface LaunchInput {
  node: string;
  file: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  stdio?: StdioOptions;
  mode?: "off";
  reach: MachineReach;
}

// A proof is one short run that fails without the sandbox, so it probes once. The host probes for each start.
const probed = new Map<string, Promise<Shortfalls>>();

export async function launchConnector(input: LaunchInput): Promise<Launched> {
  let mode: SandboxMode;
  if (input.mode === "off") mode = "off";
  else if (input.args.includes("--permission")) {
    const node = realpathSync(input.node);
    const probe = `${node} ${input.reach === "all" ? "all" : input.reach.ports.join(" ")}`;
    const pending =
      probed.get(probe) ??
      probeOperatingSystem(node, input.reach).then((found) => {
        // Not fatal: a connector that needs a hostname fails on its own.
        if (found.lookups !== undefined)
          process.stderr.write(
            `The operating-system sandbox runs for this proof, but ${found.lookups}\n`,
          );
        return found;
      });
    probed.set(probe, pending);
    let open: string | undefined;
    try {
      ({ open } = await pending);
    } catch (cause) {
      throw new Error(
        `The operating-system sandbox did not start for this proof: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    if (open !== undefined && input.reach !== "all")
      throw new Error(
        `The operating-system sandbox did not start for this proof: ${open}`,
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

export function startConnector(
  input: Omit<LaunchInput, "reach"> & { reach?: MachineReach },
  mode: SandboxMode,
) {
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
    ...(input.reach !== undefined && { reach: input.reach }),
  });
  const child = spawn(plan.executable, plan.args, {
    env: plan.env,
    stdio: input.stdio ?? ["ignore", "pipe", "pipe"],
    ...(plan.cwd !== undefined && { cwd: plan.cwd }),
  });
  return { child, launch: plan.executable };
}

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
