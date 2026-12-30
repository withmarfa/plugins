// A group belongs to exactly one shard, the same one in every process: the split depends only on the names and the weights below.
// A group with no `seconds` is weighed at `unmeasuredSeconds`.

// `shared` is the server a shard's groups share. `own` is a server of its own, empty at the start, for a group that needs a source or fixture no other group holds or that installs what another group's connector registers. `hooks` is `own` built with test hooks, for a group that arms a fault.
export type Instance = "shared" | "own" | "hooks";

export interface Group {
  name: string;
  instance: Instance;
  statements: number;
  // Seconds the group took in the CI run of 31 October 2026, 18:12 UTC; refresh it when a time changes a lot.
  seconds?: number;
}

export const setupStatements = 3;

// More than most, so an unmeasured group does not crowd a shard the measured ones already fill.
export const unmeasuredSeconds = 60;

export const GROUPS = [
  { name: "adoption", instance: "shared", statements: 3, seconds: 2 },
  { name: "rss", instance: "shared", statements: 15, seconds: 98 },
  { name: "readwise", instance: "shared", statements: 8, seconds: 2 },
  { name: "todoist", instance: "shared", statements: 36, seconds: 11 },
  { name: "inbound", instance: "shared", statements: 13, seconds: 12 },
  { name: "keys", instance: "shared", statements: 8, seconds: 1 },
  { name: "tracker", instance: "shared", statements: 19, seconds: 15 },
  { name: "github", instance: "shared", statements: 19, seconds: 486 },
  { name: "github-coverage", instance: "shared", statements: 5, seconds: 62 },
  { name: "github-relations", instance: "shared", statements: 2, seconds: 70 },
  { name: "github-releases", instance: "own", statements: 6, seconds: 20 },
  { name: "github-mapping", instance: "own", statements: 6, seconds: 20 },
  {
    name: "connection-evolution",
    instance: "shared",
    statements: 1,
    seconds: 1,
  },
  { name: "github-pulls", instance: "shared", statements: 3, seconds: 40 },
  { name: "parent-of", instance: "shared", statements: 1, seconds: 2 },
  { name: "positions", instance: "shared", statements: 1 },
  { name: "checkpoint", instance: "shared", statements: 10, seconds: 20 },
  { name: "watch-checkpoint", instance: "shared", statements: 10, seconds: 19 },
  { name: "outbound", instance: "shared", statements: 1, seconds: 2 },
  { name: "inbound-retry", instance: "shared", statements: 5, seconds: 9 },
  { name: "holds", instance: "shared", statements: 10 },
  { name: "plugins", instance: "own", statements: 5, seconds: 2 },
  { name: "google-calendar", instance: "hooks", statements: 11 },
  { name: "google-contacts", instance: "hooks", statements: 13, seconds: 20 },
  { name: "google-sign-in", instance: "hooks", statements: 5, seconds: 2 },
  { name: "google-tasks", instance: "hooks", statements: 18 },
  { name: "youtube", instance: "hooks", statements: 7 },
  { name: "control", instance: "hooks", statements: 4, seconds: 3 },
  { name: "todoist-mapping", instance: "own", statements: 20, seconds: 45 },
  { name: "restored-backup", instance: "own", statements: 6 },
  { name: "owner-items", instance: "own", statements: 11 },
  { name: "connector-host", instance: "own", statements: 10, seconds: 420 },
  {
    name: "readwise-with-reader",
    instance: "own",
    statements: 20,
    seconds: 120,
  },
  { name: "readwise-books", instance: "own", statements: 15, seconds: 95 },
  { name: "readwise-first-sync", instance: "own", statements: 2 },
  { name: "readwise-limited-sync", instance: "own", statements: 2 },
  { name: "readwise-part-read", instance: "own", statements: 2, seconds: 5 },
  { name: "sandbox", instance: "own", statements: 4 },
  { name: "raindrop", instance: "own", statements: 23, seconds: 20 },
  { name: "apple-music", instance: "own", statements: 8, seconds: 15 },
  { name: "apple-notes", instance: "own", statements: 17, seconds: 11 },
  { name: "apple-reminders", instance: "own", statements: 9, seconds: 5 },
  { name: "tags", instance: "own", statements: 11, seconds: 200 },
  { name: "podcasts", instance: "own", statements: 12 },
] as const satisfies readonly Group[];

export type GroupName = (typeof GROUPS)[number]["name"];

export function shardOf<T extends { name: string; seconds?: number }>(
  groups: readonly T[],
  index: number,
  count: number,
): T[] {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`${String(count)} shards is not a count`);
  }
  if (!Number.isInteger(index) || index < 1 || index > count) {
    throw new Error(`shard ${String(index)} is not one of ${String(count)}`);
  }
  const weight = (group: T): number => group.seconds ?? unmeasuredSeconds;
  // Longest first onto the lightest shard. Ties break on the name and the
  // lowest shard, so the answer never depends on the order of the list.
  const heaviestFirst = [...groups].sort(
    (a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name),
  );
  const loads = Array.from({ length: count }, () => 0);
  const mine = new Set<string>();
  for (const group of heaviestFirst) {
    let lightest = 0;
    for (let at = 1; at < count; at++) {
      if ((loads[at] ?? 0) < (loads[lightest] ?? 0)) lightest = at;
    }
    loads[lightest] = (loads[lightest] ?? 0) + weight(group);
    if (lightest === index - 1) mine.add(group.name);
  }
  return groups.filter((group) => mine.has(group.name));
}

export function parseShard(text: string): { index: number; count: number } {
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(text);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`${text} is not a shard such as 2/3`);
  }
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (index > count) throw new Error(`${text} is not a shard such as 2/3`);
  return { index, count };
}
