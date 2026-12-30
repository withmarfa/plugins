import {
  Declined,
  holdLimit,
  isBackSince,
  LinkTaken,
  Refused,
  sendDelete,
  Unreachable,
  type Change,
  type Deleting,
  type DeletingFrom,
  type Entry,
  type FoundBy,
  type Item,
} from "@withmarfa/connector";
import { remember, remembered } from "../highlight-memory.js";
import {
  RateLimited,
  ReadFailed,
  ReadwiseAuthorizationError,
} from "../http.js";
import { identity } from "../mapping.js";
import { text, type OutboundContext } from "../outbound-vendor.js";
import { nothingMade } from "../write-http.js";
import { parseConfig } from "../reader/config.js";
import { bookType, listType, writableBookFields } from "../types.js";
import { BooksClient, BooksRefused, type Book, type List } from "./client.js";
import { asked, held, marfaFieldOf, type Asked } from "./fields.js";
import { booksLike, identityOf } from "./join.js";
import {
  booksMadeBy,
  listsMadeBy,
  makingBook,
  makingOf,
  type Making,
} from "./journal.js";
import {
  bookId,
  deletedShelf,
  listId,
  listLink,
  mapList,
  shelfPair,
} from "./mapping.js";
import { moved, movedMessage, stateKey } from "./state.js";

const scope = "Readwise Books";

/** What holds back Books holds back nothing else: the kit would pause Highlights and Reader too for a deadline it was told of, and a token refused by Books alone may still work for them. */
async function alone<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof RateLimited ||
      error instanceof ReadFailed ||
      error instanceof ReadwiseAuthorizationError ||
      (error instanceof Unreachable && error.retryAt !== undefined)
    )
      throw new Unreachable(
        `Readwise Books could not take this, so it is tried again next run: ${error.message}`,
        {
          scope,
          ...(error instanceof Unreachable &&
            error.requestNotApplied === true &&
            nothingMade),
        },
      );
    throw error;
  }
}

/** Books as one run's changes see it, each part read once. */
class Session {
  readonly account: string;
  readonly client: BooksClient;
  readonly moved: boolean;
  /** Set where the run's deletes could not be counted, so none of them is sent. */
  uncounted = false;
  private books: Promise<Book[]> | undefined;
  private listed: Promise<List[]> | undefined;
  private standing: Promise<Book[]> | undefined;
  private readonly connected = new Map<string, Promise<Item[] | undefined>>();

  constructor({ env, signal, state }: OutboundContext) {
    const config = parseConfig(env);
    this.account = config.account;
    this.client = new BooksClient(
      config.booksBase,
      env.readwise_access_token,
      signal,
    );
    this.moved = moved(state.get(stateKey), config);
  }

  readonly library = (): Promise<Book[]> =>
    (this.books ??= this.client.library().then(({ found }) => found));

  readonly lists = (): Promise<List[]> => (this.listed ??= this.client.lists());

  /** The books the run may delete, read together: one read for each would use up what Readwise allows in a minute. */
  readonly doomed = new Set<number>();

  async book(id: number): Promise<Book | undefined> {
    if (!this.doomed.has(id)) return (await this.client.books([id]))[0];
    this.standing ??= this.client.books([...this.doomed]);
    return (await this.standing).find((one) => one.id === id);
  }

  /** `undefined` where the owner's mapping keeps no books on lists. */
  members(
    list: string,
    { linked }: OutboundContext,
  ): Promise<Item[] | undefined> {
    const members =
      this.connected.get(list) ??
      linked(
        bookType.id,
        "in-collection",
        { type: listType.id, id: listLink(this.account, list) },
        { rows: "all" },
      ).then((held) => held?.rows);
    this.connected.set(list, members);
    return members;
  }
}

// The kit hands every callback of a run one context.
const sessions = new WeakMap<OutboundContext, Session>();
function sessionOf(context: OutboundContext): Session {
  const session = sessions.get(context) ?? new Session(context);
  sessions.set(context, session);
  return session;
}

/** The create sent before that may have made something, since its answer never came. */
function pendingMaking(
  { item }: Change,
  { outbound }: OutboundContext,
): Making | undefined {
  const pending = outbound.get(item.id);
  return pending?.acknowledged === false && pending.requestNotApplied !== true
    ? makingOf(pending.request)
    : undefined;
}

