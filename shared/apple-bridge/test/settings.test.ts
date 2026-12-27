import { describe, expect, it } from "vitest";
import { bridgeSettings, checkBridgeEnv } from "../src/index.js";
import { vectorKey } from "./stub.js";

function checked(key: string) {
  try {
    checkBridgeEnv({ apple_bridge_key: key });
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

describe("bridgeSettings", () => {
  it("declares the key and nothing else", () => {
    expect(bridgeSettings).toEqual([
      {
        name: "apple_bridge_key",
        label: "Apple bridge key",
        kind: "text",
        secret: true,
        required: true,
      },
    ]);
  });
});

describe("checkBridgeEnv", () => {
  it("takes a key of the protocol's form", () => {
    expect(checked(vectorKey)).toBeUndefined();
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
      const message = checked(key);
      expect(message).toMatch(/^apple_bridge_key must be/);
      expect(message).not.toContain(key);
    }
  });
});
