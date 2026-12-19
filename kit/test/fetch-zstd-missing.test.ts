import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { guardedFetch } from "../src/fetch.js";
import { privateHostSet } from "../src/network.js";

// Node 22.12, which the kit supports, has no `createZstdDecompress`.
vi.mock("node:zlib", async (actual) => ({
  ...(await actual<typeof import("node:zlib")>()),
  createZstdDecompress: undefined,
}));

const body = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02, 0x03]);
const server = createServer((_req, res) => {
  res.writeHead(200, { "Content-Encoding": "gzip, zstd" }).end(body);
});

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterAll(async () => {
  await new Promise((done) => server.close(done));
});

it("hands over a zstd body as sent where Node has no zstd decoder", async () => {
  const { port } = server.address() as AddressInfo;
  const response = await guardedFetch(`http://127.0.0.1:${String(port)}/`, {
    allowHttp: true,
    privateHosts: privateHostSet("127.0.0.1", "test_private_hosts"),
  });
  expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
});
