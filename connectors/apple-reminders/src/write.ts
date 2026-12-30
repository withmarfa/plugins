import {
  AccountsChanged,
  BridgeConflict,
  BridgeNotFound,
  BridgeOutcomeUnknown,
  BridgeRefused,
  BridgeRejected,
  BridgeUnavailable,
  BridgeUnreachable,
  NotTheBridge,
  wroteNothing,
} from "@withmarfa/apple-bridge";
import {
  Declined,
  isBackAfterTrash,
  isBackSince,
  isDeleteIntent,
  isUnansweredDelete,
  LinkTaken,
  overHold,
  Refused,
  sendDelete,
  settleDelete,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type RunContext,
  type WatchContext,
} from "@withmarfa/connector";
import { UnsendableDate } from "@withmarfa/connector/zones";
import { answerOf, uuidFor, type Answer, type NotApplied } from "./answers.js";
import { dueOfFields, sameDue } from "./dates.js";
import type { Due, Library, List, Reminder } from "./library.js";
import {
  childOf,
  inCollection,
  listEntry,
  listType,
  occurrences,
  priorityNumber,
  priorityOf,
  readLists,
  readOnlyReasonOf,
  reminderEntry,
  reminderKey,
  reminderType,
  untitledList,
  untitledReminder,
} from "./rows.js";
import { sessionFor, type Session } from "./session.js";
import type { Settings } from "./settings.js";

export type WriteContext = WatchContext<Settings>;

export interface Writing {
  readonly source: string;
}

// Tags Marfa keeps for itself, never sent to Reminders.
const ownTags = new Set(["favorite", "conflicted-copy"]);

