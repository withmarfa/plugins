import type { SettingsDeclaration } from "@withmarfa/connector";

const defaultApiUrl = "https://api.raindrop.io/rest/v1/";
const defaultRequestsPerMinute = 60;
/** 300 MiB, as large as Raindrop lets a Pro account upload. */
const defaultFileMaxBytes = 314_572_800;

export const settings = [
  {
    name: "raindrop_token",
    label: "Raindrop test token",
    kind: "text",
    secret: true,
    required: true,
  },
  {
    name: "raindrop_api_url",
    label: "Raindrop API address",
    kind: "text",
    default: defaultApiUrl,
  },
  {
    name: "raindrop_requests_per_minute",
    label: "Most requests to Raindrop a minute",
    kind: "number",
    default: defaultRequestsPerMinute,
  },
  {
    name: "raindrop_file_max_bytes",
    label: "Largest uploaded file to keep, in bytes",
    kind: "number",
    default: defaultFileMaxBytes,
  },
  {
    name: "raindrop_confirm_archives",
    label: "Confirm a large batch of archives",
    kind: "text",
  },
  {
    name: "raindrop_read_only",
    label: "Keep Raindrop read only",
    kind: "boolean",
    default: false,
  },
  {
    name: "raindrop_purge_deletes",
    label: "Delete for good in Raindrop what is deleted for good in Marfa",
    kind: "boolean",
    default: false,
  },
  {
    name: "raindrop_confirm_deletes",
    label: "Confirm a large batch of deletes",
    kind: "text",
  },
] as const satisfies SettingsDeclaration;
