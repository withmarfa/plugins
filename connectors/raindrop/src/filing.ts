import type { JsonValue } from "@withmarfa/connector";
import { pack, unpack } from "./seen.js";

/** The bookmarks a collection held just before its delete, for a restore to put back. */
export interface Filing {
  readonly ids: ReadonlySet<number>;
  /** How many it held, those there was no room to name included. */
  readonly total: number;
}

// The kit keeps at most 8 KiB for a row, the collection's title included.
export const mostPacked = 7 * 1024;

export function filingOf(
  kept: Readonly<Record<string, JsonValue | undefined>>,
): Filing | undefined {
  const { bookmarks, total } = kept;
  return typeof bookmarks === "string" && typeof total === "number"
    ? { ids: unpack(bookmarks), total }
    : undefined;
}

/** The newest that fit in `atMost` characters: Raindrop's IDs only grow. */
export function packNewest(ids: ReadonlySet<number>, atMost: number): string {
  let newest = [...ids].sort((a, b) => b - a);
  for (;;) {
    const packed = pack(new Set(newest));
    if (packed !== undefined && packed.length <= atMost) return packed;
    if (newest.length === 0) return "";
    const share = packed === undefined ? 0.5 : atMost / packed.length;
    newest = newest.slice(0, Math.floor(newest.length * Math.min(share, 0.98)));
  }
}
