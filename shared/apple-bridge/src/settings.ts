import type { SettingsDeclaration } from "@withmarfa/connector";
import { keySetting, portSetting } from "./errors.js";
import {
  defaultPort,
  highestPort,
  isPort,
  keyBytesOf,
  lowestPort,
} from "./wire.js";

/**
 * What every connector that reads an Apple app declares in its `settings`,
 * spread beside its own. The owner sets the key from `apple-bridge approve`
 * with `marfa plugins secret <connector> apple_bridge_key`.
 */
export const bridgeSettings = [
  {
    name: keySetting,
    label: "Apple bridge key",
    kind: "text",
    secret: true,
    required: true,
  },
  {
    name: portSetting,
    label: "Apple bridge port",
    kind: "number",
    default: defaultPort,
  },
] as const satisfies SettingsDeclaration;

/**
 * For a connector's `checkEnv`. Its messages name the settings, never the key's
 * value.
 */
export function checkBridgeEnv(env: {
  readonly apple_bridge_key: string;
  readonly apple_bridge_port: number;
}): void {
  if (!isPort(env.apple_bridge_port)) {
    throw new Error(
      `${portSetting} must be a whole number from ${String(lowestPort)} to ${String(highestPort)}.`,
    );
  }
  if (keyBytesOf(env.apple_bridge_key) === undefined) {
    throw new Error(
      `${keySetting} must be the key \`apple-bridge approve\` prints, which starts with mab1_ and is 48 characters.`,
    );
  }
}