function textOf(item: Item, key: string): string | undefined {
  const value = item.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function named(item: Item): string {
  const title = textOf(item, "title") ?? item.id;
  return `"${title}"`;
}

function isList(item: Item): boolean {
  return item.type === listType.id;
}

function linkOf(item: Item): string | undefined {
  return textOf(item, isList(item) ? "list_id" : "reminder_id");
}

// Whether the row is under the connector's source, so its read-only mark and the values it derived there (`list_id`) are its own; an owner's item holds none.
function own(item: Item, writing: Writing): boolean {
  return item.source === writing.source;
}

const declinedCodes = new Set([
  "shared_list",
  "read_only_list",
  "outside_limit",
  "nested_subtask",
  "parent_in_another_list",
  "parent_not_found",
  "subtask_moves_with_parent",
  "parent_moves_with_subtasks",
  "section_ambiguous",
  "section_on_subtask",
  "list_not_empty",
  "list_not_found",
  "not_a_list",
  "account_not_found",
]);

const waitingCodes = new Set([
  "repeating_needs_occurrence",
  "not_repeating_occurrence",
]);

const capabilityOf: Readonly<Record<string, string>> = {
  tags: "tags",
  flagged: "flag",
  parent: "subtasks",
  section: "sections",
};

function vanished(item: Item): Unreachable {
  return new Unreachable(
    `Reminders no longer holds ${named(item)}, so the next read archives it`,
  );
}

// What changed on a row that no read will archive waits, raising nothing, in
// case Reminders holds it again.
function noLongerHeld({ item, kind }: Change): Declined | Unreachable {
  return item.state === "active" && kind !== "restored"
    ? vanished(item)
    : new Declined(
        `Reminders no longer holds ${named(item)}, so what changed stays in Marfa`,
        { leave: true },
      );
}

async function answerFor(
  error: unknown,
  item: Item,
  sent: Readonly<Record<string, unknown>> | undefined,
  context: WriteContext,
  session: Session,
): Promise<unknown> {
  if (
    error instanceof BridgeRefused ||
    error instanceof AccountsChanged ||
    error instanceof NotTheBridge ||
    error instanceof BridgeUnreachable
  )
    return error;
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (error instanceof UnsendableDate)
    return new Refused(
      `Reminders can't take the due date of ${named(item)}: ${error.message}`,
    );
  if (error instanceof BridgeConflict)
    return new Unreachable(
      `${named(item)} changed in Reminders since it was read, so the next run reads it again`,
    );
  if (error instanceof BridgeOutcomeUnknown)
    return new Unreachable(
      `The Apple bridge didn't say whether it changed ${named(item)}, so the next run reads Reminders and sends what is missing`,
    );
  if (error instanceof BridgeNotFound) return vanished(item);
  if (error instanceof BridgeUnavailable)
    return new Unreachable(error.message, {
      scope: `apple-bridge-${error.reason}`,
    });
  if (error instanceof BridgeRejected) {
    if (declinedCodes.has(error.code))
      return new Declined(
        `Reminders doesn't take this change to ${named(item)}: ${error.message}`,
      );
    if (waitingCodes.has(error.code))
      return new Unreachable(
        `${named(item)} repeats otherwise than this run read, so the next run reads it again`,
      );
    if (error.code === "capability_off")
      await capabilitiesOff(sent, context, session);
    return new Refused(error.message);
  }
  return error;
}

// One condition for each feature the bridge reports off, with its sentence.
async function capabilitiesOff(
  sent: Readonly<Record<string, unknown>> | undefined,
  context: WriteContext,
  session: Session,
): Promise<void> {
  let status: unknown;
  try {
    status = await session.bridge.get("/v1/status");
  } catch {
    return;
  }
  const read = (key: string): Readonly<Record<string, unknown>> => {
    const value: unknown =
      typeof status === "object" && status !== null
        ? Reflect.get(status, key)
        : undefined;
    return typeof value === "object" && value !== null
      ? (value as Readonly<Record<string, unknown>>)
      : {};
  };
  const capabilities = read("capabilities");
  const messages = read("capabilityMessages");
  const asked = new Set(["write"]);
  const set =
    typeof sent?.["set"] === "object" && sent["set"] !== null
      ? Object.keys(sent["set"])
      : [];
  for (const part of [...Object.keys(sent ?? {}), ...set]) {
    const capability = capabilityOf[part];
    if (capability !== undefined) asked.add(capability);
  }
  if (sent?.["restore"] === true) asked.add("restore");
  for (const capability of asked) {
    if (capabilities[capability] !== false) continue;
    const message = messages[capability];
    context.log.condition(
      `apple-bridge-capability:${capability}`,
      typeof message === "string"
        ? message
        : `The Apple bridge has stopped writing ${capability} on this Mac.`,
    );
  }
}

// The codes of a part that may land when sent again.
const passingParts = new Set([
  "not_changed",
  "outcome_unknown",
  "conflict",
  "not_found",
  "sharing_unknown",
]);

// A part the bridge won't write however often it is sent, for a feature that
// is off or a URL a rich link holds, raises a condition; the rest are sent
// again. On a create, so does a part the save refused inside the bridge for
// what the reminder is: each retry finds it made and is refused the same way.
function missedParts(
  item: Item,
  answer: Answer,
  context: WriteContext,
  creating = false,
): NotApplied[] {
  const missed: NotApplied[] = [];
  for (const one of answer.notApplied) {
    if (one.code === "capability_off")
      context.log.condition(
        `apple-bridge-capability:${capabilityOf[one.part] ?? one.part}`,
        one.message,
      );
    else if (one.code === "url_in_attachment")
      context.log.condition(
        `apple-reminders-rich-link:${item.id}`,
        `${named(item)} holds a rich link in Reminders, which Marfa doesn't change, so its URL there stays as it is`,
      );
    else if (creating && !passingParts.has(one.code))
      context.log.condition(
        `apple-reminders-not-kept:${item.id}:${one.part}`,
        one.part === "section"
          ? `Reminders made ${named(item)} without its section: ${one.message} The section comes off the row in Marfa at its next change.`
          : `Reminders made ${named(item)} without its ${one.part}: ${one.message}`,
      );
    else missed.push(one);
  }
  return missed;
}

async function guarded<T>(
  item: Item,
  context: WriteContext,
  session: Session,
  work: (sending: (body: Record<string, unknown>) => void) => Promise<T>,
): Promise<T> {
  let sent: Record<string, unknown> | undefined;
  try {
    return await work((body) => {
      sent = body;
    });
  } catch (error) {
    throw await answerFor(error, item, sent, context, session);
  }
}

function decline(item: Item, reason: string): Declined {
  return new Declined(
    `Marfa doesn't change ${named(item)} in Reminders: ${reason}`,
  );
}

function stillInReminders(item: Item): Declined {
  return decline(
    item,
    "it is still in Reminders, so it stays there. Delete it in Reminders if you no longer want it.",
  );
}

function checkList(item: Item, list: List | undefined): void {
  if (list === undefined)
    throw decline(item, "Reminders no longer lists the list it is in.");
  const reason = readOnlyReasonOf(list);
  if (reason !== undefined) throw decline(item, reason);
}

function checkRow(item: Item, list: List | undefined, writing: Writing): void {
  checkList(item, list);
  if (own(item, writing) && typeof item.read_only_reason === "string")
    throw decline(item, item.read_only_reason);
}

function listLinks(items: readonly Item[] | undefined): string[] {
  const links: string[] = [];
  for (const one of items ?? []) {
    const link = one.properties["list_id"];
    if (typeof link === "string" && link !== "") links.push(link);
  }
  return links;
}

function reminderLinks(items: readonly Item[] | undefined): string[] {
  const links: string[] = [];
  for (const one of items ?? []) {
    const link = one.properties["reminder_id"];
    if (typeof link === "string" && link !== "") links.push(link);
  }
  return links;
}

// The list a reminder ends in after the change's moves: one, since Reminders holds a reminder in one list.
function movedTo(
  change: Change,
  current: string | undefined,
  context: WriteContext,
): string | undefined {
  const moves = change.connections?.[inCollection];
  const added = listLinks(moves?.added);
  const removed = new Set(listLinks(moves?.removed));
  const kept = current !== undefined && !removed.has(current) ? [current] : [];
  const all = [...new Set([...added, ...kept])];
  if (all.length > 1)
    context.log.condition(
      `apple-reminders-one-list:${change.item.id}`,
      `A reminder is in one list in Reminders, so ${named(change.item)} stays in one of its lists and the others are taken back`,
    );
  return all[0] ?? current;
}

function parentAfter(change: Change, current: string | null): string | null {
  const moves = change.connections?.[childOf];
  if (moves === undefined) return current;
  const added = reminderLinks(moves.added);
  if (added[0] !== undefined) return added[0];
  const removed = new Set(reminderLinks(moves.removed));
  return current !== null && removed.has(current) ? null : current;
}

// Reminders removes spaces and # from a tag's name and writes another tag.
function checkTags(item: Item, tags: readonly string[]): void {
  for (const tag of tags) {
    if (tag.length === 0 || tag.length > 100 || /[\s#]/u.test(tag))
      throw new Refused(
        `Reminders can't hold the tag "${tag}" on ${named(item)}: a tag in Reminders is 1 to 100 characters with no spaces and no #`,
      );
  }
}

function sendableTags(tags: readonly string[] | undefined): string[] {
  return (tags ?? []).filter((tag) => !ownTags.has(tag));
}

export function carry(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  const session = sessionFor(context);
  return guarded(change.item, context, session, (sending) =>
    carried(change, context, session, writing, sending),
  );
}

export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  const session = sessionFor(context);
  return guarded(change.item, context, session, (sending) =>
    remade(change, context, session, writing, sending),
  );
}

type Sending = (body: Record<string, unknown>) => void;

async function carried(
  change: Change,
  context: WriteContext,
  session: Session,
  writing: Writing,
  sending: Sending,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const deleting = kind === "trashed" || kind === "purged";
  const held = context.outbound.get(item.id);
  if (held?.acknowledged === true) return undefined;
  if (held !== undefined && !isDeleteIntent(held))
    return deleting
      ? overtaken(held, change, context, session, sending)
      : (await settle(held, context, session, sending)).entry;
  const link = linkOf(item);
  if (link === undefined) {
    // Every create is journaled first, so a trash with nothing held has nothing to delete.
    if (deleting) return undefined;
    const created = isList(item)
      ? await createList(change, context, session, sending, "create")
      : await createReminder(change, context, session, sending, "create");
    return created.entry;
  }
  if (isList(item)) {
    return deleting
      ? deleteList(item, link, context, session, writing, sending)
      : changeList(change, link, session, writing, sending);
  }
  return deleting
    ? deleteReminder(change, link, context, session, writing, sending)
    : changeReminder(change, link, context, session, writing, sending);
}

interface Making {
  readonly op: "create";
  readonly kind: "reminder" | "list";
  readonly body: Record<string, JsonValue>;
  // What the bridge says Reminders holds for it, while it isn't finished.
  readonly id?: string;
  // Basic fields its first answer couldn't show, which a retry never agrees as sent.
  readonly unshown?: readonly string[];
}

interface Undoing {
  readonly op: "delete";
  readonly kind: "reminder" | "list";
  readonly id: string;
}

type Kept = Making | Undoing;

// What the run's read leaves for the outbound journal: what an unanswered
// create may have made, which would read in as a twin, and what a kept delete
// is about to take. `made` is what an unfinished create linked: reading it in
// takes off the row what is yet to be written, and unlisted is not gone.
export async function unclaimed(
  context: Pick<RunContext<Settings>, "pendingOutbound" | "known">,
  library: Library,
): Promise<{
  lists: Set<string>;
  reminders: Set<string>;
  made: Set<string>;
}> {
  const lists = new Set<string>();
  const reminders = new Set<string>();
  const made = new Set<string>();
  for (const held of context.pendingOutbound()) {
    if (held.acknowledged || held.requestNotApplied === true) continue;
    const kept = keptOf(held.request);
    if (kept === undefined) continue;
    if (kept.op === "delete") {
      (kept.kind === "list" ? lists : reminders).add(kept.id);
      continue;
    }
    const { body } = kept;
    if (kept.id !== undefined) {
      made.add(kept.id);
      continue;
    }
    if (kept.kind === "list") {
      for (const list of library.lists)
        if (list.name === body["name"]) lists.add(list.id);
      continue;
    }
    const list =
      typeof body["list"] === "string" ? body["list"] : library.defaultList;
    for (const reminder of library.reminders)
      if ((reminder.title ?? "") === body["title"] && reminder.list === list)
        reminders.add(reminder.id);
  }
  // One already linked to a row is that row's, whatever its title.
  for (const [type, ids] of [
    [listType.id, lists],
    [reminderType.id, reminders],
  ] as const) {
    if (ids.size === 0) continue;
    for (const id of await context.known(type, [...ids])) ids.delete(id);
  }
  return { lists, reminders, made };
}

function keptOf(value: JsonValue): Kept | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { op, kind, body, id, unshown } = value as Readonly<
    Record<string, JsonValue>
  >;
  if (kind !== "reminder" && kind !== "list") return undefined;
  if (
    op === "create" &&
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    typeof (body as Readonly<Record<string, JsonValue>>)["request"] === "string"
  )
    return {
      op,
      kind,
      body: body as Record<string, JsonValue>,
      ...(typeof id === "string" && { id }),
      ...(Array.isArray(unshown) && {
        unshown: unshown.filter((one) => typeof one === "string"),
      }),
    };
  if (op === "delete" && typeof id === "string") return { op, kind, id };
  return undefined;
}

function unknownWrite(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

function createTarget(kind: Making["kind"]): string {
  return kind === "list" ? "/v1/reminders/lists" : "/v1/reminders/reminders";
}

async function entryOf(
  answer: Answer,
  session: Session,
): Promise<Entry | undefined> {
  const library = await session.library();
  if (answer.reminder !== null) return reminderEntry(answer.reminder, library);
  if (answer.list !== null) return listEntry(answer.list, library);
  return undefined;
}

interface Settled {
  readonly entry: Entry | undefined;
  // Whether Reminders holds what the create made: `false` when it was made and deleted since.
  readonly held: boolean;
}

// Sends a kept create, which the bridge makes once for its `request`, links
// the row and answers what Reminders holds. A part Reminders didn't keep is
// sent again with the same create next run, which finishes what is missing.
async function settle(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
  sending: Sending,
): Promise<Settled> {
  const { item } = held.change;
  const kept = keptOf(held.request);
  if (kept?.op !== "create") throw unknownWrite(item);
  sending(kept.body);
  // Kept before the link, so no run reads the library into the row, or
  // archives it, while the create is unfinished.
  const link = async (id: string, unshown?: string[]): Promise<void> => {
    const parts = [...new Set([...(kept.unshown ?? []), ...(unshown ?? [])])];
    if (kept.id !== id || parts.length !== (kept.unshown ?? []).length)
      await context.outbound.advance(item.id, held.token, {
        request: { ...kept, id, ...(parts.length > 0 && { unshown: parts }) },
        baseline: null,
      });
    await context.setLink(item, id, "id");
  };
  let sent: unknown;
  try {
    sent = await session.bridge.send(createTarget(kept.kind), kept.body);
  } catch (error) {
    // The same `request` finds what the bridge named, and finishes it.
    if (error instanceof BridgeOutcomeUnknown && error.id !== undefined)
      await link(error.id);
    throw error;
  }
  const answer = answerOf(sent);
  if (answer.id === undefined)
    throw new Unreachable(
      `The Apple bridge made ${named(item)} without naming it, so the next run asks again`,
    );
  session.took(answer);
  if (answer.made === "deleted") {
    await context.setLink(item, answer.id, "id");
    await context.outbound.acknowledge(item.id, held.token);
    return { entry: undefined, held: false };
  }
  const missed = missedParts(item, answer, context, true);
  if (missed.length > 0) {
    await link(
      answer.id,
      missed.map((one) => one.part),
    );
    throw new Unreachable(
      `Reminders doesn't show ${named(item)} with its ${missed.map((one) => one.part).join(", ")} yet, so the next run asks again`,
    );
  }
  await context.setLink(item, answer.id, "id");
  const finished =
    answer.made === "already"
      ? await resendUnshown(item, answer, kept, session, context, sending)
      : answer;
  const entry = await entryOf(
    answer.made === "already"
      ? asSent(finished, kept.body, kept.unshown ?? [])
      : finished,
    session,
  );
  await context.outbound.acknowledge(item.id, held.token, entry);
  return { entry, held: true };
}

// A retry finds the reminder made, but finishes only the parts ReminderKit
// writes: a basic field the first answer couldn't show, and Reminders doesn't
// hold as sent, goes again as a change, so neither side is left without it.
async function resendUnshown(
  item: Item,
  answer: Answer,
  kept: Making,
  session: Session,
  context: WriteContext,
  sending: Sending,
): Promise<Answer> {
  const reminder = answer.reminder;
  if (reminder === null || answer.id === undefined) return answer;
  const held = reminder as unknown as Readonly<Record<string, unknown>>;
  const set: Record<string, JsonValue> = {};
  for (const part of kept.unshown ?? []) {
    if (!(part in kept.body)) continue;
    const value = kept.body[part] ?? null;
    if (
      JSON.stringify(canonical(held[part] ?? null)) !==
      JSON.stringify(canonical(value))
    )
      set[part] = value;
  }
  if (Object.keys(set).length === 0) return answer;
  const body: Record<string, JsonValue> = {
    request: uuidFor(item.id, "resend", answer.id, JSON.stringify(set)),
    etag: reminder.etag,
    set,
  };
  sending(body);
  const changed = answerOf(
    await session.bridge.send(
      `/v1/reminders/reminders/${answer.id}/change`,
      body,
    ),
  );
  session.took(changed);
  const missed = missedParts(item, changed, context);
  if (missed.length > 0)
    throw new Unreachable(
      `Reminders doesn't show the ${missed.map((one) => one.part).join(", ")} of ${named(item)} yet, so the next run sends it again`,
    );
  return { ...answer, reminder: changed.reminder ?? reminder };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, one]) => one !== null && one !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, one]) => [key, canonical(one)]),
    );
  return value;
}

