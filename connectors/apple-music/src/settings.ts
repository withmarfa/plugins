import {
  bridgeSettings,
  confirmAccountsSetting,
} from "@withmarfa/apple-bridge";
import type { SettingsDeclaration } from "@withmarfa/connector";

export const name = "apple-music";

// The setting's name as a literal, so `env` names it; `checkAccountsSetting`
// refuses the definition at the start if it is not the one the guard reads.
const confirmAccounts = {
  ...confirmAccountsSetting(name),
  name: "apple_music_confirm_accounts",
  kind: "text",
} as const;

export const settings = [
  ...bridgeSettings,
  confirmAccounts,
  {
    name: "apple_music_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
  {
    name: "apple_music_confirm_deletes",
    label: "Confirm deleting playlists",
    kind: "text",
  },
  {
    name: "apple_music_confirm_removals",
    label: "Confirm removing many songs from a playlist",
    kind: "text",
  },
  {
    name: "apple_music_read_only",
    label: "Keep Music read only",
    kind: "boolean",
    default: false,
  },
] as const satisfies SettingsDeclaration;

export type Settings = typeof settings;
