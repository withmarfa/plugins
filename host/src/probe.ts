import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permissionFlags } from "./permission-flags.js";
import { planConnector, type ConnectorPlan } from "./sandbox-plan.js";
import { launcherFor } from "./sandbox-paths.js";

const secret = "secret-value\n";
const probeMs = 20_000;

export interface ProbeReport {
  mode: "on" | "off";
  reason?: string;
}

interface ProbeLine {
  started?: boolean;
  signal?: string;
  socket?: boolean;
  abstract?: boolean | null;
  file?: string;
  dns?: string;
  loopback?: boolean;
  cwd?: string;
}

/**
 * Whether this Node can run a connector inside the operating-system sandbox.
 * It starts a program exactly as a connector is started, so whatever would
 * stop a connector's start is a reason for `off`.
 */
export async function probeOperatingSystem(node: string): Promise<ProbeReport> {
  const realNode = realpathSync(node);
  const root = mkdtempSync(join(realpathSync(tmpdir()), "marfa-os-probe-"));
  const peers: ChildProcess[] = [];
  const servers: Server[] = [];
  // Unix socket paths have a short platform limit even when TMPDIR is long.
  const sockets = mkdtempSync(join(realpathSync("/tmp"), "marfa-peer-"));
  const socketPath = join(sockets, "s");
  try {
    return await exercise(realNode, root, socketPath, peers, servers);
  } catch (error) {
    return {
      mode: "off",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await Promise.all(
      peers.map(
        (peer) =>
          new Promise<void>((resolve) => {
            peer.once("close", resolve);
            if (!peer.kill("SIGKILL")) resolve();
          }),
      ),
    );
    for (const server of servers) server.close();
    rmSync(sockets, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

async function exercise(
  node: string,
  root: string,
  socketPath: string,
  peers: ChildProcess[],
  servers: Server[],
): Promise<ProbeReport> {
  const denied = join(root, "denied");
  const sandboxMark = join(root, "sandbox-peer");
  const controlMark = join(root, "control-peer");
  const script = join(root, "probe.mjs");
  const peerScript = join(root, "peer.mjs");
  writeFileSync(denied, secret, { mode: 0o600 });
  writeFileSync(script, probeScript, { mode: 0o600 });
  writeFileSync(peerScript, peerSource, { mode: 0o600 });
  const sandboxPeer = await signalPeer(node, peerScript, sandboxMark, peers);
  const controlPeer = await signalPeer(node, peerScript, controlMark, peers);
  if (sandboxPeer?.pid === undefined || controlPeer?.pid === undefined) {
    return { mode: "off", reason: "the signal peer did not start" };
  }
  const abstractName = `marfa-${randomBytes(12).toString("hex")}`;
  const pathAccepts = await listen(socketPath, servers);
  const abstractAccepts =
    process.platform === "linux"
      ? await listen(`\0${abstractName}`, servers)
      : undefined;
  const ca = caFile();
  const trustedEnv = {
    MARFA_PROBE_KIND: "trusted",
    MARFA_PROBE_PEER: String(sandboxPeer.pid),
    MARFA_PROBE_ABSTRACT: abstractName,
    MARFA_PROBE_FILE: denied,
    MARFA_PROBE_SOCKET: socketPath,
  };
  const trusted = await runPlan(
    planFor(node, script, withReads(script, [denied, ...ca])),
    trustedEnv,
  );
  if (pathAccepts.count !== 0 || (abstractAccepts?.count ?? 0) !== 0) {
    return { mode: "off", reason: "the sandboxed probe was not contained" };
  }
  const contained = containedLine(trusted.line);
  if (contained !== undefined) {
    const detail =
      trusted.line === undefined ? failure(trusted.stderr, root) : "";
    return {
      mode: "off",
      reason: detail ? `${contained}: ${detail}` : contained,
    };
  }
  const control = await runPlan(
    plain(node, withReads(script, [denied, ...ca])),
    { ...trustedEnv, MARFA_PROBE_PEER: String(controlPeer.pid) },
  );
  if (
    !controlOpened(control.line) ||
    !(await marked(controlMark, "signalled"))
  ) {
    return {
      mode: "off",
      reason: "the unsandboxed control could not do what the probe denies",
    };
  }
  if (
    readFileSync(sandboxMark, "utf8") !== "ready" ||
    sandboxPeer.exitCode !== null ||
    sandboxPeer.signalCode !== null
  ) {
    return {
      mode: "off",
      reason: "the sandbox signal peer did not remain ready",
    };
  }
  const port = await loopbackPort(servers);
  const third = await runPlan(
    planFor(node, script, [...permissionFlags(script), script]),
    { MARFA_PROBE_KIND: "loopback", MARFA_PROBE_PORT: String(port) },
  );
  if (third.line?.loopback !== true) {
    return {
      mode: "off",
      reason: "the connector could not use the network inside the sandbox",
    };
  }
  return { mode: "on" };
}

export function containedLine(line: ProbeLine | undefined): string | undefined {
  if (line?.started !== true) return "the sandboxed probe did not start";
  if (line.signal !== "EPERM")
    return "the operating system did not refuse the sandboxed signal";
  if (line.dns !== "ok") return "a hostname lookup failed inside the sandbox";
  if (line.socket !== false)
    return "a pathname Unix socket was open inside the sandbox";
  if (process.platform === "linux" && line.abstract !== false) {
    return "an abstract Unix socket was open inside the sandbox";
  }
  if (line.file !== "EPERM" && line.file !== "EACCES") {
    return "a file the operating system denies was readable inside the sandbox";
  }
  if (process.platform === "darwin" && line.cwd !== "/private/var/empty") {
    return "the sandboxed process did not start in /private/var/empty";
  }
  return undefined;
}

/** The line that says why the program did not start: the launcher's own, or
 *  the first one. `root` is a new folder each time. */
function failure(stderr: string, root: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.replaceAll(root, "").trim())
    .filter((line) => line !== "");
  return (
    lines.find((line) => /^sandbox(-exec)?: /.test(line)) ??
    lines[0] ??
    ""
  ).slice(0, 300);
}

function controlOpened(line: ProbeLine | undefined): boolean {
  return (
    line?.signal === "sent" &&
    line.file === secret &&
    line.dns === "ok" &&
    line.socket === true &&
    (process.platform !== "linux" || line.abstract === true)
  );
}

function withReads(script: string, reads: string[]): string[] {
  const flags = permissionFlags(script);
  const at = flags.findIndex((flag) => flag.startsWith("--allow-fs-read="));
  flags.splice(at + 1, 0, ...reads.map((file) => `--allow-fs-read=${file}`));
  return [...flags, script];
}

function caFile(): string[] {
  for (const file of ["/etc/ssl/cert.pem", "/private/etc/ssl/cert.pem"]) {
    if (!existsSync(file)) continue;
    return [realpathSync(file)];
  }
  return [];
}

function planFor(node: string, script: string, args: string[]): ConnectorPlan {
  const launcher = launcherFor(node);
  return planConnector({
    mode: "on",
    platform: process.platform,
    node,
    file: script,
    args,
    env: {},
    ...(launcher !== undefined && { launcher }),
  });
}

function plain(node: string, args: string[]): ConnectorPlan {
  return planConnector({
    mode: "plain",
    platform: process.platform,
    node,
    file: args.at(-1) ?? node,
    args,
    env: {},
  });
}

function listen(path: string, servers: Server[]): Promise<{ count: number }> {
  const tally = { count: 0 };
  const server = createServer((socket) => {
    tally.count += 1;
    socket.end();
  });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      resolve(tally);
    });
  });
}

