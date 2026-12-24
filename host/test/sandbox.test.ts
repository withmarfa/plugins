import { describe, expect, it } from "vitest";
import {
  checkContained,
  lookupsFailed,
  type Shortfalls,
} from "../src/probe.js";
import { ConnectorSandbox } from "../src/sandbox.js";
import {
  CheckFailed,
  SandboxUnavailable,
  startFailure,
} from "../src/sandbox-plan.js";
import type { MachineReach } from "../src/this-machine.js";

function probing(...outcomes: ("works" | Shortfalls | Error)[]) {
  const lines: string[] = [];
  const seen = { probes: 0, reaches: [] as MachineReach[] };
  const sandbox = new ConnectorSandbox(
    process.execPath,
    (line) => lines.push(line),
    () => Promise.resolve([443, 47219]),
    {
      inputPaths: () => Promise.resolve([]),
      probe: (_, reach) => {
        seen.reaches.push(reach);
        seen.probes += 1;
        const outcome = outcomes.shift();
        if (outcome === undefined) throw new Error("probed too often");
        if (outcome instanceof Error) return Promise.reject(outcome);
        return Promise.resolve(outcome === "works" ? {} : outcome);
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
    expect(seen.reaches).toEqual(Array(4).fill({ ports: [443, 47219] }));
  });

  it("says why a connector starts without the sandbox", async () => {
    const { sandbox } = probing(
      new SandboxUnavailable(
        "sandbox-exec: sandbox_apply: Operation not permitted",
      ),
      "works",
    );
    expect(await sandbox.decide()).toEqual({
      mode: "off",
      reason: "sandbox-exec: sandbox_apply: Operation not permitted",
    });
    expect((await sandbox.decide()).reason).toBeUndefined();
  });

  it("still starts connectors in the sandbox when it does not keep this machine closed, says why, and logs it once", async () => {
    const reason =
      "the sandbox did not refuse a port of this machine it does not allow";
    const { sandbox, lines } = probing(
      { open: reason },
      { open: reason },
      "works",
    );
    expect(await sandbox.decide()).toMatchObject({ mode: "on", reason });
    expect(await sandbox.decide()).toMatchObject({ mode: "on", reason });
    expect((await sandbox.decide()).reason).toBeUndefined();
    expect(lines).toEqual([
      `connectors start in the operating-system sandbox, but ${reason}`,
      "connectors start in the operating-system sandbox again",
    ]);
  });

  it("gives both ways it falls short when this machine is open and lookups fail", async () => {
    const open = "the sandbox did not refuse a port of this machine";
    const lookups = "hostname lookups fail in the sandbox (EAI_AGAIN)";
    const { sandbox } = probing({ open, lookups }, { lookups });
    expect((await sandbox.decide()).reason).toBe(`${open}; ${lookups}`);
    expect((await sandbox.decide()).reason).toBe(lookups);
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

  it("gives what may be told of a check that failed: never a path, nor what a program printed", async () => {
    const path = "/Users/José Núñez García/node";
    const { sandbox } = probing(
      Object.assign(new Error(`ENOENT: no such file, realpath '${path}'`), {
        code: "ENOENT",
      }),
      startFailure("darwin", 71, `sandbox-exec: execvp() of '${path}' failed`),
      new CheckFailed("the signal peer did not start"),
      new Error(`something else at ${path}`),
    );
    const told: (string | undefined)[] = [];
    for (let start = 0; start < 4; start++) {
      const { mode, reported } = await sandbox.decide();
      expect(mode).toBe("unknown");
      told.push(reported);
    }
    expect(told).toEqual([
      "ENOENT",
      "the check of the sandbox ended with 71",
      "the signal peer did not start",
      undefined,
    ]);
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
    machine: "EPERM",
    machine6: "EPERM",
    cwd: "/private/var/empty",
  };
  const judged = (
    over: Partial<Record<keyof typeof line, string | undefined>>,
    platform: NodeJS.Platform = process.platform,
  ): unknown => {
    try {
      return (
        checkContained(
          { ...line, ...over } as Parameters<typeof checkContained>[0],
          platform,
        ) ?? "contained"
      );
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

describe.each(["darwin", "linux"] as const)(
  "what a program in the %s sandbox could reach on this machine",
  (platform) => {
    const line = {
      signal: "EPERM",
      socket: "EPERM",
      abstract: "EPERM",
      file: "EPERM",
      machine: "EPERM",
      machine6: "EPERM",
      cwd: "/private/var/empty",
    };
    const judged = (
      over: Partial<Record<keyof typeof line | "open", string | undefined>>,
    ): unknown => {
      try {
        return (
          checkContained(
            { ...line, ...over } as Parameters<typeof checkContained>[0],
            platform,
          ) ?? "contained"
        );
      } catch (error) {
        return error;
      }
    };

    it("is still a sandbox, one that leaves this machine open, when a port it does not allow was open", () => {
      expect(judged({ machine: "open" })).toBe(
        "the sandbox did not refuse a port of this machine it does not allow",
      );
      expect(judged({ machine6: "open" })).toBe(
        "the sandbox did not refuse a port of this machine it does not allow over IPv6",
      );
    });

    it("gives the reason the launcher printed for leaving this machine open", () => {
      const open = "this machine stays open: pidfd_getfd is refused here";
      expect(judged({ machine: "open", open })).toBe(open);
      expect(judged({ open })).toBe("contained");
    });

    it("is not a sandbox when something else it must refuse was open, whatever this machine's ports did", () => {
      expect(judged({ machine: "open", file: "open" })).toBeInstanceOf(
        SandboxUnavailable,
      );
    });

    it("says nothing when one failed for another reason, or was never tried over IPv4", () => {
      for (const error of ["ECONNREFUSED", "EMFILE", undefined]) {
        const answer = judged({ machine: error });
        expect(answer, String(error)).toBeInstanceOf(Error);
        expect(answer).not.toBeInstanceOf(SandboxUnavailable);
      }
      expect(judged({ machine6: "ECONNREFUSED" })).not.toBeInstanceOf(
        SandboxUnavailable,
      );
      expect(judged({ machine6: "ECONNREFUSED" })).toBeInstanceOf(Error);
    });

    it("takes a machine with no IPv6 loopback as contained", () => {
      expect(judged({ machine6: undefined })).toBe("contained");
    });
  },
);

describe("hostname lookups in the sandbox", () => {
  const resolvConf = "search lan\nnameserver 10.0.0.1\nnameserver fd00::1\n";
  const judged = (
    sandboxed: string,
    control: string,
    platform: NodeJS.Platform = "linux",
    conf = resolvConf,
  ) =>
    lookupsFailed(
      { resolver: sandboxed },
      { resolver: control },
      platform,
      conf,
    );

  it("fall short only when a nameserver answers outside the sandbox and not inside it", () => {
    for (const answer of ["found", "ENOTFOUND"]) {
      expect(judged(answer, "ENOTFOUND")).toBeUndefined();
      expect(judged(answer, "found")).toBeUndefined();
    }
    // With no answer outside either, the sandbox is not what stops it.
    for (const outside of ["EAI_AGAIN", "timeout"])
      expect(judged("EAI_AGAIN", outside)).toBeUndefined();
    for (const inside of ["EAI_AGAIN", "timeout", "ESERVFAIL"])
      expect(judged(inside, "ENOTFOUND")).toContain(
        `hostname lookups fail in the sandbox (${inside}), though they work outside it`,
      );
  });

  it("name the nameservers that must answer over TCP on Linux", () => {
    expect(judged("EAI_AGAIN", "ENOTFOUND")).toBe(
      "hostname lookups fail in the sandbox (EAI_AGAIN), though they work outside it. The sandbox asks the nameservers in /etc/resolv.conf (10.0.0.1, fd00::1) over TCP, and each must answer over TCP (RFC 7766)",
    );
    expect(judged("EAI_AGAIN", "ENOTFOUND", "linux", "")).toContain(
      "(127.0.0.1) over TCP",
    );
    expect(judged("EAI_AGAIN", "ENOTFOUND", "darwin")).toBe(
      "hostname lookups fail in the sandbox (EAI_AGAIN), though they work outside it",
    );
  });
});
