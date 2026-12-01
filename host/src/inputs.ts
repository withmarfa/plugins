import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { promisify } from "node:util";
import { launcherFor } from "./sandbox-paths.js";
import { startFailure } from "./sandbox-plan.js";

/** The files a sandboxed start was given, as they were then and are now. */
export interface Inputs {
  readonly taken: string;
  now(): string;
}

/**
 * A Landlock rule holds the file found at the start, not its path. Once
 * another is renamed over it, or a link on the way leads elsewhere, the
 * connector is refused the new one. Writing to a file in place can change
 * what the sandbox has to allow, so its time counts too.
 */
export function takeInputs(paths: readonly string[]): Inputs {
  const now = (): string => paths.map(identity).join("\n");
  return { taken: now(), now };
}

function identity(path: string): string {
  try {
    const found = statSync(path, { bigint: true });
    return [found.dev, found.ino, found.mtimeNs].map(String).join(":");
  } catch {
    return "none";
  }
}

/**
 * The paths the Linux launcher makes its rules from, which it answers only
 * when it could set them up. macOS's profile names paths, so it has none.
 */
export async function inputPaths(node: string): Promise<string[]> {
  const launcher = launcherFor(node);
  if (process.platform !== "linux" || launcher === undefined) return [];
  try {
    const { stdout } = await promisify(execFile)(launcher, ["--inputs", node], {
      timeout: 20_000,
      env: {},
    });
    return stdout.split("\n").filter((path) => path !== "");
  } catch (error) {
    const failed = error as {
      code?: number | string | null;
      signal?: string | null;
      stderr?: string;
    };
    throw startFailure(
      process.platform,
      failed.signal ?? failed.code ?? null,
      failed.stderr ?? "",
    );
  }
}
