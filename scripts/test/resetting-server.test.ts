import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createResettingServer } from "../proof/resetting-server.js";

const running: Server[] = [];
afterEach(() => {
  for (const server of running.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function connected(
  create: (listener: RequestListener) => Server,
): Promise<{ server: Server; client: Socket }> {
  // Never answers, so the connection stays open until one side ends it.
  const server = create(() => undefined);
  running.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const client = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
  client.write("GET / HTTP/1.1\r\nHost: test\r\n\r\n");
  await once(server, "request");
  return { server, client };
}

function ending(client: Socket): Promise<string | undefined> {
  return new Promise((resolve) => {
    client.on("end", () => {
      resolve("closed");
    });
    client.on("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code);
    });
    client.resume();
  });
}

describe.each([
  {
    made: "a resetting server",
    create: createResettingServer,
    how: "ECONNRESET",
  },
  { made: "a plain server", create: createServer, how: "closed" },
])("$made", ({ create, how }) => {
  it("ends a connection the client has finished with", async () => {
    const { client } = await connected(create);
    const ended = ending(client);
    client.end();
    expect(await ended).toBe(how);
  });

  it("ends the connections it has when it stops", async () => {
    const { server, client } = await connected(create);
    const ended = ending(client);
    server.closeAllConnections();
    expect(await ended).toBe(how);
  });
});