// A create an earlier try made, with the fields the save writes itself as
// they were sent: what the phone changed since then reads in as Reminders'
// change, for the kit's conflict rule. The parts it writes through ReminderKit,
// and a basic field an earlier answer couldn't show, stay as answered, so one
// Reminders didn't take is never agreed and the row's value is sent again.
function asSent(
  answer: Answer,
  body: Readonly<Record<string, JsonValue>>,
  unshown: readonly string[],
): Answer {
  const text = (key: string): string | null => {
    const value = body[key];
    return typeof value === "string" ? value : null;
  };
  const due = body["due"];
  const priority = body["priority"];
  const sent = (part: string): boolean => !unshown.includes(part);
  const reminder = answer.reminder;
  const list = answer.list;
  return {
    ...answer,
    reminder:
      reminder === null
        ? null
        : {
            ...reminder,
            title: sent("title") ? text("title") : reminder.title,
            notes: sent("notes") ? text("notes") : reminder.notes,
            due: !sent("due")
              ? reminder.due
              : typeof due === "object" && due !== null && !Array.isArray(due)
                ? (due as unknown as Due)
                : null,
            priority: !sent("priority")
              ? reminder.priority
              : typeof priority === "number"
                ? priority
                : 0,
            url: sent("url") ? text("url") : reminder.url,
            completed: sent("completed")
              ? body["completed"] === true
              : reminder.completed,
          },
    list:
      list === null || reminder !== null
        ? list
        : { ...list, name: sent("name") ? text("name") : list.name },
  };
}

