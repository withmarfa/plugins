const reportedFor = 7 * 24 * 60 * 60 * 1000;
const waitingLimit = 1_000;

export interface CountedState {
  kept?: { count: number; at: string };
  waiting?: number[];
  // Deleted highlights whose copies can't be known, and when a copy last came that may be of one.
  unknown?: { count: number; at: string };
}

const recent = (kept: CountedState["kept"], now: number) =>
  kept !== undefined && now - Date.parse(kept.at) < reportedFor
    ? kept
    : undefined;

export function countReturned(saved: CountedState, now: number): void {
  saved.kept = {
    count: (recent(saved.kept, now)?.count ?? 0) + 1,
    at: new Date(now).toISOString(),
  };
}

/** Whether this is news: the owner has not been told of it in the last week. */
export function noteUnknown(
  saved: CountedState,
  count: number,
  now: number,
): boolean {
  const told = recent(saved.unknown, now) !== undefined;
  saved.unknown = { count, at: new Date(now).toISOString() };
  return !told;
}

export function noteWaiting(
  saved: CountedState,
  read: ReadonlySet<number>,
  waiting: readonly number[],
): void {
  saved.waiting = [
    ...(saved.waiting ?? []).filter((id) => !read.has(id)),
    ...waiting,
  ].slice(-waitingLimit);
}

export function reportReturned(
  saved: CountedState,
  now: number,
  condition: (key: string, message: string) => void,
): void {
  const kept = recent(saved.kept, now);
  const many = (count: number) =>
    count === 1 ? "1 highlight" : `${String(count)} highlights`;
  if (kept !== undefined) {
    const one = kept.count === 1;
    const came = `${many(kept.count)} came back from ${one ? "its" : "their"} source as first sent`;
    condition(
      "readwise:returned",
      `${came}. Marfa kept ${one ? "yours as it was" : "yours as they were"}, and brought back none you had deleted`,
    );
  }
  const unknown = recent(saved.unknown, now)?.count;
  if (unknown !== undefined) {
    const one = unknown === 1;
    condition(
      "readwise:returned-unknown",
      `${many(unknown)} deleted in Readwise or in Marfa can't be recognized if ${one ? "its source sends it" : "their sources send them"} again: the type ${one ? "it is" : "they are"} on keeps no link, place or time, and Readwise hasn't sent ${one ? "it" : "them"} since the connector began to note these. A copy comes in as a new highlight. The next run archives any that Readwise deleted, with your text, note and tags. To keep one, set it back to active, and the connector makes it in Readwise again`,
    );
  }
  const held = saved.waiting?.length ?? 0;
  if (held > 0)
    condition(
      "readwise:returned-waiting",
      held === 1
        ? "1 highlight looks like one you deleted in Marfa that is still in Readwise, so it isn't brought in. Delete the first one in Readwise to settle it"
        : `${many(held)} look like ones you deleted in Marfa that are still in Readwise, so they aren't brought in. Delete the first ones in Readwise to settle them`,
    );
}
