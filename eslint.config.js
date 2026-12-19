import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const outbound =
  "Connectors reach the network only through guardedFetch from @withmarfa/connector/fetch.";
// `module` gives `createRequire`, which loads any of them.
const transports = [
  "http",
  "https",
  "net",
  "tls",
  "dgram",
  "http2",
  "module",
].flatMap((name) => [name, `node:${name}`]);
const sockets = ["fetch", "WebSocket", "EventSource"];

// Every outbound request in a connector goes through the kit's guarded fetch,
// which refuses private and loopback addresses the host's sandbox cannot.
export const connectorNetwork = {
  files: [
    "connectors/*/src/**/*.ts",
    "shared/*/src/**/*.ts",
    "template/connector/src/**/*.ts",
  ],
  rules: {
    "no-restricted-globals": [
      "error",
      ...sockets.map((name) => ({ name, message: outbound })),
    ],
    "no-restricted-properties": [
      "error",
      ...["globalThis", "global", "self", "window"].flatMap((object) =>
        sockets.map((property) => ({ object, property, message: outbound })),
      ),
      { object: "process", property: "getBuiltinModule", message: outbound },
    ],
    "no-restricted-imports": [
      "error",
      {
        paths: [...transports, "undici"].map((name) => ({
          name,
          message: outbound,
        })),
        patterns: [{ group: ["undici/*"], message: outbound }],
      },
    ],
    "no-restricted-syntax": [
      "error",
      {
        selector:
          "ImportExpression[source.value=/^(node:)?(https?|net|tls|dgram|http2|module)$|^undici(\\/|$)/], ImportExpression[source.type!='Literal']",
        message: outbound,
      },
    ],
  },
};

export default defineConfig(
  { ignores: ["**/dist/", "vendor/", ".claude/", "_trash/", "_archive/"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.check.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
  connectorNetwork,
);
