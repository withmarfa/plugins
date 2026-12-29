import { isDeepStrictEqual } from "node:util";
import type { State } from "@withmarfa/connector";
import type { RaindropBookmark, RaindropHighlight } from "./client.js";

// Raindrop counts a change of a highlight as one of its bookmark, so the
// connector's own would read as a change that somebody made to the bookmark.
const key = "lit";
const most = 500;

/** A bookmark, when a highlight that the connector sent changed it, and when it had last changed before. */
type Lit = readonly [bookmark: string, at: string, before: string];

function litIn(state: Pick<State, "get">): readonly Lit[] {
  const held = state.get(key);
  return Array.isArray(held) ? (held as Lit[]) : [];
}

type Sent = Pick<Partial<RaindropHighlight>, "_id">;

// Somebody can have changed the bookmark between its last read and the write, whose
// answer then holds both changes.
function isAllOurs(
  before: RaindropBookmark,
  after: RaindropBookmark,
  sent: readonly Sent[],
): boolean {
  const ours = new Set(sent.map(({ _id }) => _id));
  const held = new Set(before.highlights?.map(({ _id }) => _id));
  const isMade = ({ _id }: RaindropHighlight): boolean => !held.has(_id);
  const made = after.highlights?.filter(isMade) ?? [];
  const rest = (one: RaindropBookmark) => ({
    ...one,
    lastUpdate: undefined,
    highlights: (one.highlights ?? []).filter(
      (each) => !ours.has(each._id) && !made.includes(each),
    ),
  });
  return (
    made.length === sent.filter(({ _id }) => _id === undefined).length &&
    isDeepStrictEqual(rest(before), rest(after))
  );
}

/** Keeps when the bookmark had last changed before the highlights just sent, where nobody else changed it since that read. */
export function noteLit(
  before: RaindropBookmark | undefined,
  after: RaindropBookmark | undefined,
  sent: readonly Sent[],
  state: State,
): void {
  if (before === undefined || after === undefined) return;
  const { lastUpdate: from } = before;
  const { lastUpdate: at } = after;
  if (from === undefined || at === undefined || at === from) return;
  if (!isAllOurs(before, after, sent)) return;
  const id = String(after._id);
  const held = litIn(state);
  const last = held.find((one) => one[0] === id && one[1] === from);
  state.setFromRead(
    key,
    [
      ...held.filter(([bookmark]) => bookmark !== id),
      [id, at, last?.[2] ?? from],
    ].slice(-most),
  );
}

/** The bookmark as last changed by anything but a highlight that the connector sent. */
export function apartFromLit(
  bookmark: RaindropBookmark,
  state: Pick<State, "get">,
): RaindropBookmark {
  const last = litIn(state).find(
    ([id, at]) => id === String(bookmark._id) && at === bookmark.lastUpdate,
  );
  return last === undefined ? bookmark : { ...bookmark, lastUpdate: last[2] };
}
