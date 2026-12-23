import type { SettingsDeclaration } from "@withmarfa/connector";

export const apiOrigin = "https://readwise.io";

// Defaults are what the code falls back to where a setting is unset. The Reader API address also refreshes a row Reader managed before the setting was turned off.
export const settings = [
  {
    name: "readwise_account",
    label: "Account name",
    kind: "text",
    required: true,
  },
  {
    name: "readwise_access_token",
    label: "Readwise access token",
    kind: "text",
    secret: true,
    required: true,
  },
  {
    name: "readwise_api_url",
    label: "Readwise API address",
    kind: "text",
    default: `${apiOrigin}/api/v2/`,
  },
  {
    name: "readwise_content_max_bytes",
    label: "Largest saved document in bytes",
    kind: "number",
    default: 268435456,
  },
  {
    name: "readwise_reader",
    label: "Include Readwise Reader",
    kind: "boolean",
    default: false,
  },
  {
    name: "readwise_reader_api_url",
    label: "Reader API address",
    kind: "text",
    default: `${apiOrigin}/api/v3/`,
  },
  {
    name: "readwise_reader_include_feed",
    label: "Include the Reader feed",
    kind: "boolean",
    default: false,
  },
  {
    name: "readwise_reader_inbound_only",
    label: "Never send changes to Readwise",
    kind: "boolean",
    default: false,
  },
  {
    name: "readwise_reader_propagate_purge",
    label:
      "Delete documents from Reader when they are deleted for good in Marfa",
    kind: "boolean",
    default: false,
  },
  {
    name: "readwise_books",
    label: "Include Readwise Books",
    kind: "boolean",
    default: false,
  },
  {
    name: "readwise_books_api_url",
    label: "Books API address",
    kind: "text",
    default: `${apiOrigin}/books/api/v1/`,
  },
  {
    name: "readwise_returned_highlights",
    label: "When a source sends a highlight again",
    kind: "choice",
    choices: ["Keep mine", "Take the source's copy"],
    default: "Keep mine",
  },
  {
    name: "readwise_confirm_deletes",
    label: "Confirm a large batch of deletes",
    kind: "text",
  },
  {
    name: "readwise_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;
