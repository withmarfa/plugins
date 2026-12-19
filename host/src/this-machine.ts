import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { hostOf, privateHostSet } from "@withmarfa/connector/network";

// What a sandboxed connector may reach on this machine: only these ports, or
// all of it once its private-hosts setting names this machine.
export type MachineReach = "all" | { ports: readonly number[] };

export function isPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
  );
}

export function urlPort(address: string): number {
  const url = new URL(address);
  if (url.port !== "") return Number(url.port);
  if (url.protocol === "https:") return 443;
  if (url.protocol === "http:") return 80;
  throw new Error(`${address} is neither https nor http`);
}

export const lookupMs = 5000;

export interface ThisMachine {
  hostname(): string;
  addresses(): string[];
  lookup(host: string): Promise<string[]>;
}

export const thisMachine: ThisMachine = {
  hostname,
  addresses: () =>
    Object.values(networkInterfaces()).flatMap((all) =>
      (all ?? []).map((one) => one.address),
    ),
  lookup: async (host) =>
    (await lookup(host, { all: true })).map((one) => one.address),
};

export async function isThisMachine(
  host: string,
  signal: AbortSignal,
  machine: ThisMachine = thisMachine,
): Promise<boolean | undefined> {
  const own = new BlockList();
  own.addSubnet("127.0.0.0", 8, "ipv4");
  own.addAddress("0.0.0.0", "ipv4");
  own.addAddress("::1", "ipv6");
  own.addAddress("::", "ipv6");
  for (const address of machine.addresses()) {
    const ip = ipOf(address);
    if (ip !== undefined) own.addAddress(ip.address, ip.family);
  }
  const mine = (address: string): boolean => {
    const ip = ipOf(address);
    return ip !== undefined && own.check(ip.address, ip.family);
  };
  const name = host.toLowerCase().replace(/\.$/, "");
  if (ipOf(name) !== undefined) return mine(name);
  if (
    name === "localhost" ||
    name === machine.hostname().toLowerCase().replace(/\.$/, "")
  )
    return true;
  try {
    return (await within(machine.lookup(name), signal)).some(mine);
  } catch {
    return undefined;
  }
}

function ipOf(
  text: string,
): { address: string; family: "ipv4" | "ipv6" } | undefined {
  const address = text.replace(/%.*$/, "");
  const version = isIP(address);
  if (version === 4) return { address, family: "ipv4" };
  if (version === 6) return { address, family: "ipv6" };
  return undefined;
}

function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop);
    });
  });
}

export async function namesThisMachine(
  value: string,
  setting: string,
  signal: AbortSignal,
  machine: ThisMachine = thisMachine,
): Promise<{ named: boolean; unresolved: string[] }> {
  let hosts: string[];
  try {
    hosts = [...privateHostSet(value, setting)];
  } catch {
    return { named: false, unresolved: [] };
  }
  const found = await Promise.all(
    hosts.map((host) => isThisMachine(host, signal, machine)),
  );
  return {
    named: found.includes(true),
    unresolved: hosts.filter((_, at) => found[at] === undefined),
  };
}

// The kit sends telemetry only while the general endpoint is set (`kit/src/telemetry.ts`).
function telemetryEndpoints(env: NodeJS.ProcessEnv): string[] {
  const value = (name: string): string | undefined => {
    const given = env[name]?.trim();
    return given === undefined || given === "" ? undefined : given;
  };
  const general = value("OTEL_EXPORTER_OTLP_ENDPOINT");
  if (general === undefined) return [];
  return [
    value("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") ?? general,
    value("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT") ?? general,
  ];
}

// The Apple bridge's own settings (withmarfa/apple-bridge, `BridgeHome` and
// `BridgeSettings`): it listens on the port they name, from 1024 to 65535.
export const bridgeDefaultPort = 47219;

export function bridgeSettingsFile(accountHome: string): string {
  return join(
    accountHome,
    "Library",
    "Application Support",
    "WithMarfa",
    "Apple Bridge",
    "bridge.json",
  );
}

export function bridgePort(accountHome: string): number {
  let port: unknown;
  try {
    const settings: unknown = JSON.parse(
      readFileSync(bridgeSettingsFile(accountHome), "utf8"),
    );
    if (typeof settings === "object" && settings !== null)
      port = (settings as { port?: unknown }).port;
  } catch {
    return bridgeDefaultPort;
  }
  return isPort(port) && port >= 1024 ? port : bridgeDefaultPort;
}

// A Marfa whose name cannot be looked up keeps its port, so a failed lookup never cuts a connector off from it. The Apple bridge runs only on macOS.
export async function machinePorts(
  origin: string,
  accountHome: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  machine: ThisMachine = thisMachine,
  platform: NodeJS.Platform = process.platform,
): Promise<number[]> {
  const [marfa, ...telemetry] = await Promise.all([
    isThisMachine(hostOf(new URL(origin)), signal, machine).then((found) =>
      found === false ? [] : [urlPort(origin)],
    ),
    ...telemetryEndpoints(env).map(async (endpoint) => {
      const url = URL.parse(endpoint);
      if (url?.protocol !== "http:" && url?.protocol !== "https:") return [];
      return (await isThisMachine(hostOf(url), signal, machine)) === true
        ? [urlPort(endpoint)]
        : [];
    }),
  ]);
  const bridge = platform === "darwin" ? [bridgePort(accountHome)] : [];
  return [...new Set([...marfa, ...bridge, ...telemetry.flat()])];
}
