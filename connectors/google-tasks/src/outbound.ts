import {
  LinkTaken,
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
} from "@withmarfa/connector";
import { journaled } from "@withmarfa/google";
import { isGone, type Task } from "./api.js";
import { taskFields, listType } from "./config.js";
import {
  isRefusal,
  listsAdded,
  oneList,
  parentAfter,
  placeOf,
} from "./place.js";
import { named, textOf, type Session, type WriteContext } from "./session.js";
import { bodyFor, listEntry, taskEntry, untitledList } from "./tasks.js";

type Body = Readonly<Record<string, JsonValue>>;

interface Making {
  readonly op: "create";
  readonly kind: "task" | "list";
  readonly list?: string;
  readonly parent?: string;
  readonly body: Body;
  /** What Google already held by this title, which the create did not make. */
  readonly before: readonly string[];
}

function makingOf(held: OutboundIntent): Making {
  const request = held.request as Partial<Making> | null;
  if (request?.op !== "create")
    throw new Refused(
      `The write kept for ${named(held.change.item)} is not one this connector makes`,
    );
  return request as Making;
}

function titleOf(body: Body): string {
  return typeof body["title"] === "string" ? body["title"] : "";
}

async function makeTask(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Making> {
  const { item } = change;
  const body = bodyFor(item.properties, new Set(taskFields), undefined) as Body;
  const added = listsAdded(change);
  oneList(item, added, context);
  const wanted = parentAfter(change, undefined);
  const above =
    wanted === undefined ? undefined : await session.find(wanted, added[0]);
  const parent = above?.task.deleted === false ? above : undefined;
  const lists = await session.lists();
  const list =
    parent?.list ??
    added.find((one) => lists.has(one)) ??
    (await session.defaultList());
  if (list === undefined)
    throw new Unreachable(
      `Google names no default list, so ${named(item)} waits`,
    );
  const title = titleOf(body);
  return {
    op: "create",
    kind: "task",
    list,
    ...(parent !== undefined && { parent: parent.task.id }),
    body,
    before: (await session.inList(list)).flatMap((one) =>
      one.title === title ? [one.id] : [],
    ),
  };
}

async function makeList(item: Item, session: Session): Promise<Making> {
  const title = textOf(item, "title") ?? untitledList;
  return {
    op: "create",
    kind: "list",
    body: { title },
    before: [...(await session.lists()).values()].flatMap((one) =>
      one.title === title ? [one.id] : [],
    ),
  };
}

function request(making: Making): { request: JsonValue; baseline: JsonValue } {
  return { request: making as unknown as JsonValue, baseline: null };
}

/** Whether Google holds what was made, so `false` where it was deleted since. */
export interface Settled {
  readonly entry: Entry | undefined;
  readonly live: boolean;
}

export async function create(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Settled> {
  const { item } = change;
  const making =
    item.type === listType
      ? await makeList(item, session)
      : await makeTask(change, context, session);
  const held = await context.outbound.save(change, request(making));
  return send(held, making, context, session);
}

/** Goes on with a create an earlier try sent, or may have. */
export async function settle(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<Settled> {
  const { item } = held.change;
  const making = makingOf(held);
  if (held.requestNotApplied !== true) {
    const found = await madeBy(making, session);
    for (const one of found) {
      try {
        await context.setLink(item, one.id, "likeness");
      } catch (error) {
        if (error instanceof LinkTaken) continue;
        throw error;
      }
      const { exact, live } = one;
      if (live && held.change.kind === "created")
        context.settleFound(held.change, one.entry(item));
      const entry = exact && live ? one.entry(item) : undefined;
      // Without an answer Marfa's values are agreed as sent, so what Google
      // holds otherwise of a task made again reads in as a change of Google's.
      await context.outbound.acknowledge(item.id, held.token, entry);
      return { entry, live };
    }
  }
  // The list may be gone, or what was held by this title another by now.
  const again =
    making.kind === "list"
      ? await makeList(item, session)
      : await makeTask(held.change, context, session);
  if (held.requestNotApplied === true)
    await context.outbound.prepareRetry(item.id, held.token);
  const next = await context.outbound.advance(
    item.id,
    held.token,
    request(again),
  );
  return send(next, again, context, session);
}

interface Made {
  readonly id: string;
  readonly exact: boolean;
  readonly live: boolean;
  entry(item: Item): Entry;
}

function holdsAs(task: Task, body: Body): boolean {
  const due = body["due"];
  return (
    task.title === titleOf(body) &&
    task.notes === (body["notes"] ?? "") &&
    (task.due ?? "") === (typeof due === "string" ? due.slice(0, 10) : "") &&
    (task.deadline === undefined) === (body["deadline"] === undefined)
  );
}

// What Google holds that this create may have made: what is the same as sent
// first, else one new task by the same title, which was edited since.
async function madeBy(making: Making, session: Session): Promise<Made[]> {
  const before = new Set(making.before);
  const title = titleOf(making.body);
  if (making.kind === "list") {
    const defaultList = await session.defaultList();
    return [...(await session.lists()).values()]
      .filter((one) => one.title === title && !before.has(one.id))
      .map((one) => ({
        id: one.id,
        exact: true,
        live: true,
        entry: () => listEntry(session.account, one, defaultList),
      }));
  }
  const list = making.list ?? "";
  const found = (await session.inList(list)).filter(
    (one) => one.title === title && !before.has(one.id),
  );
  const exact = found.filter((one) => holdsAs(one, making.body));
  const taken = exact.length > 0 ? exact : found.length === 1 ? found : [];
  const wasDone = making.body["status"] === "completed";
  return taken.map((task) => ({
    id: task.id,
    exact: exact.length > 0 && task.done === wasDone,
    live: !task.deleted,
    entry: (item) => createdEntry(item, task, list, session),
  }));
}

function createdEntry(
  item: Item,
  task: Task,
  list: string,
  session: Session,
): Entry {
  const dated = session.seen.times.agreed(task.id, task.due, item.properties);
  session.saveTimes();
  return {
    ...taskEntry(session.account, task, list, dated),
    connections: placeOf({ task, list }, session),
  };
}

async function send(
  held: OutboundIntent,
  making: Making,
  context: WriteContext,
  session: Session,
): Promise<Settled> {
  const { item } = held.change;
  let entry: Entry;
  if (making.kind === "list") {
    const list = await journaled(
      session.api.createList(titleOf(making.body)),
      session.now,
    );
    (await session.lists()).set(list.id, list);
    await context.setLink(item, list.id, "id");
    entry = listEntry(session.account, list, await session.defaultList());
  } else {
    const list = making.list ?? "";
    let task: Task;
    try {
      task = await journaled(
        session.api.createTask(list, making.body, making.parent),
        session.now,
      );
    } catch (error) {
      if (making.parent === undefined || !(isRefusal(error) || isGone(error)))
        throw error;
      const alone = { ...making };
      Reflect.deleteProperty(alone, "parent");
      context.log.condition(
        `google-tasks-place:${item.id}`,
        `Google doesn't put ${named(item)} under the task it is under in Marfa, so it is made by itself in the same list`,
      );
      const next = await context.outbound.advance(
        item.id,
        held.token,
        request(alone),
      );
      return send(next, alone, context, session);
    }
    session.took(task, list);
    await context.setLink(item, task.id, "id");
    entry = createdEntry(item, task, list, session);
  }
  await context.outbound.acknowledge(item.id, held.token, entry);
  return { entry, live: true };
}

/**
 * A row binned before Google said whether it made its task. One the create may
 * have made is never deleted, since it can also be one a person typed.
 */
export async function overtaken(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item } = held.change;
  if (held.requestNotApplied !== true) {
    const links = (await madeBy(makingOf(held), session)).flatMap((one) =>
      one.live ? [one.id] : [],
    );
    const isList = item.type === listType;
    const { items } = await context.inspect(item.type, { links });
    const known = items.map((one) =>
      textOf(one, isList ? "list_id" : "task_id"),
    );
    if (links.some((id) => !known.includes(id)))
      context.log.condition(
        `google-tasks-left:${item.id}`,
        `${named(item)} went to the bin before Google said whether it was made. Google Tasks has a ${isList ? "list" : "task"} of its title that may be it or may be yours, so nothing is deleted there. If it comes into Marfa as an item you don't want, put that in the bin to delete it in Google Tasks`,
      );
  }
  await context.outbound.acknowledge(item.id, held.token);
  return undefined;
}
