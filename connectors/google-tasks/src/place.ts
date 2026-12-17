import type { Change, Entry, Item } from "@withmarfa/connector";
import { GoogleError } from "@withmarfa/google";
import { childOf, inCollection } from "./config.js";
import {
  named,
  textOf,
  type Held,
  type Session,
  type WriteContext,
} from "./session.js";
import { isGone } from "./api.js";
import { connectionsOf } from "./tasks.js";

function links(items: readonly Item[] | undefined, key: string): string[] {
  return (items ?? []).flatMap((one) => textOf(one, key) ?? []);
}

/** The lists a change puts the task in, the list it is in left out. */
export function listsAdded(change: Change, current?: string): string[] {
  const added = links(change.connections?.[inCollection]?.added, "list_id");
  return [...new Set(added)].filter((one) => one !== current);
}

export function parentAfter(
  change: Change,
  current: string | undefined,
): string | undefined {
  const moves = change.connections?.[childOf];
  const [added] = links(moves?.added, "task_id");
  if (added !== undefined) return added;
  return current !== undefined &&
    links(moves?.removed, "task_id").includes(current)
    ? undefined
    : current;
}

/** Whether Google said no to what was asked, and would again. */
export function isRefusal(error: unknown): error is GoogleError {
  return (
    error instanceof GoogleError &&
    error.kind === "refused" &&
    (error.status === 400 || error.status === 403)
  );
}

export function oneList(
  item: Item,
  lists: readonly string[],
  context: WriteContext,
): void {
  if (lists.length > 1)
    context.log.condition(
      `google-tasks-one-list:${item.id}`,
      `A task is in one list in Google Tasks, so ${named(item)} stays in one of its lists and leaves the others`,
    );
}

/**
 * Moves the task where the change puts it and answers where it then is. What
 * Google won't take raises a condition and leaves the task where it can be, so
 * the rest of the change still lands and the kit puts the connection back.
 */
export async function place(
  change: Change,
  from: Held,
  context: WriteContext,
  session: Session,
): Promise<Held> {
  const { item } = change;
  const { task, list } = from;
  const added = listsAdded(change, list);
  oneList(item, added, context);
  const cannot = (why: string): void => {
    stays(item, why, context);
  };

  let into = added[0];
  if (into !== undefined && !(await session.lists()).has(into)) {
    cannot("Google Tasks no longer has the list it was moved to.");
    into = undefined;
  }
  let parent = parentAfter(change, task.parent);
  const nesting = parent !== undefined && parent !== task.parent;
  if (parent !== undefined && (nesting || into !== undefined)) {
    const above = await session.find(parent, list);
    if (nesting && (above === undefined || above.task.deleted)) {
      cannot("Google Tasks no longer has the task it was put under.");
      parent = into === undefined ? task.parent : undefined;
    } else if (nesting) {
      into = above?.list;
    } else if (above?.list !== into && into !== undefined) {
      // Google keeps a task under a parent in its own list only. The parent may
      // be moved there later in the run, and then takes this one again.
      session.seen.left.set(task.id, { parent, list: into, item });
      parent = undefined;
    }
  }
  if ((into ?? list) === list && parent === task.parent) return from;

  const move = async (to: {
    parent?: string | undefined;
    list: string;
  }): Promise<Held> => {
    const moved = await session.api.moveTask(list, task, to);
    session.moveUnder(task.id, to.list);
    return session.took(moved, to.list);
  };
  let held: Held;
  try {
    held = await move({ parent, list: into ?? list });
  } catch (error) {
    if (parent === undefined) throw error;
    const why = await whyNotUnder(error, from, parent, into ?? list, session);
    if (why === undefined) throw error;
    cannot(why);
    const alone = added[0];
    if (alone === undefined || !(await session.lists()).has(alone)) return from;
    held = await move({ list: alone });
  }
  await takeBack(held, context, session);
  return held;
}

export function stays(item: Item, why: string, context: WriteContext): void {
  context.log.condition(
    `google-tasks-place:${item.id}`,
    `${named(item)} stays where it is in Google Tasks: ${why}`,
  );
}

/**
 * Why Google doesn't put the task under that parent, or `undefined` where that
 * is not what went wrong. A parent it hides is answered as one it doesn't have.
 */
export async function whyNotUnder(
  error: unknown,
  { task, list }: Held,
  parent: string,
  into: string,
  { api }: Session,
): Promise<string | undefined> {
  if (isRefusal(error))
    return `Google doesn't put it under that task, as with a task that repeats, was assigned to you or was completed in Google's app (${error.message}).`;
  if (!isGone(error)) return undefined;
  const now = await api.task(list, task.id);
  if (now === undefined || now.deleted) return undefined;
  const above = await api.task(into, parent);
  return above === undefined || above.deleted
    ? "Google Tasks no longer has the task it was put under."
    : "Google takes nothing under a task completed in its own app.";
}

// Puts under a task that moved the ones that went to the same list before it.
async function takeBack(
  moved: Held,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { left } = session.seen;
  for (const [id, one] of left) {
    if (one.parent !== moved.task.id || one.list !== moved.list) continue;
    left.delete(id);
    const held = await session.find(id, one.list);
    if (held?.list !== moved.list || held.task.deleted) continue;
    await nest(one.item, held, moved.task.id, context, session);
  }
}

/** Puts a task under one in its own list, or says why Google doesn't. */
export async function nest(
  item: Item,
  held: Held,
  parent: string,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { task, list } = held;
  try {
    session.took(await session.api.moveTask(list, task, { parent }), list);
  } catch (error) {
    const why = await whyNotUnder(error, held, parent, list, session);
    if (why === undefined) throw error;
    stays(item, why, context);
  }
}

/** Where the task is, for an answer to a change that moved it. */
export function placeOf(
  { task, list }: Held,
  session: Session,
): NonNullable<Entry["connections"]> {
  const { [childOf]: parents = [], ...rest } = connectionsOf(list, task.parent);
  // Its parent may follow it, so nothing is said of it until the next read.
  return session.seen.left.has(task.id)
    ? rest
    : { ...rest, [childOf]: parents };
}
