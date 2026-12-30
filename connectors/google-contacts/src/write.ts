import {
  Declined,
  isDeleteIntent,
  LinkTaken,
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import { GoogleError, toChangeError } from "@withmarfa/google";
import type { Contact } from "./api.js";
import { groupType, personType, type Settings } from "./config.js";
import {
  editContact,
  finerFields,
  madeMain,
  withHeldWork,
  type Properties,
} from "./contact.js";
import { answerOf } from "./entry.js";
import { connectionsTo, place, removeGroup, renameGroup } from "./groups.js";
import type { Json } from "./json.js";
import { create, overtaken, settle } from "./outbound.js";
import { holdDeletes, removePerson } from "./remove.js";
import {
  changedSince,
  linkOf,
  named,
  noLongerHeld,
  sayPronounsWait,
  sessionFor,
  type Session,
  type WriteContext,
  type Writing,
} from "./session.js";
import { Unsendable } from "./values.js";

const tooLarge: Readonly<Record<string, string>> = {
  DATA_TOO_LARGE: "it holds more than the 128 KB or so Google keeps of one",
  QUOTA_EXCEEDED:
    "one of its values is longer than Google takes, about 1 KB for most",
};

function answerFor(error: unknown, item: Item): unknown {
  if (error instanceof LinkTaken) return new Refused(error.message);
  const why =
    error instanceof Unsendable
      ? error.message
      : error instanceof GoogleError
        ? tooLarge[error.reason ?? ""]
        : undefined;
  if (why !== undefined)
    return new Refused(`Google Contacts can't take ${named(item)}: ${why}`);
  // A 404 is for a read to find gone.
  if (error instanceof GoogleError && error.status === 404)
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
        : settle(held, context, session);
    }
    const link = linkOf(item);
    if (link === undefined)
      // Every create is kept before it is sent, so nothing was made.
      return deleting ? undefined : create(change, context, session);
    if (item.type === groupType)
      return deleting
        ? removeGroup(change, link, context, session)
        : renameGroup(change, link, context, session);
    if (deleting) return removePerson(change, link, context, session);
    return carryPerson(change, link, context, session);
  });
}

async function carryPerson(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { changed, connections, favorite, item, kind } = change;
  const waits = (google: Properties): boolean =>
    changed.has("pronouns") && finerFields(item.properties, google).length > 0;
  // Alone, they go once the read brings a gender that Google gets, unless the
  // mapping leaves it out.
  if (
    kind === "updated" &&
    changed.size === 1 &&
    connections === undefined &&
    favorite === undefined &&
    context.written(personType).includes("gender") &&
    waits({})
  )
    throw new Declined(sayPronounsWait(item, context), { leave: true });
  try {
    const entry = await changePerson(change, link, context, session);
    if (entry !== undefined && waits(entry.properties)) {
      sayPronounsWait(item, context);
      session.askAgain(link);
    }
    return entry;
  } catch (error) {
    // Google may have taken it, and its feed can tell of that minutes later.
    session.askAgain(link);
    throw error;
  }
}

async function changePerson(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { agreed, changed, connections, favorite, item } = change;
  if (changed.size === 0 && connections === undefined && favorite === undefined)
    return undefined;
  const contact = await session.toChange(item, link);
  const row = withHeldWork(
    contact.google,
    item.properties,
    context.written(personType),
  );
  const fields = editContact(
    contact.google,
    row,
    changed,
    agreed,
    session.unansweredMain(item.id),
  );
  const main = madeMain(row, fields);
  if (main !== undefined) session.sendsMain(item.id, main);
  const edited =
    Object.keys(fields).length === 0
      ? contact
      : await edit(item, contact, fields, session);
  const held = new Set(edited.groups);
  const placed = await place(change, edited, held, context, session).catch(
    (error: unknown) => {
      throw withLabels(answerFor(error, item), held);
    },
  );
  session.answeredMain(item.id);
  return {
    ...answerOf(session, item, placed.contact, changed),
    ...(placed.connections !== undefined && {
      connections: placed.connections,
    }),
  };
}

// Labels go in several writes, so some can have landed before one failed.
function withLabels(met: unknown, held: Iterable<string>): unknown {
  if (!(met instanceof Unreachable)) return met;
  const { message, retryAt, scope } = met;
  return new Unreachable(message, {
    ...(retryAt !== undefined && { retryAt }),
    ...(scope !== undefined && { scope }),
    connections: connectionsTo(held),
  });
}

async function edit(
  item: Item,
  contact: Contact,
  fields: Json,
  session: Session,
): Promise<Contact> {
  const { api } = session;
  try {
    return session.wrote(await api.edit(contact, fields));
  } catch (error) {
    if (!(error instanceof GoogleError) || error.status !== 400) throw error;
    // Google answers the same to a contact changed since and to a value it
    // refuses, so only the contact tells which.
    const now = await api.contact(contact.id);
    if (now?.etag === contact.etag) throw error;
    throw now === undefined ? noLongerHeld(item) : changedSince(item);
  }
}

/** Makes a restored row again where Google has none. `true` only where it did. */
export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  const { item } = change;
  return guarded(item, async () => {
    const session = await sessionFor(context, writing);
    const { api } = session;
    const held = context.outbound.get(item.id);
    if (held !== undefined) {
      if (!held.acknowledged) await settle(held, context, session);
      return true;
    }
    const link = linkOf(item);
    if (link === undefined) return false;
    session.keeps(link, false);
    const isGroup = item.type === groupType;
    // Google can still answer for a label just deleted.
    if (
      !session.memory.goneGroups.has(link) &&
      !(await session.isGone(() =>
        isGroup ? api.group(link) : api.contact(link),
      ))
    ) {
      // The row took nothing that Google sent while it was in the bin.
      if (!isGroup) session.askAgain(link);
      return false;
    }
    await create(change, context, session);
    return true;
  });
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
