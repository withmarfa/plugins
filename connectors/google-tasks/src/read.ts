import { createHash } from "node:crypto";
import type { Entry, Item, RunContext } from "@withmarfa/connector";
import type { Task, TaskList } from "./api.js";
import { listType, taskType, type Settings } from "./config.js";
import { pagesOf, progressOf, since, type Progress } from "./memory.js";
import { named, record, textOf, type Session } from "./session.js";
import { connectionsOf, finerFields, listEntry, taskEntry } from "./tasks.js";

type Context = RunContext<Settings>;

const dayMs = 86_400_000;
// Google's clock and the order it takes changes in are not exact to the second.
const overlapMs = 300_000;
// Raised where the same task maps to other fields than before, so every list is read again.
const mapping = "1";
// Each save sends how far every list was read, so many lists share one.
const mostSaves = 40;

interface ListRead {
  readonly list: TaskList;
  readonly tasks: readonly Task[];
  readonly pages: number;
  readonly before: Progress | undefined;
}

// The lists as they were listed, to tell whether one changed since.
function updatesOf(lists: Iterable<TaskList>): string {
  return JSON.stringify(
    [...lists].map((one) => [one.id, one.updated] as const).sort(),
  );
}

// A list still there is one whose delete did not land, so its mark goes before
// a later delete in Google could pass for the one the owner confirmed.
function dropMarks(
  context: Context,
  lists: ReadonlyMap<string, unknown>,
): void {
  const marks = Object.entries(record(context.state.get("deleted")));
  const gone = marks.filter(([id]) => !lists.has(id));
  if (gone.length < marks.length)
    context.state.setFromRead("deleted", Object.fromEntries(gone));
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
      ? `Google never said whether it made ${title}, so only what you change in Marfa is read from Google Tasks while that can't be settled. If ${title} is in the bin, restore it or delete it for good.`
      : `Google never said whether it made ${title}, so only what you change in Marfa is read from Google Tasks until the next run finds out.`,
  );
  return true;
}

export async function readTasks(
  context: Context,
  session: Session,
  now: () => number,
): Promise<void> {
  const lists = await session.relist();
  dropMarks(context, lists);
  const reader = new Reader(context, session, lists, now);
  if (unanswered(context)) {
    for (const type of [listType, taskType]) context.unread(type);
    await reader.named(await context.waiting());
  } else if (context.hints !== undefined) {
    await reader.named(context.hints);
  } else {
    session.memory.read(await reader.everyList(), now());
  }
  session.saveTimes();
}

class Reader {
  private readonly live = new Set<string>();
  private readonly dead = new Set<string>();
  private readonly listed: string;
  private readonly shape: string;

  constructor(
    private readonly context: Context,
    private readonly session: Session,
    private readonly lists: Map<string, TaskList>,
    private readonly now: () => number,
  ) {
    this.listed = updatesOf(lists.values());
    this.shape = createHash("sha256")
      .update(
        [
          mapping,
          ...context.written(listType),
          ...context.written(taskType),
        ].join(" "),
      )
      .digest("hex")
      .slice(0, 16);
  }

  /** Reads what changed in every list, and answers how far it read each. */
  async everyList(): Promise<ReadonlyMap<string, Progress>> {
    const { context, lists, session, shape } = this;
    const { state } = context;
    const { kept } = session.seen;
    const deleted = record(state.get("deleted"));
    const reached = new Map(
      [...lists.values()].map((one) => [one.id, progressOf(one)]),
    );
    const vanished = await this.vanished([
      ...kept.read.keys(),
      ...Object.keys(deleted),
    ]);
    if (kept.shape !== shape)
      for (const id of kept.read.keys())
        kept.read.set(id, { updated: 0, cursor: 0, pages: 1 });
    const checked = state.get("checked");
    // With no check kept, a first sync that stopped goes on before all are read again.
    const due =
      typeof checked === "string"
        ? this.now() - Date.parse(checked) >= dayMs
        : [...lists.keys()].every((id) => this.before(id) !== undefined);
    const everything = due || vanished.size > 0;

    let whole = 0;
    const all = [...lists.values()];
    const step = Math.ceil(all.length / mostSaves);
    for (let at = 0; at < all.length; at += step)
      for (const { list, tasks, pages, before } of await this.step(
        all.slice(at, at + step),
        everything,
      )) {
        if (before === undefined) whole += 1;
        reached.set(list.id, this.reach(list, tasks, pages));
      }
    // Only where this run read every list whole is a task in none of them gone.
    if (whole < lists.size) return reached;
    if (!(await this.archiveUnseen(vanished, deleted))) return reached;
    if (vanished.size > 0) {
      await context.archive(listType, [...vanished]);
      const left = [...kept.read].filter(([id]) => !vanished.has(id));
      await this.save(context.forScope("lists"), new Map(left));
    }
    state.setFromRead("deleted", {});
    state.setFromRead("checked", new Date(this.now()).toISOString());
    return reached;
  }

  // How far the last run that read the list as these fields got.
  private before(id: string): Progress | undefined {
    const before = this.session.seen.kept.read.get(id);
    return before?.cursor === 0 ? undefined : before;
  }

  private reach(
    list: TaskList,
    tasks: readonly Task[],
    pages: number,
  ): Progress {
    return progressOf(list, tasks, this.before(list.id)?.cursor, pages);
  }

