import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { privateHosts } from "../src/settings.js";
import { createResettingServer } from "../../../scripts/proof/resetting-server.js";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** A server on this machine, whose host a test lists as private. */
export async function stub(routes: Record<string, Handler>) {
  const server = createResettingServer((req, res) => {
    const handler =
      routes[new URL(req.url ?? "/", "http://stub.test").pathname];
    if (handler === undefined) res.writeHead(404).end();
    else handler(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${String(port)}`,
    hosts: privateHosts("127.0.0.1"),
    stop: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}
