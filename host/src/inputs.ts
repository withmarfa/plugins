import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { promisify } from "node:util";
import { launcherFor } from "./sandbox-paths.js";
import { startFailure } from "./sandbox-plan.js";

export interface Inputs {
  readonly taken: string;
  now(): string;
}

// A Landlock rule holds the file found at the start, not its path. Once
// another is renamed over it, or a link on the way leads elsewhere, the
// connector is refused the new one. It can still read one written in place,
// which matters only for `shaping`, the file the rules are made from.
export function takeInputs(
  paths: readonly string[],
  shaping = "/etc/nsswitch.conf",
): Inputs {
  const now = (): string =>
    paths.map((path) => identity(path, path === shaping)).join("\n");
  return { taken: now(), now };
}

function identity(path: string, written: boolean): string {
  try {
    const found = statSync(path, { bigint: true });
    // A new file can have the inode number of one deleted before it, and
    // only its birth time tells them apart.
    const same = [found.dev, found.ino, found.birthtimeNs];
    if (written) same.push(found.mtimeNs);
    return same.map(String).join(":");
  } catch {
    return "none";
  }
}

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
