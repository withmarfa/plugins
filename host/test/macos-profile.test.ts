import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { macosEmpty, macosProfile } from "../src/macos-profile.js";
import { permissionFlags } from "../src/permission-flags.js";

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
    const profile = macosProfile().replace(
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

  /** What `use` answers about a live target, and what the target saw. */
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
        confined(macosProfile(), name, pid, secret),
      );
      expect(held.answer).toMatch(/^errno /);
    },
  );

  it("cannot read its process information, and can read its own", async () => {
    const control = await withTarget((pid) => unsandboxed("procinfo", pid));
    expect(control.answer).toBe("done");
    const held = await withTarget((pid) =>
      confined(macosProfile(), "procinfo", pid),
    );
    expect(held.answer).toMatch(/^errno /);
    expect(await confined(macosProfile(), "procinfo", "self")).toBe("done");
  });

  it.each(["F_SETOWN", "SIOCSPGRP"])(
    "cannot have the kernel signal it through %s",
    async (way) => {
      const control = await withTarget((pid) => unsandboxed(way, pid));
      expect(control).toEqual({ answer: "done", target: "SIGIO arrived" });
      const held = await withTarget((pid) =>
        confined(macosProfile(), way, pid),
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
        macosProfile().replace(denied, ""),
        "core",
        file,
      );
      expect(control).not.toBe("errno 1");
    } finally {
      await rm(file, { force: true });
    }
    try {
      expect(await confined(macosProfile(), "core", file)).toBe("errno 1");
    } finally {
      await rm(file, { force: true });
    }
  });
});
