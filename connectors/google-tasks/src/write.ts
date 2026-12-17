import {
  LinkTaken,
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import { GoogleError, toChangeError } from "@withmarfa/google";
import { listType, type Settings } from "./config.js";
import { UnsendableDate } from "./dates.js";
import { create, overtaken, settle } from "./outbound.js";
import { isRefusal, parentAfter, place, placeOf } from "./place.js";
import { deleteList, deleteTask, holdDeletes } from "./remove.js";
import {
  changedSince,
  named,
  sessionFor,
  textOf,
  type Held,
  type Session,
  type WriteContext,
  type Writing,
} from "./session.js";
import {
  bodyFor,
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
  if (error instanceof GoogleError && error.status === 412)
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
    if (held !== undefined) {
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
        : renameList(change, link, session);
    return deleting
      ? deleteTask(item, link, session)
      : changeTask(change, link, context, session);
  });
}

async function renameList(
  change: Change,
  link: string,
  session: Session,
): Promise<Entry | undefined> {
  const { item } = change;
  if (!change.changed.has("title")) return undefined;
  const title = textOf(item, "title");
  if (title === undefined)
    throw new Refused(
      "A list in Google Tasks needs a title, so it keeps the one it has there",
    );
  if (title.length > longestTitle)
    throw new TooLong(
      `its title is ${String(title.length)} characters, and Google Tasks takes ${String(longestTitle)}`,
    );
  const lists = await session.lists();
  const listed = lists.get(link);
  // Google ignores `If-Match` on a list (Tasks API, live check 2026-12-17), so
  // it is read again right before.
  const now = await session.api.list(link);
  if (now === undefined)
    throw new Unreachable(
      `Google Tasks no longer holds the list ${named(item)}, so the next read archives it`,
    );
  if (listed !== undefined && listed.title !== now.title)
    throw changedSince(item);
  const list =
    now.title === title ? now : await session.api.renameList(link, title);
  lists.set(link, list);
  return listEntry(session.account, list, await session.defaultList());
}

const dateFields = ["due_at", "precision", "timezone"] as const;

async function changeTask(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, changed } = change;
  if (changed.size === 0 && change.connections === undefined) return undefined;
  let held = await session.toChange(item, link);
  const body = bodyFor(item.properties, changed, held.task);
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
  const dated = dateFields.some((field) => changed.has(field));
  if (dated) {
    session.seen.times.agreed(link, held.task.due, item.properties);
    session.saveTimes();
  }
  if (refusal !== undefined) throw refusal;
  const { properties, ...entry } = taskEntry(
    session.account,
    held.task,
    held.list,
  );
  return {
    ...entry,
    properties: dated
      ? properties
      : Object.fromEntries(
          Object.entries(properties).filter(
            ([field]) => !dateFields.some((one) => one === field),
          ),
        ),
    ...(change.connections !== undefined && {
      connections: placeOf(held, session),
    }),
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
      if ((await session.lists()).has(link)) return false;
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
    await bringBack(change, found, session);
    return false;
  });
}

async function bringBack(
  change: Change,
  { task, list }: Held,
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
        session.took(await api.moveTask(list, held, { parent }), list);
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
