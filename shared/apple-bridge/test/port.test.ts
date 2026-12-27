import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  bridgeSettingsFile,
  connectorPort,
  defaultPort,
  savedPort,
} from "../src/port.js";

const made: string[] = [];
afterAll(() => {
  for (const folder of made) rmSync(folder, { recursive: true, force: true });
});

function account(contents?: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bridge-port-")));
  made.push(home);
  if (contents !== undefined) {
    const file = bridgeSettingsFile(home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return home;
}

const fallback = { port: defaultPort, denied: false };

describe("the port the bridge's settings name", () => {
  it("lives in the bridge's own folder under the account's home", () => {
    expect(bridgeSettingsFile("/account")).toBe(
      "/account/Library/Application Support/WithMarfa/Apple Bridge/bridge.json",
    );
  });

  it("is the one bridge.json names", () => {
    expect(savedPort(account('{\n  "port" : 48001\n}'))).toEqual({
      port: 48001,
      denied: false,
    });
  });

  it("is the default when there is no bridge.json", () => {
    expect(savedPort(account())).toEqual(fallback);
    expect(defaultPort).toBe(47219);
  });

  it.each([
    ["not JSON", "port=48001"],
    ["a port below 1024", '{"port": 1023}'],
    ["a port above 65535", '{"port": 65536}'],
    ["a port that is not an integer", '{"port": 48001.5}'],
    ["a port in a string", '{"port": "48001"}'],
    ["no port", "{}"],
    ["a list", "[48001]"],
    ["null", "null"],
  ])("is the default when bridge.json holds %s", (_, contents) => {
    expect(savedPort(account(contents))).toEqual(fallback);
  });

  it("is the default when bridge.json is a folder", () => {
    const home = account();
    mkdirSync(bridgeSettingsFile(home), { recursive: true });
    expect(savedPort(home)).toEqual(fallback);
  });

  it("is the default when bridge.json cannot be read", () => {
    const home = account('{"port": 48001}');
    chmodSync(bridgeSettingsFile(home), 0o000);
    try {
      expect(savedPort(home)).toEqual(fallback);
    } finally {
      chmodSync(bridgeSettingsFile(home), 0o600);
    }
    expect(savedPort(home).port).toBe(48001);
  });

  it("is the default, and says so, under the permission flags the host sets", () => {
    const home = account('{"port": 48001}');
    const dist = realpathSync(resolve(import.meta.dirname, "../dist"));
    const code = `const { savedPort } = await import(${JSON.stringify(pathToFileURL(join(dist, "port.js")).href)});
console.log(JSON.stringify(savedPort(${JSON.stringify(home)})));`;
    const read = (...folders: string[]): unknown =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--permission",
            ...folders.map((folder) => `--allow-fs-read=${folder}/*`),
            "--input-type=module",
            "--eval",
            code,
          ],
          { encoding: "utf8" },
        ),
      );
    const shared = dirname(dist);
    expect(read(shared)).toEqual({ port: defaultPort, denied: true });
    expect(read(shared, home)).toEqual({ port: 48001, denied: false });
  });
});

describe("the port a connector uses", () => {
  it("is the one its host tells it", () => {
    expect(
      connectorPort(
        { MARFA_APPLE_BRIDGE_PORT: "48002" },
        account('{"port": 48001}'),
      ),
    ).toEqual({ port: 48002, denied: false });
  });

  it("is the saved one where no host tells it, whatever else the environment names", () => {
    const home = account('{"port": 48001}');
    for (const env of [
      {},
      { MARFA_APPLE_BRIDGE_PORT: "" },
      { apple_bridge_port: "48003", HOME: account('{"port": 48004}') },
    ])
      expect(connectorPort(env, home).port).toBe(48001);
  });
});
