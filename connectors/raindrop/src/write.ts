import {
  Declined,
  LinkTaken,
  Refused,
  SettingsRefused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type WatchContext,
} from "@withmarfa/connector";
import type { Pacer } from "@withmarfa/connector/pacer";
import {
  RaindropClient,
  RaindropFailed,
  trash,
  unsorted,
  type RaindropBookmark,
  type RaindropCollection,
  type RaindropHighlight,
  type RaindropUser,
} from "./client.js";
import {
  bookmarkOf,
  childOf,
  collectionOf,
  collectionType,
  coreColors,
  excerptOf,
  highlightOf,
  highlightType,
  inCollection,
  placementOf,
  raindropColors,
  spaceOf,
} from "./rows.js";
import {
  bookmarkMadeBy,
  collectionMadeBy,
  highlightsMadeBy,
  requestOf,
  sameCollection,
  type Kind,
  type Making,
  type Undoing,
} from "./journal.js";
import { progressOf } from "./progress.js";
import type { settings } from "./settings.js";

export type WriteContext = WatchContext<typeof settings>;

/** What a write needs from the connector: the shared pacer. */
export interface Writing {
  readonly pacerFor: (perMinute: number) => Pacer;
}

/** The most characters Raindrop keeps in each bookmark field. */
export const limits = { title: 1000, excerpt: 10_000, note: 10_000 } as const;

/** Tags Marfa keeps for itself, never sent to Raindrop as tags. */
const ownTags = new Set(["favorite", "conflicted-copy"]);

/** What a write needs of Raindrop, asked once for each context. */
interface Session {
  readonly client: RaindropClient;
  user(): Promise<RaindropUser>;
  account(): Promise<string>;
  /** The token's account, once checked against the one the connector keeps;
   *  throws where they differ, so no write reaches the wrong account. */
  checked(): Promise<string>;
  collections(): Promise<readonly RaindropCollection[]>;
  /** Forgets the collections, after a write that changes them. */
  forget(): void;
}

const sessions = new WeakMap<object, Session>();

/** Where the read keeps the account it first read. */
const keptAccount = "library";

function sessionFor(context: WriteContext, writing: Writing): Session {
  const found = sessions.get(context);
  if (found !== undefined) return found;
  const { env } = context;
  const client = new RaindropClient({
    base: env.raindrop_api_url,
    token: env.raindrop_token,
    signal: context.signal,
    pacer: writing.pacerFor(env.raindrop_requests_per_minute),
    waitUntil: context.waitUntil,
  });
  let user: Promise<RaindropUser> | undefined;
  let collections: Promise<RaindropCollection[]> | undefined;
  const session: Session = {
    client,
    user() {
      user ??= client.user();
      user.catch(() => (user = undefined));
      return user;
    },
    async account() {
      return String((await session.user())._id);
    },
    async checked() {
      const account = await session.account();
      const kept = progressOf(context.state.get(keptAccount)).account;
      if (kept !== undefined && kept !== account) {
        throw new SettingsRefused(
          `raindrop_token is for the Raindrop account ${account}, and this connector reads ${kept}, so nothing is changed; set the token of that account`,
        );
      }
      return account;
    },
    collections() {
      collections ??= client.collections();
      collections.catch(() => (collections = undefined));
      return collections;
    },
    forget() {
      collections = undefined;
    },
  };
  sessions.set(context, session);
  return session;
}

// --- Reading the row --------------------------------------------------------

function textOf(item: Item, key: string): string | undefined {
  const value = item.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** How a condition names the row: its title and Raindrop id. */
function named(item: Item): string {
  const title =
    textOf(item, "title") ?? textOf(item, "text")?.slice(0, 60) ?? item.id;
  const link =
    textOf(item, "raindrop_id") ??
    textOf(item, "collection_id") ??
    textOf(item, "highlight_id");
  return link === undefined ? `"${title}"` : `"${title}" (${link})`;
}

/** The Raindrop ids of the rows a connection names, in order. */
function linksOf(items: readonly Item[] | undefined, field: string): number[] {
  const ids: number[] = [];
  for (const one of items ?? []) {
    const id = Number(one.properties[field]);
    if (Number.isSafeInteger(id)) ids.push(id);
  }
  return ids;
}

/** Throws where the row was read from another Raindrop account than the
 *  token's, so nothing is changed in the wrong account. */
async function sameAccount(item: Item, session: Session): Promise<void> {
  const held = textOf(item, "raindrop_account");
  if (held === undefined) return;
  const account = await session.account();
  if (held !== account) {
    throw new SettingsRefused(
      `raindrop_token is for the Raindrop account ${account}, and ${named(item)} was read from ${held}, so nothing is changed; set the token of that account`,
    );
  }
}

// --- Errors -----------------------------------------------------------------

/** What a change throws for what went wrong at Raindrop. */
function answerFor(error: unknown): unknown {
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (!(error instanceof RaindropFailed)) return error;
  const { status } = error;
  if (status === undefined || status >= 500 || status === 429) {
    return new Unreachable(error.message);
  }
  return new Refused(error.message);
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw answerFor(error);
  }
}

function decline(item: Item, reason: string): Declined {
  return new Declined(
    `Marfa does not change ${named(item)} in Raindrop: ${reason}`,
  );
}

function gone(item: Item): Refused {
  return new Refused(
    `Raindrop no longer has ${named(item)}, so the change is not sent`,
  );
}

// --- Entry points -----------------------------------------------------------

/** Carries a change made in Marfa to Raindrop. */
export function carry(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  return guarded(() => carried(change, context, sessionFor(context, writing)));
}

/** Makes a restored row again where Raindrop no longer has it. */
export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean> {
  return guarded(() => remade(change, context, sessionFor(context, writing)));
}

