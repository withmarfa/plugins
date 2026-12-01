import { describe, expect, it } from "vitest";
import type { ProbeReport } from "../src/probe.js";
import { ConnectorSandbox } from "../src/sandbox.js";

/** A sandbox whose probe answers `reports` in turn, and what it logged. */
function probing(...reports: (ProbeReport | Error)[]) {
  const lines: string[] = [];
  const seen = { probes: 0 };
  const sandbox = new ConnectorSandbox(
    process.execPath,
    (line) => lines.push(line),
    {
      inputPaths: () => Promise.resolve([]),
      probe: () => {
        seen.probes += 1;
        const report = reports.shift();
        if (report === undefined) throw new Error("probed too often");
        return report instanceof Error
          ? Promise.reject(report)
          : Promise.resolve(report);
      },
    },
  );
  return { sandbox, lines, seen };
}

describe("deciding how a connector starts", () => {
  it("asks the machine again at each start, so neither answer outlives its cause", async () => {
    const { sandbox, seen } = probing(
      { mode: "on" },
      { mode: "off", reason: "the resolver changed" },
      new Error("no space left on device"),
      { mode: "on" },
    );
    const modes: string[] = [];
    for (let start = 0; start < 4; start++)
      modes.push((await sandbox.decide()).mode);
    expect(modes).toEqual(["on", "off", "off", "on"]);
    expect(seen.probes).toBe(4);
  });

  it("shares one probe between starts at the same time", async () => {
    const { sandbox, seen } = probing(
      { mode: "on" },
      { mode: "off", reason: "it changed" },
    );
    const first = await Promise.all([
      sandbox.decide(),
      sandbox.decide(),
      sandbox.decide(),
    ]);
    expect(first.map((decision) => decision.mode)).toEqual(["on", "on", "on"]);
    expect(seen.probes).toBe(1);
    expect((await sandbox.decide()).mode).toBe("off");
    expect(seen.probes).toBe(2);
  });

  it("logs why it is off once for each change, and that it is on again", async () => {
    const { sandbox, lines } = probing(
      { mode: "on" },
      { mode: "off", reason: "(node:101) it failed" },
      { mode: "off", reason: "(node:202) it failed" },
      new Error("no space left on device"),
      { mode: "on" },
      { mode: "on" },
    );
    for (let start = 0; start < 6; start++) await sandbox.decide();
    expect(lines).toEqual([
      "connectors start without the operating-system sandbox, under the host's usual limits: (node:101) it failed",
      "connectors start without the operating-system sandbox, under the host's usual limits: no space left on device",
      "connectors start in the operating-system sandbox again",
    ]);
  });
});
