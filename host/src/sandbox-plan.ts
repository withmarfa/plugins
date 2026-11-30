import { macosEmpty, macosProfile } from "./macos-profile.js";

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
  /** The Linux launcher. Required when Linux is on. */
  launcher?: string;
}

export function planConnector(input: PlanInput): ConnectorPlan {
  const cwd = input.cwd === undefined ? {} : { cwd: input.cwd };
  if (input.mode !== "on") {
    return {
      executable: input.node,
      args: [...input.args],
      env:
        input.mode === "off"
          ? { ...input.env, MARFA_SANDBOX: "off" }
          : input.env,
      ...cwd,
    };
  }
  const env = withoutSandbox(input.env);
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

function withoutSandbox(env: Record<string, string>): Record<string, string> {
  const next = { ...env };
  delete next["MARFA_SANDBOX"];
  return next;
}
