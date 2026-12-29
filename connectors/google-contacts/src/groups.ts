import {
  Declined,
  Refused,
  sendDelete,
  settleDelete,
  unansweredDeletes,
  Unreachable,
  type Change,
  type Entry,
  type Item,
} from "@withmarfa/connector";
import { didNothing, GoogleError } from "@withmarfa/google";
import {
  isLabel,
  myContacts,
  starred,
  type Contact,
  type Group,
} from "./api.js";
import { groupType, inCollection, personType } from "./config.js";
import { groupEntry, personEntry } from "./entry.js";
import {
  linkOf,
  named,
  noLongerHeld,
  textOf,
  type Session,
  type WriteContext,
} from "./session.js";

// How often a contact may join a group that is being deleted before it waits.
const mostRounds = 3;
const longestTitle = 1_000;

type Connections = NonNullable<Entry["connections"]>;

export function connectionsTo(groups: Iterable<string>): Connections {
  return {
    [inCollection]: [...new Set(groups)].map((id) => ({
      type: groupType,
      id,
    })),
  };
}

/**
 * What a read says of a contact, but for its photo. `kept` are the labels that
 * Google has deleted and Marfa still connects it to.
 */
export function contactEntry(
  account: string,
  contact: Contact,
  listed: ReadonlyMap<string, Group>,
  kept: Iterable<string> = [],
): Entry {
  const labels = contact.groups.filter((id) => {
    const group = listed.get(id);
    return group !== undefined && isLabel(group);
  });
  return {
    ...personEntry(account, contact),
    favorite: contact.groups.includes(starred),
    connections: connectionsTo([...labels, ...kept]),
  };
}

const linksOf = (items: readonly Item[] | undefined): string[] =>
  (items ?? []).flatMap((one) => linkOf(one) ?? []);

/**
 * The groups Google lists among those just connected. One that is gone gets its
 * people back when it is made again.
 */
export async function joined(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<{ groups: string[]; refused: boolean }> {
  const listed = await session.groups();
  const found = linksOf(change.connections?.[inCollection]?.added).flatMap(
    (id) => listed.get(session.seen.remade.get(id) ?? id) ?? [],
  );
  return {
    groups: found.flatMap((one) => (one.builtIn ? [] : [one.id])),
    refused: tellBuiltIn(
      change.item,
      found.filter((one) => one.builtIn),
      context,
    ),
  };
}

function tellBuiltIn(
  item: Item,
  groups: readonly Group[],
  context: WriteContext,
): boolean {
  if (groups.length === 0) return false;
  context.log.condition(
    `google-contacts-label:${item.id}`,
    `Only Google Contacts can add or remove its own label ${groups.map((one) => `"${one.title}"`).join(" or ")}, so ${named(item)} keeps the labels it has there.`,
  );
  return true;
}

/**
 * Puts the contact in the groups and the star as Marfa has them. Answers the
 * contact as it is then, and every group it is in where Marfa's were not taken.
 * `held` holds the groups it is in after each write that Google took.
 */
export async function place(
  change: Change,
  contact: Contact,
  held: Set<string>,
  context: WriteContext,
  session: Session,
): Promise<{ contact: Contact; connections?: Connections }> {
  const { api } = session;
  const { favorite, item } = change;
  const { id } = contact;
  const listed = await session.groups();
  const joining = await joined(change, context, session);
  const leaving = linksOf(change.connections?.[inCollection]?.removed).flatMap(
    (one) => listed.get(one) ?? [],
  );
  const refused =
    tellBuiltIn(
      item,
      leaving.filter((one) => one.builtIn),
      context,
    ) || joining.refused;
  const join = async (group: string): Promise<void> => {
    if (held.has(group)) return;
    await session.settling(() => api.join(group, [id]));
    held.add(group);
  };
  for (const group of joining.groups) await join(group);
  if (favorite === true) await join(starred);
  for (const group of [
    ...leaving.flatMap((one) => (one.builtIn ? [] : [one.id])),
    ...(favorite === false ? [starred] : []),
  ]) {
    if (!held.has(group)) continue;
    // Google takes no contact out of its last group.
    if ([...held].every((one) => one === group || one === starred))
      await join(myContacts);
    await session.settling(() => api.leave(group, id));
    held.delete(group);
  }
  let now = contact;
  if (
    held.size !== contact.groups.length ||
    contact.groups.some((one) => !held.has(one))
  ) {
    const read = await api.contact(id);
    if (read === undefined) throw noLongerHeld(item);
    now = session.wrote(read);
  }
  if (!refused) return { contact: now };
  return {
    contact: now,
    connections: connectionsTo([
      ...now.groups.filter((one) => {
        const group = listed.get(one);
        return group !== undefined && isLabel(group);
      }),
      ...(await goneGroupsOf(item, context, session)),
    ]),
  };
}

async function goneGroupsOf(
  item: Item,
  context: WriteContext,
  session: Session,
): Promise<string[]> {
  const { gone } = session.seen;
  if (gone === undefined)
    throw new Unreachable(
      `${named(item)} waits until the labels in Google Contacts are read`,
    );
  return (await heldOf(item, gone, context)) ?? [];
}

/**
 * Those of the groups that Marfa connects the row to, or `undefined` where the
 * owner's mapping dropped the connection, so Marfa holds nobody's groups.
 */
export async function heldOf(
  item: Item,
  groups: Iterable<string>,
  context: WriteContext,
): Promise<string[] | undefined> {
  const found: string[] = [];
  for (const id of groups) {
    const people = await context.linked(
      personType,
      inCollection,
      { type: groupType, id },
      { rows: "all", state: "any" },
    );
    if (people === undefined) return undefined;
    if (people.rows.some((one) => one.id === item.id)) found.push(id);
  }
  return found;
}

export function titleFor(item: Item): string {
  const title = textOf(item, "title");
  if (title === undefined)
    throw new Refused("A label in Google Contacts needs a name");
  if (title.length > longestTitle)
    throw new Refused(
      `The label ${named(item)} has a name of ${String(title.length)} characters, and Google Contacts takes ${String(longestTitle)}`,
    );
  return title;
}

export function isTaken(error: unknown): boolean {
  return error instanceof GoogleError && error.status === 409;
}

export function taken(item: Item): Refused {
  return new Refused(
    `Google Contacts takes each label name once, and it already has another ${named(item)}`,
  );
}

const builtInStays =
  "it's one of Google's own labels, which can't be renamed or deleted.";

export async function renameGroup(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item } = change;
  if (!change.changed.has("title")) return undefined;
  const title = titleFor(item);
  // Google takes a stale etag for a group (People API, live check 2026-12-17),
  // so it is read again right before.
  const now = await session.api.group(link);
  if (now === undefined) throw noLongerHeld(item);
  if (now.builtIn)
    throw new Declined(`Marfa doesn't rename ${named(item)}: ${builtInStays}`);
  context.holdIfMoved(change, groupEntry(session.account, now));
  let group = now;
  if (now.title !== title)
    try {
      group = await session.api.renameGroup(now, title);
    } catch (error) {
      throw isTaken(error) ? taken(item) : error;
    }
  session.seen.groups?.set(link, group);
  return groupEntry(session.account, group);
}

