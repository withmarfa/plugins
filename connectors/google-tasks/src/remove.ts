import {
  Declined,
  overHold,
  Unreachable,
  type Change,
  type ConfirmedDelete,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import type { Task } from "./api.js";
import { listType, taskType, type Settings } from "./config.js";
import { named, textOf, type Session, type WriteContext } from "./session.js";
import { untitledList } from "./tasks.js";

const live = (tasks: readonly Task[]): Task[] =>
  tasks.filter((one) => !one.deleted);

const assignedInList =
  "a task in it was assigned to you, and deleting that would delete it where it came from, in Google Docs or Google Chat. Delete the list in Google Tasks if you no longer want it.";
const defaultStays = "Google doesn't delete the default list.";

function declined(item: Item, why: string): Declined {
  return new Declined(
    `Marfa doesn't delete ${named(item)} in Google Tasks: ${why}`,
  );
}

export async function deleteTask(
  item: Item,
  link: string,
  session: Session,
): Promise<undefined> {
  const { api, seen } = session;
  const found = await session.find(link, textOf(item, "list_id"));
  if (found === undefined || found.task.deleted) return undefined;
  if (found.task.assigned !== undefined)
    throw declined(
      item,
      "it was assigned to you, and deleting it would delete it where it came from, in Google Docs or Google Chat.",
    );
  await session.inList(found.list);
  // Google deletes the visible tasks under this one with it, so one that is not
  // going too is first taken out from under it.
  const going = [link];
  for (const id of going)
    for (const below of session.under(id)) {
      if (seen.deleting.has(below.task.id)) going.push(below.task.id);
      else
        session.took(
          await api.moveTask(below.list, below.task, {}),
          below.list,
        );
    }
  await api.deleteTask(found.list, found.task);
  for (const id of going) {
    const gone = seen.tasks.get(id);
    if (gone !== undefined)
      session.took({ ...gone.task, deleted: true }, gone.list);
  }
  return undefined;
}

export async function deleteList(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item } = change;
  const { api, seen } = session;
  if ((await api.list(link)) === undefined) return undefined;
  if (change.kind === "purged")
    throw declined(item, "it is still there, with what it holds.");
  if (link === (await session.defaultList()))
    throw declined(item, defaultStays);
  // Read again, since a delete takes every task the list holds by then.
  const tasks = live((await session.read(link, "all")) ?? []);
  if (tasks.some((one) => one.assigned !== undefined))
    throw declined(item, assignedInList);
  const asked = seen.asked.get(link);
  if (asked === undefined || tasks.some((one) => !asked.has(one.id)))
    throw new Unreachable(
      `The list ${named(item)} holds tasks that weren't in it when its delete was confirmed, so the next run asks again`,
    );
  // Kept before it is sent, so a lost answer still tells this delete from one
  // made in Google. A list that is still there at the next read drops it.
  const deleted = context.state.get("deleted");
  context.state.setFromRead("deleted", {
    ...(typeof deleted === "object" ? deleted : {}),
    [link]: true,
  });
  await api.deleteList(link);
  (await session.lists()).delete(link);
  context.log.info(`deleted the list ${named(item)} in Google Tasks`);
  return undefined;
}

interface Deleting {
  readonly id: string;
  readonly trashed: boolean;
}

export async function holdDeletes(
  changes: readonly Change[],
  context: PreflightContext<Settings>,
  session: Session,
): Promise<void> {
  if (changes.length === 0) return;
  const { seen } = session;
  await session.everything();
  const lists = await session.lists();
  const listed = (id: string): string => {
    const title = lists.get(id)?.title ?? "";
    return `the list "${title === "" ? untitledList : title}"`;
  };
  const asking: ConfirmedDelete[] = [];
  const byList = new Map<string, Deleting[]>();
  for (const { item, kind } of changes) {
    if (context.outbound.get(item.id) !== undefined) continue;
    if (item.type === listType) {
      const link = textOf(item, "list_id");
      if (
        kind !== "trashed" ||
        link === undefined ||
        !lists.has(link) ||
        link === (await session.defaultList())
      )
        continue;
      const tasks = live(await session.inList(link));
      if (tasks.some((one) => one.assigned !== undefined)) continue;
      const takes = tasks.map((one) => one.id);
      seen.asked.set(link, new Set(takes));
      asking.push({
        item: item.id,
        id: link,
        type: taskType,
        takes,
        what:
          takes.length === 0
            ? `${listed(link)}, which is empty,`
            : `${listed(link)} and its ${takes.length === 1 ? "task" : `${String(takes.length)} tasks`}`,
      });
      continue;
    }
    const link = textOf(item, "task_id");
    if (link === undefined || seen.deleting.has(link)) continue;
    seen.deleting.add(link);
    const held = seen.tasks.get(link);
    if (
      held === undefined ||
      held.task.deleted ||
      held.task.assigned !== undefined
    )
      continue;
    const inList = byList.get(held.list) ?? [];
    inList.push({ id: link, trashed: kind === "trashed" });
    byList.set(held.list, inList);
  }
  if (asking.length > 0)
    context.confirmDeletes({ vendor: "Google Tasks", deletes: asking });
  if (byList.size === 0) return;
  const deletes = [...byList.values()].flat();
  const size = live([...seen.tasks.values()].map((one) => one.task)).length;
  context.holdDeletes({
    vendor: "Google Tasks",
    things: "tasks",
    from: overHold(deletes.length, size)
      ? [{ where: "in Google Tasks", size, deletes }]
      : await Promise.all(
          [...byList].map(async ([list, inList]) => ({
            where: `in ${listed(list)}`,
            size: live(await session.inList(list)).length,
            deletes: inList,
          })),
        ),
  });
}
