import type {
  Change,
  Item,
  SettingValues,
  WatchContext,
} from "@withmarfa/connector";
import { Refused } from "@withmarfa/connector";
import { HighlightsClient } from "./highlights-client.js";
import { parseConfig, type ReaderConfig } from "./reader/config.js";
import { ReaderWriteClient } from "./reader/reader-write-client.js";
import type { settings } from "./settings.js";

export type OutboundContext = WatchContext<typeof settings>;

export interface Vendor {
  config: ReaderConfig;
  highlights: HighlightsClient;
  reader: ReaderWriteClient;
}

export function vendorOf(context: {
  env: SettingValues<typeof settings>;
  signal: AbortSignal;
}): Vendor {
  const config = parseConfig(context.env);
  const token = context.env.readwise_access_token;
  return {
    config,
    highlights: new HighlightsClient(config.exportBase, token, context.signal),
    reader: new ReaderWriteClient(config.readerBase, token, context.signal),
  };
}

export function text(item: Item, field: string): string {
  const value = item.properties[field];
  return typeof value === "string" ? value : "";
}

export function readwiseId(item: Item | undefined): number | undefined {
  const id = Number(item?.properties["readwise_id"]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function linkOf(item: Item): string {
  return item.source_id ?? text(item, "canonical_key");
}

const tagLimit = 127;

export function refuseLongTags(change: Change): void {
  if (change.tags?.added.some((tag) => tag.trim().length > tagLimit) === true)
    throw new Refused(
      `Readwise takes tags of at most ${String(tagLimit)} characters`,
    );
}
