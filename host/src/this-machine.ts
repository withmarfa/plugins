import { readFileSync } from "node:fs";
import { join } from "node:path";

// What a connector in the macOS sandbox may reach on this machine: only
// these ports, or all of it once its owner allows it private hosts.
export type MachineReach = "all" | { ports: readonly number[] };

export function isPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
  );
}

export function marfaPort(origin: string): number {
  const url = new URL(origin);
  if (url.port !== "") return Number(url.port);
  if (url.protocol === "https:") return 443;
  if (url.protocol === "http:") return 80;
  throw new Error(`${origin} is neither https nor http`);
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

export function machinePorts(origin: string, accountHome: string): number[] {
  return [...new Set([marfaPort(origin), bridgePort(accountHome)])];
}
