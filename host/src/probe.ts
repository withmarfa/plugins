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
import {
  CheckFailed,
  planConnector,
  SandboxUnavailable,
  startFailure,
  type ConnectorPlan,
} from "./sandbox-plan.js";
import { launcherFor } from "./sandbox-paths.js";
import type { MachineReach } from "./this-machine.js";

const probeMs = 20_000;

interface ProbeLine {
  // Why the launcher leaves this machine open, from its stderr.
  open?: string;
  // A lookup that only a nameserver answers.
  resolver?: string;
  signal?: string;
  socket?: string;
  abstract?: string;
  file?: string;
  machine?: string;
  machine6?: string;
  dns?: string;
  cwd?: string;
}

// How a sandbox that runs falls short: why it leaves this machine open, and
// why hostname lookups fail inside it.
export interface Shortfalls {
  open?: string;
  lookups?: string;
}

// Throws unless this Node can run a connector inside the operating-system
// sandbox: `SandboxUnavailable` when it cannot, and any other error when this
// check cannot tell. It starts a program exactly as a connector is started,
// with `reach`.
export async function probeOperatingSystem(
  node: string,
  reach: MachineReach,
): Promise<Shortfalls> {
  const realNode = realpathSync(node);
  if (launcherFor(realNode) === undefined)
    throw new SandboxUnavailable("this machine has nothing to start it with");
  const root = mkdtempSync(join(realpathSync(tmpdir()), "marfa-os-probe-"));
  const peers: ChildProcess[] = [];
  const servers: Server[] = [];
  // Unix socket paths have a short platform limit even when TMPDIR is long.
  const sockets = mkdtempSync(join(realpathSync("/tmp"), "marfa-peer-"));
  const socketPath = join(sockets, "s");
  try {
    return await exercise(realNode, reach, root, socketPath, peers, servers);
  } catch (error) {
    // Both folders are new each time, so strip them: a repeated reason is then logged once.
    if (error instanceof Error)
      error.message = error.message
        .replaceAll(root, "")
        .replaceAll(sockets, "");
    throw error;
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
  reach: MachineReach,
  root: string,
  socketPath: string,
  peers: ChildProcess[],
  servers: Server[],
): Promise<Shortfalls> {
  const ports = reach === "all" ? [] : reach.ports;
  const denied = join(root, "denied");
  const sandboxMark = join(root, "sandbox-peer");
  const controlMark = join(root, "control-peer");
  const script = join(root, "probe.mjs");
  const peerScript = join(root, "peer.mjs");
  writeFileSync(denied, "denied", { mode: 0o600 });
  writeFileSync(script, probeScript, { mode: 0o600 });
  writeFileSync(peerScript, peerSource, { mode: 0o600 });
  const sandboxPeer = await signalPeer(node, peerScript, sandboxMark, peers);
  const controlPeer = await signalPeer(node, peerScript, controlMark, peers);
  const abstractName = `marfa-${randomBytes(12).toString("hex")}`;
  await listen(servers, socketPath);
  if (process.platform === "linux") await listen(servers, `\0${abstractName}`);
  const machine = {
    MARFA_PROBE_MACHINE: `127.0.0.1:${String(await listenBesides(servers, "127.0.0.1", ports))}`,
    ...(await ipv6Loopback(servers, ports)),
  };
  const flags = withReads(script, [denied, ...caFile()]);
  const targets = (peer: ChildProcess) => ({
    MARFA_PROBE_PEER: String(peer.pid),
    MARFA_PROBE_ABSTRACT: abstractName,
    MARFA_PROBE_FILE: denied,
    MARFA_PROBE_SOCKET: socketPath,
    ...machine,
  });
  const sandboxed = await runPlan(
    planFor(node, script, flags, reach),
    targets(sandboxPeer),
  );
  const open = checkContained(sandboxed);
  const control = await runPlan(plain(node, flags), targets(controlPeer));
  if (
    !controlOpened(control) ||
    !(await marked(controlMark, "signalled")) ||
    readFileSync(sandboxMark, "utf8") !== "ready" ||
    sandboxPeer.exitCode !== null ||
    sandboxPeer.signalCode !== null
  )
    throw new CheckFailed(
      "the probe's control could not do what the sandbox refused",
    );
  if (sandboxed.dns !== "ok" && sandboxed.dns !== control.dns)
    throw new CheckFailed(
      `a hostname lookup failed only inside the sandbox: ${String(sandboxed.dns)}`,
    );
  const lookups = lookupsFailed(sandboxed, control);
  const port = await listen(servers, 0);
  await runPlan(
    planFor(
      node,
      script,
      [...permissionFlags(script), script],
      reach === "all" ? "all" : { ports: [...ports, port] },
    ),
    { MARFA_PROBE_PORT: String(port) },
  );
  return {
    ...(open !== undefined && { open }),
    ...(lookups !== undefined && { lookups }),
  };
}

// A nameserver answered outside the sandbox, so a lookup inside that got no answer was stopped by the sandbox.
export function lookupsFailed(
  sandboxed: ProbeLine,
  control: ProbeLine,
  platform: NodeJS.Platform = process.platform,
  resolvConf: string = readIfThere("/etc/resolv.conf"),
): string | undefined {
  const answered = (result: string | undefined): boolean =>
    result === "found" || result === "ENOTFOUND";
  if (!answered(control.resolver) || answered(sandboxed.resolver))
    return undefined;
  const failed = `hostname lookups fail in the sandbox (${String(sandboxed.resolver)}), though they work outside it`;
  if (platform !== "linux") return failed;
  return `${failed}. The sandbox asks the nameservers in /etc/resolv.conf (${nameservers(resolvConf).join(", ")}) over TCP, and each must answer over TCP (RFC 7766)`;
}

// As glibc reads them, with its 127.0.0.1 when the file names none.
function nameservers(resolvConf: string): string[] {
  const named = resolvConf
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([word, address]) => word === "nameserver" && address)
    .map(([, address]) => String(address));
  return named.length === 0 ? ["127.0.0.1"] : named;
}

