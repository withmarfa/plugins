import type { Entry, Item, RunContext } from "@withmarfa/connector";
import type { Task, TaskList } from "./api.js";
import { listType, taskType, type Settings } from "./config.js";
import type { Session } from "./session.js";
import { named, textOf } from "./session.js";
import { connectionsOf, listEntry, taskEntry } from "./tasks.js";

type Context = RunContext<Settings>;

/** The lists as the last whole run found them, for `changed`. */
export interface Memory {
  lists: ReadonlyMap<string, string> | undefined;
  askedAt: number;
}

export function newMemory(): Memory {
  return { lists: undefined, askedAt: 0 };
}

export function updatesOf(
  lists: Iterable<TaskList>,
): ReadonlyMap<string, string> {
  return new Map([...lists].map((one) => [one.id, one.updated]));
}

export function sameUpdates(
  a: ReadonlyMap<string, string>,
  b: ReadonlyMap<string, string>,
): boolean {
  return a.size === b.size && [...a].every(([id, at]) => b.get(id) === at);
}

const dayMs = 86_400_000;
// Google's clock and the order it takes changes in are not exact to the second.
const overlapMs = 300_000;
// Raised where the same task maps to other fields than before, so every list is read again.
const mapping = "1";

interface Progress {
  readonly updated: string;
  readonly shape: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function progressOf(value: unknown): Map<string, Progress> {
  return new Map(
    Object.entries(record(value)).flatMap(([id, one]): [string, Progress][] => {
      const { updated, shape } = record(one);
      return typeof updated === "string" && typeof shape === "string"
        ? [[id, { updated, shape }]]
        : [];
    }),
  );
}

// A create with no answer may have made what a read would take for a second task.
function unanswered(context: Context): boolean {
  const waiting = context
    .pendingOutbound()
    .filter((one) => !one.acknowledged && one.requestNotApplied !== true);
  const first = waiting[0];
  if (first === undefined) return false;
  const title = named(first.change.item);
  context.log.condition(
    "google-tasks-unanswered",
    first.suspended === true
      ? `Google never said whether it made ${title}, so nothing is read from Google Tasks while that can't be settled. If ${title} is in the bin, restore it or delete it for good.`
      : `Google never said whether it made ${title}, so nothing is read from Google Tasks until the next run finds out.`,
  );
  return true;
}

export async function readTasks(
  context: Context,
  session: Session,
  now: () => number,
  memory: Memory,
): Promise<void> {
  const lists = await session.relist();
  if (unanswered(context)) return;
  const reader = new Reader(context, session, lists, now);
  if (context.hints !== undefined) {
    await reader.named(context.hints);
  } else {
    const found = updatesOf(lists.values());
    await reader.everyList();
    memory.lists = found;
  }
  session.saveTimes();
}

class Reader {
  private readonly live = new Set<string>();
  private readonly dead = new Set<string>();
  private readonly listed: ReadonlyMap<string, string>;

  constructor(
    private readonly context: Context,
    private readonly session: Session,
    private readonly lists: Map<string, TaskList>,
    private readonly now: () => number,
  ) {
    this.listed = updatesOf(lists.values());
  }

  async everyList(): Promise<void> {
    const { context, lists, session } = this;
    const { state } = context;
    const progress = progressOf(state.get("lists"));
    // One still there is one whose delete did not land.
    const deleted = Object.fromEntries(
      Object.entries(record(state.get("deleted"))).filter(
        ([id]) => !lists.has(id),
      ),
    );
    const vanished = await this.vanished([
      ...progress.keys(),
      ...Object.keys(deleted),
    ]);
    const shape = [
      mapping,
      ...context.written(listType),
      ...context.written(taskType),
    ].join(" ");
    const readAs = (id: string): Progress | undefined => {
      const kept = progress.get(id);
      return kept?.shape === shape ? kept : undefined;
    };
    const checked = state.get("checked");
    // With no check kept, a first sync that stopped goes on before all are read again.
    const due =
      typeof checked === "string"
        ? this.now() - Date.parse(checked) >= dayMs
        : [...lists.keys()].every((id) => readAs(id) !== undefined);
    const everything = due || vanished.size > 0;

    let whole = 0;
    for (const list of lists.values()) {
      const kept = readAs(list.id);
      if (!everything && kept?.updated === list.updated) continue;
      const tasks = await this.tasksOf(
        list.id,
        everything ? undefined : kept?.updated,
      );
      // Deleted since it was listed: the next run misses it and looks for its tasks.
      if (tasks === undefined) continue;
      if (everything || kept === undefined) whole += 1;
      await this.hand(context.forScope(`list:${list.id}`), list, tasks);
      if (tasks.some((one) => session.seen.returning.has(one.id))) continue;
      const next = new Map(progress).set(list.id, {
        updated: list.updated,
        shape,
      });
      const saved = await context
        .forScope(`list:${list.id}`)
        .state.checkpoint("lists", Object.fromEntries(next));
      if (saved.committed)
        progress.set(list.id, { updated: list.updated, shape });
    }
    // Only where this run read every list whole is a task in none of them gone.
    if (whole < lists.size) return;
    if (!(await this.archiveUnseen(vanished, deleted))) return;
    if (vanished.size > 0) {
      await context.archive(listType, [...vanished]);
      for (const id of vanished) progress.delete(id);
      await context
        .forScope("lists")
        .state.checkpoint("lists", Object.fromEntries(progress));
    }
    state.setFromRead("deleted", {});
    state.setFromRead("checked", new Date(this.now()).toISOString());
  }

