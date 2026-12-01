import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inputPaths } from "../src/inputs.js";
import { ConnectorSandbox } from "../src/sandbox.js";
import { scratch } from "./helpers.js";

const node = realpathSync(process.execPath);
const launcher = process.env["MARFA_SANDBOX_BIN"];

afterEach(() => {
  process.env["MARFA_SANDBOX_BIN"] = launcher;
});

/** A launcher that does what `script` says. */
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

  it("decides off, with its reason, when a start would stop, and on once it would not", async () => {
    const lines: string[] = [];
    const sandbox = new ConnectorSandbox(node, (line) => lines.push(line));
    const refusal = "/etc/nsswitch.conf uses wins for hosts";
    standIn(`echo 'sandbox: ${refusal}' >&2; exit 1`);
    expect((await sandbox.decide()).mode).toBe("off");
    // Its inputs are listed, and the start itself is what stops.
    standIn(
      `[ "$1" = --inputs ] && exit 0\necho 'sandbox: no ruleset' >&2; exit 1`,
    );
    expect((await sandbox.decide()).mode).toBe("off");
    process.env["MARFA_SANDBOX_BIN"] = launcher;
    const decision = await sandbox.decide();
    expect(decision.mode, lines.join("\n")).toBe("on");
    expect(decision.inputs?.taken).not.toBe("");
    expect(lines).toEqual([
      expect.stringContaining(refusal),
      expect.stringContaining("no ruleset"),
      "connectors start in the operating-system sandbox again",
    ]);
  }, 90_000);
});