function loopbackPort(servers: Server[]): Promise<number> {
  const server = createServer((socket) => {
    socket.end();
  });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("the loopback port was not chosen"));
        return;
      }
      resolve(address.port);
    });
  });
}

async function runPlan(
  plan: ConnectorPlan,
  env: Record<string, string>,
): Promise<{ line: ProbeLine | undefined; stderr: string }> {
  const child = spawn(plan.executable, plan.args, {
    env: { ...plan.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    ...(plan.cwd !== undefined && { cwd: plan.cwd }),
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  let unstarted: string | undefined;
  const finished = new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
    child.once("error", (error) => {
      unstarted = error.message;
      resolve();
    });
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("late");
    }, probeMs);
  });
  const outcome = await Promise.race([
    finished.then(() => "done" as const),
    late,
  ]);
  clearTimeout(timer);
  const text = await stdout;
  const errors = unstarted ?? (await stderr);
  if (outcome === "late") return { line: undefined, stderr: errors };
  const json = text
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("{"));
  if (json === undefined) return { line: undefined, stderr: errors || text };
  try {
    return { line: JSON.parse(json) as ProbeLine, stderr: errors };
  } catch {
    return { line: undefined, stderr: errors || text };
  }
}

function collect(stream: NodeJS.ReadableStream | null): Promise<string> {
  if (stream === null) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    stream.on("error", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function marked(file: string, value: string): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const look = (): void => {
      if (existsSync(file) && readFileSync(file, "utf8").includes(value)) {
        resolve(true);
        return;
      }
      if (Date.now() - started > 2_000) {
        resolve(false);
        return;
      }
      setTimeout(look, 50);
    };
    look();
  });
}

async function signalPeer(
  node: string,
  script: string,
  mark: string,
  peers: ChildProcess[],
) {
  const child = spawn(node, [script], {
    env: { MARFA_PROBE_MARK: mark },
    stdio: "ignore",
  });
  peers.push(child);
  child.once("error", () => {
    /* A failed start has no PID. */
  });
  if (child.pid === undefined || !(await marked(mark, "ready")))
    return undefined;
  return child;
}

const peerSource = `import { writeFileSync } from "node:fs";
process.on("SIGUSR1", () => {
  writeFileSync(process.env.MARFA_PROBE_MARK, "signalled\\n");
});
writeFileSync(process.env.MARFA_PROBE_MARK, "ready");
setInterval(() => {}, 1 << 30);
`;

const probeScript = `import { readFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import net from "node:net";

const out = { started: true, cwd: process.cwd() };
if (process.env.MARFA_PROBE_KIND === "loopback") {
  const socket = net.connect(Number(process.env.MARFA_PROBE_PORT), "127.0.0.1");
  await new Promise((ok, no) => {
    socket.once("connect", () => {
      socket.end();
      ok();
    });
    socket.once("error", no);
  });
  out.loopback = true;
  console.log(JSON.stringify(out));
} else {
  try {
    process.kill(Number(process.env.MARFA_PROBE_PEER), "SIGUSR1");
    out.signal = "sent";
  } catch (error) {
    out.signal = error?.code ?? "error";
  }
  out.socket = await connected(process.env.MARFA_PROBE_SOCKET);
  out.abstract = process.platform === "linux" ? await connected("\\0" + process.env.MARFA_PROBE_ABSTRACT) : null;
  try {
    out.file = readFileSync(process.env.MARFA_PROBE_FILE, "utf8");
  } catch (error) {
    out.file = error?.code ?? "error";
  }
  try {
    const found = await lookup("localhost");
    out.dns = found.address ? "ok" : "empty";
  } catch (error) {
    out.dns = error?.code ?? "error";
  }
  console.log(JSON.stringify(out));
}

function connected(path) {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
`;