  // The lists Marfa has that Google no longer does. Absent from one listing is
  // not gone: Google says so for each.
  private async vanished(kept: readonly string[]): Promise<Set<string>> {
    const rows = await this.context.held(listType);
    const gone = new Set<string>();
    for (const id of new Set([
      ...kept,
      ...rows.flatMap((row) => textOf(row, "list_id") ?? []),
    ])) {
      if (this.lists.has(id)) continue;
      const found = await this.session.api.list(id);
      if (found === undefined) gone.add(id);
      else this.lists.set(id, found);
    }
    return gone;
  }

  private async tasksOf(
    list: string,
    since: string | undefined,
  ): Promise<Task[] | undefined> {
    if (since === undefined) return this.session.read(list, "all");
    // Putting a task under another changes its list's `updated` and not its own
    // (Tasks API, live check 2026-12-17), so the visible ones are read whole.
    const visible = await this.session.read(list, "visible");
    const changed = await this.session.read(list, {
      since: new Date(Date.parse(since) - overlapMs).toISOString(),
    });
    if (visible === undefined || changed === undefined) return undefined;
    return [
      ...new Map([...visible, ...changed].map((one) => [one.id, one])).values(),
    ];
  }

  private async hand(
    to: Pick<Context, "upsert" | "archive">,
    list: TaskList,
    tasks: readonly Task[],
  ): Promise<void> {
    const { session } = this;
    await to.upsert(listType, [
      listEntry(session.account, list, await session.defaultList()),
    ]);
    const live = tasks.filter((one) => !one.deleted);
    const dead = tasks.filter((one) => one.deleted);
    for (const { id } of live) this.live.add(id);
    for (const { id } of dead) this.dead.add(id);
    await to.upsert(
      taskType,
      await this.entries(live.map((task) => ({ task, list: list.id }))),
    );
    if (dead.length > 0)
      await to.archive(
        taskType,
        dead.map((one) => one.id),
      );
  }

  private async entries(
    read: readonly { task: Task; list: string }[],
  ): Promise<Entry[]> {
    const { context, session } = this;
    const { returning, times } = session.seen;
    const found = read.filter(({ task }) => !returning.has(task.id));
    if (found.length === 0) return [];
    const ids = new Set(
      found.flatMap(({ task }) => [
        task.id,
        ...(task.parent === undefined ? [] : [task.parent]),
      ]),
    );
    const { items } = await context.inspect(taskType, {
      links: [...ids],
    });
    const rows = new Map<string | undefined, Item>(
      items.map((row) => [textOf(row, "task_id"), row]),
    );
    return found.map(({ task, list }) => {
      const row = rows.get(task.id);
      const entry = taskEntry(
        session.account,
        task,
        list,
        row === undefined
          ? undefined
          : times.state(task.id, task.due, row.properties),
      );
      const { parent } = task;
      const above = parent === undefined ? undefined : rows.get(parent);
      // A done task outlives the deleted one it was under, and still names it.
      const placed =
        parent !== undefined &&
        !this.dead.has(parent) &&
        (this.live.has(parent) ||
          (above !== undefined && above.state !== "archived"));
      return {
        ...entry,
        connections: connectionsOf(list, placed ? parent : undefined),
        // Google doesn't say when a task was made, so its last change stands in
        // where Marfa meets it.
        ...(row === undefined && { occurred_at: task.updated }),
      };
    });
  }

  // Archives the rows no list held. `false` where a list changed while it was
  // read, so a task on its way between two lists is not taken for gone.
  private async archiveUnseen(
    vanished: ReadonlySet<string>,
    deleted: Readonly<Record<string, unknown>>,
  ): Promise<boolean> {
    const { context, live, session } = this;
    const gone: string[] = [];
    const confirmed: string[] = [];
    for (const row of await context.held(taskType)) {
      const id = textOf(row, "task_id");
      if (id === undefined || live.has(id)) continue;
      const list = textOf(row, "list_id");
      if (list !== undefined && vanished.has(list)) {
        (list in deleted ? confirmed : gone).push(id);
        continue;
      }
      const asked =
        list === undefined ? undefined : await session.api.task(list, id);
      if (asked === undefined || asked.deleted) gone.push(id);
    }
    if (
      gone.length + confirmed.length + vanished.size > 0 &&
      !sameUpdates(updatesOf(await session.api.lists()), this.listed)
    )
      return false;
    if (confirmed.length > 0)
      await context.archive(taskType, confirmed, { confirmed: true });
    if (gone.length > 0) await context.archive(taskType, gone);
    return true;
  }

  // A run for named rows reads those alone and keeps no progress.
  async named(hints: NonNullable<Context["hints"]>): Promise<void> {
    const { context, lists, session } = this;
    const wanted = [...(hints.get(listType) ?? [])].flatMap(
      (id) => lists.get(id) ?? [],
    );
    const defaultList = await session.defaultList();
    await context.upsert(
      listType,
      wanted.map((one) => listEntry(session.account, one, defaultList)),
    );
    const links = [...(hints.get(taskType) ?? [])];
    if (links.length === 0) return;
    const { items } = await context.inspect(taskType, { links });
    const found: { task: Task; list: string }[] = [];
    const dead: string[] = [];
    for (const id of links) {
      const row = items.find((one) => textOf(one, "task_id") === id);
      const held = await session.find(id, textOf(row, "list_id"));
      if (held?.task.deleted === true) dead.push(id);
      else if (held !== undefined) found.push(held);
    }
    await context.upsert(taskType, await this.entries(found));
    if (dead.length > 0) await context.archive(taskType, dead);
  }
}
