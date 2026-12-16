const reportedFor = 7 * 24 * 60 * 60 * 1000;
const waitingLimit = 1_000;

export interface CountedState {
  kept?: { count: number; at: string };
  waiting?: number[];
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
  keepMine: boolean,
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
      keepMine
        ? `${came}. Marfa kept ${one ? "yours as it was" : "yours as they were"}, and brought back none you had deleted`
        : `${came}. Marfa took the source's copy, and kept any words of yours it replaced as another highlight, tagged my-version`,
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
