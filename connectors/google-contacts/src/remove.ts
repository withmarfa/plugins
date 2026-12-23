import {
  Declined,
  type Change,
  type Deleting,
  type Entry,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import { noteDelete, wasDeleted } from "@withmarfa/google";
import { isLabel, starred, type Contact } from "./api.js";
import { inCollection, personType, type Settings } from "./config.js";
import {
  holdsMore,
  isSame,
  restoredContact,
  singleFields,
  type Properties,
} from "./contact.js";
import { personEntry } from "./entry.js";
import { heldOf } from "./groups.js";
import {
  isAsRead,
  linkOf,
  named,
  type Session,
  type WriteContext,
} from "./session.js";

/**
 * Deletes the contact, which Google keeps in its Trash for 30 days. The row is
 * then all that can bring it back, so one that holds something the row doesn't
 * stays, and so does one changed since its row was purged.
 */
export async function removePerson(
  { item, kind }: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const contact = await session.api.contact(link);
  if (contact !== undefined) {
    if (kind !== "purged") await mustBringBack(item, contact, context, session);
    else if (
      wasDeleted(item, context.state) ||
      (!isAsRead(item, contact) && isEdited(item, contact, context))
    )
      throw new Declined(
        `Google Contacts still holds ${named(item)}, which was deleted for good in Marfa: it changed there since Marfa last read it. Delete it in Google Contacts if you don't want it.`,
      );
    await session.api.remove(link);
    session.memory.deleted(link);
  }
  if (kind === "purged") session.answeredMain(item.id);
  else noteDelete(item, contact !== undefined, context.state);
  // A contact recovered from Google's Trash brings its row back, and the
  // delete itself must not read as a change that does.
  return (
    contact && {
      ...personEntry(session.account, contact),
      properties: { contact_id: link },
    }
  );
}

/** Whether a person changed the contact, and not just its labels or photo. */
function isEdited(
  item: Item,
  contact: Contact,
  context: WriteContext,
): boolean {
  const entry = personEntry("", contact);
  const { image_url } = item.properties;
  return context.isEdited(item, {
    ...entry,
    favorite: contact.groups.includes(starred),
    properties: { ...entry.properties, image_url },
  });
}

async function labelsOf(contact: Contact, session: Session): Promise<string[]> {
  const listed = await session.groups();
  return contact.groups.filter((id) => {
    const group = listed.get(id);
    return group !== undefined && isLabel(group);
  });
}

/** Whether the contact got a label in Google since Marfa read it. */
async function gotLabel(
  item: Item,
  contact: Contact,
  context: WriteContext,
  session: Session,
): Promise<boolean> {
  if (isAsRead(item, contact)) return false;
  const labels = await labelsOf(contact, session);
  const held = await heldOf(item, labels, context);
  return held === undefined || held.length < labels.length;
}

async function mustBringBack(
  item: Item,
  contact: Contact,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { written } = session.seen;
  const { google } = contact;
  const inGoogle = personEntry(session.account, contact).properties;
  const lost = (row: Properties): boolean =>
    holdsMore(google, restoredContact(row));
  const isMapped = (field: string): boolean => written?.has(field) !== false;
  if (
    lost(
      Object.fromEntries(
        Object.entries(inGoogle).filter(([field]) => isMapped(field)),
      ),
    ) ||
    (context.drops(personType, inCollection) &&
      (await labelsOf(contact, session)).length > 0)
  )
    throw new Declined(
      `Marfa doesn't delete ${named(item)} in Google Contacts. Your mapping leaves out some of what Google holds of it, so Marfa couldn't bring it back whole. Delete it in Google Contacts if you don't want it.`,
    );
  const row: Record<string, unknown> = { ...item.properties };
  // Google has nothing new, so where a single value differs, a person changed it
  // in Marfa just before the trash, and a restore brings theirs.
  if (isAsRead(item, contact))
    for (const field of singleFields)
      if (!isSame(row[field], null)) row[field] = inGoogle[field];
  if (lost(row) || (await gotLabel(item, contact, context, session)))
    throw new Declined(
      `Marfa doesn't delete ${named(item)} in Google Contacts. Google holds details of it that Marfa doesn't, so Marfa couldn't bring it back whole. Restore it, let the next run bring the two together, and delete it again.`,
    );
}

export async function holdDeletes(
  changes: readonly Change[],
  context: PreflightContext<Settings>,
  session: Session,
): Promise<void> {
  const trashed = new Map<string, boolean>();
  for (const { item, kind } of changes) {
    const link = linkOf(item);
    if (
      item.type !== personType ||
      link === undefined ||
      context.outbound.get(item.id) !== undefined
    )
      continue;
    trashed.set(link, kind === "trashed");
  }
  if (trashed.size === 0) return;
  const held = await session.api.batch([...trashed.keys()]);
  const deletes = [...trashed].flatMap(([id, inBin]): Deleting[] =>
    held.has(id) && held.get(id) === undefined ? [] : [{ id, trashed: inBin }],
  );
  if (deletes.length === 0) return;
  context.holdDeletes({
    vendor: "Google Contacts",
    things: "contacts",
    from: [{ where: "you have", size: await session.api.count(), deletes }],
  });
}
