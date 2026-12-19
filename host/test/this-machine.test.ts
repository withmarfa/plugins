import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bridgeDefaultPort,
  bridgePort,
  bridgeSettingsFile,
  marfaPort,
} from "../src/this-machine.js";
import { scratch } from "./helpers.js";

describe("the Marfa server's port", () => {
  it.each([
    ["https://marfa.example.com", 443],
    ["http://localhost", 80],
    ["https://marfa.example.com:8443", 8443],
    ["http://127.0.0.1:4000", 4000],
    ["http://[::1]:4100", 4100],
    ["https://[2001:db8::1]", 443],
    ["http://[::1]", 80],
  ])("is taken from %s as %i", (origin, port) => {
    expect(marfaPort(origin)).toBe(port);
  });

  it("refuses an origin that is neither https nor http", () => {
    expect(() => marfaPort("ftp://marfa.example.com")).toThrow();
  });
});

describe("the Apple bridge's port", () => {
  const written = (contents: string): string => {
    const home = scratch();
    const file = bridgeSettingsFile(home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return home;
  };

  it("lives in the bridge's own folder under the account's home", () => {
    expect(bridgeSettingsFile("/Users/someone")).toBe(
      "/Users/someone/Library/Application Support/WithMarfa/Apple Bridge/bridge.json",
    );
  });

  it("is the one bridge.json names", () => {
    expect(bridgePort(written('{\n  "port" : 48001\n}'))).toBe(48001);
  });

  it("is the default when there is no bridge.json", () => {
    expect(bridgePort(scratch())).toBe(bridgeDefaultPort);
    expect(bridgeDefaultPort).toBe(47219);
  });

  it.each([
    ["not JSON", "port=48001"],
    ["a port below 1024", '{"port": 80}'],
    ["a port above 65535", '{"port": 65536}'],
    ["a port that is not an integer", '{"port": 48001.5}'],
    ["a port in a string", '{"port": "48001"}'],
    ["no port", "{}"],
    ["a list", "[48001]"],
    ["null", "null"],
  ])("is the default when bridge.json holds %s", (_, contents) => {
    expect(bridgePort(written(contents))).toBe(bridgeDefaultPort);
  });

  it("is the default when bridge.json is a folder", () => {
    const home = scratch();
    mkdirSync(bridgeSettingsFile(home), { recursive: true });
    expect(bridgePort(home)).toBe(bridgeDefaultPort);
  });

  it("is the default when bridge.json cannot be read", () => {
    const home = written('{"port": 48001}');
    chmodSync(bridgeSettingsFile(home), 0o000);
    try {
      expect(bridgePort(home)).toBe(bridgeDefaultPort);
    } finally {
      chmodSync(bridgeSettingsFile(home), 0o600);
    }
    expect(bridgePort(home)).toBe(48001);
  });
});
