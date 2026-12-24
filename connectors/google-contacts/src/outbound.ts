import { randomUUID } from "node:crypto";
import {
  Declined,
  isBackSince,
  journaledDelete,
  Refused,
  sendDelete,
  settleDelete,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
} from "@withmarfa/connector";
import { didNothing, GoogleError } from "@withmarfa/google";
import { marked, starred, type Group } from "./api.js";
import { groupType, inCollection, personType } from "./config.js";
import { changedSinceMade, filled, restoredContact } from "./contact.js";
import { answerOf } from "./entry.js";
import { deleteGroup, isTaken, joined, taken, titleFor } from "./groups.js";
import { isJson, items, text, type Json } from "./json.js";
import { linkOf, named, type Session, type WriteContext } from "./session.js";

const minuteMs = 60_000;

/** A create is kept by the marker that what it makes carries in Google. */
type Step =
  | { readonly op: "create"; readonly marker: string }
  /** A group made again, whose people are yet to be put back. */
  | { readonly op: "fill"; readonly group: string };

export function stepOf({ change, request }: OutboundIntent): Step {
  const from = isJson(request) ? request : undefined;
  const marker = text(from, "marker");
  const group = text(from, "group");
  // A trash that overtook the create keeps the marker beside its delete.
  const op = from?.["op"];
  if ((op === "create" || op === "delete") && marker !== undefined)
    return { op: "create", marker };
  if (from?.["op"] === "fill" && group !== undefined)
    return { op: "fill", group };
  throw new Refused(
    `The write kept for ${named(change.item)} is not one this connector makes`,
  );
}

const intent = (step: Step): { request: JsonValue; baseline: JsonValue } => ({
  request: step,
  baseline: null,
});

async function bodyFor(
  change: Change,
  marker: string,
  context: WriteContext,
  session: Session,
): Promise<Json> {
  const body = restoredContact(change.item.properties, change.changed);
  const { groups } = await joined(change, context, session);
  return {
    ...body,
    clientData: [...items(body, "clientData"), marked(marker)],
    memberships: [
      ...groups,
      ...(change.favorite === true ? [starred] : []),
    ].map((id) => ({
      contactGroupMembership: {
        contactGroupResourceName: `contactGroups/${id}`,
      },
    })),
  };
}

export async function create(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const marker = randomUUID();
  // What Google can't take is refused before it is kept.
  if (change.item.type === groupType) titleFor(change.item);
  else restoredContact(change.item.properties, change.changed);
  const held = await context.outbound.save(
    change,
    intent({ op: "create", marker }),
  );
  return send(held, marker, context, session);
}

/** Goes on with a write an earlier try sent, or may have. */
export async function settle(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const step = stepOf(held);
  const { item } = held.change;
  if (step.op === "fill") {
    // A run that stopped right after the link was written didn't keep it as the
    // connector's own, and the kit puts back one it doesn't know.
    await context.setLink(item, step.group);
    return fill(held, step.group, context, session);
  }
  if (held.requestNotApplied === true) {
    await context.outbound.prepareRetry(item.id, held.token);
  } else if (item.type === groupType) {
    const group = await markedGroup(step.marker, session);
    if (group !== undefined) return made(held, group, context, session);
  } else {
    const [id] = await session.api.contactsMarked(step.marker);
    if (id !== undefined) {
      await context.setLink(item, id);
      session.askAgain(id);
      return heard(held, context);
    }
  }
  return send(held, step.marker, context, session);
}

/**
 * Ends a create with no answer. What it made may have been edited in Google
 * since, and what Google holds otherwise then reads in as a change of Google's.
 */
async function heard(
  { change, token }: OutboundIntent,
  context: WriteContext,
): Promise<undefined> {
  await context.outbound.acknowledge(change.item.id, token);
  return undefined;
}

async function markedGroup(
  marker: string,
  session: Session,
): Promise<Group | undefined> {
  const groups = await session.relist();
  return [...groups.values()].find((one) => one.marker === marker);
}

