import { describe, expect, it } from "vitest";
import {
  BridgeUnavailable,
  confirmAccountsName,
  confirmAccountsSetting,
  guardAccounts,
  type BridgeAccount,
} from "../src/index.js";

const connector = "apple-reminders";
const setting = "apple_reminders_confirm_accounts";

const icloud: BridgeAccount = { id: "0F8E", active: true, name: "iCloud" };
const other: BridgeAccount = { id: "7B11", active: true, name: "Work" };

function memory() {
  const kept = new Map<string, unknown>();
  return {
    get: (key: string) => kept.get(key),
    set: (key: string, value: unknown) => void kept.set(key, value),
  };
}

function guard(
  state: ReturnType<typeof memory>,
  accounts: BridgeAccount[],
  env: Record<string, unknown> = {},
) {
  guardAccounts(state, accounts, env, connector);
}

function refusal(
  state: ReturnType<typeof memory>,
  accounts: BridgeAccount[],
  env: Record<string, unknown> = {},
): BridgeUnavailable {
  try {
    guard(state, accounts, env);
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeUnavailable);
    return error as BridgeUnavailable;
  }
  throw new Error("expected the guard to refuse");
}

function valueIn(error: BridgeUnavailable): string {
  const value = new RegExp(`${setting}=(\\d+:[0-9a-f]{12})`).exec(
    error.message,
  );
  if (value?.[1] === undefined) throw new Error(error.message);
  return value[1];
}

describe("guardAccounts", () => {
  it("names the setting the way the kit names its own", () => {
    expect(confirmAccountsName("apple-reminders")).toBe(setting);
    expect(confirmAccountsSetting("apple-reminders")).toEqual({
      name: setting,
      label: "Confirm a change of Apple accounts",
      kind: "text",
    });
  });

  it("records the set on the first run and lets it through", () => {
    const state = memory();
    guard(state, [icloud, { ...other, active: false }]);
    expect(state.get("apple_bridge_accounts")).toEqual({
      accounts: [
        { id: "0F8E", active: true, name: "iCloud" },
        { id: "7B11", active: false, name: "Work" },
      ],
    });
  });

  it("lets an unchanged set through", () => {
    const state = memory();
    guard(state, [icloud]);
    guard(state, [icloud]);
    guard(state, [icloud]);
  });

  it("lets a new account through and records it", () => {
    const state = memory();
    guard(state, [icloud]);
    guard(state, [icloud, other]);
    // The new account is now one a later change can lose.
    const error = refusal(state, [icloud]);
    expect(error.message).toContain("Work (missing)");
  });

  it("refuses when a recorded active account is gone", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const error = refusal(state, [other]);
    expect(error.reason).toBe("account_changed");
    expect(error.retry).toBe(false);
    expect(error.message).toContain("iCloud (missing)");
    expect(error.message).toContain(`${setting}=1:`);
  });

  it("refuses when a recorded active account is now inactive", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const error = refusal(state, [{ ...icloud, active: false }, other]);
    expect(error.reason).toBe("account_changed");
    expect(error.message).toContain("iCloud (inactive)");
  });

  it("refuses again until confirmed, and records nothing meanwhile", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const first = refusal(state, [other]);
    const second = refusal(state, [other]);
    expect(valueIn(second)).toBe(valueIn(first));
  });

  it("lets a change through once the owner sets the value it names", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const value = valueIn(refusal(state, [other]));
    guard(state, [other], { [setting]: value });
    // The set is now the new one, so the next run needs no value.
    guard(state, [other]);
  });

  it("refuses a value for another change", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const error = refusal(state, [other], { [setting]: "1:000000000000" });
    expect(error.message).toContain("confirms one change once");
    // A value for the loss of one account confirms nothing for the loss of two.
    const larger = refusal(state, [], { [setting]: valueIn(error) });
    expect(valueIn(larger)).not.toBe(valueIn(error));
    expect(larger.message).toContain("confirms one change once");
  });

  it("keeps a spent value inert for the same change again", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const value = valueIn(refusal(state, [other]));
    guard(state, [other], { [setting]: value });
    // The account comes back, then goes again: the same account, a new change.
    guard(state, [icloud, other]);
    const again = refusal(state, [other], { [setting]: value });
    expect(valueIn(again)).not.toBe(value);
    expect(again.message).toContain("confirms one change once");
    guard(state, [other], { [setting]: valueIn(again) });
  });

  it("does not spend a value in a run the kit does not keep", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const value = valueIn(refusal(state, [other]));
    const lost = memory();
    lost.set("apple_bridge_accounts", state.get("apple_bridge_accounts"));
    guard(lost, [other], { [setting]: value });
    // The run failed, so its state is not kept: the same value still works.
    guard(state, [other], { [setting]: value });
  });

  it("does not mind an account that was never active", () => {
    const state = memory();
    guard(state, [icloud, { ...other, active: false }]);
    guard(state, [icloud]);
    guard(state, [icloud, { ...other, active: false }]);
  });

  it("refuses an answer with no account at all once one was active", () => {
    const state = memory();
    guard(state, [icloud]);
    expect(refusal(state, []).message).toContain("iCloud (missing)");
  });
});
