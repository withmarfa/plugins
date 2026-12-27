import type { SettingsDeclaration } from "@withmarfa/connector";
import { keySetting } from "./port.js";
import { keyBytesOf } from "./wire.js";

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
] as const satisfies SettingsDeclaration;

/**
 * For a connector's `checkEnv`. Its message names the setting, never the key's
 * value.
 */
export function checkBridgeEnv(env: {
  readonly apple_bridge_key: string;
}): void {
  if (keyBytesOf(env.apple_bridge_key) === undefined) {
    throw new Error(
      `${keySetting} must be the key \`apple-bridge approve\` prints, which starts with mab1_ and is 48 characters.`,
    );
  }
}
