import {
  Declined,
  isBackSince,
  isDeleteIntent,
  sendDelete,
  settleDelete,
  type Change,
  type Deleting,
  type Entry,
  type Item,
  type OutboundIntent,
  type PreflightContext,
} from "@withmarfa/connector";
import { didNothing } from "@withmarfa/google";
import { isLabel, type Contact } from "./api.js";
import { inCollection, personType, type Settings } from "./config.js";
import {
  holdsMore,
  isSame,
  restoredContact,
  singleFields,
  type Properties,
} from "./contact.js";
import { pageOf, personEntry } from "./entry.js";
import { contactEntry, heldOf } from "./groups.js";
import {
  hasReadTime,
  isAsRead,
  linkOf,
  named,
  type Session,
  type WriteContext,
} from "./session.js";

const why = {
  back: "it was restored or changed there after Marfa deleted it",
  changed: "it changed there since Marfa last read it",
  more: "Marfa may not have held all of it",
} as const;

/**
 * Deletes the contact, which Google keeps in its Trash for 30 days. The row is
 * then all that can bring it back, so one that holds something the row doesn't
 * stays, and so does one changed since its row was purged.
 */
export async function removePerson(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const isPurge = kind === "purged";
  // The row is gone, so its contact's page is what finds it.
  const stays = (reason: keyof typeof why): Declined => {
    session.keeps(link, false);
    return new Declined(
      `Google Contacts still holds a contact that was deleted for good in Marfa: ${why[reason]}. Delete it in Google Contacts if you don't want it: ${pageOf(link)}`,
    );
  };
  const contact = await session.api.contact(link);
  const isBack =
    contact !== undefined &&
    isBackSince(context.outbound.get(item.id), contact.etag);
  if (isBack) {
    if (isPurge) throw stays("back");
    session.askAgain(link);
  } else if (contact !== undefined) {
    if (isPurge && hasReadTime(item) && !isAsRead(item, contact))
      throw stays("changed");
    const lacks = await lacking(item, contact, context, session);
    if (isPurge) {
      if (lacks !== undefined || session.isKept(link)) throw stays("more");
    } else {
      session.keeps(link, lacks !== undefined);
      if (lacks !== undefined)
        throw new Declined(
          `Marfa doesn't delete ${named(item)} in Google Contacts. ${lacks}`,
        );
      const kept = await heldOf(item, session.seen.gone ?? [], context);
      const listed = await session.groups();
      await context.keepBeforeTrash(item, undefined, {
        ...contactEntry(session.account, contact, listed, kept),
        keep: ["image_url"],
      });
    }
    await sendDelete(
      change,
      context,
      { version: contact.etag },
      { send: () => session.api.remove(link), isRefused: didNothing },
    );
    session.memory.deleted(link);
  }
  if (isPurge) {
    session.answeredMain(item.id);
    session.keeps(link, false);
  }
  // A contact recovered from Google's Trash brings its row back, and the
  // delete itself must not read as a change that does.
  return settleDelete(change, context, {
    source_id: `${session.account}:${link}`,
    properties: { contact_id: link },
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

/** Why the row isn't enough to make the contact again, or `undefined` where it is. */
async function lacking(
  item: Item,
  contact: Contact,
  context: WriteContext,
  session: Session,
): Promise<string | undefined> {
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
    return "Your mapping leaves out some of what Google holds of it, so Marfa couldn't bring it back whole. Delete it in Google Contacts if you don't want it.";
  const row: Record<string, unknown> = { ...item.properties };
  // Google has nothing new, so where a single value differs, a person changed it
  // in Marfa just before the trash, and a restore brings theirs.
  if (isAsRead(item, contact))
    for (const field of singleFields)
      if (!isSame(row[field], null)) row[field] = inGoogle[field];
  return lost(row) || (await gotLabel(item, contact, context, session))
    ? "Google holds details of it that Marfa doesn't, so Marfa couldn't bring it back whole. Restore it, let the next run bring the two together, and delete it again."
    : undefined;
}

export async function holdDeletes(
  changes: readonly Change[],
  context: PreflightContext<Settings>,
  session: Session,
): Promise<void> {
  const trashed = new Map<string, boolean>();
  const sent = new Map<string, OutboundIntent>();
  for (const { item, kind } of changes) {
    const link = linkOf(item);
    if (item.type !== personType || link === undefined) continue;
    if (kind === "purged" && session.isKept(link)) continue;
    const pending = context.outbound.get(item.id);
    if (pending !== undefined) {
      if (!isDeleteIntent(pending)) continue;
      sent.set(link, pending);
    }
    trashed.set(link, kind === "trashed");
  }
  if (trashed.size === 0) return;
  const held = await session.api.batch([...trashed.keys()]);
  const deletes = [...trashed].flatMap(([id, inBin]): Deleting[] => {
    const contact = held.get(id);
    const stays =
      contact === undefined
        ? held.has(id)
        : isBackSince(sent.get(id), contact.etag);
    return stays ? [] : [{ id, trashed: inBin }];
  });
  if (deletes.length === 0) return;
  context.holdDeletes({
    vendor: "Google Contacts",
    things: "contacts",
    from: [{ where: "you have", size: await session.api.count(), deletes }],
  });
}
