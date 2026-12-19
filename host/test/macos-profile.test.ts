import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { macosEmpty, macosProfile } from "../src/macos-profile.js";
import { permissionFlags } from "../src/permission-flags.js";
import { planConnector } from "../src/sandbox-plan.js";
import type { MachineReach } from "../src/this-machine.js";

const strict = macosProfile({ ports: [] });

it("restricts file and socket grants inherited from the system profile", async () => {
  const node = await realpath(
    process.env["MARFA_PROBE_NODE"] ?? process.execPath,
  );
  const dir = await mkdtemp(join(await realpath("/tmp"), "marfa-profile-"));
  const code = join(dir, "read.mjs");
  const data = join(dir, "public.txt");
  const socket = join(dir, "logging.sock");
  const server = createServer((connection) => connection.end());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    await writeFile(data, "fixture");
    await writeFile(
      code,
      `import { readFileSync } from "node:fs";
import { connect } from "node:net";
const [data, path] = process.argv.slice(2);
let file;
try { file = readFileSync(data, "utf8"); } catch (e) { file = e.code; }
const socket = await new Promise((resolve) => {
  const s = connect(path);
  s.once("connect", () => { s.end(); resolve("connected"); });
  s.once("error", (e) => resolve(e.code));
});
const ca = readFileSync("/private/etc/ssl/cert.pem", "utf8").includes("-----BEGIN CERTIFICATE-----");
console.log(JSON.stringify({ file, socket, ca, zone: Intl.DateTimeFormat().resolvedOptions().timeZone }));`,
    );
    // Stand in for an Apple profile that grants a system directory and a logging socket.
    const imported = '(import "system.sb")';
    const profile = strict.replace(
      imported,
      [
        imported,
        '(allow file-read* (subpath (param "FIXTURE")))',
        '(allow network-outbound (literal (param "LOG_SOCKET")))',
      ].join("\n"),
    );
    const args = [
      ...permissionFlags(code),
      `--allow-fs-read=${data}`,
      "--allow-fs-read=/private/etc/ssl/cert.pem",
      code,
      data,
      socket,
    ];
    const run = promisify(execFile);
    const control = await run(node, args);
    expect(JSON.parse(control.stdout)).toEqual({
      file: "fixture",
      socket: "connected",
      ca: true,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    const confined = await run(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        profile,
        "-D",
        `NODE=${node}`,
        "-D",
        `CODE=${code}`,
        "-D",
        `FIXTURE=${dir}`,
        "-D",
        `LOG_SOCKET=${socket}`,
        node,
        ...args,
      ],
      { cwd: macosEmpty },
    );
    expect(JSON.parse(confined.stdout)).toEqual({
      file: "EPERM",
      socket: "EPERM",
      ca: true,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("a program under the profile and a live process of the same user", () => {
  const run = promisify(execFile);
  const secret = "another-connectors-key";
  let dir: string;
  let program: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(await realpath("/tmp"), "marfa-reach-"));
    program = join(dir, "reach");
    await run("cc", [
      "-Wall",
      "-Werror",
      "-o",
      program,
      join(import.meta.dirname, "fixtures/macos-reach.c"),
    ]);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const unsandboxed = async (...args: string[]): Promise<string> =>
    (await run(program, args)).stdout.trim();

  const confined = async (
    profile: string,
    ...args: string[]
  ): Promise<string> =>
    (
      await run(
        "/usr/bin/sandbox-exec",
        [
          "-p",
          profile,
          "-D",
          `NODE=${program}`,
          "-D",
          `CODE=${program}`,
          program,
          ...args,
        ],
        { cwd: macosEmpty },
      )
    ).stdout.trim();

  const withTarget = async (
    use: (pid: string) => Promise<string>,
  ): Promise<{ answer: string; target: string }> => {
    const target = spawn(program, ["target"], {
      env: { MARFA_API_KEY: secret },
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      const exited = once(target, "close");
      const output = text(target.stdout);
      await once(target.stdout, "readable");
      const answer = await use(String(target.pid));
      target.kill("SIGTERM");
      await exited;
      return { answer, target: (await output).replace("ready\n", "").trim() };
    } finally {
      target.kill("SIGKILL");
    }
  };

  it.each(["KERN_PROCARGS", "KERN_PROCARGS2"])(
    "cannot read its environment through %s",
    async (name) => {
      const control = await withTarget((pid) => unsandboxed(name, pid, secret));
      expect(control.answer).toBe("done");
      const held = await withTarget((pid) =>
        confined(strict, name, pid, secret),
      );
      expect(held.answer).toMatch(/^errno /);
    },
  );

  it("cannot read its process information, and can read its own", async () => {
    const control = await withTarget((pid) => unsandboxed("procinfo", pid));
    expect(control.answer).toBe("done");
    const held = await withTarget((pid) =>
      confined(strict, "procinfo", pid),
    );
    expect(held.answer).toMatch(/^errno /);
    expect(await confined(strict, "procinfo", "self")).toBe("done");
  });

  it.each(["F_SETOWN", "SIOCSPGRP"])(
    "cannot have the kernel signal it through %s",
    async (way) => {
      const control = await withTarget((pid) => unsandboxed(way, pid));
      expect(control).toEqual({ answer: "done", target: "SIGIO arrived" });
      // The fixture's datagram crosses loopback, which only this profile leaves open.
      const held = await withTarget((pid) =>
        confined(macosProfile("all"), way, pid),
      );
      expect(held).toEqual({
        answer: "errno 1",
        target: "SIGIO never arrived",
      });
    },
  );

  it("cannot leave a file where core dumps go", async () => {
    const file = `/cores/${dir.split("/").at(-1) ?? ""}`;
    // The folder's own permissions refuse some users with 13, never with 1.
    const denied = '(deny file-write-create (prefix "/cores/"))';
    try {
      const control = await confined(
        strict.replace(denied, ""),
        "core",
        file,
      );
      expect(control).not.toBe("errno 1");
    } finally {
      await rm(file, { force: true });
    }
    try {
      expect(await confined(strict, "core", file)).toBe("errno 1");
    } finally {
      await rm(file, { force: true });
    }
  });
});

describe("a connector's reach to this machine", () => {
  const run = promisify(execFile);
  const servers: Server[] = [];
  let dir: string;
  let program: string;
  let node: string;

  const listen = async (host: string, port = 0): Promise<number> => {
    const server = createServer((connection) => connection.end());
    servers.push(server);
    server.listen(port, host);
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  };

  beforeAll(async () => {
    node = await realpath(process.env["MARFA_PROBE_NODE"] ?? process.execPath);
    dir = await mkdtemp(join(await realpath("/tmp"), "marfa-machine-"));
    program = join(dir, "reach.mjs");
    await writeFile(
      program,
      `import net from "node:net";
const answers = [];
for (const target of process.argv.slice(2)) {
  const [host, port] = [target.slice(0, target.lastIndexOf(":")), target.slice(target.lastIndexOf(":") + 1)];
  answers.push(await new Promise((resolve) => {
    const socket = net.connect(Number(port), host);
    socket.once("connect", () => { socket.end(); resolve("open"); });
    socket.once("error", (error) => resolve(error.code));
  }));
}
console.log(JSON.stringify(answers));`,
    );
  });

  afterAll(async () => {
    for (const server of servers) server.close();
    await rm(dir, { recursive: true, force: true });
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
      platform: "darwin",
      node,
      file: program,
      args,
      env: {},
      reach,
    });
    return JSON.parse(
      (await run(plan.executable, plan.args, { cwd: plan.cwd })).stdout,
    ) as string[];
  };

  it("reaches only the ports it allows, over IPv4 and IPv6 loopback, and all of it once the owner allows that", async () => {
    const marfa = await listen("127.0.0.1");
    await listen("::1", marfa);
    const bridge = await listen("127.0.0.1");
    await listen("::1", bridge);
    const other = await listen("127.0.0.1");
    await listen("::1", other);
    const targets = [marfa, bridge, other].flatMap((port) => [
      `127.0.0.1:${String(port)}`,
      `::1:${String(port)}`,
    ]);
    const open = targets.map(() => "open");
    // The witness: each connection the profile refuses succeeds without it, and with the deny removed.
    expect(await reached("unsandboxed", targets)).toEqual(open);
    expect(await reached("all", targets)).toEqual(open);
    expect(await reached({ ports: [marfa, bridge] }, targets)).toEqual([
      "open",
      "open",
      "open",
      "open",
      "EPERM",
      "EPERM",
    ]);
    expect(await reached({ ports: [] }, targets)).toEqual(
      targets.map(() => "EPERM"),
    );
  });
});
