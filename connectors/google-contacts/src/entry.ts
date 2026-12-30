import type { Entry, Item } from "@withmarfa/connector";
import type { Contact, Group } from "./api.js";
import {
  finerFields,
  isSame,
  organizationFields,
  originalOf,
  showContact,
} from "./contact.js";
import type { Session } from "./session.js";

export const pageOf = (id: string): string =>
  `https://contacts.google.com/person/${id}`;

export function personEntry(account: string, contact: Contact): Entry {
  const { google, id, updated } = contact;
  return {
    source_id: `${account}:${id}`,
    changed_at: updated,
    properties: {
      contact_id: id,
      ...showContact(google),
      contact_url: pageOf(id),
      updated_in_google_at: updated,
      original_values: originalOf(google) ?? null,
    },
  };
}

export function groupEntry(account: string, group: Group): Entry {
  const { builtIn, id, title, updated } = group;
  return {
    source_id: `${account}:${id}`,
    ...(updated !== undefined && { changed_at: updated }),
    ...(builtIn && {
      readOnlyReason:
        "This is one of Google's own labels, which only Google Contacts can change.",
    }),
    properties: { group_id: id, title, built_in: builtIn },
  };
}

/**
 * What a write answers. A field that Google holds other than as it was sent,
 * such as a list that was merged, is answered as sent, and the next run reads
 * the contact again, so that Google's comes to the row as a change of its own.
 */
export function answerOf(
  session: Session,
  item: Item,
  contact: Contact,
  sent: Iterable<string>,
): Entry {
  const entry = personEntry(session.account, contact);
  const unheld = finerFields(item.properties, entry.properties);
  const changed = [...sent].filter(
    (field) =>
      !unheld.includes(field) &&
      !isSame(item.properties[field], entry.properties[field]),
  );
  if (changed.length === 0) return entry;
  // One sent as another organization may be Google's main one.
  if (changed.some((field) => organizationFields.includes(field)))
    changed.push(...organizationFields);
  session.askAgain(contact.id);
  const properties = {
    ...entry.properties,
    ...Object.fromEntries(
      changed.map((field) => [field, item.properties[field] ?? null]),
    ),
  };
  Reflect.deleteProperty(properties, "updated_in_google_at");
  return { ...entry, properties };
}