// A row whose create is unfinished may name no reminder or list, or one
// Reminders doesn't show yet, so a write that puts something in it or under
// it waits until Reminders shows it.
function waitFor(
  item: Item,
  rows: readonly Item[] | undefined,
  context: WriteContext,
  session: Session,
): void {
  for (const row of rows ?? []) {
    const held = context.outbound.get(row.id);
    if (held === undefined || held.acknowledged) continue;
    const kept = keptOf(held.request);
    if (kept?.op !== "create") continue;
    const link = linkOf(row) ?? kept.id;
    if (
      link !== undefined &&
      (session.reminder(link) ?? session.list(link)) !== undefined
    )
      continue;
    throw new Unreachable(
      `${named(item)} waits for the reminder or list it goes in, which Reminders doesn't show yet`,
    );
  }
}

const drawn = (change: Change, type: string): readonly Item[] | undefined =>
  change.connections?.[type]?.added;

function newListFor(
  item: Item,
  context: WriteContext,
  library: Library,
): string | undefined {
  const wanted = context.env.apple_reminders_new_list;
  if (wanted === undefined || wanted === "")
    return library.defaultList ?? undefined;
  const lists = readLists(library);
  const byId = lists.find((one) => one.id === wanted);
  const byName = lists.filter((one) => one.name === wanted);
  const found = byId ?? (byName.length === 1 ? byName[0] : undefined);
  if (found === undefined)
    throw new Refused(
      `apple_reminders_new_list names ${byName.length > 1 ? "more than one list" : "no list Reminders holds"} ("${wanted}"), so ${named(item)} isn't made; set it to a list's id or exact name`,
    );
  if (readOnlyReasonOf(found) !== undefined)
    throw new Refused(
      `apple_reminders_new_list names the list "${found.name ?? found.id}", which Marfa may not change, so ${named(item)} isn't made; set it to another list`,
    );
  return found.id;
}