/** Keeps a create before it is sent. One that made nothing is kept anew, since what it is told from may have changed. */
async function keep(
  change: Change,
  { outbound }: OutboundContext,
  making: Making,
): Promise<void> {
  const { id } = change.item;
  const pending = outbound.get(id);
  const intent = { request: { ...making }, baseline: null };
  if (pending?.acknowledged === false && pending.requestNotApplied === true) {
    await outbound.prepareRetry(id, pending.token);
    await outbound.advance(id, pending.token, intent);
  } else await outbound.save(change, intent);
}

/** Every way out of a journaled change that did what it asked. */
async function settle(
  { item }: Change,
  { outbound }: OutboundContext,
  answer?: Entry,
): Promise<Entry | undefined> {
  const pending = outbound.get(item.id);
  if (pending?.acknowledged === false)
    await outbound.acknowledge(item.id, pending.token, answer);
  return answer;
}

async function link(
  item: Item,
  value: string,
  foundBy: FoundBy,
  context: OutboundContext,
): Promise<void> {
  try {
    await context.setLink(item, value, foundBy);
  } catch (error) {
    if (error instanceof LinkTaken)
      throw new Refused(
        `Another item in Marfa already holds this one of Readwise Books: ${error.message}`,
      );
    throw error;
  }
}

const unsure = (what: string) =>
  new Unreachable(
    `Readwise Books has more than one ${what} that this one may have made. Delete there those you don't want, and it is settled next run`,
  );

const shelfOf = (from: unknown): string | undefined => {
  const shelf = (from as { shelf?: unknown } | null | undefined)?.shelf;
  return typeof shelf === "string" && shelf !== "" ? shelf : undefined;
};

/** The shelf that brings a book back, since nothing can be put on none or back to unsorted. */
function shelfBack(
  { item, kind, beforeTrash }: Change,
  context: OutboundContext,
): string {
  const shelf = shelfOf(item.properties) ?? shelfOf(beforeTrash);
  if (shelf !== undefined && shelf !== "unsorted") return shelf;
  if (shelf === undefined && kind === "restored")
    context.log.condition(
      `readwise:books-shelf:${item.id}`,
      `Which shelf "${text(item, "title")}" was on isn't known, so it was put on Want to Read in Readwise Books`,
    );
  return "want_to_read";
}

// Books names the end of two dates out of order, whichever of them was sent.
const otherDate: Readonly<Record<string, string>> = {
  started_reading_at: "finished_reading_at",
  finished_reading_at: "started_reading_at",
};

/** Sends what Books takes. One field refused refuses the whole, so the rest goes again without it. */
async function sendFields(
  id: number,
  { fields, refused }: Asked,
  changed: ReadonlySet<string>,
  client: BooksClient,
): Promise<void> {
  while (Object.keys(fields).length > 0)
    try {
      await client.update(id, fields);
      return;
    } catch (error) {
      if (!(error instanceof BooksRefused)) throw error;
      const named = [...error.fields].flatMap(([field, why]) => {
        const sent = field in fields ? field : otherDate[field];
        return sent !== undefined && sent in fields
          ? [[sent, why] as const]
          : [];
      });
      if (named.length === 0) throw error;
      for (const [field, why] of named) {
        Reflect.deleteProperty(fields, field);
        refused.set(marfaFieldOf(field, changed), why);
      }
    }
}

async function sendMemberships(
  { connections }: Change,
  id: number,
  refused: Map<string, string>,
  { account, client }: Session,
): Promise<void> {
  const { added = [], removed = [] } = connections?.["in-collection"] ?? {};
  for (const list of [...added, ...removed]) {
    const target = listId(list, account);
    if (target === undefined) continue;
    const named = `in-collection "${text(list, "title")}"`;
    try {
      if (removed.includes(list)) await client.leave(target, id);
      else if ((await client.join(target, [id])) > 0)
        refused.set(named, "Readwise did not put the book on this list");
    } catch (error) {
      if (!(error instanceof BooksRefused)) throw error;
      refused.set(
        named,
        error.missing ? "Readwise no longer has this list" : error.message,
      );
    }
  }
}

