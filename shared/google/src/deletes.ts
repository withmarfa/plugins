import type { Item, State } from "@withmarfa/connector";
import { GoogleError } from "./errors.js";

const key = "deletes";
const most = 1_000;

function deletesIn(state: State): Record<string, unknown> {
  const held = state.get(key);
  return typeof held === "object" && held !== null
    ? (held as Record<string, unknown>)
    : {};
}

const binnedAt = (item: Item): string => item.trashed_at ?? item.updated_at;

/** Notes that the trash of a row deleted what it stands for in Google. */
export function noteDelete(item: Item, state: State): void {
  const others = Object.entries(deletesIn(state)).filter(
    ([id]) => id !== item.id,
  );
  state.setFromRead(
    key,
    Object.fromEntries([...others, [item.id, binnedAt(item)]].slice(-most)),
  );
}

/** Whether an error is Google's own answer that it did nothing with a request. */
export const didNothing = (error: unknown): boolean =>
  error instanceof GoogleError &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408;

/**
 * The `changed_at` to answer a delete with. The delete moves Google's own time
 * past the deleted version's, so a list that still gives that version is older.
 */
export const afterDelete = (updated: string): string =>
  new Date(Date.parse(updated) + 1).toISOString();

/**
 * Whether the connector deleted what a purged row stood for when the row went
 * to the bin, so that Google holds it again only because someone restored it.
 */
export function wasDeleted(item: Item, state: State): boolean {
  return deletesIn(state)[item.id] === binnedAt(item);
}
