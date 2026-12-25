import {
  Unreachable,
  type Change,
  type Item,
  type SettingsDeclaration,
  type WatchContext,
} from "@withmarfa/connector";

type Context = Pick<WatchContext<SettingsDeclaration>, "log">;

export interface Count {
  // The rows whose close or delete was counted.
  readonly rows: ReadonlySet<string>;
  // By row, why GitHub could not be asked about it.
  readonly failed: ReadonlyMap<string, Unreachable>;
}

const counts = new WeakMap<object, Count>();

export function keepCount(context: Context, count: Count): void {
  counts.set(context, count);
}

export function holdUnasked(context: Context, { kind, item }: Change): void {
  if (kind !== "trashed" && kind !== "purged") return;
  const why = counts.get(context)?.failed.get(item.id);
  if (why !== undefined) throw why;
}

// Right before a close or a delete is sent: GitHub may show now what it did not when the run counted.
export function holdUncounted(context: Context, { id }: Item): void {
  if (counts.get(context)?.rows.has(id) === false)
    throw new Unreachable(
      "GitHub did not show what they would close or delete when this run counted that, so the next run counts it",
      { scope: "uncounted-deletes" },
    );
}
