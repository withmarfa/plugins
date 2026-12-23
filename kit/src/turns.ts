/**
 * The order a run takes rows in when it can't take them all: every key once, from the first after `cursor` round to the last up to it.
 *
 * Keep the last key tried in the connector's state and pass it back as `cursor` next run. It may name a row that has gone, and anything other than a string is no cursor.
 */
export function takeTurns(
  ids: Iterable<string>,
  cursor?: unknown,
): string[] {
  const sorted = [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (typeof cursor !== "string") return sorted;
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] ?? "") <= cursor) low = middle + 1;
    else high = middle;
  }
  return [...sorted.slice(low), ...sorted.slice(0, low)];
}
