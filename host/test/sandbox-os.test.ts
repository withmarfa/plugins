import { describe, expect, it } from "vitest";
import { probeOperatingSystem } from "../src/probe.js";

const node = process.env["MARFA_PROBE_NODE"] ?? process.execPath;

describe("the operating-system probe", () => {
  it("denies a signal, an outside socket and a file the flags would allow, and the control allows them", async () => {
    const report = await probeOperatingSystem(node);
    expect(report.mode, report.reason ?? "the probe gave no reason").toBe(
      "on",
    );
  }, 90_000);
});
