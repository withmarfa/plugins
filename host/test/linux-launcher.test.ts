import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { inputPaths, takeInputs } from "../src/inputs.js";
import { permissionFlags } from "../src/permission-flags.js";
import { probeOperatingSystem } from "../src/probe.js";
import { ConnectorSandbox } from "../src/sandbox.js";
import { planConnector } from "../src/sandbox-plan.js";
import type { MachineReach } from "../src/this-machine.js";
import { scratch } from "./helpers.js";

const node = realpathSync(process.execPath);
const launcher = process.env["MARFA_SANDBOX_BIN"];

afterEach(() => {
  process.env["MARFA_SANDBOX_BIN"] = launcher;
});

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

  it("sees a file deleted and made again, whose inode number the new one can have", () => {
    const file = join(scratch(), "resolv.conf");
    writeFileSync(file, "nameserver 127.0.0.1\n");
    for (let again = 0; again < 20; again++) {
      const inputs = takeInputs([file]);
      expect(inputs.now()).toBe(inputs.taken);
      rmSync(file);
      // Longer than a tick of the clock files are dated by.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      writeFileSync(file, "nameserver 127.0.0.1\n");
      expect(inputs.now()).not.toBe(inputs.taken);
    }
  });

  it("lets a connector start threads and no process", async () => {
    const file = join(scratch(), "start.mjs");
    writeFileSync(
      file,
      `import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { Worker } from "node:worker_threads";
const made = spawnSync(process.execPath, ["--version"]);
const thread = await new Promise((resolve, reject) => {
  const worker = new Worker(
    'require("node:worker_threads").parentPort.postMessage("ran")',
    { eval: true },
  );
  worker.once("message", resolve);
  worker.once("error", reject);
});
const { address } = await lookup("localhost");
console.log(JSON.stringify({
  process: made.error?.code ?? "started",
  thread,
  lookup: address !== "",
}));
`,
    );
    const run = async (executable: string, args: string[]) => {
      const { stdout } = await promisify(execFile)(executable, args);
      return JSON.parse(stdout) as unknown;
    };
    // The witness: outside the sandbox the same program starts one.
    expect(await run(node, [file])).toEqual({
      process: "started",
      thread: "ran",
      lookup: true,
    });
    expect(await run(launcher ?? "", [node, file, "--", node, file])).toEqual({
      process: "EPERM",
      thread: "ran",
      lookup: true,
    });
  }, 30_000);

  it("decides off only for what the launcher says no connector caused, and on once it works", async () => {
    const lines: string[] = [];
    const sandbox = new ConnectorSandbox(
      node,
      (line) => lines.push(line),
      () => Promise.resolve([443, 47219]),
    );
    const mode = async () => (await sandbox.decide()).mode;
    standIn(`echo 'sandbox: the hosts line uses wins' >&2; exit 69`);
    expect(await mode()).toBe("off");
    standIn(`echo 'sandbox: could not open x' >&2; exit 1`);
    expect(await mode()).toBe("unknown");
    // Its inputs are listed, and the start itself is what stops.
    const start = (script: string): void => {
      standIn(`[ "$1" = --inputs ] && exit 0\n${script}`);
    };
    start(`echo 'sandbox: no ruleset' >&2; exit 69`);
    expect(await mode()).toBe("off");
    start(`echo 'sandbox: no memory' >&2; exit 1`);
    expect(await mode()).toBe("unknown");
    start("kill -9 $$");
    expect(await mode()).toBe("unknown");
    process.env["MARFA_SANDBOX_BIN"] = launcher;
    const decision = await sandbox.decide();
    expect(decision.mode, lines.join("\n")).toBe("on");
    expect(decision.inputs?.taken).not.toBe("");
    expect(lines).toEqual([
      expect.stringContaining("uses wins"),
      expect.stringContaining("could not open x"),
      expect.stringContaining("no ruleset"),
      expect.stringContaining("no memory"),
      expect.stringContaining("SIGKILL"),
      "connectors start in the operating-system sandbox again",
    ]);
  }, 90_000);
});

