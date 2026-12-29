import type { State } from "@withmarfa/connector";
import type { RaindropBookmark } from "./client.js";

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

export function noteLit(
  bookmark: string,
  before: string | undefined,
  at: string | undefined,
  state: State,
): void {
  if (before === undefined || at === undefined || at === before) return;
  const held = litIn(state);
  const last = held.find(([id, at]) => id === bookmark && at === before);
  state.setFromRead(
    key,
    [
      ...held.filter(([id]) => id !== bookmark),
      [bookmark, at, last?.[2] ?? before],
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
