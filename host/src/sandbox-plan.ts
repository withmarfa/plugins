import { macosEmpty, macosProfile } from "./macos-profile.js";

/** `on` is the operating-system sandbox, `off` the fallback, `plain` neither. */
export type SandboxMode = "on" | "off" | "plain";

/**
 * The sandbox cannot start on this machine, or does not contain what it
 * starts, and no connector can be why. Only this lets a connector start
 * without it. Every other failure says nothing about the sandbox, since a
 * connector can use up what the host needs to check it, such as ports.
 */
export class SandboxUnavailable extends Error {}

/** The launcher's exit for a machine it cannot work on. Node has no such. */
const launcherUnavailable = 69;

/** `sandbox-exec` inside a sandbox, or on a macOS its profile does not fit.
 *  Its exit codes do not tell either from a lack of descriptors or memory. */
const macosUnavailable =
  /^sandbox-exec: (sandbox_apply: Operation not permitted$|unbound variable: .* at <input string>)/m;

/** Why a sandboxed start failed, from its exit code, or the error code of a
 *  spawn that failed, and what it wrote to standard error. */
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
  const reason =
    lines.find((line) => /^sandbox(-exec)?: /.test(line)) ??
    [`the check of the sandbox ended with ${String(status)}`, ...lines]
      .slice(0, 2)
      .join(": ");
  return new (unavailable ? SandboxUnavailable : Error)(reason.slice(0, 300));
}

/** The `spawn` a connector start becomes. */
export interface ConnectorPlan {
  executable: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface PlanInput {
  mode: SandboxMode;
  platform: NodeJS.Platform;
  /** Real path of the Node binary. */
  node: string;
  /** Real path of the one code file. */
  file: string;
  /** The arguments Node itself receives, the script included. */
  args: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  /** The Linux launcher. Required when Linux is on. */
  launcher?: string;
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
    return {
      executable: "/usr/bin/sandbox-exec",
      args: [
        "-p",
        macosProfile(),
        "-D",
        `NODE=${input.node}`,
        "-D",
        `CODE=${input.file}`,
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
    return {
      executable: input.launcher,
      args: [input.node, input.file, "--", input.node, ...input.args],
      env,
      ...cwd,
    };
  }
  throw new Error(`no operating-system sandbox on ${input.platform}`);
}
