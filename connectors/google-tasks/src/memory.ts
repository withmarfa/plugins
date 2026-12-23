import {
  listsPage,
  listsPath,
  tasksPage,
  tasksPath,
  type Task,
  type TaskList,
} from "./api.js";

/**
 * How far a list was read, in milliseconds: its own `updated`, which an edit to
 * a task's words or dates leaves alone, and the latest of that and every task's.
 */
export interface Progress {
  readonly updated: number;
  readonly cursor: number;
}

export function progressOf(
  { updated }: TaskList,
  tasks: readonly Task[] = [],
  before = 0,
): Progress {
  const at = Date.parse(updated);
  return {
    updated: at,
    cursor: tasks.reduce(
      (latest, one) => Math.max(latest, Date.parse(one.updated)),
      Math.max(at, before),
    ),
  };
}

export function since(ms: number): { since: string } {
  return { since: new Date(ms).toISOString() };
}

const leastWaitMs = 60_000;
const dayMs = 86_400_000;
// Google gives a project 50,000 requests a day, and the runs need theirs.
const askedInADay = 20_000;
// What fits in the ten seconds a look may take, this many lists at a time.
const atOnce = 10;
const mostLists = 300;
// A list is dated apart from the task whose change moved it.
const apartMs = 2_000;

/** What a process knows of Google between its runs. */
export class Memory {
  private lists: ReadonlyMap<string, Progress> | undefined;
  private askedAt = 0;
  // What the connector's own writes left there since the last whole run.
  private readonly tasks = new Map<string, string>();
  private readonly moved = new Map<string, number>();

  read(lists: ReadonlyMap<string, Progress>, now: number): void {
    this.lists = lists;
    this.askedAt = now;
    this.tasks.clear();
    this.moved.clear();
  }

  wrote(task: Task): void {
    this.tasks.set(task.id, task.updated);
  }

  /** A write that moves the list's own `updated` too. */
  wroteList(list: string, updated: string): void {
    this.moved.set(
      list,
      Math.max(this.moved.get(list) ?? 0, Date.parse(updated)),
    );
  }

  /** Whether Google still holds the task as the connector last left it. */
  isOwn(task: Task): boolean {
    return this.tasks.get(task.id) === task.updated;
  }

  private waitMs(lists: number): number {
    return Math.max(leastWaitMs, ((1 + lists) * dayMs) / askedInADay);
  }

  /** Whether asking every list what changed in it is a few requests. */
  hasFewLists(): boolean {
    const { lists } = this;
    return lists !== undefined && this.waitMs(lists.size) === leastWaitMs;
  }

  /** Whether someone changed something in Google since the last whole run. */
  async changed(
    now: number,
    ask: (path: string) => Promise<unknown>,
  ): Promise<boolean> {
    const { lists } = this;
    if (lists === undefined || lists.size > mostLists) return false;
    if (now - this.askedAt < this.waitMs(lists.size)) return false;
    this.askedAt = now;
    const { all: listed } = listsPage(await ask(listsPath));
    if (
      listed.length !== lists.size ||
      listed.some(({ id, updated }) => {
        const at = Date.parse(updated);
        return (
          lists.get(id)?.updated !== at &&
          at > (this.moved.get(id) ?? 0) + apartMs
        );
      })
    )
      return true;
    const left = [...lists];
    let found = false;
    const asking = async (): Promise<void> => {
      for (let one = left.pop(); one !== undefined; one = left.pop()) {
        const [id, { cursor }] = one;
        const { all, next } = tasksPage(
          await ask(tasksPath(id, since(cursor + 1))),
        );
        if (next === undefined && all.every((task) => this.isOwn(task)))
          continue;
        found = true;
        left.length = 0;
      }
    };
    try {
      await Promise.all(Array.from({ length: atOnce }, asking));
    } finally {
      left.length = 0;
    }
    return found;
  }
}
