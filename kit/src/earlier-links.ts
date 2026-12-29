import type { Item } from "./define.js";
import { keyHash, unpacked } from "./holds.js";
import { linkOf, type Spec } from "./rows.js";
import type { KeptEarlier, Relinked } from "./store.js";
import type { Seen } from "./watch.js";

// Events that move a row between states and change none of its fields.
const quiet = new Set([
  "item.trashed",
  "item.restored",
  "item.state_changed",
  "item.purged",
]);

// A link a person changed on a row purged before a run saw it would steer the
// purge. The window's first frame vouches for the link it shows where it
// changed no field; a later frame showing another link, or a first that may
// have set it, vouches for none. Outside the window a differing link was kept.
function vouched(kind: Spec, seen: Seen): string | undefined {
  const [first, ...rest] = seen.frames;
  if (first?.event === undefined || !quiet.has(first.event)) return undefined;
  const link = linkOf(kind, first.item.properties);
  return rest.every((frame) => linkOf(kind, frame.item.properties) === link)
    ? link
    : undefined;
}

// The link of an item purged before its agreement held one in Marfa, as far as
// a connector of 0.0.61 or earlier kept what shows it.
export class EarlierLinks {
  private readonly unagreed: ReadonlySet<string>;
  private readonly agreedSince: ReadonlySet<string>;

  constructor(private readonly kept: KeptEarlier) {
    this.unagreed = unpacked(kept.unagreed) ?? new Set();
    this.agreedSince = unpacked(kept.agreedSince) ?? new Set();
  }

  linkOf(
    kind: Spec,
    seen: Seen,
    { id, properties }: Item,
    known: {
      // Kept for a row that held a link other than the agreed one.
      readonly relinked: Relinked["rows"][string] | undefined;
      // Whether that connector read every change the log holds of the type.
      readonly isFollowed: boolean;
    },
  ): string | undefined {
    if (known.relinked !== undefined) return known.relinked.link;
    const own = linkOf(kind, properties);
    if (
      own !== undefined &&
      this.agreedSince.has(keyHash(`${kind.type} ${id}`, own))
    )
      return own;
    return !known.isFollowed ||
      this.kept.overflowed === true ||
      this.unagreed.has(keyHash("", id))
      ? undefined
      : vouched(kind, seen);
  }
}