function kindOf(item: Item): Kind {
  if (item.type === collectionType.id) return "collection";
  if (item.type === highlightType.id) return "highlight";
  return "bookmark";
}

const linkField: Record<Kind, string> = {
  bookmark: "raindrop_id",
  collection: "collection_id",
  highlight: "highlight_id",
};

async function carried(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const deleting = kind === "trashed" || kind === "purged";
  await session.checked();
  await sameAccount(item, session);
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    return deleting
      ? overtaken(held, change, context, session)
      : settle(held, change, context, session);
  }
  const what = kindOf(item);
  const link = textOf(item, linkField[what]);
  if (link === undefined) {
    // Every create is journaled first, so a trash with nothing held has
    // nothing to delete.
    return deleting ? undefined : create(change, context, session);
  }
  switch (what) {
    case "bookmark":
      return carriedBookmark(change, link, context, session);
    case "collection":
      return carriedCollection(change, link, session);
    case "highlight":
      return carriedHighlight(change, link, session);
  }
}

async function remade(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<boolean> {
  const { item } = change;
  await session.checked();
  await sameAccount(item, session);
  const held = context.outbound.get(item.id);
  if (held !== undefined) {
    await settle(held, change, context, session);
    return true;
  }
  const what = kindOf(item);
  const link = textOf(item, linkField[what]);
  if (link === undefined) return false;
  const { client } = session;
  switch (what) {
    case "bookmark": {
      if ((await client.bookmark(link)) !== undefined) return false;
      const target = await restoredTo(change, item, session);
      await make(
        change,
        await bookmarkMaking(item, target, session, change),
        context,
        session,
      );
      return true;
    }
    case "collection": {
      if ((await client.collection(link)) !== undefined) return false;
      await make(
        change,
        await collectionMaking(item, parentOf(change), session),
        context,
        session,
      );
      return true;
    }
    case "highlight": {
      const bookmark = bookmarkOfHighlight(change);
      if (bookmark === undefined) {
        throw decline(item, "it is on no bookmark Raindrop knows");
      }
      const found = await client.bookmark(bookmark);
      if (found === undefined) {
        throw decline(item, "Raindrop no longer has its bookmark");
      }
      if ((found.highlights ?? []).some((one) => one._id === link)) {
        return false;
      }
      await make(
        change,
        highlightMaking(item, bookmark, found),
        context,
        session,
      );
      return true;
    }
  }
}

// --- The journal ------------------------------------------------------------

function unknownRequest(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

/** Keeps the create in the outbound journal, then sends it. */
async function make(
  change: Change,
  making: Making,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const held = await context.outbound.save(change, {
    request: making,
    baseline: null,
  });
  return settle(held, change, context, session, true);
}

/**
 * Sends a journaled create, links the row to what it made and keeps that as
 * done. One kept before this call may have been sent with its answer lost,
 * so it first looks for what it made in Raindrop, which takes no idempotency
 * key; one Raindrop refused with a 429 made nothing, so it is sent again
 * without looking, with what Raindrop holds read again first.
 */
async function settle(
  held: OutboundIntent,
  change: Change,
  context: WriteContext,
  session: Session,
  fresh = false,
): Promise<Entry | undefined> {
  const { item } = held.change;
  const request = requestOf(held.request);
  if (request?.op !== "create") throw unknownRequest(item);
  if (held.acknowledged) return undefined;
  let found: Made | undefined;
  let sending = request;
  let token = held.token;
  if (held.requestNotApplied === true) {
    // Read first: a failed read leaves the journal saying the create was
    // never applied, so no later run looks for what it made.
    sending = await readBefore(request, session);
    await context.outbound.prepareRetry(item.id, token);
    const next = await context.outbound.advance(item.id, token, {
      request: sending,
      baseline: null,
    });
    token = next.token;
  } else if (!fresh) {
    found = await recovered(item, request, session);
    if (found !== undefined) {
      try {
        await context.setLink(item, found.id);
      } catch (error) {
        if (!(error instanceof LinkTaken)) throw error;
        // Another row holds it, so it may be the owner's, not this create's.
        throw unsure(item, request, [found.id]);
      }
    }
  }
  if (found === undefined) {
    found = await send(sending, session);
    await context.setLink(item, found.id);
  }
  const entry = found.entry;
  await context.outbound.acknowledge(item.id, token, entry);
  return entry;
}

/** What a create made: Raindrop's id for it and its entry. */
interface Made {
  readonly id: string;
  readonly entry: Entry;
}

/** Sends a create once. A 429 throws `Unreachable` marked as not applied,
 *  since the journal sends it again. */
async function send(request: Making, session: Session): Promise<Made> {
  const { client } = session;
  const account = await session.account();
  const once = { durable: false };
  switch (request.kind) {
    case "bookmark": {
      const made = await client.createBookmark(request.body, once);
      return { id: String(made._id), entry: bookmarkOf(made, account).entry };
    }
    case "collection": {
      const made = await client.createCollection(request.body, once);
      session.forget();
      return {
        id: String(made._id),
        entry: await collectionEntry(made, session),
      };
    }
    case "highlight": {
      const after = await client.updateBookmark(
        request.bookmark,
        { highlights: [request.body] },
        once,
      );
      if (after === undefined) {
        throw new Refused(
          `Raindrop no longer has the bookmark ${request.bookmark}, so the highlight is not made`,
        );
      }
      const made = highlightsMadeBy(after, request);
      if (made.length !== 1 || made[0] === undefined) {
        throw new Unreachable(
          `Raindrop took the highlight on the bookmark ${request.bookmark} and answered ${String(made.length)} that match it, so the next run looks for it`,
        );
      }
      return highlightMade(made[0], request.bookmark, account);
    }
  }
}

function highlightMade(
  made: RaindropHighlight,
  bookmark: string,
  account: string,
): Made {
  const entry = highlightOf(made, bookmark, account);
  if (entry === undefined) {
    throw new Refused(`Raindrop made the highlight ${made._id} with no text`);
  }
  return { id: made._id, entry };
}

/**
 * What a create may have made: a bookmark at the address it sent, with the
 * title it sent; a collection of the title it sent under the parent it
 * sent; a highlight with the text, note and color it sent. Each is matched
 * to the request as it was kept when sent, never to the row as it is now,
 * and only one Raindrop did not hold before the create was kept counts.
 */
async function candidates(request: Making, session: Session): Promise<Made[]> {
  const { client } = session;
  const account = await session.account();
  switch (request.kind) {
    case "bookmark": {
      const link = request.body["link"];
      if (typeof link !== "string") return [];
      const before = new Set(request.before);
      const found: Made[] = [];
      for (const id of await client.exists([link])) {
        if (before.has(String(id))) continue;
        const one = await client.bookmark(String(id));
        if (one !== undefined && bookmarkMadeBy(request, one)) {
          found.push({
            id: String(one._id),
            entry: bookmarkOf(one, account).entry,
          });
        }
      }
      return found;
    }
    case "collection": {
      const found: Made[] = [];
      for (const one of await client.collections()) {
        if (collectionMadeBy(request, one)) {
          found.push({
            id: String(one._id),
            entry: await collectionEntry(one, session),
          });
        }
      }
      return found;
    }
    case "highlight": {
      const bookmark = await client.bookmark(request.bookmark);
      if (bookmark === undefined) return [];
      return highlightsMadeBy(bookmark, request).map((one) =>
        highlightMade(one, request.bookmark, account),
      );
    }
  }
}

/** The ids of what Raindrop holds now that a create could be taken for,
 *  read just before the create is kept or sent again. The collections are
 *  the session's, which the caller reads fresh. */
async function heldBefore(
  kind: "bookmark" | "collection",
  body: Record<string, JsonValue>,
  session: Session,
): Promise<string[]> {
  switch (kind) {
    case "bookmark": {
      const link = body["link"];
      return typeof link === "string"
        ? (await session.client.exists([link])).map(String)
        : [];
    }
    case "collection": {
      const parent = (body["parent"] as { $id?: number } | undefined)?.$id;
      return (await session.collections())
        .filter((one) => sameCollection(one, body["title"], parent))
        .map((one) => String(one._id));
    }
  }
}

/** The create with what Raindrop holds read again, for a create sent again
 *  after Raindrop refused it with a 429. */
async function readBefore(request: Making, session: Session): Promise<Making> {
  if (request.kind !== "highlight") {
    session.forget();
    return {
      ...request,
      before: await heldBefore(request.kind, request.body, session),
    };
  }
  const bookmark = await session.client.bookmark(request.bookmark);
  if (bookmark === undefined) {
    throw new Refused(
      `Raindrop no longer has the bookmark ${request.bookmark}, so the highlight is not made`,
    );
  }
  return {
    ...request,
    before: (bookmark.highlights ?? []).map((one) => one._id),
  };
}

/**
 * What a create whose answer was lost made, where that is proven: the one
 * candidate. Where none matches, the create made nothing. Where more than
 * one does, it may be the owner's, so it throws and changes nothing.
 */
async function recovered(
  item: Item,
  request: Making,
  session: Session,
): Promise<Made | undefined> {
  const found = await candidates(request, session);
  const [one] = found;
  if (one === undefined) return undefined;
  if (found.length === 1) return one;
  throw unsure(
    item,
    request,
    found.map((each) => each.id),
  );
}

/** The condition for a create Marfa cannot match to one thing it made. */
function unsure(
  item: Item,
  request: Making,
  ids: readonly string[],
): Unreachable {
  const what =
    request.kind === "bookmark"
      ? "bookmarks"
      : request.kind === "collection"
        ? "collections"
        : "highlights";
  return new Unreachable(
    `The create of ${named(item)} got no answer, and Raindrop holds ${what} it may have made (${ids.join(", ")}) that Marfa cannot tell from the owner's, so it changes and links none of them; remove the one that is not wanted in Raindrop`,
  );
}

/**
 * The trash or purge of a row whose create got no answer and so never
 * linked the row. What the create made, if it landed, is found as a create
 * sent again finds it, and deleted, and the create is then settled, so it
 * is never sent again. Raindrop's own Trash keeps a bookmark it deleted, so
 * the next read brings it in as an archived row.
 */
async function overtaken(
  held: OutboundIntent,
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<undefined> {
  const { item } = held.change;
  const request = requestOf(held.request);
  if (request === undefined) throw unknownRequest(item);
  if (held.acknowledged) return undefined;
  if (held.requestNotApplied === true) {
    await context.outbound.acknowledge(item.id, held.token);
    return undefined;
  }
  let undoing: Undoing | undefined;
  let token = held.token;
  if (request.op === "delete") {
    undoing = request;
  } else {
    const made = await recovered(item, request, session);
    if (made !== undefined) {
      undoing = {
        op: "delete",
        kind: request.kind,
        made: made.id,
        ...(request.kind === "highlight" && { bookmark: request.bookmark }),
      };
      const next = await context.outbound.advance(item.id, token, {
        request: undoing as unknown as JsonValue,
        baseline: null,
      });
      token = next.token;
    }
  }
  if (undoing !== undefined) {
    await undo(item, undoing, change.kind === "purged", context, session);
  }
  await context.outbound.acknowledge(item.id, token);
  return undefined;
}

async function undo(
  item: Item,
  undoing: Undoing,
  purging: boolean,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { client } = session;
  switch (undoing.kind) {
    case "bookmark": {
      const found = await client.bookmark(undoing.made);
      if (found === undefined) return;
      await toTrash(undoing.made, found, purging, context, session);
      return;
    }
    case "collection": {
      const found = await client.collection(undoing.made);
      if (found === undefined) return;
      await deleteCollection(item, found._id, session);
      return;
    }
    case "highlight": {
      if (undoing.bookmark === undefined) return;
      const found = await client.bookmark(undoing.bookmark);
      if (!(found?.highlights ?? []).some((one) => one._id === undoing.made)) {
        return;
      }
      await client.updateBookmark(undoing.bookmark, {
        highlights: [{ _id: undoing.made, text: "" }],
      });
      return;
    }
  }
}

async function create(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item } = change;
  switch (kindOf(item)) {
    case "bookmark": {
      const target = movedTo(change, unsorted, context);
      await viewOnly(item, target, session);
      return make(
        change,
        await bookmarkMaking(item, target, session, change),
        context,
        session,
      );
    }
    case "collection": {
      return make(
        change,
        await collectionMaking(item, parentOf(change), session),
        context,
        session,
      );
    }
    case "highlight": {
      const bookmark = bookmarkOfHighlight(change);
      if (bookmark === undefined) {
        throw new Refused(`${named(item)} is on no bookmark Raindrop knows`);
      }
      const found = await session.client.bookmark(bookmark);
      if (found === undefined) {
        throw new Refused(
          `Raindrop no longer has the bookmark of ${named(item)}`,
        );
      }
      await viewOnly(item, spaceOf(found), session);
      return make(
        change,
        highlightMaking(item, bookmark, found),
        context,
        session,
      );
    }
  }
}

// --- Bookmarks --------------------------------------------------------------

/** Text for a Raindrop field, refused where it is longer than Raindrop
 *  keeps, never cut. */
function limited(
  item: Item,
  field: keyof typeof limits,
  value: string,
): string {
  if (value.length > limits[field]) {
    throw new Refused(
      `${named(item)} has ${String(value.length)} characters in its ${field === "excerpt" ? "description" : field === "note" ? "notes" : field}, more than the ${String(limits[field])} Raindrop keeps, so the change is not sent; shorten it in Marfa`,
    );
  }
  return value;
}

/** The Raindrop fields of the row's `fields`, as Raindrop takes them. */
function bookmarkFields(
  item: Item,
  fields: Iterable<string>,
): Record<string, JsonValue> {
  const body: Record<string, JsonValue> = {};
  for (const field of fields) {
    const value = textOf(item, field);
    switch (field) {
      case "url":
        if (value === undefined) {
          throw new Refused(
            `${named(item)} has no address, which every Raindrop bookmark needs`,
          );
        }
        body["link"] = value;
        break;
      case "title":
        body["title"] = limited(item, "title", value ?? "");
        break;
      case "description":
        body["excerpt"] = limited(item, "excerpt", value ?? "");
        break;
      case "notes":
        body["note"] = limited(item, "note", value ?? "");
        break;
      case "image_url":
        body["cover"] = value ?? "";
        break;
      case "reminder_at":
        body["reminder"] = value === undefined ? null : { date: value };
        break;
    }
  }
  return body;
}

const bookmarkWritten = [
  "url",
  "title",
  "description",
  "notes",
  "image_url",
  "reminder_at",
];

/** The create of a bookmark in `collection`, with the tags and favorite the
 *  row holds, which a create or remake is handed. */
async function bookmarkMaking(
  item: Item,
  collection: number,
  session: Session,
  change: Change,
): Promise<Making> {
  const present = bookmarkWritten.filter(
    (field) => field === "url" || item.properties[field] !== undefined,
  );
  const body = bookmarkFields(item, present);
  if (typeof body["title"] !== "string" || body["title"] === "") {
    delete body["title"];
  }
  if (body["reminder"] === null) delete body["reminder"];
  const tags = change.tags?.added.filter((tag) => !ownTags.has(tag)) ?? [];
  if (tags.length > 0) body["tags"] = tags;
  if (change.favorite !== undefined) body["important"] = change.favorite;
  return {
    op: "create",
    kind: "bookmark",
    body: {
      ...body,
      collection: { $id: collection },
      // Ask Raindrop to fetch page details when the owner omitted the title.
      ...(body["title"] === undefined && { pleaseParse: {} }),
    },
    before: await heldBefore("bookmark", body, session),
  };
}

/**
 * The collection a change puts the bookmark in: the one it is in, less those
 * removed, plus those added. A bookmark sits in one collection, so where that
 * leaves more than one, the first one added wins over the one it was in, the
 * rest are taken back by the answer, and a condition says so; where it leaves
 * none, Unsorted.
 */
function movedTo(
  change: Change,
  current: number,
  context: WriteContext,
): number {
  const moves = change.connections?.[inCollection];
  const added = linksOf(moves?.added, "collection_id");
  const removed = new Set(linksOf(moves?.removed, "collection_id"));
  const kept = current > 0 && !removed.has(current) ? [current] : [];
  const all = [...new Set([...added, ...kept])];
  if (all.length > 1) {
    context.log.condition(
      `raindrop-one-collection:${change.item.id}`,
      `A Raindrop bookmark sits in one collection, so ${named(change.item)} stays in ${String(all[0])} and its other collections in Marfa are taken back`,
    );
  }
  return all[0] ?? unsorted;
}

/** Declines a change to a bookmark in a collection the account can only
 *  view. */
async function viewOnly(
  item: Item,
  collection: number,
  session: Session,
): Promise<void> {
  if (collection <= 0) return;
  const found = (await session.collections()).find(
    (one) => one._id === collection,
  );
  const level = found?.access?.level;
  if (level === 1 || level === 2) {
    throw decline(
      item,
      `the account can only view the collection ${found?.title ?? String(collection)}`,
    );
  }
}

/** Where a restored bookmark goes: the collection drawn in Marfa, else the
 *  one it was in, else Unsorted, where that collection is gone. */
async function restoredTo(
  change: Change,
  item: Item,
  session: Session,
): Promise<number> {
  const drawn = linksOf(
    change.connections?.[inCollection]?.added,
    "collection_id",
  )[0];
  const was = Number(textOf(item, "raindrop_collection"));
  const wanted =
    drawn ?? (Number.isSafeInteger(was) && was > 0 ? was : undefined);
  if (wanted === undefined) return unsorted;
  const present = (await session.collections()).some(
    (one) => one._id === wanted,
  );
  return present ? wanted : unsorted;
}

function bookmarkEntry(
  bookmark: RaindropBookmark,
  account: string,
  wasIn?: number,
): Entry {
  return bookmarkOf(
    bookmark,
    account,
    wasIn !== undefined && wasIn > 0 ? String(wasIn) : undefined,
  ).entry;
}

/**
 * Moves a bookmark to Raindrop's Trash with `PUT /raindrop/{id}`, which
 * leaves one already there as it is, so a bookmark moved there meanwhile is
 * never deleted for good. Only a purge with `raindrop_purge_deletes` on
 * sends `DELETE`, and only to a bookmark in Trash. Answers the bookmark as
 * the write left it, or `undefined` where Raindrop no longer has it.
 */
async function toTrash(
  link: string,
  current: RaindropBookmark,
  purging: boolean,
  context: WriteContext,
  session: Session,
): Promise<RaindropBookmark | undefined> {
  const { client } = session;
  let after: RaindropBookmark | undefined = current;
  if (spaceOf(current) !== trash) {
    after = await client.updateBookmark(link, { collection: { $id: trash } });
  }
  if (after === undefined) return undefined;
  if (purging && context.env.raindrop_purge_deletes) {
    if (spaceOf(after) === trash) await client.deleteBookmark(link);
    return undefined;
  }
  return after;
}

/** The answer to an update of many bookmarks: how many Raindrop changed. */
function modifiedOf(answer: Record<string, unknown> | undefined): number {
  const modified = answer?.["modified"];
  return typeof modified === "number" ? modified : 0;
}

/**
 * Carries the tags added and removed in Marfa to Raindrop's own list, which
 * may hold tags Marfa has not read yet. Tags only added go with Raindrop's
 * "update many raindrops", which appends them. A removal reads the list just
 * before it writes it back without the removed tags, keeping every other one,
 * then reads it again to check. A tag literally named `favorite` or
 * `conflicted-copy` in Raindrop is never removed, since Marfa holds those
 * names for itself. Answers the bookmark as Raindrop then holds it.
 */
async function carryTags(
  item: Item,
  link: string,
  space: number,
  change: NonNullable<Change["tags"]>,
  session: Session,
): Promise<RaindropBookmark | undefined> {
  const { client } = session;
  const added = change.added.filter((tag) => !ownTags.has(tag));
  const removed = new Set(change.removed.filter((tag) => !ownTags.has(tag)));
  if (removed.size === 0) {
    if (added.length === 0) return undefined;
    const answer = await client.write("PUT", `raindrops/${String(space)}`, {
      ids: [Number(link)],
      tags: added,
    });
    const after = await client.bookmark(link);
    if (after === undefined) throw gone(item);
    if (
      modifiedOf(answer) !== 1 &&
      !added.every((tag) => after.tags?.includes(tag))
    ) {
      throw new Unreachable(
        `Raindrop did not add the tags ${added.join(", ")} to ${named(item)}, so the next run sends them again`,
      );
    }
    return after;
  }
  const held = await client.bookmark(link);
  if (held === undefined) throw gone(item);
  const kept = (held.tags ?? []).filter((tag) => !removed.has(tag));
  for (const tag of added) if (!kept.includes(tag)) kept.push(tag);
  if (
    !(held.tags ?? []).some((tag) => removed.has(tag)) &&
    kept.length === (held.tags ?? []).length
  ) {
    return held;
  }
  await client.updateBookmark(link, { tags: kept });
  const after = await client.bookmark(link);
  if (after === undefined) throw gone(item);
  const left = (after.tags ?? []).filter((tag) => removed.has(tag));
  if (left.length > 0) {
    throw new Unreachable(
      `Raindrop still holds the tags ${left.join(", ")} on ${named(item)}, so the next run removes them again`,
    );
  }
  return after;
}

async function carriedBookmark(
  change: Change,
  link: string,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const { client } = session;
  const account = await session.account();
  const current = await client.bookmark(link);
  if (kind === "trashed" || kind === "purged") {
    if (current === undefined) return undefined;
    const was = spaceOf(current);
    if (was !== trash) await viewOnly(item, was, session);
    const after = await toTrash(
      link,
      current,
      kind === "purged",
      context,
      session,
    );
    if (after === undefined) return undefined;
    return bookmarkEntry(
      after,
      account,
      was === trash ? Number(textOf(item, "raindrop_collection")) : was,
    );
  }
  if (current === undefined) throw gone(item);
  const space = spaceOf(current);
  await viewOnly(item, space, session);
  const body = bookmarkFields(item, change.changed);
  if (change.favorite !== undefined) body["important"] = change.favorite;
  let wasIn: number | undefined;
  if (space === trash) {
    // A bookmark leaves Raindrop's Trash only on a restore in Marfa; a move
    // made while it is there is where the restore puts it.
    if (kind === "restored") {
      body["collection"] = { $id: await restoredTo(change, item, session) };
    } else if (change.connections?.[inCollection] !== undefined) {
      wasIn = movedTo(
        change,
        Number(textOf(item, "raindrop_collection") ?? unsorted),
        context,
      );
    }
  } else if (change.connections?.[inCollection] !== undefined) {
    const target = movedTo(change, space, context);
    if (target !== space) {
      await viewOnly(item, target, session);
      body["collection"] = { $id: target };
    }
  }
  let after: RaindropBookmark | undefined;
  if (Object.keys(body).length > 0) {
    after = await client.updateBookmark(link, body);
    if (after === undefined) throw gone(item);
  }
  if (change.tags !== undefined) {
    const placed = after === undefined ? space : spaceOf(after);
    after =
      (await carryTags(item, link, placed, change.tags, session)) ?? after;
  }
  if (after === undefined) {
    return change.connections?.[inCollection] === undefined
      ? undefined
      : bookmarkEntry(current, account, wasIn);
  }
  return bookmarkEntry(after, account, wasIn);
}

// --- Collections ------------------------------------------------------------

/** The collection a create or remake goes under: the parent drawn in Marfa,
 *  by the link Raindrop gave it, which a parent made again just now holds. */
function parentOf(change: Change): number | undefined {
  return linksOf(change.connections?.[childOf]?.added, "collection_id")[0];
}

async function collectionMaking(
  item: Item,
  parent: number | undefined,
  session: Session,
): Promise<Making> {
  const title = textOf(item, "title");
  if (title === undefined) {
    throw new Refused(
      `${named(item)} has no title, which every Raindrop collection needs`,
    );
  }
  // Read fresh, since what is there now is what the create is told from.
  session.forget();
  const under =
    parent !== undefined &&
    (await session.collections()).some((one) => one._id === parent)
      ? parent
      : undefined;
  const body = {
    title,
    ...(under !== undefined && { parent: { $id: under } }),
  };
  return {
    op: "create",
    kind: "collection",
    body,
    before: await heldBefore("collection", body, session),
  };
}

async function collectionEntry(
  collection: RaindropCollection,
  session: Session,
): Promise<Entry> {
  const user = await session.user();
  const parent = collection.parent?.$id;
  return collectionOf(
    collection,
    String(user._id),
    placementOf(user.groups),
    new Set(typeof parent === "number" ? [parent] : []),
  ).entry;
}

/** Declines a change to a collection the account does not own. */
function owned(item: Item, collection: RaindropCollection): void {
  const level = collection.access?.level;
  if (typeof level === "number" && level < 4) {
    throw decline(item, "the account does not own the collection");
  }
}

/** The collections nested in `id`, at every depth. */
function descendantsOf(
  id: number,
  collections: readonly RaindropCollection[],
): number[] {
  const found: number[] = [];
  const queue = [id];
  // The queue grows as it is walked, so each one nested is reached.
  for (const at of queue) {
    for (const one of collections) {
      const parent = one.parent?.$id;
      if (parent === at && !queue.includes(one._id) && one._id !== id) {
        queue.push(one._id);
        found.push(one._id);
      }
    }
  }
  return found;
}

async function carriedCollection(
  change: Change,
  link: string,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const { client } = session;
  const current = await client.collection(link);
  if (kind === "trashed" || kind === "purged") {
    if (current === undefined) return undefined;
    owned(item, current);
    await deleteCollection(item, current._id, session);
    return undefined;
  }
  if (current === undefined) throw gone(item);
  const moves = change.connections?.[childOf];
  const body: Record<string, JsonValue> = {};
  if (change.changed.has("title")) {
    const title = textOf(item, "title");
    if (title === undefined) {
      throw new Refused(
        `${named(item)} has no title, which every Raindrop collection needs`,
      );
    }
    body["title"] = title;
  }
  if (moves !== undefined) {
    const parent = linksOf(moves.added, "collection_id")[0];
    const now = current.parent?.$id;
    if (parent !== now && (parent !== undefined || moves.removed.length > 0)) {
      if (current.access?.draggable === false) {
        throw decline(item, "Raindrop does not let the account move it");
      }
      body["parent"] = parent === undefined ? null : { $id: parent };
    }
  }
  if (Object.keys(body).length === 0) return undefined;
  owned(item, current);
  const after = await client.updateCollection(link, body);
  session.forget();
  if (after === undefined) throw gone(item);
  return collectionEntry(after, session);
}

/** How many times a collection is emptied before it is given up on for
 *  this run, where bookmarks keep arriving in it. */
const emptyingRounds = 3;

/** The bookmarks Raindrop lists in a collection and every collection nested
 *  in it, the first page of them, read fresh. */
async function leftIn(
  id: number,
  session: Session,
): Promise<RaindropBookmark[]> {
  const path = `raindrops/${String(id)}`;
  const body = await session.client.request(path, {
    nested: "true",
    perpage: "50",
    page: "0",
  });
  const items = (body as { items?: unknown } | undefined)?.items;
  if (!Array.isArray(items)) {
    throw new Unreachable(
      `Raindrop answered no list of the bookmarks in the collection ${String(id)}, so it is not deleted`,
    );
  }
  return items.filter(
    (one): one is RaindropBookmark =>
      typeof one === "object" &&
      one !== null &&
      typeof (one as { _id?: unknown })._id === "number",
  );
}

/**
 * Deletes a collection and those nested in it. Raindrop's own delete sends
 * their bookmarks to Trash, so each is first emptied into Unsorted: the
 * nested collections are read fresh, each is emptied, and just before the
 * delete the collection and all nested in it, listed or not, are checked
 * empty. One found holding a bookmark is emptied again; after a few rounds
 * the delete waits for a later run. A bookmark moved in between that check
 * and the delete still goes to Raindrop's Trash, where it is kept.
 */
async function deleteCollection(
  item: Item,
  id: number,
  session: Session,
): Promise<void> {
  const { client } = session;
  const ids = new Set([id]);
  let left: RaindropBookmark[] = [];
  for (let round = 0; round < emptyingRounds; round += 1) {
    for (const one of descendantsOf(id, await client.collections())) {
      ids.add(one);
    }
    for (const one of ids) {
      if (one > 0) await client.moveAll(one, unsorted);
    }
    left = await leftIn(id, session);
    if (left.length === 0) {
      await client.deleteCollection(String(id));
      session.forget();
      return;
    }
    for (const one of left) {
      const space = spaceOf(one);
      if (space > 0) ids.add(space);
    }
  }
  session.forget();
  throw new Unreachable(
    `Raindrop still holds some bookmarks in ${named(item)} or the collections nested in it (${left
      .slice(0, 5)
      .map((one) => String(one._id))
      .join(
        ", ",
      )}) after moving them to Unsorted, so it is not deleted until a later run empties it`,
  );
}

// --- Highlights -------------------------------------------------------------

/** The Raindrop id of the bookmark a highlight is on: the connection a create
 *  or a remake is handed, where Marfa holds the highlight, or the bookmark
 *  the highlight was read on, which a purge keeps when its edges are gone. */
function bookmarkOfHighlight(change: Change): string | undefined {
  const rows =
    change.connections?.[excerptOf]?.added ?? change.placement?.[excerptOf];
  for (const one of rows ?? []) {
    const id = one.properties["raindrop_id"];
    if (typeof id === "string" && id !== "") return id;
  }
  return textOf(change.item, "raindrop_bookmark");
}

/** The color Raindrop takes for the row: its Raindrop color where set, which
 *  holds all twelve, else its core one. */
function colorOf(item: Item, fields: ReadonlySet<string>): string | undefined {
  const raindrop = textOf(item, "raindrop_color");
  if (fields.has("raindrop_color") && raindrop !== undefined) {
    if (!raindropColors.has(raindrop)) {
      throw new Refused(
        `${named(item)} has the color ${raindrop}, which Raindrop does not have; it takes ${[...raindropColors].join(", ")}`,
      );
    }
    return raindrop;
  }
  const core = textOf(item, "color");
  if (fields.has("color") && core !== undefined && coreColors.has(core)) {
    return core;
  }
  return undefined;
}

function highlightMaking(
  item: Item,
  bookmark: string,
  found: RaindropBookmark,
): Making {
  const text = textOf(item, "text");
  if (text === undefined) {
    throw new Refused(
      `${named(item)} has no text, which every Raindrop highlight needs`,
    );
  }
  const note = textOf(item, "note");
  const color = colorOf(item, new Set(["color", "raindrop_color"]));
  return {
    op: "create",
    kind: "highlight",
    bookmark,
    body: {
      text,
      ...(note !== undefined && { note }),
      ...(color !== undefined && { color }),
    },
    before: (found.highlights ?? []).map((one) => one._id),
  };
}

async function carriedHighlight(
  change: Change,
  link: string,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const { client } = session;
  const bookmark = bookmarkOfHighlight(change);
  if (bookmark === undefined) {
    throw new Refused(`${named(item)} is on no bookmark Raindrop knows`);
  }
  const found = await client.bookmark(bookmark);
  const held = found?.highlights?.find((one) => one._id === link);
  if (kind === "trashed" || kind === "purged") {
    if (found === undefined || held === undefined) return undefined;
    await viewOnly(item, spaceOf(found), session);
    await client.updateBookmark(bookmark, {
      highlights: [{ _id: link, text: "" }],
    });
    return undefined;
  }
  if (found === undefined) {
    throw new Refused(
      `Raindrop no longer has the bookmark of ${named(item)}, so the change is not sent`,
    );
  }
  if (held === undefined) throw gone(item);
  const body: Record<string, JsonValue> = {};
  // Never `text`: Raindrop removes a highlight sent with empty text.
  if (change.changed.has("note")) body["note"] = textOf(item, "note") ?? "";
  const color = colorOf(item, change.changed);
  if (color !== undefined) body["color"] = color;
  if (Object.keys(body).length === 0) return undefined;
  await viewOnly(item, spaceOf(found), session);
  const after = await client.updateBookmark(bookmark, {
    highlights: [{ _id: link, ...body }],
  });
  const now = after?.highlights?.find((one) => one._id === link);
  if (after === undefined || now === undefined) throw gone(item);
  return highlightOf(now, bookmark, await session.account());
}

// --- The delete hold ---------------------------------------------------------

interface Deleting {
  readonly id: string;
  readonly takes?: string[];
  readonly trashed?: boolean;
  readonly operation: Operation;
}

/** How Raindrop deletes a thing: a bookmark moved to its Trash or deleted
 *  for good from there, a collection deleted, a highlight removed from its
 *  bookmark. */
type Operation = "trash" | "purge" | "collection delete" | "highlight removal";

function operationOf(
  kind: Kind,
  trashed: boolean,
  purgeDeletes: boolean,
): Operation {
  switch (kind) {
    case "bookmark":
      return !trashed && purgeDeletes ? "purge" : "trash";
    case "collection":
      return "collection delete";
    case "highlight":
      return "highlight removal";
  }
}

/** A delete the batch may send, before Raindrop's state is read. */
interface Planned {
  readonly delete: Deleting;
  /** The bookmark to read fresh, which decides whether it deletes at all. */
  readonly bookmark?: { readonly link: string; readonly purge: boolean };
}

/** More than this many, and more than a quarter of a whole, is held. */
const holdLimit = 20;

/** How many bookmarks Unsorted and Trash hold, and the library in all. */
async function counts(
  session: Session,
): Promise<{ all: number; unsorted: number; trash: number }> {
  const body = (await session.client.request("user/stats")) as {
    items?: { _id?: number; count?: number }[];
  };
  const count = (id: number): number => {
    const found = body.items?.find((one) => one._id === id)?.count;
    return typeof found === "number" ? found : 0;
  };
  return { all: count(0), unsorted: count(unsorted), trash: count(trash) };
}

/**
 * Holds a batch of trashes and purges that would delete more than 20
 * bookmarks, collections and highlights in Raindrop and more than a quarter
 * of the library, or more than 20 bookmarks and more than a quarter of one
 * collection, unless `raindrop_confirm_deletes` names that batch. It counts
 * what Raindrop holds now: each bookmark is read fresh, so one already in
 * Raindrop's Trash counts only where a purge deletes it for good, and one
 * Raindrop no longer has counts not at all. A collection counts with every
 * collection nested in it, which Raindrop's delete takes too, as does the
 * collection a lost create made, which the trash of its row deletes. A
 * bookmark Raindrop answers 403 for counts in the library as a whole.
 */
export async function preflight(
  inventory: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<typeof settings>,
  writing: Writing,
): Promise<void> {
  if (context.env.raindrop_read_only) return;
  const session = sessionFor(context, writing);
  const { client } = session;
  const purgeDeletes = context.env.raindrop_purge_deletes;
  let collections: Promise<RaindropCollection[]> | undefined;
  const fresh = (): Promise<RaindropCollection[]> =>
    (collections ??= client.collections());
  const nestedIn = async (id: number): Promise<string[]> =>
    descendantsOf(id, await fresh()).map((one) => `collection:${String(one)}`);
  const seen = new Set<string>();
  const planned: Planned[] = [];
  for (const change of [...inventory.purges, ...inventory.trashes]) {
    const { item, kind } = change;
    if (seen.has(item.id) || item.trashed_by_cascade === true) continue;
    seen.add(item.id);
    const trashed = kind === "trashed";
    const held = context.outbound.get(item.id);
    if (held !== undefined) {
      const request = requestOf(held.request);
      if (
        held.acknowledged ||
        held.requestNotApplied === true ||
        request === undefined
      ) {
        continue;
      }
      let takes: string[] = [];
      if (request.kind === "collection") {
        if (request.op === "delete") {
          takes = await nestedIn(Number(request.made));
        } else {
          const made = (await fresh()).filter((one) =>
            collectionMadeBy(request, one),
          );
          for (const one of made) takes.push(...(await nestedIn(one._id)));
        }
      }
      planned.push({
        delete: {
          id: item.id,
          ...(takes.length > 0 && { takes }),
          trashed,
          operation: operationOf(request.kind, trashed, purgeDeletes),
        },
      });
      continue;
    }
    const what = kindOf(item);
    const link = textOf(item, linkField[what]);
    if (link === undefined) continue;
    const operation = operationOf(what, trashed, purgeDeletes);
    switch (what) {
      case "bookmark":
        planned.push({
          delete: { id: `bookmark:${link}`, trashed, operation },
          bookmark: { link, purge: !trashed },
        });
        break;
      case "collection": {
        const takes = await nestedIn(Number(link));
        planned.push({
          delete: {
            id: `collection:${link}`,
            ...(takes.length > 0 && { takes }),
            trashed,
            operation,
          },
        });
        break;
      }
      case "highlight":
        planned.push({
          delete: { id: `highlight:${link}`, trashed, operation },
        });
        break;
    }
  }
  const most = planned.reduce(
    (sum, one) => sum + 1 + (one.delete.takes?.length ?? 0),
    0,
  );
  // No whole can be over the limit, so nothing is read.
  if (most <= holdLimit) {
    if (planned.length > 0) {
      context.holdDeletes({
        vendor: "Raindrop.io",
        things: "bookmarks",
        from: [
          {
            where: "in the library",
            size: most,
            deletes: planned.map((one) => one.delete),
          },
        ],
      });
    }
    return;
  }
  // Each bookmark as Raindrop holds it now, and the collection it is in.
  const library: Deleting[] = [];
  const bySpace = new Map<number, Deleting[]>();
  for (const one of planned) {
    if (one.bookmark === undefined) {
      library.push(one.delete);
      continue;
    }
    let found: RaindropBookmark | undefined;
    try {
      found = await client.bookmark(one.bookmark.link);
    } catch (error) {
      // Raindrop refused this one bookmark: it counts in the library, and its
      // own carry is refused.
      if (!(error instanceof RaindropFailed && error.status === 403)) {
        throw error;
      }
      library.push(one.delete);
      continue;
    }
    if (found === undefined) continue;
    const space = spaceOf(found);
    if (space === trash && !(one.bookmark.purge && purgeDeletes)) continue;
    library.push(one.delete);
    const inSpace = bySpace.get(space) ?? [];
    inSpace.push(one.delete);
    bySpace.set(space, inSpace);
  }
  if (library.length === 0) return;
  const stats = await counts(session);
  const all = await fresh();
  const total = library.reduce(
    (sum, one) => sum + 1 + (one.takes?.length ?? 0),
    0,
  );
  const size = stats.all + stats.trash + all.length;
  const overLibrary = total > holdLimit && total * 4 > size;
  const from = [];
  if (overLibrary) {
    from.push({ where: "in the library", size, deletes: library });
  } else {
    const placed = new Set<Deleting>();
    for (const [space, deletes] of bySpace) {
      for (const one of deletes) placed.add(one);
      const found = all.find((one) => one._id === space);
      from.push({
        where:
          space === trash
            ? "in Trash"
            : space === unsorted
              ? "in Unsorted"
              : `in ${found?.title ?? String(space)}`,
        size:
          space === trash
            ? stats.trash
            : space === unsorted
              ? stats.unsorted
              : (found?.count ?? deletes.length),
        deletes,
      });
    }
    const rest = library.filter((one) => !placed.has(one));
    if (rest.length > 0) {
      from.push({ where: "in the library", size, deletes: rest });
    }
  }
  context.holdDeletes({ vendor: "Raindrop.io", things: "bookmarks", from });
}
