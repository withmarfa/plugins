import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** `sandbox-exec` on macOS, or the shipped launcher on Linux. */
export function launcherFor(node: string): string | undefined {
  if (process.platform === "darwin") {
    return existsSync("/usr/bin/sandbox-exec")
      ? "/usr/bin/sandbox-exec"
      : undefined;
  }
  if (process.platform !== "linux") return undefined;
  const sibling = join(dirname(realpathSync(node)), "sandbox");
  if (existsSync(sibling)) return sibling;
  const named = process.env["MARFA_SANDBOX_BIN"];
  if (named !== undefined && named !== "" && existsSync(named)) return named;
  return undefined;
}
