import { describe, expect, it } from "vitest";
import { childArguments, childEnvironment } from "../src/child.js";
import { permissionFlags } from "../src/permission-flags.js";

const file = "/opt/host/bundle.mjs";

describe("a connector's command line", () => {
  it("carries the interval the server answers, in minutes", () => {
    for (const minutes of [5, 15, 90, 1440])
      expect(childArguments(file, minutes)).toEqual([
        ...permissionFlags(file),
        file,
        "--every",
        `${String(minutes)}m`,
      ]);
  });
});

describe("a connector's environment", () => {
  const host = { PATH: "/bin", MARFA_APPLE_BRIDGE_PORT: "48009" };

  it("names the Apple bridge's port only where the host tells it one", () => {
    const base = {
      MARFA_API_URL: "https://marfa.example.com",
      MARFA_API_KEY: "key",
      PATH: "/bin",
    };
    expect(childEnvironment(host, base.MARFA_API_URL, "key")).toEqual(base);
    expect(childEnvironment(host, base.MARFA_API_URL, "key", 48001)).toEqual({
      ...base,
      MARFA_APPLE_BRIDGE_PORT: "48001",
    });
  });
});
