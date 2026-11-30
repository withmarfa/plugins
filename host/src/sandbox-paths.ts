import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { macosProfileFile } from "./macos-profile.js";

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

/** The fallback prelude beside Node, or the one this build wrote. */
export function preludeFor(node: string): string | undefined {
  const beside = join(dirname(realpathSync(node)), "fallback-prelude.mjs");
  if (existsSync(beside)) return realpathSync(beside);
  const named = process.env["MARFA_FALLBACK_PRELUDE"];
  if (named !== undefined && named !== "" && existsSync(named)) {
    return realpathSync(named);
  }
  for (const file of [
    join(import.meta.dirname, "fallback-prelude.mjs"),
    join(import.meta.dirname, "../dist/fallback-prelude.mjs"),
  ]) {
    if (existsSync(file)) return realpathSync(file);
  }
  return undefined;
}

/** The profile file, on macOS. Elsewhere there is none. */
export function profileFor(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  return macosProfileFile();
}
