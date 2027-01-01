import {
  Declined,
  isBackSince,
  isDeleteIntent,
  isUnansweredDelete,
  journaledDelete,
  LinkTaken,
  holdLimit,
  overHold,
  Refused,
  sendDelete,
  settleDelete,
  SettingsRefused,
  unansweredDeletes,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
  type PreflightContext,
  type WatchContext,
} from "@withmarfa/connector";
import { SandboxRefused } from "@withmarfa/connector/fetch";
import type { Pacer } from "@withmarfa/connector/pacer";
import {
  pageSize,
  RaindropClient,
  RaindropFailed,
  trash,
  unsorted,
  type RaindropBookmark,
  type RaindropCollection,
  type RaindropHighlight,
  type RaindropUser,
} from "./client.js";
import { fieldsOf, file, filingOf } from "./filing.js";
import {
  bookmarkOf,
  bookmarkType,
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
  viewOnlyOf,
} from "./rows.js";
import {
  bookmarkMadeBy,
  collectionMadeBy,
  highlightsMadeBy,
  madeIn,
  requestOf,
  sameCollection,
  type Filling,
  type Kind,
  type Making,
  type Request,
  type Undoing,
} from "./journal.js";
import { progressOf } from "./progress.js";
import type { settings } from "./settings.js";

export type WriteContext = WatchContext<typeof settings>;

export interface Writing {
  readonly pacerFor: (perMinute: number) => Pacer;
  /** The collection that this run put each of these bookmarks back in, whose change in Raindrop is then the connector's own. */
  readonly refiled: Map<number, number>;
}

// The most characters Raindrop keeps in each bookmark field.
export const limits = { title: 1000, excerpt: 10_000, note: 10_000 } as const;

// Tags Marfa keeps for itself, never sent to Raindrop as tags and never removed from it.
const ownTags = new Set(["favorite", "conflicted-copy"]);

interface Session {
  // `change`, `addTags` and `moveFromUnsorted` stand in for these two, and refuse a bookmark whose move to Trash has no answer.
  readonly client: Omit<RaindropClient, "updateBookmark" | "write">;
  /** Changes a bookmark or its highlights. */
  change(
    item: Item,
    bookmark: string,
    ...sent: [body: Record<string, unknown>, options?: { durable?: boolean }]
  ): Promise<RaindropBookmark | undefined>;
  /** Answers how many bookmarks it changed. */
  addTags(
    item: Item,
    bookmark: string,
    space: number,
    tags: readonly string[],
  ): Promise<number>;
  /** Answers how many it moved, which are those that were still in Unsorted. */
  moveFromUnsorted(
    item: Item,
    bookmarks: readonly number[],
    collection: number,
  ): Promise<number>;
  toTrash(bookmark: string): Promise<RaindropBookmark | undefined>;
  user(): Promise<RaindropUser>;
  account(): Promise<string>;
  // Throws where the token's account differs from the one the connector keeps, so no write reaches the wrong account.
  checked(): Promise<string>;
  collections(): Promise<readonly RaindropCollection[]>;
  forget(): void;
}

const sessions = new WeakMap<object, Session>();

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
    async change(item, bookmark, ...sent) {
      afterTrashOf(item, isOf(bookmark), context);
      return client.updateBookmark(bookmark, ...sent);
    },
    async addTags(item, bookmark, space, tags) {
      afterTrashOf(item, isOf(bookmark), context);
      return modifiedOf(
        await client.write("PUT", `raindrops/${String(space)}`, {
          ids: [Number(bookmark)],
          tags,
        }),
      );
    },
    async moveFromUnsorted(item, bookmarks, collection) {
      afterTrashOf(item, isOf(...bookmarks.map(String)), context);
      for (const id of bookmarks) writing.refiled.set(id, collection);
      return modifiedOf(
        await client.write("PUT", `raindrops/${String(unsorted)}`, {
          ids: bookmarks,
          collection: { $id: collection },
        }),
      );
    },
    toTrash: (bookmark) =>
      client.updateBookmark(bookmark, { collection: { $id: trash } }),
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

