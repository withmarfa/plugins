import { describe, expect, it } from "vitest";
import {
  authorization,
  bodyHash,
  canonicalRequest,
  canonicalResponse,
  isTarget,
  keyBytesOf,
  responseSigned,
  sign,
} from "../src/wire.js";
import { vectorKey, vectorKeyBytes } from "./stub.js";

// The protocol's test vector, which the bridge's own tests pin as well.
const vector = {
  plugin: "apple-reminders",
  method: "GET",
  target: "/v1/reminders/lists",
  ts: "1764936000",
  nonce: "00112233445566778899aabbccddeeff",
  body: new Uint8Array(),
};
const requestCanonical = [
  "v1",
  "GET",
  "/v1/reminders/lists",
  "1764936000",
  "00112233445566778899aabbccddeeff",
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
].join("\n");
const requestSignature = "DUophVgUo3OQoxeZ-kQvtrQkZ9iby5vtHzjKcvLC_Uk";
const responseBody = Buffer.from('{"accounts":[],"lists":[]}');
const responseCanonical = [
  "v1-response",
  "00112233445566778899aabbccddeeff",
  "200",
  "6700ddde9cf4f8f4d3ad238759c6bebcb48ce51e4e96ff770f7d32044730f980",
].join("\n");
const responseSignature = "eVrarx3XITQ6gzprzz1lY2zNiCd6c8-g3ip3HDJh1MA";

const key = vectorKeyBytes;

describe("the protocol's test vector", () => {
  it("makes the key's 32 bytes from 0x00 to 0x1f", () => {
    expect(keyBytesOf(vectorKey)).toEqual(
      Buffer.from(Array.from({ length: 32 }, (_, i) => i)),
    );
  });

  it("makes the canonical request and its signature", () => {
    expect(canonicalRequest(vector)).toBe(requestCanonical);
    expect(sign(key, requestCanonical)).toBe(requestSignature);
  });

  // Made by the protocol's method outside this package, as the vector above
  // was, with the same key, time and nonce.
  it("signs the method, the target and the hash of a body's bytes", () => {
    const body = Buffer.from(
      '{"request":"0b6f3f0c-6a51-4a0e-9d0b-3c1f5a7e2d10","title":"Café"}',
    );
    expect(body.byteLength).toBe(66);
    const canonical = canonicalRequest({
      ...vector,
      method: "POST",
      target: "/v1/reminders/reminders",
      body,
    });
    expect(canonical).toBe(
      [
        "v1",
        "POST",
        "/v1/reminders/reminders",
        "1764936000",
        "00112233445566778899aabbccddeeff",
        "2f7a0ee9b980c62f171bb8983077423701332ad3c8114beeffb9ee0fc9cbe835",
      ].join("\n"),
    );
    expect(sign(key, canonical)).toBe(
      "ck8_7NklbuL9bKP5NjO_hbfh2WJYZLPikTBjBuxalOU",
    );
  });

  it("makes the Authorization header", () => {
    expect(
      authorization({
        plugin: vector.plugin,
        ts: vector.ts,
        nonce: vector.nonce,
        sig: requestSignature,
      }),
    ).toBe(
      "MarfaBridge v1 plugin=apple-reminders, ts=1764936000, nonce=00112233445566778899aabbccddeeff, sig=DUophVgUo3OQoxeZ-kQvtrQkZ9iby5vtHzjKcvLC_Uk",
    );
  });

  it("makes the canonical response and its signature", () => {
    expect(bodyHash(responseBody)).toBe(
      "6700ddde9cf4f8f4d3ad238759c6bebcb48ce51e4e96ff770f7d32044730f980",
    );
    const canonical = canonicalResponse({
      nonce: vector.nonce,
      status: 200,
      body: responseBody,
    });
    expect(canonical).toBe(responseCanonical);
    expect(sign(key, canonical)).toBe(responseSignature);
    expect(responseSigned(key, canonical, `v1 ${responseSignature}`)).toBe(
      true,
    );
  });

  it("refuses a response signature for another status or body", () => {
    const header = `v1 ${responseSignature}`;
    const other = (status: number, body: string) =>
      canonicalResponse({
        nonce: vector.nonce,
        status,
        body: Buffer.from(body),
      });
    expect(responseSigned(key, other(503, "{}"), header)).toBe(false);
    expect(responseSigned(key, other(200, '{"accounts":[]}'), header)).toBe(
      false,
    );
  });

  it("refuses a header that is not exactly v1 and a 43-character signature", () => {
    for (const header of [
      null,
      "",
      responseSignature,
      `v2 ${responseSignature}`,
      `v1  ${responseSignature}`,
      `v1 ${responseSignature}=`,
      `v1 ${responseSignature}A`,
      `v1 ${responseSignature.slice(1)}`,
    ]) {
      expect(responseSigned(key, responseCanonical, header)).toBe(false);
    }
  });
});

describe("a key", () => {
  it("is mab1_ and 43 characters of the same bytes spelled once", () => {
    expect(keyBytesOf(vectorKey)).toBeDefined();
    expect(keyBytesOf(vectorKey.slice(0, -1))).toBeUndefined();
    expect(keyBytesOf(`${vectorKey}A`)).toBeUndefined();
    expect(keyBytesOf(`mab2_${vectorKey.slice(5)}`)).toBeUndefined();
    expect(keyBytesOf(`mab1_${"+".repeat(43)}`)).toBeUndefined();
    // The last of 43 characters holds two bits that no byte uses, which stay 0.
    expect(keyBytesOf(`mab1_${"A".repeat(42)}A`)).toBeDefined();
    expect(keyBytesOf(`mab1_${"A".repeat(42)}B`)).toBeUndefined();
  });
});

describe("a request target", () => {
  it("is one the bridge routes and fetch sends as written", () => {
    expect(isTarget("/v1/hello")).toBe(true);
    expect(isTarget("/v1/reminders/lists?a=b&c=d")).toBe(true);
    for (const target of [
      "v1/hello",
      "http://127.0.0.1/v1/hello",
      "/v1/reminders/../notes/x",
      "/v1/%2F",
      "//v1/hello",
      "/v1//hello",
      "/v1/hello#x",
      "/v1\\hello",
      "/v1/./hello",
      "/v1/hello world",
      "/v1/hello?",
    ]) {
      expect(isTarget(target), target).toBe(false);
    }
  });
});
