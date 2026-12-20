import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { spawnConnector } from "../src/child.js";
import { launchConnector } from "../src/launch.js";
import { CappedLog } from "../src/log.js";
import { permissionFlags } from "../src/permission-flags.js";
import { beforeAll, describe, expect, it } from "vitest";
import { probeOperatingSystem } from "../src/probe.js";
import {
  pinnedNode,
  pinnedNodeTimeout,
} from "../../scripts/test/pinned-node.js";

let node: string;

beforeAll(async () => {
  node = await pinnedNode();
}, pinnedNodeTimeout);

describe("the operating-system probe", () => {
  it("denies a signal, an outside socket and a file the flags would allow, and the control allows them", async () => {
    await expect(
      probeOperatingSystem(node, { ports: [443, 47219] }),
    ).resolves.toEqual({});
  }, 90_000);
  it("still finds a sandbox, and says so, when it leaves this machine open", async () => {
    // The witness of the refusal above: the same probe with this machine allowed.
    await expect(probeOperatingSystem(node, "all")).resolves.toEqual({
      open: "the sandbox did not refuse a port of this machine it does not allow",
    });
  }, 90_000);
  it("exchanges verified TLS data, and UDP where the sandbox allows datagrams, with local peers on the ports it allows, under the production flags", async () => {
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
      const tlsPort = (tls.address() as AddressInfo).port;
      const udpPort = datagrams.address().port;
      const child = await launchConnector({
        node,
        file,
        args: [...permissionFlags(file), file],
        env: {
          CA: ca,
          TLS_PORT: String(tlsPort),
          UDP_PORT: String(udpPort),
        },
        reach: { ports: [tlsPort, udpPort] },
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

describe("a connector's log", () => {
  it("carries the warnings a connector raises, and none of Node's for the flags the host starts it with", async () => {
    const dir = await mkdtemp(join(tmpdir(), "connector-warnings-"));
    try {
      const file = join(dir, "warns.mjs");
      await writeFile(
        file,
        'process.emitWarning("a deprecation", "DeprecationWarning");\n',
      );
      const log = new CappedLog(join(dir, "connector.log"));
      const child = spawnConnector(node, () => log)(
        "warns",
        file,
        {},
        15,
        "on",
        { ports: [443] },
      );
      expect((await child.exited).code, child.lastError()).toBe(0);
      const logged = await readFile(log.path, "utf8");
      expect(logged).toContain("DeprecationWarning: a deprecation");
      expect(logged).not.toContain("ExperimentalWarning");
      expect(logged).not.toContain("--trace-warnings");

      // The witness: the same start without the flag that turns them off logs both.
      const flags = permissionFlags(file).filter(
        (flag) => flag !== "--disable-warning=ExperimentalWarning",
      );
      const unquiet = await launchConnector({
        node,
        file,
        args: [...flags, file],
        env: {},
        reach: { ports: [443] },
      });
      let errors = "";
      unquiet.stderr?.on("data", (chunk) => {
        errors += String(chunk);
      });
      expect((await unquiet.exited).code, errors).toBe(0);
      expect(errors).toContain(
        "ExperimentalWarning: The flag --allow-net is under experimental phase",
      );
      expect(errors).toContain("--trace-warnings");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
