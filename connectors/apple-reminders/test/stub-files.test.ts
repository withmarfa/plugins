import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { connectBridge, largestRange } from "@withmarfa/apple-bridge";
import { portVariable } from "@withmarfa/apple-bridge/port";
import {
  AppleBridgeStub,
  stubKey,
  stubPlugin,
} from "../../../scripts/proof/apple-bridge-stub.js";

const path = "/v1/notes/files/0B6F3F0C-6A51-4A0E-9D0B-3C1F5A7E2D10";
const stub = new AppleBridgeStub();

async function started(): Promise<void> {
  await stub.start();
  process.env[portVariable] = String(stub.port);
}

afterEach(async () => {
  stub.files.clear();
  await stub.close();
});

it("serves a held file in ranges the client reads and checks", async () => {
  await started();
  const bytes = Buffer.alloc(largestRange + 4321, 7);
  stub.files.set(path, bytes);
  const bridge = connectBridge({
    plugin: stubPlugin,
    key: stubKey,
    signal: new AbortController().signal,
  });
  const chunks: Uint8Array[] = [];
  const stream = bridge.readFile(path, {
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  expect(stub.requests.map((one) => one.target)).toHaveLength(2);
});

it("refuses a range outside the file", async () => {
  await started();
  stub.files.set(path, Buffer.alloc(10));
  const bridge = connectBridge({
    plugin: stubPlugin,
    key: stubKey,
    signal: new AbortController().signal,
  });
  const reader = bridge
    .readFile(path, { size: 20, sha256: "0".repeat(64) })
    .getReader();
  await expect(reader.read()).rejects.toMatchObject({ code: "bad_range" });
});