  private async save(
    scope: ReturnType<Context["forScope"]>,
    read: ReadonlyMap<string, Progress>,
  ): Promise<void> {
    const { kept } = this.session.seen;
    const saved = await scope.state.checkpoint("lists", {
      shape: this.shape,
      read: Object.fromEntries(
        [...read].map(([id, one]) => [
          id,
          [one.updated, one.cursor, one.pages],
        ]),
      ),
    });
    if (!saved.committed) return;
    kept.read.clear();
    for (const [id, one] of read) kept.read.set(id, one);
  }

  // Reads a few lists and keeps how far it got, where Google stops partway too.
  private async step(
    lists: readonly TaskList[],
    everything: boolean,
  ): Promise<ListRead[]> {
    const { context, session } = this;
    const { kept, returning } = session.seen;
    const read: ListRead[] = [];
    let stopped: { error: unknown } | undefined;
    for (const list of lists) {
      const before = everything ? undefined : this.before(list.id);
      try {
        const found = await this.tasksOf(list, before);
        // Deleted since it was listed: the next run misses it and looks for its tasks.
        if (found !== undefined) read.push({ list, before, ...found });
      } catch (error) {
        stopped = { error };
        break;
      }
    }
    const [first] = lists;
    if (read.length > 0 && first !== undefined) {
      const scope = context.forScope(`list:${first.id}`);
      await this.hand(scope, read);
      const next = new Map(kept.read);
      let further = false;
      for (const { list, tasks, pages } of read) {
        if (tasks.some((one) => returning.has(one.id))) continue;
        const reach = this.reach(list, tasks, pages);
        const held = next.get(list.id);
        further ||=
          held?.updated !== reach.updated ||
          held.cursor !== reach.cursor ||
          held.pages !== reach.pages;
        next.set(list.id, reach);
      }
      if (further) await this.save(scope, next);
    }
    if (stopped !== undefined) throw stopped.error;
    return read;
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

  // An edit to a task's words or dates moves the task's `updated` and not its
  // list's, and putting it under another moves the list's and not its own
  // (Tasks API, live check 2026-12-17). So each list is asked what changed, and
  // the visible ones are read whole where the list's own moved.
  private async tasksOf(
    { id, updated }: TaskList,
    before: Progress | undefined,
  ): Promise<Pick<ListRead, "tasks" | "pages"> | undefined> {
    const { session } = this;
    const moved = Date.parse(updated) !== before?.updated;
    const whole = moved
      ? await session.read(id, before === undefined ? "all" : "visible")
      : [];
    const changed =
      before === undefined
        ? []
        : await session.read(id, since(before.cursor - overlapMs));
    if (whole === undefined || changed === undefined) return undefined;
    return {
      tasks: [...whole, ...changed],
      pages: moved ? pagesOf(whole) : before.pages,
    };
  }

  private async hand(
    to: Pick<Context, "upsert" | "archive">,
    read: readonly ListRead[],
  ): Promise<void> {
    const { session } = this;
    const lists = read.filter(
      ({ list, before }) => Date.parse(list.updated) !== before?.updated,
    );
    const defaultList =
      lists.length > 0 ? await session.defaultList() : undefined;
    await to.upsert(
      listType,
      lists.map(({ list }) => listEntry(session.account, list, defaultList)),
    );
    // Read twice, a task is where its later read found it.
    const tasks = [
      ...new Map(
        read.flatMap(({ list, tasks: held }) =>
          held.map((task) => [task.id, { task, list: list.id }] as const),
        ),
      ).values(),
    ];
    const live = tasks.filter(({ task }) => !task.deleted);
    const dead = tasks.flatMap(({ task }) => (task.deleted ? [task.id] : []));
    for (const { task } of live) this.live.add(task.id);
    for (const id of dead) this.dead.add(id);
    await to.upsert(taskType, await this.entries(live));
    if (dead.length > 0) await to.archive(taskType, dead);
  }

  private async entries(
    read: readonly { task: Task; list: string }[],
  ): Promise<Entry[]> {
    const { context, session } = this;
    const { deleting, handed, returning, times } = session.seen;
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
    return found.flatMap(({ task, list }) => {
      const row = rows.get(task.id);
      // Purged in Marfa and about to go, so it is not made there again.
      if (row === undefined && deleting.has(task.id)) return [];
      const entry = taskEntry(
        session.account,
        task,
        list,
        row === undefined
          ? undefined
          : times.state(
              task.id,
              task.due,
              row.properties,
              session.isNews(task, list),
            ),
      );
      handed.set(task.id, task.updated);
      const { parent } = task;
      const above = parent === undefined ? undefined : rows.get(parent);
      // A done task outlives the deleted one it was under, and still names it.
      const placed =
        parent !== undefined &&
        !this.dead.has(parent) &&
        (this.live.has(parent) ||
          (above !== undefined && above.state !== "archived"));
      const connections = connectionsOf(list, placed ? parent : undefined);
      return {
        ...entry,
        properties: {
          ...entry.properties,
          ...(row !== undefined && finerStatus(row, entry)),
        },
        connections,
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
      updatesOf(await session.api.lists()) !== this.listed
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

// Where Google's answer to a write was lost, only the row still says whether it
// was `in_progress` or `canceled`. A row mapped to another type holds the
// owner's own word beside it, which the kit keeps as long as Google's is stated.
function finerStatus(row: Item, entry: Entry): { status?: unknown } {
  const { status, "@status": word = status } = row.properties;
  return word === status &&
    finerFields(row.properties, entry.properties).includes("status")
    ? { status }
    : {};
}
