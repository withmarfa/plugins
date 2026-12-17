import {
  Declined,
  type Change,
  type Deleting,
  type Entry,
  type PreflightContext,
} from "@withmarfa/connector";
import { personType, type Settings } from "./config.js";
import { holdsMore, restoredContact } from "./contact.js";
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
    if (!isAsRead(item, contact)) {
      if (kind === "purged")
        throw new Declined(
          `Google Contacts still holds ${named(item)}, which was deleted for good in Marfa: it changed there since Marfa last read it. Delete it in Google Contacts if you don't want it.`,
        );
      if (holdsMore(contact.google, restoredContact(item.properties)))
        throw new Declined(
          `Marfa doesn't delete ${named(item)} in Google Contacts: it changed there since Marfa last read it, so Marfa couldn't bring it back whole. Restore it, and delete it again.`,
        );
    }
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
    session.seen.deleting.add(link);
    trashed.set(link, kind === "trashed");
  }
  if (trashed.size === 0) return;
  const held = await session.api.batch([...trashed.keys()]);
  const deletes = [...trashed].flatMap(([id, inBin]): Deleting[] =>
    held.get(id) === undefined ? [] : [{ id, trashed: inBin }],
  );
  if (deletes.length === 0) return;
  context.holdDeletes({
    vendor: "Google Contacts",
    things: "contacts",
    from: [
      { where: "in Google Contacts", size: await session.api.count(), deletes },
    ],
  });
}
