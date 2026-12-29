import { isDeepStrictEqual } from "node:util";
import type {
  Change,
  Entry,
  Item,
  JsonValue,
  OutboundIntent,
  OutboundJournal,
  Tombstone,
} from "./define.js";

/** A delete in the outbound journal, with whatever else the connector needs to send it again. */
export interface JournaledDelete {
  readonly op: "delete";
  /** The item's version at the vendor right before the delete, or `null` once the vendor has refused it. */
  readonly version: string | null;
  readonly [name: string]: JsonValue;
}

interface Journal {
  readonly outbound: OutboundJournal;
}

/** The delete an intent holds; `undefined` for any other write. */
export function journaledDelete(
  held: Pick<OutboundIntent, "request"> | undefined,
): JournaledDelete | undefined {
  const request = held?.request as Partial<JournaledDelete> | null | undefined;
  return request?.op === "delete" &&
    (request.version === null || typeof request.version === "string")
    ? (request as JournaledDelete)
    : undefined;
}

/** Whether an intent is that of a trash or purge, and not of a create or remake that one overtook. */
export function isDeleteIntent({
  change: { kind },
}: Pick<OutboundIntent, "change">): boolean {
  return kind === "trashed" || kind === "purged";
}

/** Whether an intent holds a delete that may have landed, since the vendor neither took nor refused it. */
export function isUnansweredDelete(
  held: Pick<OutboundIntent, "request"> | undefined,
): boolean {
  return typeof journaledDelete(held)?.version === "string";
}

/**
 * The deletes that got no answer. Before a delete that changes other items, such
 * as that of the collection they are in, check that none of theirs is among
 * these: the change would read as a restore, and the item would stay.
 */
export function unansweredDeletes({ outbound }: Journal): OutboundIntent[] {
  return outbound.pending().filter(isUnansweredDelete);
}

/**
 * Whether the vendor holds the item live at another version than right before a delete that got no answer.
 *
 * Someone restored or changed it since, so don't delete it. Settle its trash
 * with an entry as if the delete had landed, whose `changed_at` is the live
 * item's, and see that the next read gives the kit the item, so its row leaves
 * the bin. Throw `Declined` for its purge.
 */
export function isBackSince(
  held: Pick<OutboundIntent, "request"> | undefined,
  version: string,
): boolean {
  return isUnansweredDelete(held) && journaledDelete(held)?.version !== version;
}

/**
 * Whether an item that a person put in the bin a second time was brought back at the
 * vendor since, by when the live item last changed there. The later act stands, so
 * don't delete it: go on as where `isBackSince`. Read the item right before.
 */
export function isBackAfterTrash(
  { kind, delivered, item }: Pick<Change, "kind" | "delivered" | "item">,
  changedAt: string | undefined,
): boolean {
  return (
    kind === "trashed" &&
    delivered === true &&
    Date.parse(changedAt ?? "") > Date.parse(item.trashed_at ?? "")
  );
}

/**
 * Keeps a delete in the outbound journal with the item's version, then sends it.
 *
 * Read the item right before, on each try, and don't call this where
 * `isBackSince`. An error for which `isRefused` answers `true` proves that the
 * vendor deleted nothing, so the next try takes the version it finds. End every
 * trash and purge with `settleDelete`.
 */
export async function sendDelete<T>(
  change: Change,
  { outbound }: Journal,
  wanted: Omit<JournaledDelete, "op"> & { readonly version: string },
  {
    send,
    isRefused,
  }: { send: () => Promise<T>; isRefused: (error: unknown) => boolean },
): Promise<T> {
  const { id } = change.item;
  const intentOf = (version: string | null) => ({
    request: { ...wanted, op: "delete", version },
    baseline: null,
  });
  const next = intentOf(wanted.version);
  let held = outbound.get(id);
  if (held === undefined) held = await outbound.save(change, next);
  else if (!isDeepStrictEqual(held.request, next.request))
    held = await outbound.advance(id, held.token, next);
  try {
    return await send();
  } catch (error) {
    if (isRefused(error))
      await outbound.advance(id, held.token, intentOf(null));
    throw error;
  }
}

/**
 * The other items in Marfa, in every state, that hold one of these links. Ask right
 * before a trash or purge deletes what a create without an answer may have made:
 * what is found by comparing can be another item's.
 */
export async function otherHolders(
  item: Item,
  links: readonly string[],
  {
    inspect,
  }: {
    readonly inspect: (
      type: string,
      by: { links: readonly string[] },
    ) => Promise<{ items: Item[]; tombstones: Tombstone[] }>;
  },
): Promise<Item[]> {
  if (links.length === 0) return [];
  const { items } = await inspect(item.type, { links });
  return items.filter(({ id }) => id !== item.id);
}

/** Acknowledges what the journal holds for a trash or purge, if anything, and answers `answer`. */
export async function settleDelete(
  { item: { id } }: Change,
  { outbound }: Journal,
  answer?: Entry,
): Promise<Entry | undefined> {
  const held = outbound.get(id);
  if (held?.acknowledged === false)
    await outbound.acknowledge(id, held.token, answer);
  return answer;
}
