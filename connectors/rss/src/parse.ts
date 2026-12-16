import {
  decodeFeed,
  maxResultChars,
  TooManyAttributes,
  TooManyElements,
  TooManyEntries,
} from "@withmarfa/feeds";
import { readFeed, type Feed, type Read } from "./feeds.js";

export class TooBig extends Error {
  override name = "TooBig";
}

export class Unreadable extends Error {
  override name = "Unreadable";
}

export interface ParseInput {
  feed: Pick<Feed, "url" | "key">;
  bytes: Uint8Array;
  contentType: string | null;
  documentUrl: string;
}

function withinCap(read: Read): boolean {
  const { entries, ...rest } = read;
  let length = JSON.stringify(rest).length;
  for (const entry of entries) {
    length += JSON.stringify(entry).length + 1;
    if (length > maxResultChars) return false;
  }
  return true;
}

export function readDocument(input: ParseInput, signal: AbortSignal): Read {
  signal.throwIfAborted();
  let read: Read;
  try {
    read = readFeed(
      input.feed,
      decodeFeed(input.bytes, input.contentType),
      input.documentUrl,
    );
  } catch (error) {
    if (
      error instanceof TooManyEntries ||
      error instanceof TooManyElements ||
      error instanceof TooManyAttributes
    ) {
      throw error;
    }
    throw new Unreadable();
  }
  if (!withinCap(read)) throw new TooBig();
  return read;
}
