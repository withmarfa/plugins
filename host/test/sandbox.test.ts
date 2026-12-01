import { describe, expect, it } from "vitest";
import { checkContained } from "../src/probe.js";
import { ConnectorSandbox } from "../src/sandbox.js";
import { SandboxUnavailable, startFailure } from "../src/sandbox-plan.js";

/** A sandbox whose probe works, or fails, as `outcomes` say in turn, and
 *  what it logged. */
function probing(...outcomes: ("works" | Error)[]) {
  const lines: string[] = [];
  const seen = { probes: 0 };
  const sandbox = new ConnectorSandbox(
    process.execPath,
    (line) => lines.push(line),
    {
      inputPaths: () => Promise.resolve([]),
      probe: () => {
        seen.probes += 1;
        const outcome = outcomes.shift();
        if (outcome === undefined) throw new Error("probed too often");
        return outcome === "works"
          ? Promise.resolve()
          : Promise.reject(outcome);
      },
    },
  );
  return { sandbox, lines, seen };
}

describe("deciding how a connector starts", () => {
  it("asks the machine again at each start, so neither answer outlives its cause", async () => {
    const { sandbox, seen } = probing(
      "works",
      new SandboxUnavailable("the resolver changed"),
      new Error("no space left on device"),
      "works",
    );
    const modes: string[] = [];
    for (let start = 0; start < 4; start++)
      modes.push((await sandbox.decide()).mode);
    expect(modes).toEqual(["on", "off", "unknown", "on"]);
    expect(seen.probes).toBe(4);
  });

  it("shares one probe between starts at the same time", async () => {
    const { sandbox, seen } = probing(
      "works",
      new SandboxUnavailable("it changed"),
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

  it("logs why it is off, or not known, once for each change, and that it is on again", async () => {
    const { sandbox, lines } = probing(
      "works",
      new SandboxUnavailable("(node:101) it failed"),
      new SandboxUnavailable("(node:202) it failed"),
      new Error("(node:303) it failed"),
      new Error("listen EADDRINUSE"),
      "works",
      "works",
    );
    for (let start = 0; start < 7; start++) await sandbox.decide();
    expect(lines).toEqual([
      "connectors start without the operating-system sandbox, under the host's usual limits: (node:101) it failed",
      "no connector starts until the host can check the operating-system sandbox: (node:303) it failed",
      "no connector starts until the host can check the operating-system sandbox: listen EADDRINUSE",
      "connectors start in the operating-system sandbox again",
    ]);
  });
});

describe("what a failed start in the sandbox says about this machine", () => {
  const unavailable = (
    platform: NodeJS.Platform,
    status: number | string | null,
    said = "",
  ) => startFailure(platform, status, said) instanceof SandboxUnavailable;

  it("is that the sandbox is unavailable only when that is what refused", () => {
    expect(unavailable("linux", 69, "sandbox: no landlock")).toBe(true);
    for (const error of ["EACCES", "EPERM", "ENOEXEC"])
      expect(unavailable("linux", error), error).toBe(true);
    expect(
      unavailable(
        "darwin",
        71,
        "sandbox-exec: sandbox_apply: Operation not permitted\n",
      ),
    ).toBe(true);
    expect(
      unavailable(
        "darwin",
        65,
        "sandbox-exec: unbound variable: mach-lookup at <input string>, line 1, column 27\n",
      ),
    ).toBe(true);
  });

  it("is nothing when a connector could have brought it about", () => {
    for (const status of [
      ...["EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "ENOENT", "ETIMEDOUT"],
      ...[null, 0, 1, 127, 134],
    ])
      for (const platform of ["linux", "darwin"] as const)
        expect(unavailable(platform, status), String(status)).toBe(false);
    for (const [status, said] of [
      [71, "sandbox-exec: sandbox_apply: Cannot allocate memory\n"],
      [71, "sandbox-exec: execvp() of 'node' failed: Too many open files\n"],
      // What it says for a file it has no descriptor left to open.
      [65, 'sandbox-exec: unable to open "dyld-support.sb": not found\n'],
    ] as const)
      expect(unavailable("darwin", status, said), said).toBe(false);
  });
});

describe("what a program in the sandbox could reach", () => {
  const line = {
    signal: "EPERM",
    socket: "EACCES",
    abstract: "EPERM",
    file: "EPERM",
    cwd: "/private/var/empty",
  };
  const judged = (over: Partial<typeof line>): unknown => {
    try {
      checkContained({ ...line, ...over });
      return "contained";
    } catch (error) {
      return error;
    }
  };
  const reaches = [
    "signal",
    "socket",
    "file",
    ...(process.platform === "linux" ? (["abstract"] as const) : []),
  ] as const;

  it("contains it only when the operating system refused each one", () => {
    expect(judged({})).toBe("contained");
    expect(judged({ signal: "EACCES" })).not.toBe("contained");
  });

  it("is not a sandbox when one was open", () => {
    for (const reach of reaches)
      expect(judged({ [reach]: "open" }), reach).toBeInstanceOf(
        SandboxUnavailable,
      );
  });

  it("says nothing when one failed for another reason", () => {
    for (const reach of reaches)
      for (const error of ["ESRCH", "EMFILE", "EAGAIN", "ENOMEM", undefined]) {
        const answer = judged({ [reach]: error });
        expect(answer, `${reach} ${String(error)}`).toBeInstanceOf(Error);
        expect(answer).not.toBeInstanceOf(SandboxUnavailable);
      }
  });
});