// A row whose mapping leaves the timezone out holds what the Mac's clock says.
function zoneOf(item: Item, library: Library, context: WriteContext): unknown {
  return context.written(reminderType.id).includes("timezone")
    ? item.properties["timezone"]
    : library.timeZone;
}

function reminderBody(
  change: Change,
  library: Library,
  context: WriteContext,
  list: string | undefined,
  parent: string | null,
  request: string,
): Record<string, JsonValue> {
  const { item } = change;
  const p = item.properties;
  const tags = sendableTags(change.tags?.added);
  checkTags(item, tags);
  const due = dueOfFields(
    p["due_at"],
    p["precision"],
    zoneOf(item, library, context),
    undefined,
    library.timeZone,
  );
  const status = p["status"];
  const priority = priorityNumber(p["priority"]);
  const section = textOf(item, "section");
  const body: Record<string, JsonValue> = {
    request,
    title: typeof p["title"] === "string" ? p["title"] : "",
  };
  if (list !== undefined) body["list"] = list;
  const notes = textOf(item, "description");
  if (notes !== undefined) body["notes"] = notes;
  if (due !== null) body["due"] = { ...due };
  if (priority !== 0) body["priority"] = priority;
  const url = textOf(item, "url");
  if (url !== undefined) body["url"] = url;
  if (status === "completed" || status === "canceled") body["completed"] = true;
  if (tags.length > 0) body["tags"] = tags;
  if (change.favorite === true) body["flagged"] = true;
  if (parent !== null) body["parent"] = parent;
  // A subtask has no section of its own in Reminders.
  else if (section !== undefined) body["section"] = section;
  return body;
}

async function createReminder(
  change: Change,
  context: WriteContext,
  session: Session,
  sending: Sending,
  why: "create" | "remake",
): Promise<Settled> {
  const { item } = change;
  const library = await session.library();
  const parent = parentAfter(change, null);
  const parentReminder = parent === null ? undefined : session.reminder(parent);
  waitFor(
    item,
    [...(drawn(change, childOf) ?? []), ...(drawn(change, inCollection) ?? [])],
    context,
    session,
  );
  let list = movedTo(change, undefined, context);
  if (list !== undefined && session.list(list) === undefined)
    throw new Refused(
      `Reminders no longer has the list ${named(item)} is in, so it isn't made`,
    );
  list ??= parentReminder?.list ?? newListFor(item, context, library);
  if (list !== undefined) checkList(item, session.list(list));
  if (parentReminder !== undefined)
    checkList(item, session.list(parentReminder.list));
  const again = [
    ...(why === "remake" ? [linkOf(item) ?? ""] : []),
    ...(change.attempted === undefined ? [] : [change.attempted]),
    ...(change.refused === undefined ? [] : [change.refused]),
  ];
  const body = reminderBody(
    change,
    library,
    context,
    list,
    parentReminder === undefined ? null : parentReminder.id,
    uuidFor(item.id, why, ...again),
  );
  const held = await context.outbound.save(change, {
    request: { op: "create", kind: "reminder", body },
    baseline: null,
  });
  return settle(held, context, session, sending);
}

async function createList(
  change: Change,
  context: WriteContext,
  session: Session,
  sending: Sending,
  why: "create" | "remake",
): Promise<Settled> {
  const { item } = change;
  await session.library();
  const again = [
    ...(why === "remake" ? [linkOf(item) ?? ""] : []),
    ...(change.attempted === undefined ? [] : [change.attempted]),
    ...(change.refused === undefined ? [] : [change.refused]),
  ];
  const body: Record<string, JsonValue> = {
    request: uuidFor(item.id, why, ...again),
    name: textOf(item, "title") ?? untitledList,
  };
  const held = await context.outbound.save(change, {
    request: { op: "create", kind: "list", body },
    baseline: null,
  });
  return settle(held, context, session, sending);
}

