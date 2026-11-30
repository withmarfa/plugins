import { describe, expect, it } from "vitest";
import { macosProfile } from "../src/macos-profile.js";
import { planConnector } from "../src/sandbox-plan.js";
import { sandboxWarning } from "../src/sandbox.js";

const node = "/usr/local/lib/node";
const file = "/opt/host/bundle.mjs";
const flags = [
  "--permission",
  `--allow-fs-read=${file}`,
  "--allow-net",
  "--no-experimental-sqlite",
  "--no-experimental-ffi",
  "--max-old-space-size=512",
  file,
  "--every",
  "15m",
];

describe("planning a connector start", () => {
  it("starts macOS under sandbox-exec from the empty directory", () => {
    const plan = planConnector({
      mode: "on",
      platform: "darwin",
      node,
      file,
      args: flags,
      env: { MARFA_API_URL: "https://marfa.example", MARFA_SANDBOX: "off" },
      cwd: "/opt/owner",
    });
    expect(plan.executable).toBe("/usr/bin/sandbox-exec");
    expect(plan.cwd).toBe("/private/var/empty");
    expect(plan.args).toEqual([
      "-p",
      macosProfile(),
      "-D",
      `NODE=${node}`,
      "-D",
      `CODE=${file}`,
      node,
      ...flags,
    ]);
    expect(plan.env["MARFA_SANDBOX"]).toBeUndefined();
  });

  it("starts Linux under the shipped launcher", () => {
    const plan = planConnector({
      mode: "on",
      platform: "linux",
      node,
      file,
      args: flags,
      env: { PATH: "/usr/bin" },
      launcher: "/opt/host/sandbox",
    });
    expect(plan).toEqual({
      executable: "/opt/host/sandbox",
      args: [node, file, "--", node, ...flags],
      env: { PATH: "/usr/bin" },
    });
  });

  it("runs the fallback with the same Node permissions and its mode in the environment", () => {
    const plan = planConnector({
      mode: "off",
      platform: "linux",
      node,
      file,
      args: flags,
      env: {},
    });
    expect(plan).toEqual({
      executable: node,
      args: flags,
      env: { MARFA_SANDBOX: "off" },
    });
  });

  it("leaves a plain start unchanged", () => {
    const plan = planConnector({
      mode: "plain",
      platform: "darwin",
      node,
      file,
      args: [file, "--once"],
      env: { PATH: "/usr/bin" },
      cwd: "/work",
    });
    expect(plan).toEqual({
      executable: node,
      args: [file, "--once"],
      env: { PATH: "/usr/bin" },
      cwd: "/work",
    });
  });

  it("keeps the warning sentence the owner is shown", () => {
    expect(sandboxWarning).toContain("operating-system sandbox");
  });
});
