import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const outbound =
  "Connectors reach the network only through guardedFetch from @withmarfa/connector/fetch.";
const transports = [
  "http",
  "https",
  "net",
  "tls",
  "dgram",
  "http2",
].flatMap((name) => [name, `node:${name}`]);

// Every outbound request in a connector goes through the kit's guarded fetch,
// which refuses private and loopback addresses the host's sandbox cannot.
export const connectorNetwork = {
  files: [
    "connectors/*/src/**/*.ts",
    "shared/*/src/**/*.ts",
    "template/connector/src/**/*.ts",
  ],
  rules: {
    "no-restricted-globals": ["error", { name: "fetch", message: outbound }],
    "no-restricted-properties": [
      "error",
      ...["globalThis", "global", "self", "window"].map((object) => ({
        object,
        property: "fetch",
        message: outbound,
      })),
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
          "ImportExpression[source.value=/^(node:)?(https?|net|tls|dgram|http2)$|^undici(\\/|$)/]",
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
