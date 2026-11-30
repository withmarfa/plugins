import { describe, expect, it } from "vitest";
import {
  fitsProblems,
  maxProblems,
  maxProblemsBytes,
  problemsBytes,
  problemsForWire,
  sandboxKey,
  sandboxWarning,
} from "../src/sandbox-problems.js";

/** The one-key fixture the server accepts: exactly 512 KiB of problems. */
function fixtureKey(): string {
  return `${"é".repeat(256 * 1024 - 4)}x`;
}

describe("the sandbox warning in a problems map", () => {
  it("keeps the warning sentence, and the fixture sizes the plan names", () => {
    expect(sandboxWarning).toBe(
      "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits.",
    );
    const fixture = { [fixtureKey()]: "" };
    expect(problemsBytes(fixture)).toBe(524_288);
    expect(problemsBytes({ ...fixture, [sandboxKey]: sandboxWarning })).toBe(
      524_456,
    );
    expect(fitsProblems(fixture)).toBe(true);
    expect(fitsProblems({ ...fixture, [sandboxKey]: sandboxWarning })).toBe(
      false,
    );
  });

  it("drops the one-key fixture from the end and keeps the warning alone", () => {
    const sent = { [fixtureKey()]: "" };
    const wire = problemsForWire(sent, sandboxWarning);
    expect(wire).toEqual({ [sandboxKey]: sandboxWarning });
    expect(problemsBytes(wire)).toBeLessThanOrEqual(maxProblemsBytes);
    expect(Object.keys(wire)).toHaveLength(1);
  });

  it("drops keys from the end until 200 remain, and never the warning", () => {
    const sent: Record<string, string> = {};
    for (let index = 0; index < maxProblems; index += 1) {
      sent[`retry-journal-full:${String(index).padStart(3, "0")}`] = "full";
    }
    const wire = problemsForWire(sent, sandboxWarning);
    expect(Object.keys(wire)).toHaveLength(maxProblems);
    expect(wire[sandboxKey]).toBe(sandboxWarning);
    expect(wire["retry-journal-full:199"]).toBeUndefined();
    expect(wire["retry-journal-full:000"]).toBe("full");
    expect(wire["retry-journal-full:198"]).toBe("full");
    expect(fitsProblems(wire)).toBe(true);
  });

  it("leaves a map that already holds the warning and already fits", () => {
    const sent = { kept: "yes", [sandboxKey]: sandboxWarning };
    expect(problemsForWire(sent, sandboxWarning)).toBe(sent);
  });

  it("removes the warning and nothing else when the sandbox is on", () => {
    const sent = { kept: "yes", [sandboxKey]: sandboxWarning, later: "too" };
    expect(problemsForWire(sent, undefined)).toEqual({
      kept: "yes",
      later: "too",
    });
    expect(problemsForWire({ kept: "yes" }, undefined)).toEqual({
      kept: "yes",
    });
  });

  it("keeps removing from the end while either limit is past", () => {
    const sent: Record<string, string> = {};
    for (let index = 0; index < 3; index += 1) {
      sent[`k${String(index)}`] = "é".repeat(200_000);
    }
    const wire = problemsForWire(sent, sandboxWarning);
    expect(wire[sandboxKey]).toBe(sandboxWarning);
    expect(fitsProblems(wire)).toBe(true);
    expect(Object.keys(wire).at(-1)).toBe(sandboxKey);
    expect(wire["k0"]).toBe(sent["k0"]);
  });
});
