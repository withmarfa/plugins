import { describe, expect, it } from "vitest";
import { bridgeSettings, checkBridgeEnv } from "../src/index.js";
import { vectorKey } from "./stub.js";

function checked(env: { apple_bridge_key: string; apple_bridge_port: number }) {
  try {
    checkBridgeEnv(env);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

describe("bridgeSettings", () => {
  it("declares the key and the port", () => {
    expect(bridgeSettings).toEqual([
      {
        name: "apple_bridge_key",
        label: "Apple bridge key",
        kind: "text",
        secret: true,
        required: true,
      },
      {
        name: "apple_bridge_port",
        label: "Apple bridge port",
        kind: "number",
        default: 47219,
      },
    ]);
  });
});

describe("checkBridgeEnv", () => {
  it("takes the default port and a key of the protocol's form", () => {
    expect(
      checked({ apple_bridge_key: vectorKey, apple_bridge_port: 47219 }),
    ).toBeUndefined();
    expect(
      checked({ apple_bridge_key: vectorKey, apple_bridge_port: 1024 }),
    ).toBeUndefined();
    expect(
      checked({ apple_bridge_key: vectorKey, apple_bridge_port: 65535 }),
    ).toBeUndefined();
  });

  it("refuses a port that is not a whole number from 1024 to 65535", () => {
    for (const port of [0, 80, 1023, 65536, 47219.5, Number.NaN, -1]) {
      expect(
        checked({ apple_bridge_key: vectorKey, apple_bridge_port: port }),
        String(port),
      ).toMatch(/^apple_bridge_port must be a whole number from 1024 to 65535/);
    }
  });

  it("refuses a key of another form, and its message never holds it", () => {
    const badKeys = [
      "some-other-token-of-ordinary-length",
      `mab2_${vectorKey.slice(5)}`,
      vectorKey.slice(0, -1),
      `${vectorKey}A`,
      `mab1_${"+".repeat(43)}`,
    ];
    for (const key of badKeys) {
      const message = checked({
        apple_bridge_key: key,
        apple_bridge_port: 47219,
      });
      expect(message).toMatch(/^apple_bridge_key must be/);
      expect(message).not.toContain(key);
    }
  });
});
