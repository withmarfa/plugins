import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchConnector } from "../src/launch.js";
import { probeOperatingSystem } from "../src/probe.js";

// Only the launch decision is under test: the probe's answer is given, and nothing is spawned.
vi.mock("../src/probe.js", () => ({ probeOperatingSystem: vi.fn() }));
vi.mock("../src/sandbox-paths.js", () => ({ launcherFor: () => "/launcher" }));
vi.mock("node:child_process", () => ({
  spawn: vi.fn(() =>
    Object.assign(new EventEmitter(), {
      pid: 1,
      stdout: null,
      stderr: null,
      kill: () => true,
    }),
  ),
}));

const open =
  "the sandbox did not refuse a port of this machine it does not allow";
const lookups =
  "hostname lookups fail in the sandbox (EAI_AGAIN), though they work outside it";

const launch = (reach: { ports: number[] } | "all") => {
  const file = fileURLToPath(import.meta.url);
  return launchConnector({
    node: process.execPath,
    file,
    args: ["--permission", file],
    env: {},
    reach,
  });
};

// Each test names other ports, since a proof probes once for each.
describe("a proof's launch in the operating-system sandbox", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses a sandbox that leaves a port of this machine open when the proof allows only some", async () => {
    vi.mocked(probeOperatingSystem).mockResolvedValueOnce({ open, lookups });
    await expect(launch({ ports: [] })).rejects.toThrow(
      new Error(
        `The operating-system sandbox did not start for this proof: ${open}`,
      ),
    );
  });

  it("starts a proof that allows all of this machine, which no profile keeps closed", async () => {
    vi.mocked(probeOperatingSystem).mockResolvedValueOnce({ open });
    await expect(launch("all")).resolves.toMatchObject({ pid: 1 });
  });

  it("starts a proof whose sandbox only fails lookups, and says so once", async () => {
    const said = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.mocked(probeOperatingSystem).mockResolvedValueOnce({ lookups });
    await expect(launch({ ports: [443] })).resolves.toMatchObject({ pid: 1 });
    await expect(launch({ ports: [443] })).resolves.toMatchObject({ pid: 1 });
    expect(said.mock.calls).toEqual([
      [`The operating-system sandbox runs for this proof, but ${lookups}\n`],
    ]);
  });
});
