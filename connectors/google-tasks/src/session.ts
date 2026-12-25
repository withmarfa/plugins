import {
  Declined,
  unansweredDeletes,
  Unreachable,
  type Connector,
  type Item,
  type State,
} from "@withmarfa/connector";
import {
  connectGoogle,
  type GoogleContext,
  type GoogleOptions,
} from "@withmarfa/google";
import { TasksApi, type Task, type TaskList, type Wanted } from "./api.js";
import { name, needs, tasksScope, type Settings } from "./config.js";
import { Times } from "./dates.js";
import type { Memory, Progress } from "./memory.js";

export interface Writing {
  readonly base: string;
  readonly options: GoogleOptions | undefined;
  readonly memory: Memory;
}

export interface Held {
  readonly task: Task;
  readonly list: string;
  /** Moved or completed with the task above it, so asked for again before use. */
  readonly stale?: true;
}

/** How far each list was read, and as which fields. */
export interface Kept {
  readonly shape: unknown;
  readonly read: Map<string, Progress>;
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function keptOf(value: unknown): Kept {
  const { shape, read } = record(value);
  return {
    shape,
    read: new Map(
      Object.entries(record(read)).flatMap(([id, one]) => {
        const [updated, cursor] = Array.isArray(one) ? (one as unknown[]) : [];
        return typeof updated === "number" && typeof cursor === "number"
          ? [[id, { updated, cursor }] as const]
          : [];
      }),
    ),
  };
}

// What one run knows of Google, shared by its reader and its writes.
class Seen {
  lists: Map<string, TaskList> | undefined;
  defaultList: string | undefined;
  readonly tasks = new Map<string, Held>();
  readonly whole = new Set<string>();
  /** The `updated` of each task this run handed to the kit. */
  readonly handed = new Map<string, string>();
  /** The lists and tasks this run's trashes and purges name, and those that go with them. */
  readonly deleting = new Set<string>();
  /** Deleted in Marfa and kept, since they were restored in Google. */
  readonly back = new Set<string>();
  /** Purged in Marfa and edited in Google since. */
  readonly edited = new Map<string, Task>();
  /** For each list the owner is asked about, the tasks named to them. */
  readonly asked = new Map<string, ReadonlySet<string>>();
  /** On their way back from the bin, not yet known to be in their place. */
  readonly returning = new Set<string>();
  /** Moved to another list without the parent it was under. */
  readonly left = new Map<
    string,
    { parent: string; list: string; item: Item }
  >();