function textOf(item: Item, key: string): string | undefined {
  const value = item.properties[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function named(item: Item): string {
  const title =
    textOf(item, "title") ?? textOf(item, "text")?.slice(0, 60) ?? item.id;
  const link =
    textOf(item, "raindrop_id") ??
    textOf(item, "collection_id") ??
    textOf(item, "highlight_id");
  return link === undefined ? `"${title}"` : `"${title}" (${link})`;
}

function linksOf(items: readonly Item[] | undefined, field: string): number[] {
  const ids: number[] = [];
  for (const one of items ?? []) {
    const id = Number(one.properties[field]);
    if (Number.isSafeInteger(id)) ids.push(id);
  }
  return ids;
}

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

function answerFor(error: unknown): unknown {
  if (error instanceof LinkTaken) return new Refused(error.message);
  if (error instanceof SandboxRefused) return new Unreachable(error.message);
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

export function carry(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<Entry | undefined> {
  return guarded(() => carried(change, context, sessionFor(context, writing)));
}

export function remake(
  change: Change,
  context: WriteContext,
  writing: Writing,
): Promise<boolean | "gone"> {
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
  if (held !== undefined && !isDeleteIntent(held)) {
    return deleting
      ? overtaken(held, change, context, session)
      : settle(held, change, context, session);
  }
  const what = kindOf(item);
  const link = textOf(item, linkField[what]);
  if (link === undefined) {
    // Every create is journaled first, so a trash with nothing held has nothing to delete.
    return deleting ? undefined : create(change, context, session);
  }
  switch (what) {
    case "bookmark":
      return carriedBookmark(change, link, context, session);
    case "collection":
      return carriedCollection(change, link, context, session);
    case "highlight":
      return carriedHighlight(change, link, context, session);
  }
}

async function remade(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<boolean | "gone"> {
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
      const target = await restoredTo(change, context, session);
      await make(
        change,
        await bookmarkMaking(item, target, session, change),
        context,
        session,
      );
      return true;
    }
    case "collection": {
      if ((await client.collection(link)) !== undefined) {
        // Its trash can have stopped after its bookmarks were moved out.
        await refill(change, link, context, session);
        return false;
      }
      await make(
        change,
        await collectionMaking(change, context, session),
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
        if (change.withAnother === true) return "gone";
        throw decline(item, "Raindrop no longer has its bookmark");
      }
      if ((found.highlights ?? []).some((one) => one._id === link)) {
        return false;
      }
      // Not where the bookmark's ID has changed: the highlight went with the old one.
      if (
        change.withAnother === true &&
        textOf(item, "raindrop_bookmark") === bookmark
      )
        return "gone";
      await make(
        change,
        highlightMaking(item, bookmark, found, change),
        context,
        session,
      );
      return true;
    }
  }
}

function unknownRequest(item: Item): Refused {
  return new Refused(
    `The write kept for ${named(item)} is not one this connector makes`,
  );
}

async function make(
  change: Change,
  making: Making,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  // One that is kept counts as sent, so nothing is kept while it has to wait.
  if (making.kind === "highlight")
    afterTrashOf(change.item, isOf(making.bookmark), context);
  const held = await context.outbound.save(change, {
    request: await placed(making, context, session),
    baseline: null,
  });
  return settle(held, change, context, session, true);
}

// Raindrop takes no idempotency key, so a create kept before may have been sent: look for what it made first. One refused with 429 made nothing and is sent again without looking.
async function settle(
  held: OutboundIntent,
  change: Change,
  context: WriteContext,
  session: Session,
  fresh = false,
): Promise<Entry | undefined> {
  const { item } = held.change;
  const request = requestOf(held.request);
  if (held.acknowledged) return undefined;
  let token = held.token;
  const advance = async (next: Making | Filling): Promise<void> => {
    ({ token } = await context.outbound.advance(item.id, token, {
      request: next as unknown as JsonValue,
      baseline: null,
    }));
  };
  if (
    request?.op === "fill" &&
    (await session.client.collection(request.made)) !== undefined
  ) {
    noteRemade(textOf(item, "collection_id"), request.made, context);
    await refill(change, request.made, context, session);
    await context.outbound.acknowledge(item.id, token);
    return undefined;
  }
  if (request?.op !== "create" && request?.op !== "fill")
    throw unknownRequest(item);
  let found: Made | undefined;
  let sending: Making;
  if (request.op === "fill") {
    // A trash of the collection above it deleted what the first try made.
    sending = await collectionMaking(change, context, session);
    await advance(sending);
  } else if (held.requestNotApplied === true) {
    // Read first: a failed read leaves the journal saying the create was
    // never applied, so no later run looks for what it made.
    sending =
      request.kind === "collection"
        ? await collectionMaking(change, context, session)
        : await placed(await readBefore(request, session), context, session);
    await context.outbound.prepareRetry(item.id, token);
    await advance(sending);
  } else if (fresh) {
    sending = request;
  } else {
    found = await recovered(item, request, session);
    if (
      found === undefined &&
      request.kind === "bookmark" &&
      request.made !== undefined
    ) {
      // Deleted for good in Raindrop since, so the next read archives the row.
      await context.outbound.acknowledge(item.id, token);
      return undefined;
    }
    if (found !== undefined) {
      try {
        await context.setLink(
          item,
          found.id,
          request.kind === "bookmark" && request.made !== undefined
            ? "id"
            : "likeness",
        );
      } catch (error) {
        if (!(error instanceof LinkTaken)) throw error;
        // Another row holds it, so it may be the owner's, not this create's.
        throw unsure(item, request, [found.id]);
      }
    }
    sending = request;
    if (found === undefined && request.kind !== "highlight") {
      // The collection it goes in can have been deleted or made again since.
      sending =
        request.kind === "collection"
          ? await collectionMaking(change, context, session)
          : await placed(request, context, session);
      await advance(sending);
    }
  }
  const isFound = found !== undefined;
  if (found === undefined) {
    found = await send(item, sending, session);
    await context.setLink(item, found.id, "id");
  }
  let entry = found.entry;
  if (sending.kind === "bookmark") {
    entry = await inPlace(item, sending, found, advance, context, session);
    if (isFound) entry = asSent(entry, sending);
  }
  if (request.kind === "collection" && change.kind === "restored") {
    noteRemade(textOf(item, "collection_id"), found.id, context);
    if (request.op === "fill") noteRemade(request.made, found.id, context);
    if ((filingOf(change.beforeTrash)?.ids.size ?? 0) > 0)
      await advance({ op: "fill", kind: "collection", made: found.id });
    await refill(change, found.id, context, session);
  }
  await context.outbound.acknowledge(item.id, token, entry);
  return entry;
}

interface Made {
  readonly id: string;
  readonly entry: Entry;
}

const sentAs = {
  title: "title",
  description: "excerpt",
  notes: "note",
} as const;

/** What the create sent, not what it reads as now, so that the next read takes a change made in Raindrop since as one. */
function asSent(
  entry: Entry,
  { body }: Extract<Making, { kind: "bookmark" }>,
): Entry {
  const properties = { ...entry.properties };
  for (const [field, name] of Object.entries(sentAs))
    if (body[name] !== undefined) properties[field] = body[name];
  return { ...entry, properties };
}

/** The create of a bookmark, in its collection as Raindrop has it now. */
async function placed(
  request: Making,
  context: WriteContext,
  session: Session,
): Promise<Making> {
  if (request.kind !== "bookmark") return request;
  const { into, ...rest } = request;
  const { $id } = request.body["collection"] as { $id: number };
  const wanted = madeAgain(into ?? $id, context);
  const now = await placeIn(wanted, undefined, context, session);
  return {
    ...rest,
    body: { ...request.body, collection: { $id: now } },
    ...(now !== wanted && { into: wanted }),
  };
}

/** Moves a bookmark that is in Unsorted since its collection was deleted to the collection made again, or keeps it for the collection's restore. */
async function inPlace(
  item: Item,
  sent: Extract<Making, { kind: "bookmark" }>,
  { id, entry }: Made,
  advance: (next: Making) => Promise<void>,
  context: WriteContext,
  session: Session,
): Promise<Entry> {
  const { client } = session;
  const { body, into } = sent;
  const { $id } = body["collection"] as { $id: number };
  if (
    into === undefined &&
    ($id <= 0 || (await session.collections()).some((one) => one._id === $id))
  )
    return entry;
  // What follows can fail or wait, and the owner can rename it meanwhile.
  await advance({ ...sent, made: id });
  const now = await client.bookmark(id);
  if (now === undefined || spaceOf(now) !== unsorted) return entry;
  const wanted = madeAgain(into ?? $id, context);
  if ((await placeIn(wanted, id, context, session)) !== wanted) return entry;
  const after = await session.change(item, id, {
    collection: { $id: wanted },
  });
  return after === undefined
    ? entry
    : bookmarkEntry(after, await session.account(), session);
}

async function send(
  item: Item,
  request: Making,
  session: Session,
): Promise<Made> {
  const { client } = session;
  const account = await session.account();
  const once = { durable: false };
  switch (request.kind) {
    case "bookmark": {
      const made = await client.createBookmark(request.body, once);
      return {
        id: String(made._id),
        entry: bookmarkOf(made, account, await viewOnlyIn(session, made)).entry,
      };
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
      const after = await session.change(
        item,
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

// Each is matched to the request as it was kept when sent, never to the row as it is now, and only one Raindrop did not hold before the create counts.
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
            entry: bookmarkOf(one, account, await viewOnlyIn(session, one))
              .entry,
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

async function readBefore(
  request: Exclude<Making, { kind: "collection" }>,
  session: Session,
): Promise<Making> {
  if (request.kind === "bookmark") {
    session.forget();
    return {
      ...request,
      before: await heldBefore("bookmark", request.body, session),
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

// Where more than one candidate matches, it may be the owner's: throw and change nothing.
async function recovered(
  item: Item,
  request: Making,
  session: Session,
): Promise<Made | undefined> {
  if (request.kind === "bookmark" && request.made !== undefined) {
    const one = await session.client.bookmark(request.made);
    return (
      one && {
        id: request.made,
        entry: await bookmarkEntry(one, await session.account(), session),
      }
    );
  }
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

// What only looks like what the create made can be the owner's own, saved a minute
// later, so it stays: only what the journal or the row itself names is deleted.
async function overtaken(
  held: OutboundIntent,
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const request = requestOf(held.request);
  if (request === undefined) throw unknownRequest(item);
  if (held.acknowledged) return undefined;
  const made = madeIn(request);
  const there =
    made !== undefined
      ? [made]
      : request.op === "fill" ||
          (request.op === "create" && held.requestNotApplied === true)
        ? []
        : await mayRemain(request, session);
  const { items, tombstones } =
    there.length === 0
      ? { items: [], tombstones: [] }
      : await context.inspect(item.type, { links: there });
  const holderOf = (id: string): string | undefined =>
    items.find((one) => textOf(one, linkField[request.kind]) === id)?.id;
  const left = there.filter((id) =>
    [undefined, item.id].includes(holderOf(id)),
  );
  // A run that ended just after it linked the row journaled no more.
  const own = left.find(
    (id) =>
      id === made ||
      holderOf(id) === item.id ||
      (kind === "purged" && tombstones.some(({ key }) => key === id)),
  );
  const stays =
    own === undefined
      ? undefined
      : await undo(change, own, request, held, context, session);
  if (stays !== undefined && holderOf(stays.id) === item.id)
    // Only the link, so that what Raindrop holds now reads as a change.
    return settleDelete(change, context, {
      ...stays.entry,
      properties: { [linkField[request.kind]]: stays.id },
    });
  if (stays !== undefined || (own === undefined && left.length > 0))
    context.log.condition(
      `raindrop-left:${item.id}`,
      `${named(item)} went to the bin before Raindrop said whether it was made. ${
        own === undefined
          ? `Raindrop has what may be it or may be yours (${left.join(", ")})`
          : `It is in Raindrop (${own}), and was changed there since Marfa tried to delete it`
      }, so nothing is deleted there. If it comes into Marfa as an item you don't want, put that in the bin to delete it in Raindrop`,
    );
  return settleDelete(change, context);
}

/** What Raindrop holds outside Trash that a create with no answer may have made. */
async function mayRemain(
  request: Making | Undoing,
  session: Session,
): Promise<string[]> {
  const { client } = session;
  if (request.op === "delete") {
    // One that 0.0.62 kept, which it had found by comparing.
    const { bookmark, kind, made } = request;
    const isThere =
      kind === "collection"
        ? (await client.collection(made)) !== undefined
        : kind === "bookmark"
          ? await isOutOfTrash(made, session)
          : bookmark !== undefined &&
            (await client.bookmark(bookmark))?.highlights?.some(
              ({ _id }) => _id === made,
            ) === true;
    return isThere ? [made] : [];
  }
  const isNew = (id: string): boolean => !request.before.includes(id);
  switch (request.kind) {
    case "bookmark": {
      const link = request.body["link"];
      const found: string[] = [];
      for (const id of typeof link === "string"
        ? await client.exists([link])
        : [])
        if (isNew(String(id)) && (await isOutOfTrash(String(id), session)))
          found.push(String(id));
      return found;
    }
    case "collection":
      return (await client.collections())
        .filter((one) => collectionMadeBy(request, one))
        .map(({ _id }) => String(_id));
    case "highlight":
      return ((await client.bookmark(request.bookmark))?.highlights ?? [])
        .filter(({ _id, text }) => isNew(_id) && text === request.body.text)
        .map(({ _id }) => _id);
  }
}

async function isOutOfTrash(id: string, session: Session): Promise<boolean> {
  const found = await session.client.bookmark(id);
  return found !== undefined && spaceOf(found) !== trash;
}

/** Deletes what a create made, or answers it where somebody has changed it since an earlier try. */
async function undo(
  change: Change,
  id: string,
  request: Request,
  held: OutboundIntent,
  context: WriteContext,
  session: Session,
): Promise<Made | undefined> {
  const { client } = session;
  const { kind } = request;
  const account = await session.account();
  const wanted = { kind, made: id };
  switch (kind) {
    case "bookmark": {
      const found = await client.bookmark(id);
      if (found === undefined) return undefined;
      if (isRestored(held, found))
        return { id, entry: await bookmarkEntry(found, account, session) };
      await sendTrash(change, id, found, context, session, wanted);
      return undefined;
    }
    case "collection": {
      const found = await client.collection(id);
      if (found === undefined) return undefined;
      const version = JSON.stringify([found.title, found.parent?.$id ?? null]);
      // The delete was sent once it held nothing.
      if (
        isUnansweredDelete(held) &&
        (isBackSince(held, version) ||
          (await heldIn(found._id, { pages: 1, nested: true }, session)).found
            .length > 0)
      )
        return { id, entry: await collectionEntry(found, session) };
      const journal = { ...wanted, version };
      await deleteCollection(change, found, context, session, journal);
      return undefined;
    }
    case "highlight": {
      if (request.bookmark === undefined) return undefined;
      const { bookmark } = request;
      const found = (await client.bookmark(bookmark))?.highlights?.find(
        ({ _id }) => _id === id,
      );
      if (found === undefined) return undefined;
      const version = found.lastUpdate ?? "";
      if (isBackSince(held, version))
        return highlightMade(found, bookmark, account);
      const highlights = [{ _id: id, text: "" }];
      await sendDelete(
        change,
        context,
        { ...wanted, bookmark, version },
        {
          send: () => session.change(change.item, bookmark, { highlights }),
          isRefused,
        },
      );
      return undefined;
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
        await collectionMaking(change, context, session),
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
        highlightMaking(item, bookmark, found, change),
        context,
        session,
      );
    }
  }
}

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

// A bookmark sits in one collection: where a change leaves more than one, the first added wins and a condition says so.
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

async function viewOnly(
  item: Item,
  collection: number,
  session: Session,
): Promise<void> {
  if (collection <= 0 || !(await viewOnlyIn(session)).has(collection)) return;
  const found = (await session.collections()).find(
    (one) => one._id === collection,
  );
  throw decline(
    item,
    `the account can only view the collection ${found?.title ?? String(collection)}`,
  );
}

// The collection a bookmark now in Trash was in, `unsorted` for none.
function collectionBefore(change: Change): number | undefined {
  const was = Number(
    fieldsOf(change.beforeTrash)["collection"] ??
      textOf(change.item, "raindrop_collection"),
  );
  return Number.isSafeInteger(was) ? was : undefined;
}

/** The collection where Raindrop has it, or `unsorted` where a trash deleted it, whose restore then takes the bookmark. Throws while one restored isn't made again. */
async function placeIn(
  collection: number,
  bookmark: string | undefined,
  context: WriteContext,
  session: Session,
): Promise<number> {
  if (
    collection <= 0 ||
    (await session.collections()).some((one) => one._id === collection) ||
    (await session.client.collection(String(collection))) !== undefined
  )
    return collection;
  const { items } = await context.inspect(collectionType.id, {
    links: [String(collection)],
  });
  const back = items.find((one) => one.state === "active");
  if (back !== undefined)
    throw new Unreachable(
      `A bookmark waits until Raindrop has ${named(back)}, which it goes in`,
    );
  const row = items.find((one) => one.state === "trashed");
  if (row !== undefined && bookmark !== undefined)
    await file(
      new Map([[row.id, { ids: new Set([Number(bookmark)]), total: 1 }]]),
      context,
    );
  return unsorted;
}

async function restoredTo(
  change: Change,
  context: WriteContext,
  session: Session,
  bookmark?: string,
): Promise<number> {
  const moves = change.connections?.[inCollection];
  const drawn = linksOf(moves?.added, "collection_id")[0];
  const before = collectionBefore(change);
  const was = before === undefined ? undefined : madeAgain(before, context);
  // A collection in the bin leaves the row's connections without a person taking the bookmark out of it.
  const takenOut = linksOf(
    moves?.removed.filter((one) => one.state === "active"),
    "collection_id",
  );
  if (drawn === undefined && was !== undefined && takenOut.includes(was))
    return unsorted;
  const wanted = drawn ?? was;
  if (wanted === unsorted) return unsorted;
  if (
    wanted !== undefined &&
    (await placeIn(wanted, bookmark, context, session)) === wanted
  )
    return wanted;
  context.log.condition(
    `raindrop-restored-unsorted:${change.item.id}`,
    wanted === undefined
      ? `Which collection ${named(change.item)} was in before Raindrop's Trash isn't known, so it was restored to Unsorted`
      : `Raindrop no longer has the collection ${String(wanted)}, which ${named(change.item)} goes in, so it was restored to Unsorted`,
  );
  return unsorted;
}

async function viewOnlyIn(
  session: Session,
  bookmark?: RaindropBookmark,
): Promise<ReadonlySet<number>> {
  if (bookmark !== undefined && spaceOf(bookmark) <= 0) return new Set();
  return viewOnlyOf(await session.collections());
}

async function bookmarkEntry(
  bookmark: RaindropBookmark,
  account: string,
  session: Session,
  wasIn?: number,
): Promise<Entry> {
  return bookmarkOf(
    bookmark,
    account,
    await viewOnlyIn(session, bookmark),
    wasIn !== undefined && wasIn > 0 ? String(wasIn) : undefined,
  ).entry;
}

// `PUT` leaves a bookmark already in Trash as it is, so one moved there meanwhile is never deleted for good.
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
    after = await session.toTrash(link);
  }
  if (after === undefined) return undefined;
  if (purging && context.env.raindrop_purge_deletes) {
    if (spaceOf(after) === trash) await client.deleteBookmark(link);
    return undefined;
  }
  return after;
}

const versionOf = ({ lastUpdate = "" }: RaindropBookmark): string => lastUpdate;

const isRefused = (error: unknown): boolean =>
  error instanceof RaindropFailed &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500;

/** The bookmark that a kept delete is of, also where the trash overtook its create. */
const deletedBy = (held: OutboundIntent): unknown =>
  textOf(held.change.item, "raindrop_id") ?? journaledDelete(held)?.["made"];

const isOf =
  (...bookmarks: readonly string[]) =>
  (held: OutboundIntent): boolean =>
    bookmarks.some((id) => id === deletedBy(held));

/** Throws while a move to Trash of such a bookmark has no answer, since what changes the bookmark would read as a restore. */
function afterTrashOf(
  item: Item,
  isChanged: (trash: OutboundIntent) => boolean,
  context: WriteContext,
): void {
  const waits = unansweredDeletes(context).find(isChanged);
  if (waits !== undefined)
    throw new Unreachable(
      `The change to ${named(item)} waits until Raindrop has answered whether it moved ${named(waits.change.item)} to Trash`,
    );
}

const isRestored = (
  held: OutboundIntent | undefined,
  current: RaindropBookmark,
): boolean =>
  spaceOf(current) !== trash && isBackSince(held, versionOf(current));

const restoredSince =
  "Raindrop never answered whether it moved it to Trash, and it was restored or changed there since. Delete it in Raindrop if you don't want it";

function sendTrash(
  change: Change,
  link: string,
  current: RaindropBookmark,
  context: WriteContext,
  session: Session,
  beside: Readonly<Record<string, JsonValue>> = {},
): Promise<RaindropBookmark | undefined> {
  const purging = change.kind === "purged";
  if (
    spaceOf(current) === trash &&
    !(purging && context.env.raindrop_purge_deletes)
  )
    return Promise.resolve(current);
  return sendDelete(
    change,
    context,
    { ...beside, version: versionOf(current), collection: spaceOf(current) },
    {
      send: () => toTrash(link, current, purging, context, session),
      // A purge can be refused once its bookmark is in Trash.
      isRefused: (error) => !purging && isRefused(error),
    },
  );
}

function modifiedOf(answer: Record<string, unknown> | undefined): number {
  const modified = answer?.["modified"];
  return typeof modified === "number" ? modified : 0;
}

// Tags only added go with update-many, which appends them. A removal reads the list just before writing it back, since it may hold tags Marfa has not read yet, then reads it again to check.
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
    const modified = await session.addTags(item, link, space, added);
    const after = await client.bookmark(link);
    if (after === undefined) throw gone(item);
    if (modified !== 1 && !added.every((tag) => after.tags?.includes(tag))) {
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
  await session.change(item, link, { tags: kept });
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
    if (current === undefined) return settleDelete(change, context);
    const space = spaceOf(current);
    const was = space === trash ? collectionBefore(change) : space;
    if (isRestored(context.outbound.get(item.id), current)) {
      if (kind === "purged") throw decline(item, restoredSince);
      const entry = await bookmarkEntry(current, account, session);
      // Only the link, so that what Raindrop holds now reads as a change.
      return settleDelete(change, context, {
        ...entry,
        properties: { raindrop_id: link },
      });
    }
    if (space !== trash) {
      await viewOnly(item, space, session);
      if (kind === "trashed")
        await context.keepBeforeTrash(item, { collection: space });
    }
    const after = await sendTrash(change, link, current, context, session);
    return settleDelete(
      change,
      context,
      after && (await bookmarkEntry(after, account, session, was)),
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
      body["collection"] = {
        $id: await restoredTo(change, context, session, link),
      };
    } else if (change.connections?.[inCollection] !== undefined) {
      wasIn = movedTo(
        change,
        Number(textOf(item, "raindrop_collection") ?? unsorted),
        context,
      );
    }
  } else if (change.connections?.[inCollection] !== undefined) {
    const target = await placeIn(
      movedTo(change, space, context),
      link,
      context,
      session,
    );
    if (target !== space) {
      await viewOnly(item, target, session);
      body["collection"] = { $id: target };
    }
  }
  let after: RaindropBookmark | undefined;
  if (Object.keys(body).length > 0) {
    after = await session.change(item, link, body);
    if (after === undefined) throw gone(item);
  }
  if (change.tags !== undefined) {
    const placed = after === undefined ? space : spaceOf(after);
    after =
      (await carryTags(item, link, placed, change.tags, session)) ?? after;
  }
  if (after === undefined) {
    return kind !== "restored" &&
      change.connections?.[inCollection] === undefined
      ? undefined
      : bookmarkEntry(current, account, session, wasIn);
  }
  return bookmarkEntry(after, account, session, wasIn);
}

function parentOf(change: Change): number | undefined {
  return linksOf(change.connections?.[childOf]?.added, "collection_id")[0];
}

async function collectionMaking(
  change: Change,
  context: WriteContext,
  session: Session,
): Promise<Making> {
  const { item } = change;
  const above = parentOf(change);
  const parent = above === undefined ? undefined : madeAgain(above, context);
  const kept = fieldsOf(change.beforeTrash)["title"];
  // A title the row lacks and nobody cleared is one the mapping leaves out.
  const title =
    textOf(item, "title") ??
    (typeof kept === "string" && kept !== "" && !change.changed.has("title")
      ? kept
      : undefined);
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
  if (parent !== undefined && under === undefined) {
    const { items } = await context.inspect(collectionType.id, {
      links: [String(parent)],
    });
    const [row] = items.filter((one) => one.state === "active");
    if (row !== undefined)
      throw new Unreachable(
        `${named(item)} waits until Raindrop has ${named(row)}, which it is nested in`,
      );
  }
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

/** `listed` are the collections that Raindrop lists, where a parent that it doesn't list counts as none. */
async function collectionEntry(
  collection: RaindropCollection,
  session: Session,
  listed: readonly RaindropCollection[] = [
    { _id: collection.parent?.$id ?? 0 },
  ],
): Promise<Entry> {
  const user = await session.user();
  return collectionOf(
    collection,
    String(user._id),
    placementOf(user.groups),
    new Set(listed.map(({ _id }) => _id)),
  ).entry;
}

function owned(item: Item, collection: RaindropCollection): void {
  const level = collection.access?.level;
  if (typeof level === "number" && level < 4) {
    throw decline(item, "the account does not own the collection");
  }
}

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
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const { client } = session;
  const current = await client.collection(link);
  if (kind === "trashed" || kind === "purged") {
    if (current === undefined) return undefined;
    owned(item, current);
    await deleteCollection(change, current, context, session);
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

const emptyingRounds = 3;

// The newest 2,500 of a collection, more than there is room to name.
const pagesKept = 50;

interface Listing {
  readonly found: readonly RaindropBookmark[];
  readonly isWhole: boolean;
}

/** The newest bookmarks of a collection. */
async function heldIn(
  id: number,
  { pages, nested }: { pages: number; nested: boolean },
  { client }: Session,
): Promise<Listing> {
  const found: RaindropBookmark[] = [];
  for (let page = 0; page < pages; page += 1) {
    const body = await client.request(`raindrops/${String(id)}`, {
      nested: String(nested),
      sort: "-created",
      perpage: String(pageSize),
      page: String(page),
    });
    const items = (body as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(items)) {
      throw new Unreachable(
        `Raindrop answered no list of the bookmarks in the collection ${String(id)}, so it is not deleted`,
      );
    }
    found.push(
      ...items.filter(
        (one): one is RaindropBookmark =>
          typeof one === "object" &&
          one !== null &&
          typeof (one as { _id?: unknown })._id === "number",
      ),
    );
    if (items.length < pageSize) return { found, isWhole: true };
  }
  return { found, isWhole: false };
}

// Raindrop's own delete sends nested bookmarks to Trash, so each is emptied into Unsorted first and the whole checked empty just before the delete. A bookmark moved in between still goes to Trash, where it is kept.
async function deleteCollection(
  change: Change,
  top: RaindropCollection,
  context: WriteContext,
  session: Session,
  journal?: Parameters<typeof sendDelete>[2],
): Promise<void> {
  const { client } = session;
  const { item } = change;
  const id = top._id;
  const ids = new Set([id]);
  for (let round = 0; ; round += 1) {
    let collections = await client.collections();
    if (round === 0 && (await movedOut(id, collections, context, session)))
      collections = await client.collections();
    for (const one of descendantsOf(id, collections)) ids.add(one);
    const { found } = await heldIn(id, { pages: 1, nested: true }, session);
    for (const one of found) {
      const space = spaceOf(one);
      if (space > 0) ids.add(space);
    }
    afterTrashOf(
      item,
      ({ request }) =>
        ids.has(Number(journaledDelete({ request })?.["collection"])),
      context,
    );
    if (change.kind === "trashed" && (round === 0 || found.length > 0))
      await keepFilings(change, top, ids, collections, context, session);
    if (found.length === 0) {
      const send = () => client.deleteCollection(String(id));
      if (journal === undefined) await send();
      else await sendDelete(change, context, journal, { send, isRefused });
      session.forget();
      return;
    }
    if (round === emptyingRounds) {
      session.forget();
      throw new Unreachable(
        `Raindrop still holds some bookmarks in ${named(item)} or the collections nested in it (${found
          .slice(0, 5)
          .map((one) => String(one._id))
          .join(
            ", ",
          )}) after moving them to Unsorted, so it is not deleted until a later run empties it`,
      );
    }
    for (const one of ids) await client.moveAll(one, unsorted);
  }
}

/** Moves to the top level each collection nested in the one deleted that isn't in Marfa's bin, since Raindrop's delete takes it too. */
async function movedOut(
  id: number,
  collections: readonly RaindropCollection[],
  context: WriteContext,
  { client }: Session,
): Promise<boolean> {
  const nested = descendantsOf(id, collections);
  if (nested.length === 0) return false;
  const { items } = await context.inspect(collectionType.id, {
    links: nested.map(String),
  });
  const active = new Set(
    linksOf(
      items.filter((one) => one.state === "active"),
      "collection_id",
    ),
  );
  for (const { _id, parent } of collections)
    if (active.has(_id) && !active.has(parent?.$id ?? id))
      await client.updateCollection(String(_id), { parent: null });
  return active.size > 0;
}

/** Keeps what each collection a trash deletes holds, before anything is moved out of it. */
async function keepFilings(
  { item }: Change,
  top: RaindropCollection,
  ids: ReadonlySet<number>,
  collections: readonly RaindropCollection[],
  context: WriteContext,
  session: Session,
): Promise<void> {
  const nested = [...ids].filter((id) => id !== top._id);
  const { items } =
    nested.length === 0
      ? { items: [] }
      : await context.inspect(collectionType.id, {
          links: nested.map(String),
        });
  const rows = new Map(
    items
      .filter((one) => one.state === "trashed")
      .map((one) => [Number(textOf(one, "collection_id")), one.id]),
  );
  const into = new Map<
    string,
    { ids: Set<number>; total: number; title: string }
  >();
  // What a nested collection holds whose row a restore of this one doesn't bring back.
  let lost = 0;
  for (const id of [...nested, top._id]) {
    const { found, isWhole } = await heldIn(
      id,
      { pages: pagesKept, nested: false },
      session,
    );
    const one =
      id === top._id ? top : collections.find(({ _id }) => _id === id);
    const held = new Set(found.map(({ _id }) => _id));
    const total = Math.max(held.size, isWhole ? 0 : (one?.count ?? 0));
    const row = id === top._id ? item.id : rows.get(id);
    if (row !== undefined && one !== undefined)
      await context.keepBeforeTrash(
        { id: row },
        undefined,
        await collectionEntry(one, session, collections),
      );
    if (row === undefined) lost += total;
    else
      into.set(row, {
        ids: held,
        total: id === top._id ? total + lost : total,
        title: one?.title ?? "",
      });
  }
  await file(into, context);
}

// Raindrop names no limit for one update, and takes at most this many in one create.
const movedAtOnce = 100;

/** Puts back in a restored collection each bookmark it held that nobody has filed since. */
async function refill(
  change: Change,
  id: string,
  context: WriteContext,
  session: Session,
): Promise<void> {
  const { item } = change;
  const say = (message: string): void => {
    context.log.condition(`raindrop-collection-restored:${item.id}`, message);
  };
  const filing = filingOf(change.beforeTrash);
  if (filing === undefined) {
    if (change.was === "trashed" && textOf(item, "collection_id") !== id)
      say(
        `${named(item)} was made again in Raindrop empty, since which bookmarks it held isn't known. Look for them in Unsorted`,
      );
    return;
  }
  // Moving one whose move to Trash has no answer would read as a restore of it.
  const waiting = new Set(
    unansweredDeletes(context).map((held) => Number(deletedBy(held))),
  );
  const ids = [...filing.ids].filter((one) => !waiting.has(one));
  let moved = 0;
  let refused = 0;
  for (let at = 0; at < ids.length; at += movedAtOnce) {
    const some = ids.slice(at, at + movedAtOnce);
    try {
      moved += await session.moveFromUnsorted(item, some, Number(id));
    } catch (error) {
      if (!(answerFor(error) instanceof Refused)) throw error;
      refused += some.length;
    }
  }
  const elsewhere = ids.length - moved - refused;
  const deleted =
    elsewhere > 0
      ? Math.min(elsewhere, await countGone(ids, Number(id), context))
      : 0;
  const without = [
    [
      filing.total - filing.ids.size,
      "whose place in it wasn't kept, which went to Unsorted",
    ],
    [refused, "that Raindrop refused to move"],
    [deleted, "deleted or archived since"],
  ].filter((one): one is [number, string] => Number(one[0]) > 0);
  if (without.length === 0) return;
  const count = without.reduce((sum, [one]) => sum + one, 0);
  say(
    `${named(item)} is back in Raindrop without ${String(count)} of the ${String(filing.total)} bookmarks it held: ${without.map(([one, why]) => `${String(one)} ${why}`).join(", and ")}`,
  );
}

/** Counts those deleted or archived since. One in the bin, or on its way out, goes to `collection` when it is restored. */
async function countGone(
  ids: readonly number[],
  collection: number,
  context: WriteContext,
): Promise<number> {
  // With bookmarks turned off, Marfa can't tell.
  if (context.written(bookmarkType.id).length === 0) return 0;
  const { items } = await context.inspect(bookmarkType.id, {
    links: ids.map(String),
  });
  for (const one of items)
    if (
      one.state !== "archived" &&
      textOf(one, "raindrop_collection") !== String(collection)
    )
      await context.keepBeforeTrash(one, (kept) =>
        fieldsOf(kept)["collection"] === unsorted ? { collection } : undefined,
      );
  return ids.length - items.filter((one) => one.state === "active").length;
}

const remadeKey = "remade";
const mostRemade = 500;

function remadeIn(context: WriteContext): Record<string, string> {
  const held = context.state.get(remadeKey);
  return typeof held === "object" && held !== null
    ? (held as Record<string, string>)
    : {};
}

// A bookmark in the bin remembers its collection by the ID it had.
function noteRemade(
  was: string | undefined,
  made: string,
  context: WriteContext,
): void {
  if (was === undefined || was === made) return;
  context.state.setFromRead(
    remadeKey,
    Object.fromEntries(
      [
        ...Object.entries(remadeIn(context)).filter(([id]) => id !== was),
        [was, made] as const,
      ].slice(-mostRemade),
    ),
  );
}

/** The collection as Raindrop has it now, where it was made again since. */
function madeAgain(id: number, context: WriteContext): number {
  const remade = new Map(Object.entries(remadeIn(context)));
  let now = String(id);
  for (let next = remade.get(now); next !== undefined; next = remade.get(now)) {
    remade.delete(now);
    now = next;
  }
  return Number(now);
}

function bookmarkOfHighlight(change: Change): string | undefined {
  const rows =
    change.connections?.[excerptOf]?.added ?? change.placement?.[excerptOf];
  for (const one of rows ?? []) {
    const id = one.properties["raindrop_id"];
    if (typeof id === "string" && id !== "") return id;
  }
  const kept = fieldsOf(change.beforeTrash)["bookmark"];
  return (
    textOf(change.item, "raindrop_bookmark") ??
    (typeof kept === "string" ? kept : undefined)
  );
}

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
  change: Change,
): Making {
  const kept = fieldsOf(change.beforeTrash);
  // A field the row lacks and nobody cleared is one the mapping leaves out.
  const keptOf = (field: string): string | undefined => {
    const value = kept[field];
    return typeof value === "string" && !change.changed.has(field)
      ? value
      : undefined;
  };
  const text = textOf(item, "text") ?? keptOf("text");
  if (text === undefined) {
    throw new Refused(
      `${named(item)} has no text, which every Raindrop highlight needs`,
    );
  }
  const note = textOf(item, "note") ?? keptOf("note");
  const color =
    colorOf(item, new Set(["color", "raindrop_color"])) ??
    (change.changed.has("color") ? undefined : keptOf("raindrop_color"));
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
  context: WriteContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const { client } = session;
  const bookmark = bookmarkOfHighlight(change);
  if (bookmark === undefined) {
    throw new Refused(`${named(item)} is on no bookmark Raindrop knows`);
  }
  afterTrashOf(item, isOf(bookmark), context);
  const found = await client.bookmark(bookmark);
  const held = found?.highlights?.find((one) => one._id === link);
  if (kind === "trashed" || kind === "purged") {
    if (found === undefined || held === undefined) return undefined;
    await viewOnly(item, spaceOf(found), session);
    if (kind === "trashed") {
      const lost = Object.entries({
        text: held.text,
        note: held.note,
        raindrop_color:
          textOf(item, "color") === held.color ? undefined : held.color,
      }).filter(
        ([field, value]) =>
          typeof value === "string" &&
          value !== "" &&
          textOf(item, field) === undefined,
      );
      const kept = await context.keepBeforeTrash(
        item,
        {
          bookmark,
          ...(Object.fromEntries(lost) as Record<string, string>),
        },
        highlightOf(held, bookmark, await session.account()),
      );
      if (!kept && lost.length > 0)
        throw decline(
          item,
          `the mapping leaves out its ${lost.map(([field]) => (field === "raindrop_color" ? "color" : field)).join(" and ")}, which is too long to keep for a restore, so it stays in Raindrop`,
        );
    }
    await session.change(item, bookmark, {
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
  if (Object.keys(body).length === 0)
    return kind === "restored"
      ? highlightOf(held, bookmark, await session.account())
      : undefined;
  await viewOnly(item, spaceOf(found), session);
  const after = await session.change(item, bookmark, {
    highlights: [{ _id: link, ...body }],
  });
  const now = after?.highlights?.find((one) => one._id === link);
  if (after === undefined || now === undefined) throw gone(item);
  return highlightOf(now, bookmark, await session.account());
}

interface Deleting {
  readonly id: string;
  readonly takes?: string[];
  readonly trashed?: boolean;
  readonly operation: Operation;
}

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

interface Planned {
  readonly delete: Deleting;
  readonly bookmark?: {
    readonly link: string;
    readonly purge: boolean;
    readonly held: OutboundIntent | undefined;
  };
}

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

// Counts what Raindrop holds now: a bookmark already in Trash counts only where a purge deletes it for good, one Raindrop no longer has not at all, and a collection with every collection nested in it. A bookmark Raindrop answers 403 for counts in the library as a whole.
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
    if (held !== undefined && !isDeleteIntent(held)) {
      const request = requestOf(held.request);
      const made = request && madeIn(request);
      if (held.acknowledged || made === undefined) continue;
      const takes =
        request?.kind === "collection" ? await nestedIn(Number(made)) : [];
      planned.push({
        delete: {
          id: item.id,
          ...(takes.length > 0 && { takes }),
          trashed,
          operation: operationOf(kindOf(item), trashed, purgeDeletes),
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
          bookmark: { link, purge: !trashed, held },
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
      // Raindrop refused this one bookmark: it counts in the library, and its own carry is refused.
      if (!(error instanceof RaindropFailed && error.status === 403)) {
        throw error;
      }
      library.push(one.delete);
      continue;
    }
    if (found === undefined) continue;
    const space = spaceOf(found);
    if (space === trash && !(one.bookmark.purge && purgeDeletes)) continue;
    if (isRestored(one.bookmark.held, found)) continue;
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
  const overLibrary = overHold(total, size);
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