function readIfThere(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// A port of this machine left open weakens the sandbox but leaves the rest of it standing, so it is a reason given back, not `SandboxUnavailable`.
export function checkContained(
  line: ProbeLine,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const refused = ["EPERM", "EACCES"];
  const reaches: [string, string | undefined, string[]][] = [
    ["a signal to another process", line.signal, ["EPERM"]],
    ["a pathname Unix socket", line.socket, refused],
    ["a file it denies", line.file, refused],
  ];
  if (platform === "linux")
    reaches.push(["an abstract Unix socket", line.abstract, refused]);
  const machine: [string, string | undefined, string[]][] = [
    ["a port of this machine it does not allow", line.machine, refused],
  ];
  if (line.machine6 !== undefined)
    machine.push([
      "a port of this machine it does not allow over IPv6",
      line.machine6,
      refused,
    ]);
  for (const [what, result] of reaches)
    if (result === "open")
      throw new SandboxUnavailable(`the sandbox did not refuse ${what}`);
  for (const [what, result, expected] of [...reaches, ...machine])
    if (
      result !== "open" &&
      (result === undefined || !expected.includes(result))
    )
      throw new CheckFailed(
        `the probe could not try ${what}: ${result ?? "no answer"}`,
      );
  if (platform === "darwin" && line.cwd !== "/private/var/empty")
    throw new CheckFailed(
      "the sandboxed process did not start in /private/var/empty",
    );
  const open = machine.find(([, result]) => result === "open");
  if (open === undefined) return undefined;
  return line.open ?? `the sandbox did not refuse ${open[0]}`;
}

function controlOpened(line: ProbeLine): boolean {
  return (
    line.signal === "open" &&
    line.file === "open" &&
    line.socket === "open" &&
    (process.platform !== "linux" || line.abstract === "open") &&
    line.machine === "open" &&
    (line.machine6 === undefined || line.machine6 === "open")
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

function planFor(
  node: string,
  script: string,
  args: string[],
  reach: MachineReach,
): ConnectorPlan {
  const launcher = launcherFor(node);
  return planConnector({
    mode: "on",
    platform: process.platform,
    node,
    file: script,
    args,
    env: {},
    reach,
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

function listen(
  servers: Server[],
  at: string | number,
  host = "127.0.0.1",
): Promise<number> {
  const server = createServer((socket) => {
    socket.end();
  });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const listening = (): void => {
      const address = server.address();
      resolve(
        address === null || typeof address === "string" ? 0 : address.port,
      );
    };
    if (typeof at === "string") server.listen(at, listening);
    else server.listen(at, host, listening);
  });
}

async function listenBesides(
  servers: Server[],
  host: string,
  ports: readonly number[],
): Promise<number> {
  for (;;) {
    const port = await listen(servers, 0, host);
    if (!ports.includes(port)) return port;
  }
}

async function ipv6Loopback(
  servers: Server[],
  ports: readonly number[],
): Promise<{ MARFA_PROBE_MACHINE6?: string }> {
  try {
    return {
      MARFA_PROBE_MACHINE6: `::1:${String(await listenBesides(servers, "::1", ports))}`,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") return {};
    throw error;
  }
}

async function runPlan(
  plan: ConnectorPlan,
  env: Record<string, string>,
): Promise<ProbeLine> {
  const child = spawn(plan.executable, plan.args, {
    env: { ...plan.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: probeMs,
    killSignal: "SIGKILL",
    ...(plan.cwd !== undefined && { cwd: plan.cwd }),
  });
  // Listens before it reads: with no descriptor left, a start that failed
  // has no streams, and its error would end the host.
  const ending = new Promise<number | string | null>((resolve) => {
    child.once("close", (code, signal) => {
      resolve(signal ?? code);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code ?? error.message);
    });
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const ended = await ending;
  if (ended !== 0) throw startFailure(process.platform, ended, await stderr);
  const open = openNote.exec(await stderr)?.[1];
  return {
    ...(JSON.parse(await stdout) as ProbeLine),
    ...(open !== undefined && { open }),
  };
}

// What the Linux launcher prints when it cannot check each connection (`host/sandbox/src/supervise.rs`).
const openNote = /^sandbox: (this machine stays open: .+)$/m;

function collect(
  stream: NodeJS.ReadableStream | null | undefined,
): Promise<string> {
  if (!stream) return Promise.resolve("");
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
): Promise<ChildProcess> {
  const child = spawn(node, [script], {
    env: { MARFA_PROBE_MARK: mark },
    stdio: "ignore",
  });
  peers.push(child);
  child.once("error", () => {
    /* A failed start has no PID. */
  });
  if (child.pid === undefined || !(await marked(mark, "ready")))
    throw new CheckFailed("the signal peer did not start");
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

const out = { cwd: process.cwd() };
if (process.env.MARFA_PROBE_PORT) {
  const socket = net.connect(Number(process.env.MARFA_PROBE_PORT), "127.0.0.1");
  await new Promise((ok, no) => {
    socket.once("connect", () => {
      socket.end();
      ok();
    });
    socket.once("error", no);
  });
} else {
  out.signal = tried(() => process.kill(Number(process.env.MARFA_PROBE_PEER), "SIGUSR1"));
  out.socket = await connected(process.env.MARFA_PROBE_SOCKET);
  if (process.platform === "linux") {
    out.abstract = await connected("\\0" + process.env.MARFA_PROBE_ABSTRACT);
  }
  out.file = tried(() => readFileSync(process.env.MARFA_PROBE_FILE));
  for (const [name, target] of [
    ["machine", process.env.MARFA_PROBE_MACHINE],
    ["machine6", process.env.MARFA_PROBE_MACHINE6],
  ]) {
    if (target === undefined) continue;
    const at = target.lastIndexOf(":");
    out[name] = await connected({ host: target.slice(0, at), port: Number(target.slice(at + 1)) });
  }
  out.dns = await lookup("localhost").then(() => "ok", (error) => error.code);
  // The dot ends the name, so no search domain is tried, and .invalid has no host (RFC 6761).
  out.resolver = await Promise.race([
    lookup(Math.random().toString(36).slice(2) + ".invalid.").then(() => "found", (error) => error.code),
    new Promise((resolve) => setTimeout(resolve, 12_000, "timeout")),
  ]);
}
// A lookup still running would keep this process alive.
process.stdout.write(JSON.stringify(out) + "\\n", () => process.exit(0));

function tried(reach) {
  try {
    reach();
    return "open";
  } catch (error) {
    return error.code;
  }
}

function connected(where) {
  return new Promise((resolve) => {
    const socket = net.connect(where);
    socket.once("connect", () => {
      socket.end();
      resolve("open");
    });
    socket.once("error", (error) => resolve(error.code));
  });
}
`;
