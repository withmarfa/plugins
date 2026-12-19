import { lookup, type LookupAddress } from "node:dns";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { FetchTimedOut, guardedFetch } from "../src/fetch.js";
import { RefusedAddress } from "../src/network.js";

// The resolver answers `rebind.example` with whatever `answers` holds next, so
// a name can resolve to a public address for a check and a private one for the
// connection.
const answers: string[] = [];
vi.mock("node:dns", async (original) => {
  const real = await original<typeof import("node:dns")>();
  const fake = (
    host: string,
    options: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ): void => {
    if (host !== "rebind.example") {
      real.lookup(host, options, callback);
      return;
    }
    const address = answers.shift() ?? "127.0.0.1";
    if (options.all === true) {
      callback(null, [{ address, family: 4 }] satisfies LookupAddress[]);
    } else callback(null, address, 4);
  };
  return { ...real, default: { ...real, lookup: fake }, lookup: fake };
});

let reached = 0;
const server = createServer((_req, res) => {
  reached += 1;
  res.end("reached");
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

function resolve(host: string): Promise<string> {
  return new Promise((done, fail) => {
    lookup(host, {}, (error, address) => {
      if (error === null) done(address);
      else fail(error);
    });
  });
}

it("refuses a name that resolved public for a check and private for the connection", async () => {
  answers.push("93.184.216.34", "127.0.0.1");
  expect(await resolve("rebind.example")).toBe("93.184.216.34");
  await expect(
    guardedFetch(`http://rebind.example:${String(port)}/`, {
      allowHttp: true,
    }),
  ).rejects.toBeInstanceOf(RefusedAddress);
  expect(reached).toBe(0);
});

it("is the connection's answer that is judged: a public one is not refused", async () => {
  // Witness: TEST-NET-1 is public and unroutable, so the request gets past the
  // guard and then fails to connect or times out.
  answers.push("192.0.2.1");
  const failure = await guardedFetch(`http://rebind.example:${String(port)}/`, {
    allowHttp: true,
    firstByteMs: 300,
  }).catch((error: unknown) => error);
  expect(failure).not.toBeInstanceOf(RefusedAddress);
  expect(
    failure instanceof FetchTimedOut || failure instanceof TypeError,
  ).toBe(true);
  expect(reached).toBe(0);
});
