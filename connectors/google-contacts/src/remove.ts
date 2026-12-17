import {
  Declined,
  type Change,
  type Deleting,
  type Entry,
  type Item,
  type PreflightContext,
} from "@withmarfa/connector";
import type { Contact } from "./api.js";
import { personType, type Settings } from "./config.js";
import {
  holdsMore,
  isSame,
  restoredContact,
  singleFields,
  type Properties,
} from "./contact.js";
import { personEntry } from "./entry.js";
import { isAsRead, linkOf, named, type Session } from "./session.js";

/**
 * Deletes the contact, which Google keeps in its Trash for 30 days. The row is
 * then all that can bring it back, so one that holds something the row doesn't
 * stays, and so does one changed since its row was purged.
 */
export async function removePerson(
  { item, kind }: Change,
  link: string,
  session: Session,
): Promise<Entry> {
  const contact = await session.api.contact(link);
  if (contact !== undefined) {
    if (kind !== "purged") mustBringBack(item, contact, session);
    else if (!isAsRead(item, contact))
      throw new Declined(
        `Google Contacts still holds ${named(item)}, which was deleted for good in Marfa: it changed there since Marfa last read it. Delete it in Google Contacts if you don't want it.`,
      );
    await session.api.remove(link);
    session.memory.deleted(link);
  }
  // A contact recovered from Google's Trash brings its row back, and the
  // delete itself must not read as a change that does.
  return {
    source_id: `${session.account}:${link}`,
    properties: { contact_id: link },
  };
}

function mustBringBack(item: Item, contact: Contact, session: Session): void {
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
    )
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
  if (lost(row))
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
