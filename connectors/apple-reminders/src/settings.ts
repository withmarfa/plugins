import {
  bridgeSettings,
  confirmAccountsSetting,
} from "@withmarfa/apple-bridge";
import type { SettingsDeclaration } from "@withmarfa/connector";

export const name = "apple-reminders";

// The setting's name as a literal, so `env` names it; `checkAccountsSetting`
// refuses the definition at the start if it is not the one the guard reads.
const confirmAccounts = {
  ...confirmAccountsSetting(name),
  name: "apple_reminders_confirm_accounts",
  kind: "text",
} as const;

export const settings = [
  ...bridgeSettings,
  confirmAccounts,
  {
    name: "apple_reminders_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
  {
    name: "apple_reminders_confirm_deletes",
    label: "Confirm a large batch of deletes",
    kind: "text",
  },
  {
    name: "apple_reminders_read_only",
    label: "Keep Reminders read only",
    kind: "boolean",
    default: false,
  },
  {
    name: "apple_reminders_new_list",
    label: "List for new reminders, by id or exact name",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

export type Settings = typeof settings;
