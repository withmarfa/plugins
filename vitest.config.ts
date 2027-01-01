import { defineConfig } from "vitest/config";
import { NoSkippedTests } from "./scripts/no-skipped-tests.js";
import { RetriedTests } from "./scripts/retried-tests.js";

export default defineConfig({
  test: {
    include: ["**/test/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "vendor/**",
      ".claude/**",
      "_trash/**",
      "_archive/**",
      ...(process.env["RANDOM_SEQUENCES"] === undefined
        ? ["kit/test/random-sequences.test.ts"]
        : []),
      ...(process.platform === "darwin"
        ? []
        : [
            "host/test/macos-profile.test.ts",
            "host/test/bridge-macos.test.ts",
          ]),
      ...(process.platform === "linux"
        ? []
        : ["host/test/linux-launcher.test.ts"]),
    ],
    // Many tests drive real processes, which pass in a second or two locally
    // and outlast the 5 s default on a loaded CI runner; a test that truly
    // hangs still fails.
    testTimeout: 30_000,
    env: { MARFA_CONNECTOR_STAND_INS: "1" },
    // A failing test runs once more in CI, and RetriedTests reports each one
    // that then passed. Locally a failure stays a failure.
    retry: process.env["CI"] === undefined ? 0 : 1,
    reporters: ["default", new NoSkippedTests(), new RetriedTests()],
  },
});
