import type { Entry, RunContext, ScopedRunContext } from "@withmarfa/connector";
import { validId, type Source } from "./readwise.js";
import { highlightType, sourceType } from "./types.js";

export function partlyRead(context: Pick<RunContext<never>, "unread">): void {
  for (const { id } of [sourceType, highlightType]) context.unread(id);
}

/**
 * Writes a page's entries together. The kit takes only the last entry of a natural key in one
 * upsert, and two highlights can share one: a row made again at Readwise keeps its first ID.
 */
export async function upsertPage(
  scope: Pick<ScopedRunContext<never>, "upsert">,
  type: string,
  entries: readonly Entry[],
): Promise<void> {
  let part = new Map<string, Entry>();
  for (const entry of entries) {
    if (part.has(entry.source_id)) {
      await scope.upsert(type, [...part.values()], { page: true });
      part = new Map();
    }
    part.set(entry.source_id, entry);
  }
  await scope.upsert(type, [...part.values()], { page: true });
}

/**
 * A page's sources without what has a Reader ID that is not valid, and why for each source that
 * loses something. A deletion is known by its Highlights ID alone, so it stays.
 */
export function withValidIds(results: readonly Source[]): {
  results: Source[];
  refused: Map<number, string>;
} {
  const refused = new Map<number, string>();
  const refuse = (whose: string, source: Source) =>
    refused.set(
      source.user_book_id,
      `The Reader ID of ${whose} is over 512 characters or holds a control or broken character`,
    );
  const usable = <T extends Pick<Source, "external_id" | "is_deleted">>(
    one: T,
  ): T | undefined => {
    if (!one.external_id || validId(one.external_id)) return one;
    return one.is_deleted === true ? { ...one, external_id: null } : undefined;
  };
  const kept = results.flatMap((source) => {
    if (source.source !== "reader") return [source];
    const named = usable(source);
    if (named === undefined) {
      refuse("the source", source);
      return [];
    }
    const highlights = source.highlights.flatMap((one) => usable(one) ?? []);
    const lost = source.highlights.filter((one) => usable(one) === undefined);
    if (lost.length > 0)
      refuse(
        `highlight${lost.length === 1 ? "" : "s"} ${firstOf(lost.map(({ id }) => id))}`,
        source,
      );
    return [{ ...named, highlights }];
  });
  return { results: kept, refused };
}

function firstOf(ids: readonly (number | string)[]): string {
  const more = ids.length - 3;
  return `${ids.slice(0, 3).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
}

export function untilNextRun(error: unknown): string {
  return `Waits for the next scheduled run: ${error instanceof Error ? error.message : String(error)}`;
}

/** Says which of the vendor's items a run set aside, so that it never reads as having brought them all. */
export function waitingText(
  what: string,
  ids: readonly (number | string)[],
): string {
  const one = ids.length === 1;
  return `${String(ids.length)} ${what}${one ? " waits" : "s wait"} for the next scheduled run, which reads ${one ? "it" : "them"} again: ${firstOf(ids)}`;
}
