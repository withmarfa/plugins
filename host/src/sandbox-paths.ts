import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

function exists(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false }) !== undefined;
}

export function launcherFor(node: string): string | undefined {
  if (process.platform === "darwin") {
    return exists("/usr/bin/sandbox-exec")
      ? "/usr/bin/sandbox-exec"
      : undefined;
  }
  if (process.platform !== "linux") return undefined;
  const sibling = join(dirname(realpathSync(node)), "sandbox");
  if (exists(sibling)) return sibling;
  const named = process.env["MARFA_SANDBOX_BIN"];
  if (named !== undefined && named !== "" && exists(named)) return named;
  return undefined;
}
