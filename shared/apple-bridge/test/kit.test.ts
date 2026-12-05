import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defineConnector,
  exitCode,
  type SettingsDeclaration,
} from "@withmarfa/connector";
// The kit the package imports, so the error the check throws is the one it knows.
import { start as begin } from "../../../kit/dist/main.js";
import { start } from "../../../kit/test/installed.js";
import { Harness, testFields, testType } from "../../../kit/test/harness.js";
import {
  checkAccountsSetting,
  confirmAccountsSetting,
  guardAccounts,
  type BridgeAccount,
} from "../src/index.js";

let harness: Harness;
beforeEach(async () => {
  harness = await Harness.create();
});
afterEach(() => harness.close());

const settings = [
  confirmAccountsSetting("test"),
] as const satisfies SettingsDeclaration;

const icloud: BridgeAccount = { id: "0F8E", active: true, name: "iCloud" };
const other: BridgeAccount = { id: "7B11", active: true, name: "Work" };

function connector(accounts: () => BridgeAccount[], read: () => void) {
  return defineConnector({
    name: "test",
    source: "test",
    types: [{ type: testType, fields: testFields }],
    settings,
    run(context) {
      guardAccounts(context.state, accounts(), context.env, "test");
      read();
      return Promise.resolve();
    },
  });
}

describe("through the kit", () => {
  it("exits 4 for a changed account, reads nothing, and names the value first", async () => {
    let now = [icloud, other];
    let reads = 0;
    const run = () =>
      start(
        connector(
          () => now,
          () => {
            reads += 1;
          },
        ),
        harness.runtime(["--once"]),
      );
    expect(await run()).toBe(0);
    now = [other];
    expect(await run()).toBe(exitCode.settings);
    expect(reads).toBe(1);
    expect(harness.lastRun().outcome).toBe("failed");
    expect(harness.lastRun().error).toMatch(
      /^Set test_confirm_accounts=1:[0-9a-f]{12} for one run to read again\./,
    );
  });

  it("exits 2 at the start when the setting is not declared", async () => {
    const definition = () => {
      const one = connector(
        () => [icloud],
        () => undefined,
      );
      checkAccountsSetting([], "test");
      return one;
    };
    // The test helper builds the definition itself, so this starts the kit's.
    expect(await begin(definition, harness.runtime(["--once"]))).toBe(
      exitCode.definition,
    );
    expect(harness.lines.join("\n")).toContain(
      "the connector needs the setting test_confirm_accounts, which it does not declare",
    );
    expect(harness.server.runs).toHaveLength(0);
  });

  it("starts when the setting is declared", async () => {
    const definition = () => {
      const one = connector(
        () => [icloud],
        () => undefined,
      );
      checkAccountsSetting(one.settings ?? [], one.name);
      return one;
    };
    expect(await start(definition, harness.runtime(["--once"]))).toBe(0);
  });
});
