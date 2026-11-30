import { describe, expect, it } from "vitest";
import { macosProfile } from "../src/macos-profile.js";
import { pathToFileURL } from "node:url";
import { planConnector } from "../src/sandbox-plan.js";
import { sandboxWarning } from "../src/sandbox-problems.js";

const node = "/usr/local/lib/node";
const file = "/opt/host/bundle.mjs";
const prelude = "/opt/host/fallback-prelude.mjs";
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
    expect(plan.args.join(" ")).not.toContain(prelude);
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

  it("adds the prelude and the warning variable when the sandbox is off", () => {
    const plan = planConnector({
      mode: "off",
      platform: "darwin",
      node,
      file,
      args: flags,
      env: { PATH: "/usr/bin" },
      prelude,
      cwd: "/tmp/empty",
    });
    expect(plan.executable).toBe(node);
    expect(plan.cwd).toBe("/tmp/empty");
    expect(plan.env["MARFA_SANDBOX"]).toBe("off");
    const read = plan.args.findIndex((arg) =>
      arg.startsWith("--allow-fs-read="),
    );
    expect(plan.args[read + 1]).toBe(`--allow-fs-read=${prelude}`);
    const script = plan.args.indexOf(file);
    expect(plan.args.slice(script - 2, script + 1)).toEqual([
      "--import",
      pathToFileURL(prelude).href,
      file,
    ]);
  });

  it("does not add a read permission when Node was given none", () => {
    const plan = planConnector({
      mode: "off",
      platform: "linux",
      node,
      file,
      args: [file, "--every", "1h"],
      env: {},
      prelude,
    });
    expect(plan.args).toEqual([
      "--import",
      pathToFileURL(prelude).href,
      file,
      "--every",
      "1h",
    ]);
    expect(plan.args.some((arg) => arg.startsWith("--allow-fs-read="))).toBe(
      false,
    );
    expect(plan.env["MARFA_SANDBOX"]).toBe("off");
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

  it("refuses a fallback that has no prelude", () => {
    expect(() =>
      planConnector({
        mode: "off",
        platform: "darwin",
        node,
        file,
        args: flags,
        env: {},
      }),
    ).toThrow("fallback prelude");
  });

  it("keeps the warning sentence the owner is shown", () => {
    expect(sandboxWarning).toContain("operating-system sandbox");
  });
});