function setOf(
  change: Change,
  current: Reminder,
  library: Library,
  context: WriteContext,
): Record<string, JsonValue> {
  const { item, changed } = change;
  const p = item.properties;
  const set: Record<string, JsonValue> = {};
  if (changed.has("title")) {
    const title = typeof p["title"] === "string" ? p["title"] : "";
    const held = current.title ?? "";
    if (title !== held && !(held === "" && title === untitledReminder))
      set["title"] = title;
  }
  if (changed.has("description")) {
    const notes = textOf(item, "description") ?? null;
    if (notes !== (current.notes === "" ? null : current.notes))
      set["notes"] = notes;
  }
  // A due date the row leaves out, and nobody cleared, stands when its precision or timezone changes.
  if (
    changed.has("due_at") ||
    (textOf(item, "due_at") !== undefined &&
      (changed.has("precision") || changed.has("timezone")))
  ) {
    // An unchanged zone keeps Reminders' form, so a floating time stays floating.
    const due = dueOfFields(
      p["due_at"],
      p["precision"],
      zoneOf(item, library, context),
      changed.has("timezone") && textOf(item, "timezone") !== undefined
        ? undefined
        : current.due,
      library.timeZone,
    );
    if (!sameDue(due, current.due))
      set["due"] = due === null ? null : { ...due };
  }
  if (changed.has("priority")) {
    const priority = priorityNumber(p["priority"]);
    if (priorityOf(priority) !== priorityOf(current.priority))
      set["priority"] = priority;
  }
  if (changed.has("url")) {
    const url = textOf(item, "url") ?? null;
    if (current.urlSource === "attachment") {
      if (url !== current.url)
        context.log.condition(
          `apple-reminders-rich-link:${item.id}`,
          `${named(item)} holds a rich link in Reminders, which Marfa doesn't change, so its URL there stays ${current.url ?? "as it is"}`,
        );
    } else if (url !== current.url) {
      set["url"] = url;
    }
  }
  if (changed.has("section")) {
    const name = textOf(item, "section") ?? null;
    const list = library.lists.find((one) => one.id === current.list);
    const held =
      current.section === null
        ? null
        : (list?.sections.find((one) => one.id === current.section)?.name ??
          null);
    if (name !== held) set["section"] = name;
  }
  if (change.favorite !== undefined && change.favorite !== current.flagged)
    set["flagged"] = change.favorite;
  return set;
}

async function changeReminder(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
  writing: Writing,
  sending: Sending,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const library = await session.library();
  const current = session.reminder(link);
  if (current === undefined) throw noLongerHeld(change);
  if (
    kind === "archived" &&
    change.changed.size === 0 &&
    change.tags === undefined &&
    change.favorite === undefined &&
    change.connections === undefined
  )
    return undefined;
  checkRow(item, session.list(current.list), writing);
  const set = setOf(change, current, library, context);

  let completes = false;
  if (change.changed.has("status")) {
    const status = item.properties["status"];
    const done = status === "completed" || status === "canceled";
    if (done && current.repeat !== null && !current.completed) {
      context.holdIfMoved(change, reminderEntry(current, library), [
        "status",
        ...occurrences.dates,
      ]);
      completes = true;
      // A reminder that repeats keeps a date, which the completion moves on.
      if (set["due"] === null) delete set["due"];
    } else if (done !== current.completed) {
      set["completed"] = done;
    }
  }

  let tags: { add: string[]; remove: string[] } | undefined;
  if (change.tags !== undefined) {
    const held = new Set(current.tags.map((tag) => tag.toLowerCase()));
    const add = sendableTags(change.tags.added).filter(
      (tag) => !held.has(tag.toLowerCase()),
    );
    const remove = sendableTags(change.tags.removed).filter((tag) =>
      held.has(tag.toLowerCase()),
    );
    checkTags(item, add);
    if (add.length > 0 || remove.length > 0) tags = { add, remove };
  }

  if (change.connections?.[inCollection] !== undefined) {
    waitFor(item, drawn(change, inCollection), context, session);
    const target = movedTo(change, current.list, context);
    if (target !== undefined && target !== current.list) {
      const to = session.list(target);
      if (to === undefined)
        throw decline(
          item,
          "Reminders no longer has the list it was moved to.",
        );
      checkList(item, to);
      set["list"] = target;
    }
  }
  if (change.connections?.[childOf] !== undefined) {
    waitFor(item, drawn(change, childOf), context, session);
    const parent = parentAfter(change, current.parent);
    if (parent !== current.parent) {
      if (parent !== null) {
        const above = session.reminder(parent);
        if (above === undefined)
          throw decline(
            item,
            "Reminders no longer holds the reminder it was put under.",
          );
        checkList(item, session.list(above.list));
        // A subtask is in its parent's list, so one put under a parent in
        // another list moves there with the same write.
        if (set["list"] === undefined && above.list !== current.list)
          set["list"] = above.list;
      }
      set["parent"] = parent;
    }
  }

  const send = async (
    { etag }: Reminder,
    parts: Readonly<Record<string, JsonValue | undefined>>,
  ): Promise<Reminder | null> => {
    const body = {
      request: uuidFor(item.id, "change", etag, JSON.stringify(parts)),
      etag,
      ...parts,
    };
    sending(body);
    const answer = answerOf(
      await session.bridge.send(`/v1/reminders/reminders/${link}/change`, body),
    );
    session.took(answer);
    const missed = missedParts(item, answer, context);
    if (missed.length > 0)
      throw new Unreachable(
        `Reminders doesn't show the ${missed.map((one) => one.part).join(", ")} of ${named(item)} as changed, so the next run reads it again and sends what is missing`,
        answer.reminder === null
          ? {}
          : {
              connections: reminderEntry(
                answer.reminder,
                await session.library(),
              ).connections,
            },
      );
    return answer.reminder ?? null;
  };
  const parts = {
    ...(Object.keys(set).length > 0 && { set }),
    ...(tags !== undefined && { tags }),
  };

  if (!completes) {
    if (Object.keys(parts).length === 0) return reminderEntry(current, library);
    const changed = await send(current, parts);
    return changed === null
      ? undefined
      : reminderEntry(changed, await session.library());
  }
  // The bridge refuses a date and a completion in one change.
  const isDated = set["due"] !== undefined;
  const dated = isDated ? await send(current, parts) : current;
  if (dated === null)
    throw new Unreachable(
      `Reminders doesn't show ${named(item)} with its new date, so its completion waits for the next run`,
    );
  if (isDated)
    context.holdIfMoved(change, reminderEntry(dated, await session.library()), [
      "status",
      ...occurrences.dates,
    ]);
  if (dated.due === null)
    throw new Refused(
      `${named(item)} repeats with no due date in Reminders, so there is no occurrence to complete`,
    );
  await send(dated, { ...(!isDated && parts), occurrence: { ...dated.due } });
  // The next read brings the reminder back open on its next date.
  return undefined;
}

