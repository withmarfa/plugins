import { execFile } from "node:child_process";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { inputPaths, takeInputs } from "../src/inputs.js";
import { ConnectorSandbox } from "../src/sandbox.js";
import { scratch } from "./helpers.js";

const node = realpathSync(process.execPath);
const launcher = process.env["MARFA_SANDBOX_BIN"];

afterEach(() => {
  process.env["MARFA_SANDBOX_BIN"] = launcher;
});

function standIn(script: string): void {
  const file = join(scratch(), "sandbox");
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  process.env["MARFA_SANDBOX_BIN"] = file;
}

describe("the Linux launcher", () => {
  it("names the files whose replacement a connector could not read", async () => {
    const paths = await inputPaths(node);
    expect(paths).toContain("/etc/resolv.conf");
    expect(paths).toContain("/etc/nsswitch.conf");
    expect(paths.some((path) => path.endsWith("/libc.so.6"))).toBe(true);
  });

  it("sees a file deleted and made again, whose inode number the new one can have", () => {
    const file = join(scratch(), "resolv.conf");
    writeFileSync(file, "nameserver 127.0.0.1\n");
    for (let again = 0; again < 20; again++) {
      const inputs = takeInputs([file]);
      expect(inputs.now()).toBe(inputs.taken);
      rmSync(file);
      // Longer than a tick of the clock files are dated by.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      writeFileSync(file, "nameserver 127.0.0.1\n");
      expect(inputs.now()).not.toBe(inputs.taken);
    }
  });

  it("lets a connector start threads and no process", async () => {
    const file = join(scratch(), "start.mjs");
    writeFileSync(
      file,
      `import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { Worker } from "node:worker_threads";
const made = spawnSync(process.execPath, ["--version"]);
const thread = await new Promise((resolve, reject) => {
  const worker = new Worker(
    'require("node:worker_threads").parentPort.postMessage("ran")',
    { eval: true },
  );
  worker.once("message", resolve);
  worker.once("error", reject);
});
const { address } = await lookup("localhost");
console.log(JSON.stringify({
  process: made.error?.code ?? "started",
  thread,
  lookup: address !== "",
}));
`,
    );
    const run = async (executable: string, args: string[]) => {
      const { stdout } = await promisify(execFile)(executable, args);
      return JSON.parse(stdout) as unknown;
    };
    // The witness: outside the sandbox the same program starts one.
    expect(await run(node, [file])).toEqual({
      process: "started",
      thread: "ran",
      lookup: true,
    });
    expect(await run(launcher ?? "", [node, file, "--", node, file])).toEqual({
      process: "EPERM",
      thread: "ran",
      lookup: true,
    });
  }, 30_000);

  it("decides off only for what the launcher says no connector caused, and on once it works", async () => {
    const lines: string[] = [];
    const sandbox = new ConnectorSandbox(
      node,
      (line) => lines.push(line),
      () => Promise.resolve([443, 47219]),
    );
    const mode = async () => (await sandbox.decide()).mode;
    standIn(`echo 'sandbox: the hosts line uses wins' >&2; exit 69`);
    expect(await mode()).toBe("off");
    standIn(`echo 'sandbox: could not open x' >&2; exit 1`);
    expect(await mode()).toBe("unknown");
    // Its inputs are listed, and the start itself is what stops.
    const start = (script: string): void => {
      standIn(`[ "$1" = --inputs ] && exit 0\n${script}`);
    };
    start(`echo 'sandbox: no ruleset' >&2; exit 69`);
    expect(await mode()).toBe("off");
    start(`echo 'sandbox: no memory' >&2; exit 1`);
    expect(await mode()).toBe("unknown");
    start("kill -9 $$");
    expect(await mode()).toBe("unknown");
    process.env["MARFA_SANDBOX_BIN"] = launcher;
    const decision = await sandbox.decide();
    expect(decision.mode, lines.join("\n")).toBe("on");
    expect(decision.inputs?.taken).not.toBe("");
    expect(lines).toEqual([
      expect.stringContaining("uses wins"),
      expect.stringContaining("could not open x"),
      expect.stringContaining("no ruleset"),
      expect.stringContaining("no memory"),
      expect.stringContaining("SIGKILL"),
      "connectors start in the operating-system sandbox again",
    ]);
  }, 90_000);
});
