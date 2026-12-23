import type { Entry } from "@withmarfa/connector";

/**
 * Writes a page's entries together. The kit takes only the last entry of a natural key in one
 * upsert, and two highlights can share one: a row made again at Readwise keeps its first ID.
 */
export async function upsertPage(
  scope: { upsert(type: string, entries: readonly Entry[]): Promise<void> },
  type: string,
  entries: readonly Entry[],
): Promise<void> {
  let part = new Map<string, Entry>();
  for (const entry of entries) {
    if (part.has(entry.source_id)) {
      await scope.upsert(type, [...part.values()]);
      part = new Map();
    }
    part.set(entry.source_id, entry);
  }
  if (part.size > 0) await scope.upsert(type, [...part.values()]);
}

/** Says which of the vendor's items a run set aside, so that it never reads as having brought them all. */
export function waitingText(
  what: string,
  ids: readonly (number | string)[],
): string {
  const one = ids.length === 1;
  const more = ids.length - 3;
  return `${String(ids.length)} ${what}${one ? " waits" : "s wait"} for the next scheduled run, which reads ${one ? "it" : "them"} again: ${ids.slice(0, 3).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
}
