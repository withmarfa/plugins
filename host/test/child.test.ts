import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  childArguments,
  childEnvironment,
  spawnConnector,
} from "../src/child.js";
import { CappedLog } from "../src/log.js";
import { permissionFlags } from "../src/permission-flags.js";
import {
  pinnedNode,
  pinnedNodeTimeout,
} from "../../scripts/test/pinned-node.js";
import { scratch } from "./helpers.js";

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

describe("what a connector's process ended with", () => {
  const ended = async (code: string, node: string) => {
    const folder = scratch();
    const path = join(folder, "bundle.mjs");
    writeFileSync(path, code);
    const log = join(folder, "connector.log");
    const child = spawnConnector(node, () => new CappedLog(log))(
      "rss",
      path,
      {},
      15,
    );
    await child.exited;
    return { error: child.lastError(), log: readFileSync(log, "utf8") };
  };

  it(
    "is the kit's whole message, however long the line and however it is cut",
    async () => {
      const { error } = await ended(
        `process.stderr.write(new Date().toISOString() + " error " + "é".repeat(100_001));`,
        await pinnedNode(),
      );
      expect(error?.slice(0, 4000)).toBe("é".repeat(4000));
    },
    pinnedNodeTimeout,
  );

  it("is a system error's code when the process can't start, and its log has the path", async () => {
    const node = join(scratch(), "node");
    writeFileSync(node, "", { mode: 0o600 });
    const { error, log } = await ended("", node);
    expect(error).toBe("EACCES");
    expect(log).toContain("node EACCES");
  });
});