function reasons(refused: ReadonlyMap<string, string>): string {
  return `Readwise Books did not take ${[...refused].map(([field, why]) => `${field} (${why})`).join(", ")}`;
}

/** Finds the row's book, or makes it, and links the row to it. */
async function takeBook(
  change: Change,
  context: OutboundContext,
  { account, client }: Session,
  library: readonly Book[],
): Promise<Pick<Book, "id" | "status">> {
  const { item } = change;
  const standing = library.find(({ id }) => id === bookId(item, account));
  if (standing !== undefined) return standing;
  const take = async (id: number, foundBy: FoundBy) => {
    await link(item, identity(account, "book", id), foundBy, context);
    remember("taken", `book:${String(id)}`, context);
  };
  const like = booksLike(item.properties, library);
  if (like.length > 1)
    throw new Refused(
      "Readwise Books has several books like this one, so it stays in Marfa. Give it the `isbn` or the `asin` of the one you mean",
    );
  const [found] = like;
  const making = pendingMaking(change, context);
  if (found !== undefined) {
    // Only an app makes one that Books says came from its API.
    const isMade =
      making?.op === "create-book" &&
      booksMadeBy(making, library).like.includes(found);
    await take(
      found.id,
      isMade || found.status === deletedShelf ? "id" : "likeness",
    );
    return found;
  }
  const product = identityOf(item.properties);
  if (product === undefined)
    throw new Refused(
      "Readwise Books needs an `isbn`, an `asin`, or a `title` and an `author` to make a book",
    );
  if (making === undefined)
    await keep(change, context, makingBook(product, library));
  const id = await client.create(product);
  try {
    await take(id, "id");
  } catch (error) {
    // Books puts a deleted book it is asked for back on a shelf.
    const before = library.find((book) => book.id === id);
    if (error instanceof Refused && before?.status === deletedShelf)
      await client.remove(id);
    throw error;
  }
  return { id, status: "want_to_read" };
}

/** Puts a restored book back on the lists it is still connected to in Marfa, which may have been made again without it. */
async function rejoin(
  item: Item,
  id: number,
  context: OutboundContext,
  session: Session,
): Promise<void> {
  const on = (await session.library()).find((book) => book.id === id)?.list_ids;
  for (const list of await session.lists()) {
    if (on?.includes(list.id) === true) continue;
    const members = await session.members(list.id, context);
    if (members === undefined) {
      context.log.condition(
        `readwise:books-members:${item.id}`,
        `"${text(item, "title")}" was restored in Readwise Books without its lists, since your mapping keeps no record of them. Add it to them in Readwise`,
      );
      return;
    }
    if (members.some((row) => row.id === item.id))
      await session.client.join(list.id, [id]);
  }
}

/** Makes the row's book, or takes the one already there, then sends what the row says of it. */
async function createBook(
  change: Change,
  context: OutboundContext,
  session: Session,
  remake = false,
): Promise<Entry | undefined> {
  const { item } = change;
  const { properties: row } = item;
  const library = await session.library();
  const own = new Set<string>(
    writableBookFields.filter(
      (field) =>
        (row[field] ?? "") !== "" &&
        // A shelf Books gave the row can be one it does not take.
        !(remake && (field === "shelf" || field === "progress")),
    ),
  );
  const { refused: wrong } = asked(item, own);
  if (wrong.size > 0) throw new Refused(reasons(wrong));
  const { id, status } = await takeBook(change, context, session, library);
  const wanted = asked(item, own, status);
  if (remake || status === deletedShelf)
    wanted.fields.status ??= shelfBack(change, context);
  await sendFields(id, wanted, own, session.client);
  if (remake) await rejoin(item, id, context, session);
  else await sendMemberships(change, id, wanted.refused, session);
  if (wanted.refused.size > 0)
    throw new Refused(`${reasons(wanted.refused)}. The rest was sent`);
  const { account } = session;
  const source_id = identity(account, "book", id);
  // The kit writes nothing of a remake's answer to the row, so that says what the row still holds.
  const properties: Record<string, unknown> = remake
    ? { ...row }
    : {
        ...held(item, own, wanted.fields),
        canonical_key: source_id,
        readwise_id: String(id),
        account,
      };
  // Books was never sent the note, and one said to be there would be cleared by the next read.
  Reflect.deleteProperty(properties, "notes");
  return settle(change, context, { source_id, properties });
}

