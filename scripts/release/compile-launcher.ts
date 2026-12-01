/**
 * Compiles `host/sandbox` into the Linux launcher. A test passes stand-in
 * bytes instead, so the suite does not need Rust. The release build compiles
 * both Linux architectures here. The launcher is static, so it loads on any
 * distribution, whatever its C library.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { root } from "./plugins.ts";

const run = promisify(execFile);
// Cargo reads the linker from the `.cargo` folder here.
const crate = join(root, "host/sandbox");

const rustTarget = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
} as const;

export type LinuxPlatform = keyof typeof rustTarget;

/** The compiled, static `sandbox` binary for one Linux platform. */
export async function compileLauncher(
  platform: LinuxPlatform,
): Promise<Buffer> {
  const target = rustTarget[platform];
  const dir =
    process.env["CARGO_TARGET_DIR"] ?? join(tmpdir(), "marfa-sandbox-cargo");
  await run("cargo", ["build", "--locked", "--release", "--target", target], {
    cwd: crate,
    env: { ...process.env, CARGO_TARGET_DIR: dir },
  });
  return readFile(join(dir, target, "release", "sandbox"));
}
