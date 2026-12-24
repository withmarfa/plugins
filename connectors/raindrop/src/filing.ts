import type { JsonValue, WatchContext } from "@withmarfa/connector";
import { pack, unpack } from "./seen.js";
import type { settings } from "./settings.js";

/** The bookmarks a collection held just before its delete, for a restore to put back. */
export interface Filing {
  readonly ids: ReadonlySet<number>;
  /** How many it held, those there was no room to name included. */
  readonly total: number;
}

// The kit keeps at most 8 KiB for a row, the collection's title included.
const mostPacked = 7 * 1024;

const filedKey = "filed";
const mostFiled = 100;

export const fieldsOf = (
  kept: JsonValue | undefined,
): Readonly<Record<string, JsonValue>> =>
  typeof kept === "object" && kept !== null && !Array.isArray(kept)
    ? (kept as Readonly<Record<string, JsonValue>>)
    : {};

export function filingOf(kept: JsonValue | undefined): Filing | undefined {
  const { bookmarks, total } = fieldsOf(kept);
  return typeof bookmarks === "string" && typeof total === "number"
    ? { ids: unpack(bookmarks), total }
    : undefined;
}

/** The newest that fit in `atMost` characters: Raindrop's IDs only grow. */
function packNewest(ids: ReadonlySet<number>, atMost: number): string {
  let newest = [...ids].sort((a, b) => b - a);
  for (;;) {
    const packed = pack(new Set(newest));
    if (packed !== undefined && packed.length <= atMost) return packed;
    if (newest.length === 0) return "";
    const share = packed === undefined ? 0.5 : atMost / packed.length;
    newest = newest.slice(0, Math.floor(newest.length * Math.min(share, 0.98)));
  }
}

/**
 * Adds to what collections in the bin held, by row. A bookmark counts only for
 * the one it was put in last, so it leaves every other. Without a `title`,
 * nothing is added to a collection that kept nothing.
 */
export async function file(
  into: ReadonlyMap<string, Filing & { readonly title?: string }>,
  context: Pick<WatchContext<typeof settings>, "keepBeforeTrash" | "state">,
): Promise<void> {
  const placed = new Set([...into.values()].flatMap(({ ids }) => [...ids]));
  const known = context.state.get(filedKey);
  const filed = new Set<string>();
  for (const id of new Set<string>([
    ...(Array.isArray(known) ? (known as string[]) : []),
    ...into.keys(),
  ])) {
    const held = into.get(id);
    const refile =
      (atMost: number) =>
      (kept?: JsonValue): JsonValue | undefined => {
        const prior = filingOf(kept);
        if (prior === undefined && held?.title === undefined) return undefined;
        filed.add(id);
        const { ids: had, total } = prior ?? { ids: new Set(), total: 0 };
        const stay = [...had].filter((one) => !placed.has(one));
        const left = had.size - stay.length;
        if (held === undefined && left === 0) return undefined;
        const ids = new Set([...stay, ...(held?.ids ?? [])]);
        return {
          ...fieldsOf(kept),
          ...(held?.title !== undefined && { title: held.title }),
          bookmarks: packNewest(ids, atMost),
          total: Math.max(total - left, ids.size, held?.total ?? 0),
        };
      };
    // The row's agreement can have less room than the kit allows at most.
    for (const atMost of [mostPacked, mostPacked / 4, 0])
      if (await context.keepBeforeTrash({ id }, refile(atMost))) break;
  }
  context.state.setFromRead(filedKey, [...filed].slice(-mostFiled));
}
