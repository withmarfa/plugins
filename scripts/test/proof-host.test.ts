import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CONTRACT_HEADER, CONTRACT_VERSION } from "@withmarfa/client";
import { expect, it } from "vitest";
import { hostKeyAt, rememberManager } from "../proof/host.js";

it("links a host of its own to a server that starts on the port of an earlier one", async () => {
  let made = 0;
  const server = createServer((_, response) => {
    response.writeHead(201, {
      "content-type": "application/json",
      [CONTRACT_HEADER]: CONTRACT_VERSION,
    });
    response.end(JSON.stringify({ host: {}, key: `host key ${String(made)}` }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${String(port)}`;
  const boot = () => {
    rememberManager(url, "manager", () => {
      made += 1;
      return Promise.resolve({ id: "host", link: "link", code: "code" });
    });
  };
  try {
    boot();
    expect(await hostKeyAt(url)).toBe("host key 1");
    expect(await hostKeyAt(url)).toBe("host key 1");
    boot();
    expect(await hostKeyAt(url)).toBe("host key 2");
  } finally {
    server.close();
  }
});