async function updateBook(
  change: Change,
  context: OutboundContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, changed, kind } = change;
  const id = bookId(item, session.account);
  if (id === undefined)
    throw new Refused("It names no book of this Readwise account");
  const restored = kind === "restored";
  const on = restored
    ? (await session.client.books([id]))[0]?.status
    : undefined;
  // A shelf chosen in Books since the trash stands.
  const chosen = on === deletedShelf ? undefined : on;
  const wanted = asked(item, changed, chosen ?? shelfOf(change.beforeTrash));
  if (restored && chosen === undefined && !wanted.refused.has("shelf"))
    wanted.fields.status ??= shelfBack(change, context);
  await sendFields(id, wanted, changed, session.client);
  if (restored) await rejoin(item, id, context, session);
  await sendMemberships(change, id, wanted.refused, session);
  if (wanted.refused.size > 0)
    throw new Refused(`${reasons(wanted.refused)}. The rest was sent`);
  return settle(change, context, {
    source_id: identity(session.account, "book", id),
    properties: held(item, changed, wanted.fields),
  });
}

/** Kept before the delete, which leaves the book on no shelf but the deleted one. Books keeps the rest of it. */
async function keepShelf(
  { item }: Change,
  id: number,
  context: OutboundContext,
  session: Session,
): Promise<void> {
  const book = await session.book(id);
  if (book === undefined || book.status === deletedShelf) return;
  const { shelf, progress } = shelfPair(book.status);
  await context.keepBeforeTrash(
    item,
    { shelf: book.status },
    {
      source_id: identity(session.account, "book", id),
      properties: { shelf, progress },
      keep: context
        .written(bookType.id)
        .filter((field) => field !== "shelf" && field !== "progress"),
      changed_at: book.updated,
    },
  );
}

/** Puts a book on the deleted shelf, and answers whether it was put back on another since an earlier try. */
async function shelveDeleted(
  change: Change,
  id: number,
  context: OutboundContext,
  session: Session,
): Promise<boolean> {
  const book = await session.book(id);
  if (book === undefined || book.status === deletedShelf) return false;
  // A read tells a book put back by this too.
  const version = String(book.status_changed_at);
  if (isBackSince(context.outbound.get(change.item.id), version)) return true;
  await sendDelete(
    change,
    context,
    { version },
    // Books takes no precondition, so what a refusal leaves is as it was read.
    { send: () => session.client.remove(id), isRefused: () => false },
  );
  return false;
}

async function removeBook(
  change: Change,
  context: OutboundContext,
  session: Session,
): Promise<Entry | undefined> {
  const { item, kind } = change;
  const id = bookId(item, session.account);
  const making = pendingMaking(change, context);
  let isBack = false;
  if (id !== undefined) {
    if (kind === "trashed") await keepShelf(change, id, context, session);
    isBack = await shelveDeleted(change, id, context, session);
  } else if (making?.op === "create-book") {
    // Books answers two creates of one book with the same book, which the other row may have taken.
    const taken = new Set(remembered("taken", context));
    const { like, untitled } = booksMadeBy(
      making,
      (await session.library()).filter(
        (book) => !taken.has(`book:${String(book.id)}`),
      ),
    );
    if (like.length > 1) throw unsure("book");
    if (like.length === 0 && untitled.length > 0)
      throw new Unreachable(
        "Readwise Books has yet to fill in a book that this one may have made, so it is deleted there once it has",
      );
    for (const book of like) await session.client.remove(book.id);
  }
  if (isBack && kind === "purged")
    throw new Declined(
      `Readwise Books still holds "${text(item, "title")}", which was deleted for good in Marfa: it was put back on a shelf or moved to another there after Marfa tried to delete it. Delete it in Readwise if you don't want it`,
    );
  const { canonical_key } = item.properties;
  return settle(
    change,
    context,
    // Without the book as it was, the kit could not tell that a person put it back on a shelf.
    kind === "trashed" && id !== undefined
      ? {
          source_id: identity(session.account, "book", id),
          properties: isBack ? { canonical_key } : { ...item.properties },
        }
      : undefined,
  );
}

