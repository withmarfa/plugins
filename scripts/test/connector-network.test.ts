import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const { connectorNetwork } = (await import(
  pathToFileURL(resolve(root, "eslint.config.js")).href
)) as { connectorNetwork: Linter.Config };

const linter = new Linter({ cwd: root });

function refusals(code: string, path = "connectors/example/src/a.ts"): number {
  return linter
    .verify(
      code,
      [
        { files: ["**/*.ts"], languageOptions: { parser: tseslint.parser } },
        connectorNetwork,
      ],
      resolve(root, path),
    )
    .filter(({ ruleId }) => ruleId?.startsWith("no-restricted-") === true)
    .length;
}

describe("a connector's source", () => {
  it.each([
    'await fetch("https://vendor.example");',
    'await globalThis.fetch("https://vendor.example");',
    'await globalThis["fetch"]("https://vendor.example");',
    "const { fetch: send } = globalThis;",
    'await window.fetch("https://vendor.example");',
    'import { request } from "node:https";',
    'import http from "http";',
    'import "node:net";',
    'import { connect } from "node:tls";',
    'import dgram from "node:dgram";',
    'import http2 from "node:http2";',
    'import { Agent } from "undici";',
    'import { fetch } from "undici/index.js";',
    'await import("node:http");',
    'await import("undici");',
    'new WebSocket("wss://vendor.example");',
    'new EventSource("https://vendor.example");',
    'new globalThis.WebSocket("wss://vendor.example");',
    'process.getBuiltinModule("node:http");',
    'import { createRequire } from "node:module";',
    'import { createRequire } from "module";',
    'await import("node:module");',
    'const name = "node:http"; await import(name);',
    "await import(`node:${String('http')}`);",
    "await import(`node:http`);",
  ])("refuses %s", (code) => {
    expect(refusals(code)).toBe(1);
  });

  it("takes the guarded fetch and a store's own fetch", () => {
    expect(
      refusals(
        [
          'import { guardedFetch } from "@withmarfa/connector/fetch";',
          'await guardedFetch("https://vendor.example");',
          "await store.fetch(ids);",
          'await import("./read.js");',
        ].join("\n"),
      ),
    ).toBe(0);
  });

  it.each([
    "connectors/example/src/deep/a.ts",
    "shared/example/src/a.ts",
    "template/connector/src/definition.ts",
  ])("is checked in %s", (path) => {
    expect(refusals('await fetch("https://vendor.example");', path)).toBe(1);
  });

  it.each([
    "connectors/example/test/a.test.ts",
    "kit/src/fetch.ts",
    "host/src/a.ts",
  ])("leaves %s to its own rules", (path) => {
    expect(refusals('await fetch("https://vendor.example");', path)).toBe(0);
  });
});
