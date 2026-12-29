import {
  Declined,
  isBackAfterTrash,
  isBackSince,
  isDeleteIntent,
  isUnansweredDelete,
  journaledDelete,
  overHold,
  sendDelete,
  settleDelete,
  trashedByMarfa,
  Unreachable,
  type Change,
  type ConfirmedDelete,
  type Deleting,
  type Entry,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import {
  afterDelete,
  didNothing,
  noteDelete,
  wasDeleted,
} from "@withmarfa/google";
import type { Task } from "./api.js";
import { listType, taskType, type Settings } from "./config.js";
import {
  changedSince,
  named,
  quoted,
  record,
  textOf,
  type Held,
  type Session,
  type WriteContext,
} from "./session.js";
import { listEntry, taskEntry, taskSourceId, untitledList } from "./tasks.js";

const versionOf = ({ etag, updated }: Task): string => etag ?? updated;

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
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const found = await session.find(link, textOf(item, "list_id"));
  if (found === undefined) return settleDelete(change, context);
  const { list, task } = found;
  const held = context.outbound.get(item.id);
  if (task.deleted && change.delivered !== true && !isUnansweredDelete(held))
    return settleDelete(change, context);
  const isBack =
    !task.deleted &&
    (isBackSince(held, versionOf(task)) ||
      isBackAfterTrash(change, task.updated));
  if (
    kind === "purged" &&
    !task.deleted &&
    (isBack || wasDeleted(item, context.state))
  )
    throw new Declined(
      `Google Tasks still holds ${named(item)}, which was deleted for good in Marfa: it was restored${isBack ? " or changed" : ""} there after Marfa deleted it${session.under(link).length > 0 ? ", and its subtasks stay with it" : ""}. Delete it in Google Tasks if you don't want it.`,
    );
  const deleted =
    task.deleted ||
    isBack ||
    (await deleteFound(change, link, found, context, session));
  if (kind === "purged" || !deleted) return settleDelete(change, context);
  noteDelete(item, context.state);
  // Only the link: a task restored as it was still has to read as changed.
  return settleDelete(change, context, {
    ...taskEntry(session.account, task, list),
    changed_at: isBack ? task.updated : afterDelete(task.updated),
    properties: { task_id: link },
  });
}

/** Whether Google took the delete. */
async function deleteFound(
  change: Change,
  link: string,
  found: Held,
  context: WriteContext,
  session: Session,
): Promise<boolean> {
  const { item } = change;
  const { api, seen } = session;
  if (found.task.assigned !== undefined)
    throw declined(
      item,
      "it was assigned to you, and deleting it would delete it where it came from, in Google Docs or Google Chat.",
    );
  // Google deletes the visible tasks under this one with it, so one that is not
  // going too is first taken out from under it. A hidden one it leaves alone.
  const going = new Set([link]);
  const apart: Held[] = [];
  // Those an earlier try deleted by themselves, by version: one at another
  // version was restored since.
  const sent = record(
    journaledDelete(context.outbound.get(item.id))?.["apart"],
  ) as Record<string, string>;
  const above = [link];
  for (const id of above) {
    const follow = going.has(id)
      ? session.follow(id).map((one) => one.task.id)
      : [];
    for (const below of session.under(id)) {
      const { task } = below;
      const follows = follow.includes(task.id);
      if (
        seen.deleting.has(task.id) &&
        task.assigned === undefined &&
        (sent[task.id] ?? versionOf(task)) === versionOf(task)
      ) {
        going.add(task.id);
        above.push(task.id);
        if (!follows) apart.push(below);
      } else {
        if (follows)
          session.took(await api.moveTask(below.list, task, {}), below.list);
        // One below it may be going all the same.
        above.push(task.id);
        const kept = seen.edited.get(task.id);
        if (kept === undefined) continue;
        context.log.condition(
          `google-tasks-kept:${task.id}`,
          `Google Tasks keeps ${quoted(kept.title)}, which was deleted for good in Marfa and edited in Google since, though ${named(item)} above it is deleted. It comes back to Marfa as a task of its own. Delete it there if you don't want it.`,
        );
      }
    }
  }
  const took = await sendDelete(
    change,
    context,
    {
      version: versionOf(found.task),
      apart: {
        ...sent,
        ...Object.fromEntries(
          apart.map(({ task }) => [task.id, versionOf(task)]),
        ),
      },
    },
    {
      send: async () => {
        for (const { list, task } of apart) await api.deleteTask(list, task);
        // Read again, since a subtask added since leaves the parent's etag as
        // it was and would be deleted with it.
        const now = (await api.tasks(found.list, "visible")) ?? [];
        if (
          now.some(
            ({ id, parent }) =>
              parent !== undefined && going.has(parent) && !going.has(id),
          )
        )
          throw changedSince(item);
        return api.deleteTask(found.list, found.task);
      },
      // `changedSince` is thrown before the delete is sent.
      isRefused: (error) => didNothing(error) || error instanceof Unreachable,
    },
  );
  for (const id of going) {
    const gone = seen.tasks.get(id);
    if (gone !== undefined)
      session.took({ ...gone.task, deleted: true }, gone.list);
  }
  return took;
}

export async function deleteList(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item } = change;
  const { api, seen } = session;
  const list = await api.list(link);
  if (list === undefined) return undefined;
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
      `The list ${named(item)} holds something its owner wasn't asked about, so the next run asks again`,
    );
  await context.keepBeforeTrash(
    item,
    undefined,
    listEntry(session.account, list, await session.defaultList()),
  );
  // Set before it is sent, so a lost answer still tells this delete from one
  // made in Google. It is kept when the run ends, so a process killed before
  // then loses it and a large archive waits for the owner.
  context.state.setFromRead("deleted", {
    ...record(context.state.get("deleted")),
    [link]: true,
  });
  await api.deleteList(link);
  (await session.lists()).delete(link);
  context.log.info(`deleted the list ${named(item)} in Google Tasks`);
  return undefined;
}

