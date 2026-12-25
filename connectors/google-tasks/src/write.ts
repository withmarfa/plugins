import {
  isDeleteIntent,
  LinkTaken,
  Refused,
  type Change,
  type Entry,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import { UnsendableDate } from "@withmarfa/connector/zones";
import { GoogleError, toChangeError } from "@withmarfa/google";
import { listType, type Settings } from "./config.js";
import { create, overtaken, settle } from "./outbound.js";
import { isRefusal, nest, parentAfter, place, placeOf } from "./place.js";
import { deleteList, deleteTask, holdDeletes } from "./remove.js";
import {
  changedSince,
  named,
  noLongerHeld,
  sessionFor,
  textOf,
  type Held,
  type Session,
  type WriteContext,
  type Writing,
} from "./session.js";
import {
  bodyFor,
  connectionsOf,
  dateFields,
  listEntry,
  longestTitle,
  taskEntry,
  TooLong,
} from "./tasks.js";

function answerFor(error: unknown, item: Item): unknown {
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (error instanceof TooLong || error instanceof UnsendableDate)
    return new Refused(
      `Google Tasks can't take ${named(item)}: ${error.message}`,
    );
  // A 404 is for what another run finds gone, or finds elsewhere.
  if (
    error instanceof GoogleError &&
    (error.status === 412 || error.status === 404)
  )
    return changedSince(item);
  return toChangeError(error) ?? error;
}

async function guarded<T>(item: Item, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw answerFor(error, item);
  }
}

function linkOf(item: Item): string | undefined {
  return textOf(item, item.type === listType ? "list_id" : "task_id");
}

export function carry(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  return guarded(item, async () => {
    const session = await sessionFor(context, writing);
    const deleting = kind === "trashed" || kind === "purged";
    const held = context.outbound.get(item.id);
    if (held !== undefined && !isDeleteIntent(held)) {
      if (held.acknowledged) return undefined;
      return deleting
        ? overtaken(held, context, session)
        : (await settle(held, context, session)).entry;
    }
    const link = linkOf(item);
    if (link === undefined)
      // Every create is kept before it is sent, so nothing was made.
      return deleting
        ? undefined
        : (await create(change, context, session)).entry;
    if (item.type === listType)
      return deleting
        ? deleteList(change, link, context, session)
        : renameList(change, link, context, session);
    return deleting
      ? deleteTask(change, link, context, session)
      : changeTask(change, link, context, session);
  });
}

async function renameList(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item } = change;
  if (!change.changed.has("title")) {
    if (change.kind !== "restored") return undefined;
    const held = await session.api.list(link);
    return (
      held && listEntry(session.account, held, await session.defaultList())
    );
  }
  const title = textOf(item, "title");
  if (title === undefined)
    throw new Refused(
      "A list in Google Tasks needs a title, so it keeps the one it has there",
    );
  if (title.length > longestTitle)
    throw new TooLong(
      `its title is ${String(title.length)} characters, and Google Tasks takes ${String(longestTitle)}`,
    );
  const defaultList = await session.defaultList();
  // Google ignores `If-Match` on a list (Tasks API, live check 2026-12-17), so
  // it is read again right before.
  const now = await session.api.list(link);
  if (now === undefined) throw noLongerHeld(item);
  context.holdIfMoved(change, listEntry(session.account, now, defaultList));
  const list =
    now.title === title ? now : await session.api.renameList(link, title);
  if (list !== now) session.memory.wroteList(link, list.updated);
  session.seen.lists?.set(link, list);
  return listEntry(session.account, list, defaultList);
}

async function changeTask(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, changed } = change;
  const restored = change.kind === "restored";
  if (changed.size === 0 && change.connections === undefined && !restored)
    return undefined;
  let held = await session.toChange(item, link);
  const body = bodyFor(item.properties, changed, held.task);
  if (body["status"] === "completed") session.undecided(link, context);
  let refusal: Refused | undefined;
  const send = async (fields: ReturnType<typeof bodyFor>): Promise<void> => {
    if (Object.keys(fields).length === 0) return;
    const task = await session.api.changeTask(held.list, held.task, fields);
    held = session.took(task, held.list);
    // Google completes what is under a task with it.
    if (fields["status"] === "completed") session.moveUnder(link);
  };
  try {
    await send(body);
  } catch (error) {
    // Google takes no deadline on a task that repeats, which nothing in the API tells.
    const { deadline, ...rest } = body;
    if (!isRefusal(error) || deadline === undefined || deadline === null)
      throw error;
    refusal = new Refused(
      `Google Tasks doesn't take the deadline of ${named(item)}, as with a task that repeats: ${error.message}`,
    );
    await send(rest);
  }
  if (change.connections !== undefined)
    held = await place(change, held, context, session);
  const { task, list } = held;
  const { times } = session.seen;
  const dated = dateFields.some((field) => changed.has(field));
  if (dated) {
    times.agreed(link, task.due, item.properties);
    session.saveTimes();
  }
  if (refusal !== undefined) throw refusal;
  if (!restored)
    return {
      ...taskEntry(session.account, task, list),
      ...(change.connections !== undefined && {
        connections: placeOf(held, session),
      }),
    };
  // A done task outlives the deleted one it was under, and still names it.
  const above =
    task.parent === undefined
      ? undefined
      : await session.find(task.parent, list);
  return {
    ...taskEntry(
      session.account,
      task,
      list,
      dated ? undefined : times.state(link, task.due, item.properties, false),
    ),
    connections:
      above?.task.deleted === false
        ? placeOf(held, session)
        : connectionsOf(list, undefined),
  };
}

/**
 * Brings back the same task, or makes another where Google has none. `true`
 * only where it was made again.
 */
export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  const { item } = change;
  return guarded(item, async () => {
    const session = await sessionFor(context, writing);
    const held = context.outbound.get(item.id);
    if (held !== undefined)
      return held.acknowledged || (await settle(held, context, session)).live;
    const link = linkOf(item);
    if (link === undefined) return false;
    if (item.type === listType) {
      if ((await session.api.list(link)) !== undefined) return false;
      const { live } = await create(change, context, session);
      context.log.condition(
        `google-tasks-remade:${item.id}`,
        `Google had deleted the list ${named(item)} for good, so it was made again, empty. The tasks it held are archived in Marfa: restore the ones you want back.`,
      );
      return live;
    }
    const found = await session.find(link, textOf(item, "list_id"));
    if (found === undefined)
      return (await create(change, context, session)).live;
    await bringBack(change, found, context, session);
    return false;
  });
}

async function bringBack(
  change: Change,
  { task, list }: Held,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { api, seen } = session;
  // Google brings a task back without its place under another, and a read in
  // between would take that place from the row.
  seen.returning.add(task.id);
  let held = task;
  try {
    if (held.deleted) {
      held = await api.changeTask(list, held, { deleted: false });
      session.took(held, list);
    }
    const parent = parentAfter(change, undefined);
    if (parent !== undefined && held.parent === undefined) {
      const above = await session.find(parent, list);
      if (above?.task.deleted === false && above.list === list)
        await nest(change.item, { task: held, list }, parent, context, session);
    }
  } catch (error) {
    if (isRefusal(error)) seen.returning.delete(task.id);
    throw error;
  }
  seen.returning.delete(task.id);
}

export async function preflight(
  changes: readonly Change[],
  context: PreflightContext<Settings>,
  writing: Writing,
): Promise<void> {
  if (changes.length === 0) return;
  try {
    await holdDeletes(changes, context, await sessionFor(context, writing));
  } catch (error) {
    throw toChangeError(error) ?? error;
  }
}
