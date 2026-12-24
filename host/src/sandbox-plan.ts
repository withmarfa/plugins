import { macosEmpty, macosParameters, macosProfile } from "./macos-profile.js";
import { isPort, type MachineReach } from "./this-machine.js";

export type SandboxMode = "on" | "off" | "plain";

// The sandbox cannot start on this machine, or does not contain what it
// starts, and no connector can be why. Only this lets a connector start
// without it. Every other failure says nothing about the sandbox, since a
// connector can use up what the host needs to check it, such as ports.
export class SandboxUnavailable extends Error {}

// The check itself did not work.
export class CheckFailed extends Error {
  constructor(
    message: string,
    // The same words each time, naming no path of this machine.
    readonly reported = message,
  ) {
    super(message);
  }
}

// The launcher's exit for a machine it cannot work on, a code Node does not use.
const launcherUnavailable = 69;

// `sandbox-exec` inside a sandbox, or on a macOS its profile does not fit.
// Its exit codes do not tell either from a lack of descriptors or memory.
const macosUnavailable =
  /^sandbox-exec: (sandbox_apply: Operation not permitted$|unbound variable: .* at <input string>)/m;

export function startFailure(
  platform: NodeJS.Platform,
  status: number | string | null,
  said: string,
): Error {
  const unavailable =
    status === "EACCES" ||
    status === "EPERM" ||
    status === "ENOEXEC" ||
    (platform === "darwin"
      ? macosUnavailable.test(said)
      : status === launcherUnavailable);
  const lines = said
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const ended = `the check of the sandbox ended with ${String(status)}`;
  const reason = (
    lines.find((line) => /^sandbox(-exec)?: /.test(line)) ??
    [ended, ...lines].slice(0, 2).join(": ")
  ).slice(0, 300);
  return unavailable
    ? new SandboxUnavailable(reason)
    : new CheckFailed(reason, ended);
}

export interface ConnectorPlan {
  executable: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface PlanInput {
  mode: SandboxMode;
  platform: NodeJS.Platform;
  node: string;
  file: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  launcher?: string;
  reach?: MachineReach;
}

export function planConnector(input: PlanInput): ConnectorPlan {
  const cwd = input.cwd === undefined ? {} : { cwd: input.cwd };
  if (input.mode !== "on") {
    return {
      executable: input.node,
      args: [...input.args],
      env: input.env,
      ...cwd,
    };
  }
  const { env } = input;
  if (input.platform === "darwin") {
    if (input.reach === undefined) {
      throw new Error(
        "the macOS sandbox does not say what it may reach on this machine",
      );
    }
    return {
      executable: "/usr/bin/sandbox-exec",
      args: [
        "-p",
        macosProfile(input.reach),
        "-D",
        `NODE=${input.node}`,
        "-D",
        `CODE=${input.file}`,
        ...macosParameters(input.reach),
        input.node,
        ...input.args,
      ],
      env,
      cwd: macosEmpty,
    };
  }
  if (input.platform === "linux") {
    if (input.launcher === undefined) {
      throw new Error("the Linux sandbox has no launcher");
    }
    if (input.reach === undefined) {
      throw new Error(
        "the Linux sandbox does not say what it may reach on this machine",
      );
    }
    return {
      executable: input.launcher,
      args: [
        input.node,
        input.file,
        ...linuxReach(input.reach),
        "--",
        input.node,
        ...input.args,
      ],
      env,
      ...cwd,
    };
  }
  throw new Error(`no operating-system sandbox on ${input.platform}`);
}

function linuxReach(reach: MachineReach): string[] {
  if (reach === "all") return ["--this-machine"];
  return reach.ports.flatMap((port) => {
    if (!isPort(port)) throw new Error(`${String(port)} is not a port`);
    return ["--port", String(port)];
  });
}
