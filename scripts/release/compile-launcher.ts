/**
 * Compiles `host/sandbox` into the Linux launcher. A test passes stand-in
 * bytes instead, so the suite does not need Rust. The release build compiles
 * both Linux architectures here.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { root } from "./plugins.ts";

const run = promisify(execFile);
const manifest = join(root, "host/sandbox/Cargo.toml");

const rustTarget = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
} as const;

export type LinuxPlatform = keyof typeof rustTarget;

function nativePlatform(): LinuxPlatform | undefined {
  if (process.platform !== "linux") return undefined;
  if (process.arch === "x64") return "linux-x64";
  if (process.arch === "arm64") return "linux-arm64";
  return undefined;
}

/** The compiled `sandbox` binary for one Linux platform. */
export async function compileLauncher(
  platform: LinuxPlatform,
): Promise<Buffer> {
  const target = rustTarget[platform];
  const native = nativePlatform() === platform;
  const dir =
    process.env["CARGO_TARGET_DIR"] ?? join(tmpdir(), "marfa-sandbox-cargo");
  const args = ["build", "--locked", "--release", "--manifest-path", manifest];
  if (!native) args.push("--target", target);
  await run("cargo", args, {
    env: { ...process.env, CARGO_TARGET_DIR: dir },
  });
  const binary = native
    ? join(dir, "release", "sandbox")
    : join(dir, target, "release", "sandbox");
  return readFile(binary);
}
