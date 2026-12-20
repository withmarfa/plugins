import { describe, expect, it } from "vitest";
import { macosParameters, macosProfile } from "../src/macos-profile.js";
import { planConnector } from "../src/sandbox-plan.js";
import { sandboxWarning } from "../src/sandbox.js";

const node = "/usr/local/lib/node";
const file = "/opt/host/bundle.mjs";
const flags = [
  "--permission",
  `--allow-fs-read=${file}`,
  "--allow-net",
  "--disable-warning=ExperimentalWarning",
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
      env: { MARFA_API_URL: "https://marfa.example" },
      cwd: "/opt/owner",
      reach: { ports: [443, 47219] },
    });
    expect(plan.executable).toBe("/usr/bin/sandbox-exec");
    expect(plan.cwd).toBe("/private/var/empty");
    expect(plan.args).toEqual([
      "-p",
      macosProfile({ ports: [443, 47219] }),
      "-D",
      `NODE=${node}`,
      "-D",
      `CODE=${file}`,
      "-D",
      "PORT_0=443",
      "-D",
      "PORT_1=47219",
      node,
      ...flags,
    ]);
    expect(plan.env).toEqual({ MARFA_API_URL: "https://marfa.example" });
  });

  it("denies this machine on macOS except the ports it allows, each after the deny", () => {
    const profile = macosProfile({ ports: [443, 47219] });
    const deny = profile.indexOf(
      '(deny network-outbound (remote ip "localhost:*"))',
    );
    expect(deny).toBeGreaterThan(
      profile.indexOf('(allow network-outbound (remote ip "*:*"))'),
    );
    for (const at of ["0", "1"])
      expect(
        profile.indexOf(
          `(allow network-outbound (remote ip (string-append "localhost:" (param "PORT_${at}"))))`,
        ),
      ).toBeGreaterThan(deny);
    expect(macosProfile({ ports: [] })).toContain(
      '(deny network-outbound (remote ip "localhost:*"))',
    );
    expect(macosParameters({ ports: [] })).toEqual([]);
  });

  it("leaves this machine reachable on macOS once the owner allows it", () => {
    const plan = planConnector({
      mode: "on",
      platform: "darwin",
      node,
      file,
      args: flags,
      env: {},
      reach: "all",
    });
    expect(plan.args.slice(0, 6)).toEqual([
      "-p",
      macosProfile("all"),
      "-D",
      `NODE=${node}`,
      "-D",
      `CODE=${file}`,
    ]);
    expect(plan.args[6]).toBe(node);
    expect(macosProfile("all")).not.toContain("localhost");
    expect(macosParameters("all")).toEqual([]);
  });

  describe.each(["darwin", "linux"] as const)("on %s", (platform) => {
    it.each([0, 65536, 1.5, Number.NaN, -1])(
      "refuses %s as a port before it reaches the sandbox",
      (port) => {
        expect(() =>
          planConnector({
            mode: "on",
            platform,
            node,
            file,
            args: flags,
            env: {},
            launcher: "/opt/host/sandbox",
            reach: { ports: [443, port] },
          }),
        ).toThrow("is not a port");
      },
    );

    it("refuses a start that does not say what it may reach on this machine", () => {
      expect(() =>
        planConnector({
          mode: "on",
          platform,
          node,
          file,
          args: flags,
          env: {},
          launcher: "/opt/host/sandbox",
        }),
      ).toThrow("does not say what it may reach on this machine");
    });
  });

  it("starts Linux under the shipped launcher with the ports it allows on this machine", () => {
    const plan = planConnector({
      mode: "on",
      platform: "linux",
      node,
      file,
      args: flags,
      env: { PATH: "/usr/bin" },
      launcher: "/opt/host/sandbox",
      reach: { ports: [443, 4318] },
    });
    expect(plan).toEqual({
      executable: "/opt/host/sandbox",
      args: [
        node,
        file,
        "--port",
        "443",
        "--port",
        "4318",
        "--",
        node,
        ...flags,
      ],
      env: { PATH: "/usr/bin" },
    });
  });

  it("leaves this machine reachable on Linux once the owner allows it", () => {
    const plan = planConnector({
      mode: "on",
      platform: "linux",
      node,
      file,
      args: flags,
      env: {},
      launcher: "/opt/host/sandbox",
      reach: "all",
    });
    expect(plan.args).toEqual([
      node,
      file,
      "--this-machine",
      "--",
      node,
      ...flags,
    ]);
  });

  it("runs the fallback with the same Node permissions and environment", () => {
    const plan = planConnector({
      mode: "off",
      platform: "linux",
      node,
      file,
      args: flags,
      env: { PATH: "/usr/bin" },
    });
    expect(plan).toEqual({
      executable: node,
      args: flags,
      env: { PATH: "/usr/bin" },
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
