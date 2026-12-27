import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedFetch, SandboxRefused } from "@withmarfa/connector/fetch";
import { BridgeUnreachable, connectBridge } from "../src/index.js";
import { connectorPort } from "../src/port.js";
import { thrown, vectorKey } from "./stub.js";

// So no test here reaches the default port, where a real bridge may listen.
vi.mock("@withmarfa/connector/fetch", async (original) => ({
  ...(await original<typeof import("@withmarfa/connector/fetch")>()),
  guardedFetch: vi.fn(),
}));
vi.mock("../src/port.js", async (original) => ({
  ...(await original<typeof import("../src/port.js")>()),
  connectorPort: vi.fn(),
}));

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
});

function failing(on: NodeJS.Platform, denied: boolean, cause: Error) {
  Object.defineProperty(process, "platform", { value: on });
  vi.mocked(connectorPort).mockReturnValue({ port: 47219, denied });
  vi.mocked(guardedFetch).mockRejectedValue(cause);
  const bridge = connectBridge({
    plugin: "apple-reminders",
    key: vectorKey,
    signal: new AbortController().signal,
  });
  return Promise.all([
    thrown(bridge.get("/v1/status")),
    thrown(bridge.send("/v1/reminders/reminders", {})),
  ]);
}

const refused = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
const updateHost =
  "If you set the bridge to another port, update the connector host on this Mac with `marfa-connector-host update`";

describe("a host that tells no port", () => {
  it.each([
    ["its sandbox refuses the default port", new SandboxRefused(0)],
    ["nothing listens on the default port", refused],
  ])("is to be updated, the message says, when %s", async (_, cause) => {
    for (const error of await failing("darwin", true, cause)) {
      expect(error).toBeInstanceOf(BridgeUnreachable);
      expect((error as Error).message).toContain("port 47219");
      expect((error as Error).message).toContain(updateHost);
    }
  });

  it("is not named where the bridge never runs, or where the port is known", async () => {
    for (const [on, denied] of [
      ["linux", true],
      ["darwin", false],
    ] as const) {
      for (const error of await failing(on, denied, refused)) {
        expect(error).toBeInstanceOf(BridgeUnreachable);
        expect((error as Error).message).not.toContain("update");
      }
      const sandboxed = new SandboxRefused(0);
      for (const error of await failing(on, denied, sandboxed))
        expect(error).toBe(sandboxed);
    }
  });
});
