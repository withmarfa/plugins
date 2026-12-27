import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

export const keySetting = "apple_bridge_key";

/** Where the connector host tells an Apple connector the bridge's port. */
export const portVariable = "MARFA_APPLE_BRIDGE_PORT";

export const defaultPort = 47219;

export function isPort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535
  );
}

// `BridgeHome` and `BridgeSettings` in withmarfa/apple-bridge.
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

export interface BridgePort {
  readonly port: number;
  /** Node's permission flags, which the connector host sets, refused the read. */
  readonly denied: boolean;
}

/** The port the bridge's own settings name, or the default where they name none. */
export function savedPort(accountHome?: string): BridgePort {
  try {
    // The password database's home, as the bridge finds it, not `HOME`.
    const file = bridgeSettingsFile(accountHome ?? userInfo().homedir);
    const settings: unknown = JSON.parse(readFileSync(file, "utf8"));
    const port: unknown =
      typeof settings === "object" && settings !== null
        ? Reflect.get(settings, "port")
        : undefined;
    return { port: isPort(port) ? port : defaultPort, denied: false };
  } catch (error) {
    return {
      port: defaultPort,
      denied: (error as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED",
    };
  }
}

/** The port a connector uses: the one its host tells it, or else the saved one. */
export function connectorPort(
  env: NodeJS.ProcessEnv = process.env,
  accountHome?: string,
): BridgePort {
  const told = env[portVariable];
  return told === undefined || told === ""
    ? savedPort(accountHome)
    : { port: Number(told), denied: false };
}