  constructor(
    readonly times: Times,
    readonly kept: Kept,
  ) {}
}

const runs = new WeakMap<State, Seen>();

export type WriteContext = Parameters<
  NonNullable<Connector<Settings>["onChange"]>
>[1];

export async function sessionFor(
  context: GoogleContext & { readonly state: State },
  writing: Writing,
): Promise<Session> {
  const google = connectGoogle(context, needs, writing.options);
  const access = await google.ready();
  if (!access.has(tasksScope))
    throw new Unreachable(
      `The Google grant lacks ${tasksScope}, so nothing is read from or changed in Google Tasks until you sign in again with \`marfa plugins sign-in ${name}\``,
      { scope: "google-tasks:scope" },
    );
  let seen = runs.get(context.state);
  if (seen === undefined) {
    seen = new Seen(
      new Times(context.state.get("times")),
      keptOf(context.state.get("lists")),
    );
    runs.set(context.state, seen);
  }
  return new Session(
    new TasksApi(google, writing.base),
    access.account,
    context.state,
    seen,
    writing.memory,
    writing.options?.now ?? Date.now,
  );
}

export function textOf(
  item: Pick<Item, "properties"> | undefined,
  key: string,
): string | undefined {
  const value = item?.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A title for a condition, cut where it is long. */
export function quoted(said: string): string {
  const title = Array.from(said);
  return `"${title.slice(0, 60).join("")}${title.length > 60 ? "\u2026" : ""}"`;
}

export function named(item: Item): string {
  return quoted(textOf(item, "title") ?? item.id);
}

// Completing or moving the task above changes none of these, so another value is a person's.
function sameWords(a: Task, b: Task): boolean {
  return (
    a.title === b.title &&
    a.notes === b.notes &&
    a.due === b.due &&
    a.deadline === b.deadline
  );
}

export class Session {
  constructor(
    readonly api: TasksApi,
    readonly account: string,
    private readonly state: State,
    readonly seen: Seen,
    readonly memory: Memory,
    readonly now: () => number,
  ) {}

  async relist(): Promise<Map<string, TaskList>> {
    const lists = new Map(
      (await this.api.lists()).map((one) => [one.id, one] as const),
    );
    this.seen.lists = lists;
    return lists;
  }

  async lists(): Promise<Map<string, TaskList>> {
    return this.seen.lists ?? this.relist();
  }

  async defaultList(): Promise<string | undefined> {
    this.seen.defaultList ??= (await this.api.defaultList())?.id;
    return this.seen.defaultList;
  }

  /** `undefined` where Google no longer has the list. */
  async read(list: string, wanted: Wanted): Promise<Task[] | undefined> {
    const tasks = await this.api.tasks(list, wanted);
    const { tasks: held, whole } = this.seen;
    if (wanted === "all") {
      for (const [id, one] of held) if (one.list === list) held.delete(id);
      if (tasks !== undefined) whole.add(list);
    }
    // A task moved during the reads is in two of them: the later change counts,
    // and between two that say the same, the later read.
    return tasks?.filter((task) => {
      const before = held.get(task.id);
      if (
        before !== undefined &&
        Date.parse(before.task.updated) > Date.parse(task.updated)
      )
        return false;
      held.set(task.id, { task, list });
      return true;
    });
  }

  /** Every task the list holds, the done, hidden and deleted ones included. */
  async inList(list: string): Promise<Task[]> {
    if (!this.seen.whole.has(list)) await this.read(list, "all");
    return this.heldIn(list);
  }

  private heldIn(list: string): Task[] {
    return [...this.seen.tasks.values()].flatMap((one) =>
      one.list === list ? [one.task] : [],
    );
  }

  async everything(): Promise<void> {
    for (const list of (await this.lists()).keys()) await this.inList(list);
  }

  /** Where the task is now, the deleted ones included. */
  async find(id: string, hint: string | undefined): Promise<Held | undefined> {
    const { tasks, whole } = this.seen;
    const held = tasks.get(id);
    if (held !== undefined && held.stale === undefined) return held;
    const listed = await this.lists();
    // Its list is gone, so any other may hold it: one read of each answers for
    // every such task.
    if (held === undefined && hint !== undefined && !listed.has(hint)) {
      await this.everything();
      const found = tasks.get(id);
      if (found !== undefined) return found;
    }
    const lists = [...listed.keys()];
    const first = held?.list ?? hint;
    for (const list of [
      ...lists.filter((one) => one === first),
      ...lists.filter((one) => one !== first),
    ]) {
      // A whole read that did not hold it answers for its list.
      if (held === undefined && whole.has(list)) continue;
      const task = await this.api.task(list, id);
      if (task === undefined) continue;
      const found: Held = { task, list };
      if (held !== undefined && sameWords(held.task, task))
        this.seen.handed.set(id, task.updated);
      tasks.set(id, found);
      return found;
    }
    tasks.delete(id);
    return undefined;
  }

  /** Whether someone changed the task since its list was last read. */
  isNews(task: Task, list: string): boolean {
    const cursor = this.seen.kept.read.get(list)?.cursor ?? 0;
    return Date.parse(task.updated) > cursor && !this.memory.isOwn(task);
  }

  /**
   * The live task to change. One changed in Google since the kit was handed it
   * waits for the next run to read it, so a change on both sides is settled by
   * the kit and not written over.
   */
  async toChange(item: Item, id: string): Promise<Held> {
    const found = await this.find(id, textOf(item, "list_id"));
    if (found === undefined || found.task.deleted) throw noLongerHeld(item);
    const { task, list } = found;
    if (this.seen.handed.get(id) !== task.updated && this.isNews(task, list))
      throw changedSince(item);
    return found;
  }

  /** What Google answered to a write. */
  took(task: Task, list: string): Held {
    const before = this.seen.tasks.get(task.id);
    const held: Held = { task, list };
    this.memory.wrote(task);
    if (
      before?.list !== list ||
      before.task.done !== task.done ||
      before.task.deleted !== task.deleted
    ) {
      this.memory.wroteList(list, task.updated);
      if (before !== undefined)
        this.memory.wroteList(before.list, task.updated);
    }
    this.seen.tasks.set(task.id, held);
    return held;
  }

  /** The tasks right under this one, with hidden ones a move left in another list. */
  under(id: string): Held[] {
    return [...this.seen.tasks.values()].filter(
      ({ task }) => task.parent === id && !task.deleted,
    );
  }

  /** The ones of those that Google moves or deletes with it. */
  follow(id: string): Held[] {
    const list = this.seen.tasks.get(id)?.list;
    return this.under(id).filter(
      (one) => one.list === list && !one.task.hidden,
    );
  }

  /**
   * Throws where Google hasn't answered the delete of a task under this one:
   * completing this one changes that one, which would read as a restore of it.
   */
  undecided(id: string, { outbound }: Pick<WriteContext, "outbound">): void {
    const deleting = unansweredDeletes({ outbound });
    if (deleting.length === 0) return;
    const items = new Map(
      deleting.map(({ change: { item } }) => [textOf(item, "task_id"), item]),
    );
    const check = (above: string): void => {
      for (const { task } of this.follow(above)) {
        const item = items.get(task.id);
        if (item !== undefined)
          throw new Unreachable(
            `The change waits until Google has answered whether it deleted ${named(item)}, which is under it`,
          );
        check(task.id);
      }
    };
    check(id);
  }

  /** What is under this task went with it, to `list` where it moved. */
  moveUnder(id: string, list?: string): void {
    for (const held of this.follow(id)) {
      this.moveUnder(held.task.id, list);
      this.seen.tasks.set(held.task.id, {
        task: held.task,
        list: list ?? held.list,
        stale: true,
      });
    }
  }

  saveTimes(): void {
    this.state.setFromRead("times", this.seen.times.value());
  }
}

/** An edit to a row in the bin, or one a read archived, waits for its restore and raises nothing. */
export function noLongerHeld(item: Item): Declined | Unreachable {
  return item.state !== "active"
    ? new Declined(
        `Google Tasks no longer holds ${named(item)}, so what changed stays in Marfa`,
        { leave: true },
      )
    : new Unreachable(
        `Google Tasks no longer holds ${named(item)}, so the next read archives it`,
      );
}

export function changedSince(item: Item): Unreachable {
  return new Unreachable(
    `${named(item)} changed in Google Tasks since it was read, so the next run reads it again`,
  );
}
