import { describe, expect, it } from "vitest";
import { SettingsRefused } from "@withmarfa/connector";
import {
  AccountsChanged,
  checkAccountsSetting,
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
): AccountsChanged {
  try {
    guard(state, accounts, env);
  } catch (error) {
    expect(error).toBeInstanceOf(AccountsChanged);
    return error as AccountsChanged;
  }
  throw new Error("expected the guard to refuse");
}

function valueIn(error: AccountsChanged): string {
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

  it("names the setting from any connector name, however long", () => {
    const reference = (name: string) =>
      `${name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")}_confirm_accounts`;
    for (const name of [
      "apple-reminders",
      "Apple Reminders",
      "--apple__reminders--",
      "__a",
      "a__",
      "ab12",
      "a-1-b",
      "caf\u00e9-\u{1F600}-x",
      "---",
      "",
    ]) {
      expect(confirmAccountsName(name)).toBe(reference(name));
    }
    expect(confirmAccountsName("---")).toBe("_confirm_accounts");

    const long = "_".repeat(200_000);
    expect(confirmAccountsName(`${long}a${long}-`)).toBe("a_confirm_accounts");
    expect(confirmAccountsName(`${"a-".repeat(100_000)}-${long}`)).toBe(
      `${"a_".repeat(99_999)}a_confirm_accounts`,
    );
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
    expect(error).toBeInstanceOf(SettingsRefused);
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

  it("lets every call of a run that passes the full list through on one value", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const value = valueIn(refusal(state, [other]));
    guard(state, [other], { [setting]: value });
    guard(state, [other], { [setting]: value });
    guard(state, [other], { [setting]: value });
  });

  it("reads an account a call leaves out as gone", () => {
    const state = memory();
    guard(state, [icloud, other]);
    guard(state, [icloud, other]);
    expect(refusal(state, [icloud]).message).toContain("Work (missing)");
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

  it("puts the value first, so it survives the 500 characters a message keeps", () => {
    const state = memory();
    const many = Array.from({ length: 10 }, (_, at) => ({
      id: `account-${String(at)}`,
      active: true,
      name: `A long account name that fills the message ${String(at)}`,
    }));
    guard(state, many);
    const error = refusal(state, []);
    expect(error.message.startsWith(`Set ${setting}=`)).toBe(true);
    expect(error.message.length).toBeLessThanOrEqual(500);
    expect(error.message).toMatch(
      new RegExp(
        `^Set ${setting}=\\d+:[0-9a-f]{12} for one run to read again\\. `,
      ),
    );
    guard(state, [], { [setting]: valueIn(error) });
  });

  it("keeps the note on a stale value inside the message when the accounts fill it", () => {
    const state = memory();
    const many = Array.from({ length: 10 }, (_, at) => ({
      id: `account-${String(at)}`,
      active: true,
      name: `A long account name that fills the message ${String(at)}`,
    }));
    guard(state, many);
    const error = refusal(state, [], { [setting]: "10:000000000000" });
    expect(error.message).toContain("confirms one change once");
  });

  it("does not let a value the owner set but no run used confirm a later change", () => {
    const state = memory();
    guard(state, [icloud, other]);
    const v1 = valueIn(refusal(state, [other]));
    // The owner sets v1, but the account is back before any run reads it.
    guard(state, [icloud, other], { [setting]: v1 });
    // The same account goes again weeks later, with v1 still set.
    const again = refusal(state, [other], { [setting]: v1 });
    expect(valueIn(again)).not.toBe(v1);
    expect(again.message).toContain("confirms one change once");
  });

  it("leaves an empty setting and a spent value as they are", () => {
    const state = memory();
    guard(state, [icloud, other]);
    guard(state, [icloud, other], { [setting]: "" });
    const value = valueIn(refusal(state, [other]));
    guard(state, [other], { [setting]: value });
    guard(state, [other], { [setting]: value });
    expect(state.get("apple_bridge_accounts")).toMatchObject({
      confirmed: value,
    });
  });
});

describe("checkAccountsSetting", () => {
  it("accepts the declaration the package makes", () => {
    expect(() => {
      checkAccountsSetting([confirmAccountsSetting(connector)], connector);
    }).not.toThrow();
  });

  it("names a setting the connector does not declare", () => {
    expect(() => {
      checkAccountsSetting([], connector);
    }).toThrow(`the setting ${setting}, which it does not declare`);
  });

  it("refuses the setting as a secret or as another kind", () => {
    for (const wrong of [
      { name: setting, label: "x", kind: "text", secret: true },
      { name: setting, label: "x", kind: "number" },
    ] as const)
      expect(() => {
        checkAccountsSetting([wrong], connector);
      }).toThrow(`the setting ${setting} as text that is not secret`);
  });
});
