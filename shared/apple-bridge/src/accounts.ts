import { createHash } from "node:crypto";
import {
  ConfigurationError,
  type Setting,
  type SettingsDeclaration,
  type State,
} from "@withmarfa/connector";
import { AccountsChanged } from "./errors.js";

const stateKey = "apple_bridge_accounts";

/** An account as the bridge reports it. */
export interface BridgeAccount {
  readonly id: string;
  readonly active: boolean;
  readonly name?: string | null | undefined;
}

interface Recorded {
  readonly accounts: readonly {
    id: string;
    active: boolean;
    name: string | null;
  }[];
  readonly confirmed?: string;
}

/** The setting that confirms an account change, by the connector's name. */
export function confirmAccountsName(connector: string): string {
  let stem = "";
  let separator = false;
  for (const char of connector.toLowerCase()) {
    if ((char >= "a" && char <= "z") || (char >= "0" && char <= "9")) {
      if (separator && stem !== "") stem += "_";
      separator = false;
      stem += char;
    } else {
      separator = true;
    }
  }
  return `${stem}_confirm_accounts`;
}

/**
 * A connector that calls `guardAccounts` declares this beside its own settings.
 * It is text and not secret, so the condition can name the value to set.
 */
export function confirmAccountsSetting(connector: string): Setting {
  return {
    name: confirmAccountsName(connector),
    label: "Confirm a change of Apple accounts",
    kind: "text",
  };
}

/**
 * Call it inside the function handed to `main`, with the connector's `settings`
 * and name, so a connector that guards accounts without declaring
 * `confirmAccountsSetting` fails at the start (exit 2) and not on the first
 * change of account. Called before `main`, it exits 1.
 */
export function checkAccountsSetting(
  settings: SettingsDeclaration,
  connector: string,
): void {
  const name = confirmAccountsName(connector);
  const found = settings.find((one) => one.name === name);
  if (found === undefined)
    throw new ConfigurationError(
      `the connector needs the setting ${name}, which it does not declare, since it guards Apple accounts`,
    );
  if (found.kind !== "text" || found.secret === true)
    throw new ConfigurationError(
      `the connector needs the setting ${name} as text that is not secret, since it guards Apple accounts`,
    );
}

function recordedIn(value: unknown): Recorded | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const accounts: unknown = Reflect.get(value, "accounts");
  if (!Array.isArray(accounts)) return undefined;
  const kept: { id: string; active: boolean; name: string | null }[] = [];
  for (const one of accounts as unknown[]) {
    const id: unknown =
      typeof one === "object" && one !== null
        ? Reflect.get(one, "id")
        : undefined;
    const active: unknown =
      typeof one === "object" && one !== null
        ? Reflect.get(one, "active")
        : undefined;
    const name: unknown =
      typeof one === "object" && one !== null
        ? Reflect.get(one, "name")
        : undefined;
    if (typeof id !== "string" || typeof active !== "boolean") return undefined;
    kept.push({ id, active, name: typeof name === "string" ? name : null });
  }
  const confirmed: unknown = Reflect.get(value, "confirmed");
  return {
    accounts: kept,
    ...(typeof confirmed === "string" && { confirmed }),
  };
}

// The count and a short hash of the accounts and of the confirmation last
// spent, so a value released one change once releases nothing later.
function fingerprint(
  members: readonly string[],
  spent: string | undefined,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([spent ?? null, [...members].sort()]))
    .digest("hex")
    .slice(0, 12);
  return `${String(members.length)}:${hash}`;
}

/**
 * Keeps another Apple Account on this Mac from reading as the same library.
 *
 * The first run records the set. A later answer in which an account recorded
 * as active is missing or inactive throws `AccountsChanged` (`account_changed`)
 * until the owner sets `<connector>_confirm_accounts` to the value the message
 * names, for one run.
 *
 * A value confirms one change once, since it hashes the last value spent. A
 * value set while no account is gone is spent too, so it cannot confirm the
 * same account going later.
 *
 * Call it with every answer that lists accounts, before using the answer. An
 * allowed change, such as a new account, updates the record, which the kit
 * keeps only when the run succeeds.
 *
 * Pass the full list of the Mac's accounts on every call: an account left out
 * reads as gone, and a call whose list loses nothing spends the owner's value,
 * so calls with lists that differ never let a run read.
 */
export function guardAccounts(
  state: Pick<State, "get" | "set">,
  accounts: readonly BridgeAccount[],
  env: Readonly<Record<string, unknown>>,
  connector: string,
): void {
  const now = new Map(accounts.map((one) => [one.id, one]));
  const next = {
    accounts: [...now.values()].map((one) => ({
      id: one.id,
      active: one.active,
      name: one.name ?? null,
    })),
  };
  const before = recordedIn(state.get(stateKey));
  if (before === undefined) {
    state.set(stateKey, next);
    return;
  }
  const gone = before.accounts.filter(
    (one) => one.active && now.get(one.id)?.active !== true,
  );
  const setting = confirmAccountsName(connector);
  const given = env[setting];
  if (gone.length === 0) {
    const confirmed =
      typeof given === "string" && given !== "" ? given : before.confirmed;
    state.set(stateKey, {
      ...next,
      ...(confirmed !== undefined && { confirmed }),
    });
    return;
  }
  const value = fingerprint(
    gone.map((one) => one.id),
    before.confirmed,
  );
  if (given === value) {
    state.set(stateKey, { ...next, confirmed: value });
    return;
  }
  const named = gone.map((one) =>
    now.has(one.id)
      ? `${one.name ?? one.id} (inactive)`
      : `${one.name ?? one.id} (missing)`,
  );
  const stale =
    typeof given === "string" && given !== ""
      ? ` ${setting} is set to a value for another change, and a value confirms one change once.`
      : "";
  throw new AccountsChanged(
    `Set ${setting}=${value} for one run to read again.${stale} The Apple accounts on this Mac changed: ${named.join(", ")}. This connector has read from ${gone.length === 1 ? "it" : "them"} before, so it reads nothing until you confirm.`,
  );
}
