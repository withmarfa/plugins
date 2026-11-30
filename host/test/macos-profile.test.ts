import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { macosEmpty, macosProfile } from "../src/macos-profile.js";
import { permissionFlags } from "../src/permission-flags.js";

it.runIf(process.platform === "darwin")(
  "restricts file and socket grants inherited from the system profile",
  async () => {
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
  },
);
