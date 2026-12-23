import type { Item, State } from "@withmarfa/connector";

const key = "deletes";
const most = 1_000;

function deletesIn(state: State): Record<string, unknown> {
  const held = state.get(key);
  return typeof held === "object" && held !== null
    ? (held as Record<string, unknown>)
    : {};
}

const binnedAt = (item: Item): string => item.trashed_at ?? item.updated_at;

/**
 * Notes that the trash of a row deleted what it stands for in Google. Where
 * Google held nothing to delete, `landed` is `false`, and only a row whose
 * earlier trash did is noted.
 */
export function noteDelete(item: Item, landed: boolean, state: State): void {
  const { [item.id]: before, ...others } = deletesIn(state);
  if (!landed && before === undefined) return;
  state.setFromRead(
    key,
    Object.fromEntries(
      [...Object.entries(others), [item.id, binnedAt(item)]].slice(-most),
    ),
  );
}

/**
 * Whether the connector deleted what a purged row stood for when the row went
 * to the bin, so that Google holds it again only because someone restored it.
 */
export function wasDeleted(item: Item, state: State): boolean {
  return deletesIn(state)[item.id] === binnedAt(item);
}
