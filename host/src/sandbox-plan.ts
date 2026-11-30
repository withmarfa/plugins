import { macosEmpty } from "./macos-profile.js";

/** `on` is the operating-system sandbox, `off` the fallback, `plain` neither. */
export type SandboxMode = "on" | "off" | "plain";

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
  /** Real path of the `sandbox-exec` profile. Required when macOS is on. */
  profile?: string;
  /** The Linux launcher. Required when Linux is on. */
  launcher?: string;
  /** Real path of the fallback prelude. Required when the mode is off. */
  prelude?: string;
}

/**
 * The process a connector start spawns. A fallback identifies the script
 * before it inserts the prelude path, which does not start with `-`.
 */
export function planConnector(input: PlanInput): ConnectorPlan {
  const cwd = input.cwd === undefined ? {} : { cwd: input.cwd };
  if (input.mode === "plain") {
    return {
      executable: input.node,
      args: [...input.args],
      env: input.env,
      ...cwd,
    };
  }
  if (input.mode === "on") {
    const env = withoutSandbox(input.env);
    if (input.platform === "darwin") {
      if (input.profile === undefined) {
        throw new Error("the macOS sandbox has no profile");
      }
      return {
        executable: "/usr/bin/sandbox-exec",
        args: [
          "-f",
          input.profile,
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
  if (input.prelude === undefined) {
    throw new Error("the fallback prelude is not in this installation");
  }
  return {
    executable: input.node,
    args: fallbackArgs(input.args, input.prelude),
    env: { ...input.env, MARFA_SANDBOX: "off" },
    ...cwd,
  };
}

function withoutSandbox(env: Record<string, string>): Record<string, string> {
  const next = { ...env };
  delete next["MARFA_SANDBOX"];
  return next;
}

/** The first argument that is not a flag: the script Node will run. */
function scriptIndex(args: readonly string[]): number {
  const index = args.findIndex((arg) => !arg.startsWith("-"));
  if (index < 0) throw new Error("the connector command names no script");
  return index;
}

function fallbackArgs(args: readonly string[], prelude: string): string[] {
  const script = scriptIndex(args);
  const next = [...args];
  const permitted = next.includes("--permission");
  if (permitted) {
    const read = next.findIndex((arg) => arg.startsWith("--allow-fs-read="));
    if (read < 0) throw new Error("the permission flags name no file");
    next.splice(read + 1, 0, `--allow-fs-read=${prelude}`);
  }
  const at = permitted ? script + 1 : script;
  next.splice(at, 0, "--import", prelude);
  return next;
}
