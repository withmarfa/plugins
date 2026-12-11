import {
  bridgeSettings,
  confirmAccountsSetting,
} from "@withmarfa/apple-bridge";
import type { SettingsDeclaration } from "@withmarfa/connector";

export const name = "apple-notes";

// The setting's name as a literal, so `env` names it; `checkAccountsSetting`
// refuses the definition at the start if it is not the one the guard reads.
const confirmAccounts = {
  ...confirmAccountsSetting(name),
  name: "apple_notes_confirm_accounts",
  kind: "text",
} as const;

export const settings = [
  ...bridgeSettings,
  confirmAccounts,
  {
    name: "apple_notes_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

export type Settings = typeof settings;
