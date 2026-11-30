import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { launchConnector } from "../src/launch.js";
import { permissionFlags } from "../src/permission-flags.js";
import { describe, expect, it } from "vitest";
import { containedLine, probeOperatingSystem } from "../src/probe.js";

const node = process.env["MARFA_PROBE_NODE"] ?? process.execPath;

describe("the operating-system probe", () => {
  it("requires the operating system to refuse the signal to a live peer", () => {
    const line = {
      started: true,
      file: "EPERM",
      dns: "ok",
      socket: false,
      abstract: false,
      cwd: "/private/var/empty",
    };
    expect(containedLine({ ...line, signal: "EPERM" })).toBeUndefined();
    for (const signal of ["sent", "ESRCH", "EACCES", "error"]) {
      expect(containedLine({ ...line, signal })).toMatch(/signal/);
    }
    expect(containedLine(line)).toMatch(/signal/);
  });
  it("denies a signal, an outside socket and a file the flags would allow, and the control allows them", async () => {
    const report = await probeOperatingSystem(node);
    expect(report.mode, report.reason ?? "the probe gave no reason").toBe("on");
  }, 90_000);
  it("exchanges UDP and verified TLS data with local peers under the production flags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "probe-tls-"));
    const datagrams = createSocket("udp4");
    const tls = createServer();
    try {
      const cert = join(dir, "cert.pem");
      const key = join(dir, "key.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost",
        ],
        { stdio: "ignore" },
      );
      const ca = await readFile(cert, "utf8");
      tls.setSecureContext({ cert: ca, key: await readFile(key) });
      tls.on("secureConnection", (socket) => socket.end("verified"));
      tls.listen(0, "127.0.0.1");
      await once(tls, "listening");
      datagrams.on("message", (message, remote) => {
        datagrams.send(message, remote.port, remote.address);
      });
      datagrams.bind(0, "127.0.0.1");
      await once(datagrams, "listening");
      const file = join(dir, "network.mjs");
      await copyFile(join(import.meta.dirname, "fixtures/network.js"), file);
      const child = await launchConnector({
        node,
        file,
        args: [...permissionFlags(file), file],
        env: {
          CA: ca,
          TLS_PORT: String((tls.address() as AddressInfo).port),
          UDP_PORT: String(datagrams.address().port),
        },
      });
      let errors = "";
      child.stderr?.on("data", (chunk) => {
        errors += String(chunk);
      });
      expect((await child.exited).code, errors).toBe(0);
    } finally {
      tls.close();
      datagrams.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
