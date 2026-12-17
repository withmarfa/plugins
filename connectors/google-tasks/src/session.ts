import {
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

export interface Writing {
  readonly base: string;
  readonly options: GoogleOptions | undefined;
}

export interface Held {
  readonly task: Task;
  readonly list: string;
  /** Moved or completed with the task above it, so asked for again before use. */
  readonly stale?: true;
  /** Asked for by itself, after the run had read what changed. */
  readonly alone?: true;
}

// What one run knows of Google, shared by its reader and its writes.
class Seen {
  lists: Map<string, TaskList> | undefined;
  defaultList: string | undefined;
  readonly tasks = new Map<string, Held>();
  readonly whole = new Set<string>();
  /** The tasks this run's trashes and purges name, and those that go with them. */
  readonly deleting = new Set<string>();
  /** For each list the owner is asked about, the tasks named to them. */
  readonly asked = new Map<string, ReadonlySet<string>>();
  /** On their way back from the bin, not yet known to be in their place. */
  readonly returning = new Set<string>();
  /** Moved to another list without the parent it was under. */
  readonly left = new Map<string, { parent: string; list: string }>();

  constructor(readonly times: Times) {}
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
    seen = new Seen(new Times(context.state.get("times")));
    runs.set(context.state, seen);
  }
  return new Session(
    new TasksApi(google, writing.base),
    access.account,
    context.state,
    seen,
  );
}

export function textOf(
  item: Item | undefined,
  key: string,
): string | undefined {
  const value = item?.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A row's title for a condition, cut where it is long. */
export function named(item: Item): string {
  const title = Array.from(textOf(item, "title") ?? item.id);
  return `"${title.slice(0, 60).join("")}${title.length > 60 ? "\u2026" : ""}"`;
}

export class Session {
  constructor(
    readonly api: TasksApi,
    readonly account: string,
    private readonly state: State,
    readonly seen: Seen,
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
    const lists = [...(await this.lists()).keys()];
    const first = held?.list ?? hint;
    for (const list of [
      ...lists.filter((one) => one === first),
      ...lists.filter((one) => one !== first),
    ]) {
      // A whole read that did not hold it answers for its list.
      if (held === undefined && whole.has(list)) continue;
      const task = await this.api.task(list, id);
      if (task === undefined) continue;
      const found: Held = {
        task,
        list,
        ...(held === undefined && { alone: true }),
      };
      tasks.set(id, found);
      return found;
    }
    tasks.delete(id);
    return undefined;
  }

  /**
   * The live task to change. One whose list this run did not read can have
   * changed in Google since the run listed the lists, which the next run reads
   * first, so a change on both sides is settled by the kit and not written over.
   */
  async toChange(item: Item, id: string): Promise<Held> {
    const found = await this.find(id, textOf(item, "list_id"));
    if (found === undefined || found.task.deleted)
      throw new Unreachable(
        `Google Tasks no longer holds ${named(item)}, so the next read archives it`,
      );
    const listed = this.seen.lists?.get(found.list);
    if (
      found.alone === true &&
      listed !== undefined &&
      Date.parse(found.task.updated) > Date.parse(listed.updated) &&
      (await this.api.list(found.list))?.updated !== listed.updated
    )
      throw changedSince(item);
    return found;
  }

  took(task: Task, list: string): Held {
    const held: Held = { task, list };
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

export function changedSince(item: Item): Unreachable {
  return new Unreachable(
    `${named(item)} changed in Google Tasks since it was read, so the next run reads it again`,
  );
}
