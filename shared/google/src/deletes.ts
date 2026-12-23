import type { Change, Item, State } from "@withmarfa/connector";

const key = "deletes";
const most = 1_000;

function deletesIn(state: State): Record<string, unknown> {
  const held = state.get(key);
  return typeof held === "object" && held !== null
    ? (held as Record<string, unknown>)
    : {};
}

const binnedAt = (item: Item): string => item.trashed_at ?? item.updated_at;

/** Notes that Google no longer holds what a row in the bin stands for. */
export function noteDelete(item: Item, state: State): void {
  const others = Object.entries(deletesIn(state)).filter(
    ([id]) => id !== item.id,
  );
  state.setFromRead(
    key,
    Object.fromEntries([...others, [item.id, binnedAt(item)]].slice(-most)),
  );
}

/**
 * Whether what a purge asks to delete, and Google still holds, was restored or
 * changed there since its row went to the bin. `changedAt` is when anyone but
 * the connector last changed it.
 */
export function isBackInGoogle(
  { item, kind }: Change,
  changedAt: string | undefined,
  state: State,
): boolean {
  const binned = binnedAt(item);
  return (
    kind === "purged" &&
    (deletesIn(state)[item.id] === binned ||
      Date.parse(changedAt ?? "") > Date.parse(binned))
  );
}