describe("a connector's reach to this machine", () => {
  const run = promisify(execFile);
  const servers: Server[] = [];
  let dir: string;
  let program: string;

  const listen = async (host: string, port = 0): Promise<number> => {
    const server = createServer((connection) => connection.end());
    servers.push(server);
    server.listen(port, host);
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  };

  // This machine's own address that is not loopback, such as the runner's on its network.
  const own = (): string => {
    const found = Object.values(networkInterfaces())
      .flat()
      .find(
        (one) => one !== undefined && !one.internal && one.family === "IPv4",
      );
    if (found === undefined)
      throw new Error("this machine has no address but loopback");
    return found.address;
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "marfa-reach-"));
    program = join(dir, "reach.mjs");
    writeFileSync(
      program,
      `import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import net from "node:net";
const answers = [];
for (const target of process.argv.slice(2)) {
  if (target === "udp") {
    answers.push(await new Promise((resolve) => {
      const socket = createSocket("udp4");
      socket.once("error", (error) => resolve(error.code));
      socket.bind(0, () => { socket.close(); resolve("open"); });
    }));
    continue;
  }
  if (target === "listen") {
    answers.push(await new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", (error) => resolve(error.code));
      server.listen(0, "127.0.0.1", () => { server.close(); resolve("open"); });
    }));
    continue;
  }
  if (target.startsWith("lookup:")) {
    answers.push(await lookup(target.slice(7)).then(() => "found", (error) => error.code));
    continue;
  }
  const at = target.lastIndexOf(":");
  answers.push(await new Promise((resolve) => {
    const socket = net.connect({ host: target.slice(0, at), port: Number(target.slice(at + 1)), timeout: 10_000 });
    socket.once("connect", () => { socket.end(); resolve("open"); });
    socket.once("timeout", () => { socket.destroy(); resolve("timeout"); });
    socket.once("error", (error) => resolve(error.code));
  }));
}
console.log(JSON.stringify(answers));`,
    );
  });

  afterAll(() => {
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const reached = async (
    reach: MachineReach | "unsandboxed",
    targets: string[],
  ): Promise<string[]> => {
    const args = [...permissionFlags(program), program, ...targets];
    if (reach === "unsandboxed")
      return JSON.parse((await run(node, args)).stdout) as string[];
    const plan = planConnector({
      mode: "on",
      platform: "linux",
      node,
      file: program,
      args,
      env: {},
      launcher: launcher ?? "",
      reach,
    });
    const { stdout, stderr } = await run(plan.executable, plan.args);
    expect(stderr).not.toContain("sandbox:");
    return JSON.parse(stdout) as string[];
  };

  it("reaches only the ports it allows at each address of this machine, and all of it once the owner allows that", async () => {
    const marfa = await listen("0.0.0.0");
    const other = await listen("0.0.0.0");
    const addresses = ["127.0.0.1", own(), "0.0.0.0", "::ffff:127.0.0.1"];
    try {
      await listen("::1", marfa);
      await listen("::1", other);
      addresses.push("::1");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRNOTAVAIL")
        throw error;
    }
    const targets = [marfa, other].flatMap((port) =>
      addresses.map((address) => `${address}:${String(port)}`),
    );
    const open = targets.map(() => "open");
    // The witness: each connection the sandbox refuses succeeds without it, and with this machine allowed.
    expect(await reached("unsandboxed", targets)).toEqual(open);
    expect(await reached("all", targets)).toEqual(open);
    expect(await reached({ ports: [marfa] }, targets)).toEqual([
      ...addresses.map(() => "open"),
      ...addresses.map(() => "EPERM"),
    ]);
  }, 60_000);

  it("takes no connection, even once the owner allows this machine", async () => {
    // The witness: outside the sandbox the same program listens.
    expect(await reached("unsandboxed", ["listen"])).toEqual(["open"]);
    expect(await reached({ ports: [] }, ["listen"])).toEqual(["EPERM"]);
    expect(await reached("all", ["listen"])).toEqual(["EPERM"]);
  }, 60_000);

  it("finds a name over TCP and reaches another machine, with no UDP socket", async () => {
    const nameservers = readFileSync("/etc/resolv.conf", "utf8")
      .split("\n")
      .filter((line) => line.startsWith("nameserver"));
    const targets = ["udp", "lookup:github.com", "github.com:443"];
    // The witness: outside the sandbox the same program makes a UDP socket.
    expect(await reached("unsandboxed", targets)).toEqual([
      "open",
      "found",
      "open",
    ]);
    // With UDP refused, the lookup asked a nameserver over TCP.
    expect(await reached({ ports: [] }, targets), nameservers.join()).toEqual([
      "EPERM",
      "found",
      "open",
    ]);
  }, 60_000);

  it("reads as on, with the launcher's reason, when the launcher leaves this machine open", async () => {
    const why = "pidfd_getfd is refused here (Operation not permitted)";
    standIn(
      [
        `[ "$1" = --inputs ] && exec '${launcher ?? ""}' "$@"`,
        `echo 'sandbox: this machine stays open: ${why}' >&2`,
        `node=$1 code=$2`,
        `shift 2`,
        `while [ "$1" != -- ]; do shift; done`,
        `exec '${launcher ?? ""}' "$node" "$code" --this-machine "$@"`,
      ].join("\n"),
    );
    await expect(probeOperatingSystem(node, { ports: [443] })).resolves.toEqual(
      { open: `this machine stays open: ${why}` },
    );
    const decision = await new ConnectorSandbox(
      node,
      () => undefined,
      () => Promise.resolve([443]),
    ).decide();
    expect(decision).toMatchObject({
      mode: "on",
      reason: `this machine stays open: ${why}`,
    });
    // The witness: the launcher itself keeps this machine closed and says nothing.
    process.env["MARFA_SANDBOX_BIN"] = launcher;
    await expect(probeOperatingSystem(node, { ports: [443] })).resolves.toEqual(
      {},
    );
  }, 90_000);
});
