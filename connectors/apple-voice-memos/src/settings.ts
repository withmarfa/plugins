import { bridgeSettings } from "@withmarfa/apple-bridge";
import type { SettingsDeclaration } from "@withmarfa/connector";

export const name = "apple-voice-memos";

export const settings = [
  ...bridgeSettings,
  {
    name: "apple_voice_memos_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;

export type Settings = typeof settings;