/**
 * Google deletes for good, and not into its Trash, every contact that deleting
 * a group leaves in none, even when told to keep them (People API, live check
 * 2026-12-17). So everyone in it is put in `myContacts` first, and the delete
 * goes the moment a read shows nobody new. It is never sent again by itself.
 */
export async function deleteGroup(
  link: string,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { api, memory, seen } = session;
  const deleting = new Map(
    unansweredDeletes(context).map(({ change: { item } }) => [
      linkOf(item),
      item,
    ]),
  );
  // Taken before the members are read, so that nothing waits after.
  await api.permitToDelete();
  const safe = new Set<string>();
  for (let round = 0; ; round += 1) {
    const members = await api.members(link);
    const fresh = members?.filter((one) => !safe.has(one)) ?? [];
    if (fresh.length === 0) break;
    // Losing the label changes a contact, which would read as a restore of it.
    const waits = fresh.flatMap((one) => deleting.get(one) ?? [])[0];
    if (waits !== undefined)
      throw new Unreachable(
        `The label waits until Google has answered whether it deleted ${named(waits)}, who has it`,
      );
    if (round === mostRounds)
      throw new Unreachable(
        "Contacts keep getting a label that is being deleted, so the next run tries again",
      );
    await api.join(myContacts, fresh);
    for (const one of fresh) safe.add(one);
  }
  await api.deleteGroup(link);
  memory.goneGroups.add(link);
  seen.groups?.delete(link);
  seen.gone = new Set([...(seen.gone ?? []), link]);
}

export async function removeGroup(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const group = (await session.groups()).get(link);
  if (group?.builtIn === true)
    throw new Declined(
      `Marfa doesn't delete ${named(change.item)}: ${builtInStays}`,
    );
  // A deleted label never comes back, so its ID says all a version would.
  await sendDelete(
    change,
    context,
    { version: link },
    { send: () => deleteGroup(link, context, session), isRefused: didNothing },
  );
  await settleDelete(change, context);
  return undefined;
}