function listFieldsOf({ properties: row }: Item): {
  name: string;
  description: string;
} {
  const said = (field: string) => {
    const value = row[field];
    return typeof value === "string" ? value.trim() : "";
  };
  const [name, description] = [said("title"), said("description")];
  if (name === "" || name.length > 60)
    throw new Refused("a list's title takes 1 to 60 characters");
  if (description.length > 300)
    throw new Refused("a list's description takes at most 300 characters");
  return { name, description };
}

/** The lists a create with no answer may have made, those another row has taken left out. */
function madeBy(
  making: Making | undefined,
  lists: readonly List[],
  context: OutboundContext,
): List[] {
  if (making?.op !== "create-list") return [];
  const taken = new Set(remembered("taken", context));
  return listsMadeBy(making, lists).filter(
    ({ id }) => !taken.has(`list:${id}`),
  );
}

async function createList(
  change: Change,
  context: OutboundContext,
  { account, client, lists: read }: Session,
): Promise<string> {
  const { item } = change;
  const { name, description } = listFieldsOf(item);
  const lists = await read();
  const pending = pendingMaking(change, context);
  let list = lists.find(({ id }) => id === listId(item, account));
  if (list === undefined) {
    const made = madeBy(pending, lists, context);
    if (made.length > 1) throw unsure("list");
    [list] = made;
    const foundBy = list === undefined ? "id" : "likeness";
    if (list === undefined) {
      if (pending === undefined)
        await keep(change, context, {
          op: "create-list",
          name,
          before: lists.filter((one) => one.name === name).map(({ id }) => id),
        });
      // The journal finds a list by the name it was sent under, so a row renamed since is renamed after.
      list = await client.createList({
        name: pending?.op === "create-list" ? pending.name : name,
        description,
      });
      lists.push(list);
    }
    await link(item, listLink(account, list.id), foundBy, context);
    remember("taken", `list:${list.id}`, context);
  }
  if (list.name !== name || (list.description ?? "") !== description)
    await client.updateList(list.id, { name, description });
  return list.id;
}

async function updateList(
  { item, changed }: Change,
  { account, client }: Session,
): Promise<void> {
  const id = listId(item, account);
  if (id === undefined)
    throw new Refused("It names no list of this Readwise account");
  const { name, description } = listFieldsOf(item);
  const fields = {
    ...(changed.has("title") && { name }),
    ...(changed.has("description") && { description }),
  };
  if (Object.keys(fields).length > 0) await client.updateList(id, fields);
}

async function removeList(
  change: Change,
  context: OutboundContext,
  { account, client, lists }: Session,
): Promise<void> {
  const id = listId(change.item, account);
  if (id !== undefined) {
    const list = (await lists()).find((one) => one.id === id);
    if (list !== undefined && change.kind === "trashed")
      await context.keepBeforeTrash(
        change.item,
        undefined,
        mapList(account, list),
      );
    await sendDelete(
      change,
      context,
      { version: id },
      { send: () => client.removeList(id), isRefused: () => false },
    );
    return;
  }
  const making = pendingMaking(change, context);
  if (making === undefined) return;
  if (madeBy(making, await lists(), context).length > 0)
    context.log.condition(
      `readwise:books-left:${change.item.id}`,
      `The list ${change.item.id} went to the bin before Readwise Books said whether it was made. Readwise Books has a list of its name that may be it or may be yours, so nothing is deleted there. If it comes into Marfa as an item you don't want, put that in the bin to delete it in Readwise Books`,
    );
}

/** Puts back on a list made again the books still connected to it. One on the deleted shelf joins no list, and goes back with its own restore. */
async function refill(
  item: Item,
  id: string,
  context: OutboundContext,
  session: Session,
): Promise<void> {
  const { account, client } = session;
  const connected = await session.members(id, context);
  if (connected === undefined) {
    context.log.condition(
      `readwise:books-members:${item.id}`,
      `"${text(item, "title")}" was made again in Readwise Books without its books, since your mapping keeps no record of them. Add them to it in Readwise`,
    );
    return;
  }
  const members = new Set(
    connected.flatMap((row) => bookId(row, account) ?? []),
  );
  if (members.size === 0) return;
  const there = (await session.library()).filter((book) =>
    members.has(book.id),
  );
  const shelved = there.filter(({ status }) => status !== deletedShelf);
  const left =
    members.size -
    there.length +
    (await client.join(
      id,
      shelved.map((book) => book.id),
    ));
  if (left > 0)
    context.log.condition(
      `readwise:books-members:${item.id}`,
      `"${text(item, "title")}" was made again in Readwise Books without ${String(left)} of its books, which Readwise does not have`,
    );
}