async function send(
  held: OutboundIntent,
  marker: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { change, token } = held;
  const { item } = change;
  const { api, memory } = session;
  if (item.type === groupType) {
    const group = await sent(createGroup(item, marker, session), session);
    return made(held, group, context, session);
  }
  const body = await bodyFor(change, marker, context, session);
  const contact = session.wrote(
    await sent(
      session.settling(() => api.create(body)),
      session,
    ),
  );
  memory.makes(contact.id, session.now());
  await context.setLink(item, contact.id);
  const answer = answerOf(session, item, contact, filled(item.properties));
  await context.outbound.acknowledge(item.id, token, answer);
  session.answeredMain(item.id);
  return answer;
}

// Google makes nothing of a request it turns away for coming too fast. It
// doesn't say how long to wait, and counts by the minute (People API, live
// check 2026-12-17).
async function sent<T>(work: Promise<T>, session: Session): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (
      !(error instanceof GoogleError) ||
      error.kind !== "passing" ||
      error.status !== 429
    )
      throw error;
    throw new Unreachable(error.message, {
      retryAt:
        error.retryAt ?? new Date(session.now() + minuteMs).toISOString(),
      requestNotApplied: true,
    });
  }
}

async function createGroup(
  item: Item,
  marker: string,
  session: Session,
): Promise<Group> {
  try {
    return await session.api.createGroup(titleFor(item), marker);
  } catch (error) {
    if (!isTaken(error)) throw error;
    const group = await markedGroup(marker, session);
    if (group === undefined) throw taken(item);
    return group;
  }
}

async function made(
  held: OutboundIntent,
  group: Group,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item, kind } = held.change;
  (await session.groups()).set(group.id, group);
  session.memory.makes(group.id, session.now());
  await context.setLink(item, group.id);
  if (kind !== "restored") return heard(held, context);
  const before = linkOf(item);
  if (before !== undefined) session.seen.remade.set(before, group.id);
  const next = await context.outbound.advance(
    item.id,
    held.token,
    intent({ op: "fill", group: group.id }),
  );
  return fill(next, group.id, context, session);
}

/**
 * Puts back in a group made again everyone whom Marfa still connects to it,
 * archived people too.
 */
async function fill(
  held: OutboundIntent,
  id: string,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const people = await context.linked(
    personType,
    inCollection,
    { type: groupType, id },
    { rows: "all", state: "any" },
  );
  if (people === undefined) {
    context.log.condition(
      `google-contacts-label:${held.change.item.id}`,
      `The label ${named(held.change.item)} was made again in Google Contacts without its people, since your mapping of labels keeps no record of who has them. Add it to them in Google Contacts.`,
    );
    return heard(held, context);
  }
  const group =
    (await session.groups()).get(id) ?? (await session.api.group(id));
  // Deleted in Google before its people were back, so the read archives it.
  if (group === undefined && !session.memory.isNew(id, session.now()))
    return heard(held, context);
  await session.settling(() =>
    session.api.join(
      id,
      people.rows.flatMap((one) => linkOf(one) ?? []),
    ),
  );
  return heard(held, context);
}

/** A row binned before Google said whether it made it: what was made goes too. */
export async function overtaken(
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const step = stepOf(held);
  const { changed, item } = held.change;
  if (step.op === "fill") await deleteGroup(step.group, session);
  else if (held.requestNotApplied !== true) {
    if (item.type === groupType) {
      const group = await markedGroup(step.marker, session);
      if (group !== undefined) await deleteGroup(group.id, session);
    } else {
      const sent = restoredContact(item.properties, changed);
      for (const id of await session.api.contactsMarked(step.marker)) {
        const contact = await session.api.contact(id);
        if (contact === undefined) continue;
        const isBack =
          journaledDelete(held)?.["contact"] === id &&
          isBackSince(held, contact.etag);
        if (isBack || changedSinceMade(contact.google, sent))
          throw new Declined(
            `Google Contacts keeps ${named(item)}, which was deleted in Marfa before Google said it had made it: it ${isBack ? "was restored or changed there after Marfa deleted it" : "changed there after Marfa made it"}. It comes back to Marfa as a contact of its own. Delete that one if you don't want it.`,
          );
        await sendDelete(
          held.change,
          context,
          { version: contact.etag, contact: id, marker: step.marker },
          { send: () => session.api.remove(id), isRefused: didNothing },
        );
        session.memory.deleted(id);
      }
    }
  }
  await settleDelete(held.change, context);
  return undefined;
}