async function deleteReminder(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
  writing: Writing,
  sending: Sending,
): Promise<Entry | undefined> {
  const { item, kind, delivered } = change;
  const library = await session.library();
  const current = session.reminder(link);
  if (current === undefined) {
    // The library lists no deleted reminder, so only what was sent before says
    // that Marfa deleted this one.
    const isDeleted =
      kind === "trashed" &&
      (delivered === true || isUnansweredDelete(context.outbound.get(item.id)));
    return settleDelete(
      change,
      context,
      isDeleted ? deletedEntry(link) : undefined,
    );
  }
  // The kit doesn't say whether the trash reached Reminders, so a live reminder
  // may be one brought back on the phone, which a purge must not delete.
  if (kind === "purged") throw stillInReminders(item);
  if (!isBack(change, current, context)) {
    checkRow(item, session.list(current.list), writing);
    // Reminders lets a deleted one go in time, and it is then made from the row.
    await context.keepBeforeTrash(
      item,
      undefined,
      reminderEntry(current, library),
    );
    await sendOff(change, "reminder", link, context, session, sending);
  }
  return settleDelete(
    change,
    context,
    deletedEntry(link, current.changedAt ?? undefined),
  );
}

// Only the link: a reminder brought back as it was still has to read as changed.
const deletedEntry = (link: string, changedAt?: string): Entry => ({
  source_id: reminderKey(link),
  properties: { reminder_id: link },
  ...(changedAt !== undefined && { changed_at: changedAt }),
});

// A reminder brought back as it was has the same `etag`.
const versionOf = ({ etag, changedAt }: Reminder): string =>
  `${etag} ${changedAt ?? ""}`;

// Whether somebody brought it back in Reminders since Marfa deleted it.
const isBack = (
  change: Change,
  reminder: Reminder,
  { outbound }: Pick<WriteContext, "outbound">,
): boolean =>
  isBackSince(outbound.get(change.item.id), versionOf(reminder)) ||
  isBackAfterTrash(change, reminder.changedAt ?? undefined);

async function sendOff(
  change: Change,
  kind: Undoing["kind"],
  id: string,
  context: WriteContext,
  session: Session,
  sending: Sending,
): Promise<void> {
  const { item } = change;
  await session.library();
  const reminder = kind === "reminder" ? session.reminder(id) : undefined;
  const current = reminder ?? session.list(id);
  if (current === undefined) return;
  const version = reminder ? versionOf(reminder) : current.etag;
  if (isBackSince(context.outbound.get(item.id), version))
    throw stillInReminders(item);
  const subtasks = reminder ? session.subtasksOf(id) : [];
  const body = {
    request: uuidFor(item.id, "delete", id, current.etag),
    etag: current.etag,
    ...(reminder && { subtasks }),
  };
  sending(body);
  const send = async (): Promise<void> => {
    try {
      await session.bridge.send(`${createTarget(kind)}/${id}/delete`, body);
    } catch (error) {
      // Reminders holds no trace of it, so nothing is left to delete.
      if (!(error instanceof BridgeNotFound)) throw error;
    }
  };
  await sendDelete(
    change,
    context,
    { kind, id, version },
    { send, isRefused: wroteNothing },
  );
  if (kind === "list") session.dropList(id);
  else for (const one of [id, ...subtasks]) session.dropReminder(one);
}

async function changeList(
  change: Change,
  link: string,
  session: Session,
  writing: Writing,
  sending: Sending,
): Promise<Entry | undefined> {
  const { item } = change;
  const library = await session.library();
  const current = session.list(link);
  if (current === undefined) throw noLongerHeld(change);
  if (!change.changed.has("title")) return listEntry(current, library);
  checkRow(item, current, writing);
  const name = textOf(item, "title") ?? "";
  if (name === "" || name === (current.name ?? ""))
    return listEntry(current, library);
  const body = {
    request: uuidFor(item.id, "rename", current.etag, name),
    etag: current.etag,
    name,
  };
  sending(body);
  const answer = answerOf(
    await session.bridge.send(`/v1/reminders/lists/${link}/change`, body),
  );
  session.took(answer);
  return answer.list === null
    ? undefined
    : listEntry(answer.list, await session.library());
}

async function deleteList(
  item: Item,
  link: string,
  context: WriteContext,
  session: Session,
  writing: Writing,
  sending: Sending,
): Promise<undefined> {
  await session.library();
  const current = session.list(link);
  if (current === undefined) return undefined;
  checkRow(item, current, writing);
  const held = session.inList(link).length;
  // Reminders deletes a list's reminders with it.
  if (held > 0)
    throw decline(
      item,
      `the list holds ${String(held)} reminder${held === 1 ? "" : "s"}, and Reminders deletes a list's reminders with it. Empty it, or delete it in Reminders.`,
    );
  const body = {
    request: uuidFor(item.id, "delete", current.etag),
    etag: current.etag,
  };
  sending(body);
  try {
    await session.bridge.send(`/v1/reminders/lists/${link}/delete`, body);
  } catch (error) {
    if (!(error instanceof BridgeNotFound)) throw error;
  }
  session.dropList(link);
  context.log.info(`deleted the list ${named(item)} in Reminders`);
  return undefined;
}

