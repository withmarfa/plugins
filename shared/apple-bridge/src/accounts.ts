import { createHash } from "node:crypto";
import type { Setting, State } from "@withmarfa/connector";
import { BridgeUnavailable } from "./errors.js";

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
  const stem = connector
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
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
 * Keeps the accounts the bridge has reported, so another Apple Account on this
 * Mac never reads as the same library. The first run records the set. A later
 * answer in which an account recorded as active is missing or inactive throws
 * `BridgeUnavailable` (`account_changed`) until the owner sets the connector's
 * `<connector>_confirm_accounts` to the value the message names, for one run.
 * A confirmation names one change: the value hashes the last one spent, so a
 * spent value confirms nothing.
 *
 * Call it with every answer that lists accounts, before using the answer. An
 * allowed change, such as a new account, updates the record, which the kit
 * keeps only when the run succeeds.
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
  if (gone.length === 0) {
    state.set(stateKey, {
      ...next,
      ...(before.confirmed !== undefined && { confirmed: before.confirmed }),
    });
    return;
  }
  const value = fingerprint(
    gone.map((one) => one.id),
    before.confirmed,
  );
  const setting = confirmAccountsName(connector);
  const given = env[setting];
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
  throw new BridgeUnavailable(
    `The Apple accounts on this Mac changed: ${named.join(", ")}. This connector has read from ${gone.length === 1 ? "it" : "them"} before, so it reads nothing until you confirm. If that is expected, set ${setting}=${value} for one run.${stale}`,
    "account_changed",
  );
}
