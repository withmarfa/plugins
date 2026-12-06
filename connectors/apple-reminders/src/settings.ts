import {
  bridgeSettings,
  confirmAccountsSetting,
} from "@withmarfa/apple-bridge";
import type { SettingsDeclaration } from "@withmarfa/connector";

export const name = "apple-reminders";

export const settings = [
  ...bridgeSettings,
  confirmAccountsSetting(name) as {
    readonly name: "apple_reminders_confirm_accounts";
    readonly label: string;
    readonly kind: "text";
  },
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