// A trash or purge of a row whose create got no answer: the same create is
// sent again, which the bridge answers with what it made, and that is deleted.
async function overtaken(
  held: OutboundIntent,
  change: Change,
  context: WriteContext,
  session: Session,
  sending: Sending,
): Promise<Entry | undefined> {
  const kept = keptOf(held.request);
  if (kept === undefined) throw unknownWrite(change.item);
  let made: string | undefined;
  if (kept.op === "delete") made = kept.id;
  else {
    sending(kept.body);
    const answer = answerOf(
      await session.bridge.send(createTarget(kept.kind), kept.body),
    );
    session.took(answer);
    if (answer.made !== "deleted") made = answer.id;
  }
  if (made !== undefined)
    await sendOff(change, kept.kind, made, context, session, sending);
  return settleDelete(change, context);
}

// A restored row comes back as the same reminder: nothing is made while
// Reminders holds it, a deleted one is restored by its id into the row's list,
// and only one that can't come back is made again.
async function remade(
  change: Change,
  context: WriteContext,
  session: Session,
  writing: Writing,
  sending: Sending,
): Promise<boolean> {
  const { item } = change;
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    if (held.acknowledged) return true;
    return (await settle(held, context, session, sending)).held;
  }
  const link = linkOf(item);
  if (link === undefined) return false;
  const library = await session.library();
  if (isList(item)) {
    if (session.list(link) !== undefined) return false;
    // A deleted list can't be brought back, so it is made again.
    const made = await createList(change, context, session, sending, "remake");
    if (!made.held) return false;
    context.log.condition(
      `apple-reminders-remade:${item.id}`,
      `Reminders had deleted the list ${named(item)} for good, so Marfa made it again`,
    );
    return true;
  }
  if (session.reminder(link) !== undefined) return false;
  // Reminders brings a reminder's subtasks back with it, so one that it lacks was
  // deleted there since.
  if (await context.isRevived(item)) return false;
  waitFor(item, drawn(change, inCollection), context, session);
  const into = movedTo(change, undefined, context);
  const was = own(item, writing) ? textOf(item, "list_id") : undefined;
  const wanted = [into, was].find(
    (one) => one !== undefined && session.list(one) !== undefined,
  );
  const list = wanted ?? newListFor(item, context, library);
  if (list === undefined)
    throw new Unreachable(
      `Reminders names no default list, so ${named(item)} waits to be restored`,
    );
  checkList(item, session.list(list));
  const body = { request: uuidFor(item.id, "restore", link, list), list };
  sending({ ...body, restore: true });
  try {
    const answer = answerOf(
      await session.bridge.send(
        `/v1/reminders/reminders/${link}/restore`,
        body,
      ),
    );
    session.took(answer);
    return false;
  } catch (error) {
    const gone =
      error instanceof BridgeNotFound ||
      (error instanceof BridgeRejected && error.code === "capability_off");
    if (!gone) throw error;
    if (error instanceof BridgeRejected)
      await capabilitiesOff({ restore: true }, context, session);
  }
  const made = await createReminder(
    change,
    context,
    session,
    sending,
    "remake",
  );
  if (!made.held) return false;
  context.log.condition(
    `apple-reminders-remade:${item.id}`,
    `Reminders couldn't bring back ${named(item)} from Recently Deleted, so Marfa made it again; its alarms, attachments and repeat rule stay with the one that was deleted`,
  );
  return true;
}

interface Deleting {
  readonly id: string;
  readonly takes?: readonly string[];
  readonly trashed: boolean;
}

export async function preflight(
  inventory: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<Settings>,
): Promise<void> {
  if (context.env.apple_reminders_read_only) return;
  const session = sessionFor(context);
  const library = await session.library();
  const seen = new Set<string>();
  const inLibrary: Deleting[] = [];
  const byList = new Map<string, Deleting[]>();
  for (const change of [...inventory.purges, ...inventory.trashes]) {
    const { item, kind } = change;
    if (seen.has(item.id) || item.trashed_by_cascade === true) continue;
    seen.add(item.id);
    const trashed = kind === "trashed";
    const held = context.outbound.get(item.id);
    if (held !== undefined && (held.acknowledged || !isDeleteIntent(held))) {
      if (!held.acknowledged && keptOf(held.request) !== undefined)
        inLibrary.push({ id: item.id, trashed });
      continue;
    }
    const link = linkOf(item);
    if (link === undefined) continue;
    if (isList(item)) {
      if (session.list(link) !== undefined)
        inLibrary.push({ id: `list:${link}`, trashed });
      continue;
    }
    const reminder = session.reminder(link);
    // A purge of a live reminder is declined, so it deletes nothing, and one
    // that is back stays.
    if (
      reminder === undefined ||
      kind === "purged" ||
      isBack(change, reminder, context)
    )
      continue;
    const takes = session.subtasksOf(link).map((one) => `reminder:${one}`);
    const deleting: Deleting = {
      id: `reminder:${link}`,
      ...(takes.length > 0 && { takes }),
      trashed,
    };
    const inList = byList.get(reminder.list) ?? [];
    inList.push(deleting);
    byList.set(reminder.list, inList);
  }
  const all = [...inLibrary, ...[...byList.values()].flat()];
  if (all.length === 0) return;
  const count = (deletes: readonly Deleting[]): number =>
    deletes.reduce((sum, one) => sum + 1 + (one.takes?.length ?? 0), 0);
  const size = library.reminders.length + readLists(library).length;
  const total = count(all);
  const from = overHold(total, size)
    ? [{ where: "in Reminders", size, deletes: all }]
    : [
        ...[...byList].map(([list, deletes]) => ({
          where: `in ${session.list(list)?.name ?? "a list"}`,
          size: session.inList(list).length,
          deletes,
        })),
        ...(inLibrary.length > 0
          ? [{ where: "in Reminders", size, deletes: inLibrary }]
          : []),
      ];
  context.holdDeletes({ vendor: "Apple Reminders", things: "reminders", from });
}