/**
 * The tasks under these, at any depth, that went to the bin with one of
 * `hosts`, by the ID of its row, or are named in `purged`.
 */
async function takenWith(
  ids: readonly string[],
  hosts: ReadonlySet<string>,
  purged: ReadonlySet<string>,
  context: PreflightContext<Settings>,
  session: Session,
): Promise<string[]> {
  const below = new Set(
    ids.flatMap((id) => session.under(id).map((one) => one.task.id)),
  );
  const { back, deleting } = session.seen;
  const links = [...below].filter((id) => !deleting.has(id) && !back.has(id));
  if (links.length === 0) return [];
  const { items } = await context.inspect(taskType, { links });
  const goes = new Map(links.map((id) => [id, purged.has(id)]));
  for (const item of items) {
    const link = textOf(item, "task_id");
    if (link !== undefined)
      goes.set(
        link,
        hosts.has(item.trashed_with ?? "") && !trashedByMarfa(item),
      );
  }
  const edited = await editedSince(
    links.filter((id) => goes.get(id) === true && purged.has(id)),
    context,
    session,
  );
  const taken = links.filter((id) => goes.get(id) === true && !edited.has(id));
  for (const id of taken) deleting.add(id);
  return [
    ...taken,
    ...(await takenWith(links, hosts, purged, context, session)),
  ];
}

/** Those of these purged tasks that were edited in Google since, which come back to Marfa. */
async function editedSince(
  ids: readonly string[],
  context: PreflightContext<Settings>,
  session: Session,
): Promise<Set<string>> {
  const { edited, tasks } = session.seen;
  const found = new Set<string>();
  if (ids.length === 0) return found;
  const purges = new Map(
    ids.map((id) => [taskSourceId(session.account, id), id]),
  );
  const { tombstones } = await context.inspect(taskType, {
    source_ids: [...purges.keys()],
  });
  for (const { key, settled_at } of tombstones) {
    const id = purges.get(key) ?? "";
    const task = tasks.get(id)?.task;
    if (task === undefined || task.deleted) continue;
    if (Date.parse(task.updated) <= Date.parse(settled_at)) continue;
    found.add(id);
    edited.set(id, task);
  }
  return found;
}

export async function holdDeletes(
  changes: readonly Change[],
  context: PreflightContext<Settings>,
  session: Session,
): Promise<void> {
  if (changes.length === 0) return;
  const { seen } = session;
  const lists = await session.lists();
  const listed = (id: string): string => {
    const title = lists.get(id)?.title ?? "";
    return `the list "${title === "" ? untitledList : title}"`;
  };
  const asking: ConfirmedDelete[] = [];
  const trashed = new Map<string, boolean>();
  const hosts = new Set<string>();
  const purged = new Set<string>();
  const binned = new Map<string, Change>();
  for (const change of changes) {
    const { item, kind, purgedWith = [] } = change;
    const held = context.outbound.get(item.id);
    if (held !== undefined && !isDeleteIntent(held)) continue;
    if (item.type === listType) {
      const link = textOf(item, "list_id");
      if (link === undefined) continue;
      // The kit sends what is not named here without a question, so only
      // Google's own answer that the list is gone leaves it out.
      const list = lists.get(link) ?? (await session.api.list(link));
      if (list === undefined || link === (await session.defaultList()))
        continue;
      lists.set(link, list);
      seen.deleting.add(link);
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
    // The purge of a row that went to the bin with another deletes nothing.
    if (link === undefined || item.trashed_by_cascade === true) continue;
    hosts.add(item.id);
    for (const one of purgedWith) purged.add(one);
    if (seen.deleting.has(link)) continue;
    seen.deleting.add(link);
    trashed.set(link, kind === "trashed");
    binned.set(link, change);
  }
  if (asking.length > 0)
    context.confirmDeletes({ vendor: "Google Tasks", deletes: asking });
  if (trashed.size === 0) return;
  await session.everything();
  for (const [link, change] of binned) {
    const { item } = change;
    const task = seen.tasks.get(link)?.task;
    if (
      task?.deleted !== false ||
      !(
        isBackSince(context.outbound.get(item.id), versionOf(task)) ||
        isBackAfterTrash(change, task.updated) ||
        (trashed.get(link) === false && wasDeleted(item, context.state))
      )
    )
      continue;
    seen.back.add(link);
    seen.deleting.delete(link);
    trashed.delete(link);
  }
  // The kit lets go of these once the read has brought them back, unless an
  // earlier run could have sent them.
  const purgedAlone = [...trashed].flatMap(([id, inBin]) =>
    inBin ? [] : [id],
  );
  for (const id of await editedSince(purgedAlone, context, session))
    seen.deleting.delete(id);
  const byList = new Map<string, Deleting[]>();
  const parents = [...trashed];
  for (const inBin of [true, false]) {
    const links = parents.flatMap(([link, one]) =>
      one === inBin ? [link] : [],
    );
    for (const id of await takenWith(links, hosts, purged, context, session))
      trashed.set(id, inBin && !purged.has(id));
  }
  for (const [id, inBin] of trashed) {
    const held = seen.tasks.get(id);
    if (
      held === undefined ||
      held.task.deleted ||
      held.task.assigned !== undefined
    )
      continue;
    const inList = byList.get(held.list) ?? [];
    inList.push({ id, trashed: inBin });
    byList.set(held.list, inList);
  }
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
