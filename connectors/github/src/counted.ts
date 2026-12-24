import {
  Unreachable,
  type Item,
  type SettingsDeclaration,
  type WatchContext,
} from "@withmarfa/connector";

type Context = Pick<WatchContext<SettingsDeclaration>, "log">;

const counted = new WeakMap<object, ReadonlySet<string>>();

// Set where a run has more trashes and purges than may go uncounted.
export function count(context: Context, items: ReadonlySet<string>): void {
  counted.set(context, items);
}

// Right before a close or a delete is sent: GitHub may show now what it did not when the batch was counted.
export function holdUncounted(context: Context, { id }: Item): void {
  if (counted.get(context)?.has(id) === false)
    throw new Unreachable(
      "what they would close or delete on GitHub was not counted with the rest of a large batch, so the next run counts it",
      { scope: "uncounted-deletes" },
    );
}