const isGone = ({ kind }: Change) => kind === "trashed" || kind === "purged";

export const inBooks = ({ item: { type } }: Change): boolean =>
  type === bookType.id || type === listType.id;

export function onChange(
  change: Change,
  context: OutboundContext,
): Promise<Entry | undefined> {
  return alone(async () => {
    const session = sessionOf(context);
    if (session.moved) throw new Unreachable(movedMessage, { scope });
    const gone = isGone(change);
    if (gone && session.uncounted)
      throw new Unreachable(
        "Readwise Books could not be read to count what would be deleted there, so nothing is deleted this run",
        { scope },
      );
    if (change.item.type === bookType.id) {
      if (gone) return removeBook(change, context, session);
      return change.kind === "created"
        ? createBook(change, context, session)
        : updateBook(change, context, session);
    }
    if (gone) await removeList(change, context, session);
    else if (change.kind === "created")
      await createList(change, context, session);
    else await updateList(change, session);
    return settle(change, context);
  });
}

/** False where Books still has it: a deleted book stays there, so its change puts it back on a shelf. */
export function remake(
  change: Change,
  context: OutboundContext,
): Promise<boolean> {
  return alone(async () => {
    const { item } = change;
    const session = sessionOf(context);
    const { account } = session;
    if (session.moved) throw new Unreachable(movedMessage, { scope });
    const isNew = pendingMaking(change, context) === undefined;
    if (item.type === bookType.id) {
      const library = await session.library();
      if (isNew && library.some(({ id }) => id === bookId(item, account)))
        return false;
      await createBook(change, context, session, true);
      return true;
    }
    const lists = await session.lists();
    if (isNew && lists.some(({ id }) => id === listId(item, account)))
      return false;
    const id = await createList(change, context, session);
    await refill(item, id, context, session);
    await settle(change, context, {
      source_id: listLink(account, id),
      properties: { ...item.properties },
    });
    return true;
  });
}

/** What the run would delete in Books, where that can be counted. Where it cannot, Highlights and Reader go on and nothing is deleted here. */
export async function deletesFrom(
  changes: readonly Change[],
  context: OutboundContext,
): Promise<DeletingFrom[]> {
  const session = sessionOf(context);
  if (session.moved) return [];
  const { account } = session;
  const wholes = [
    {
      where: "on your shelves",
      mark: "book",
      idOf: bookId,
      type: bookType.id,
      standing: async () =>
        (await session.library())
          .filter(({ status }) => status !== deletedShelf)
          .map(({ id }) => String(id)),
    },
    {
      where: "among your lists",
      mark: "list",
      idOf: listId,
      type: listType.id,
      standing: async () => (await session.lists()).map(({ id }) => id),
    },
  ];
  const from: DeletingFrom[] = [];
  for (const { where, mark, idOf, type, standing } of wholes) {
    const doomed = new Map<string, Deleting>();
    for (const { item, kind } of changes) {
      const id = item.type === type ? idOf(item, account) : undefined;
      if (id === undefined || item.trashed_by_cascade === true) continue;
      doomed.set(String(id), {
        id: `${mark}:${String(id)}`,
        trashed: kind === "trashed",
      });
      if (typeof id === "number") session.doomed.add(id);
    }
    if (doomed.size === 0) continue;
    if (doomed.size <= holdLimit) {
      // No whole can be over the limit, so nothing is read.
      from.push({ where, size: doomed.size, deletes: [...doomed.values()] });
      continue;
    }
    try {
      const there = await alone(standing);
      const deletes = there.flatMap((id) => doomed.get(id) ?? []);
      if (deletes.length > 0) from.push({ where, size: there.length, deletes });
    } catch (error) {
      context.signal.throwIfAborted();
      context.log.info(
        `Readwise Books was not read, so nothing is deleted there this run: ${error instanceof Error ? error.message : String(error)}`,
      );
      session.uncounted = true;
    }
  }
  return from;
}
