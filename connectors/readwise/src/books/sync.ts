import {
  takeTurns,
  type Item,
  type RunContext,
  type Target,
  type Waiting,
} from "@withmarfa/connector";
import { ReadwiseAuthorizationError } from "../http.js";
import { identity } from "../mapping.js";
import type { ReaderConfig } from "../reader/config.js";
import { readerArchived } from "../reader/sync.js";
import type { settings } from "../settings.js";
import { bookType, highlightsIn, listType, sourceType } from "../types.js";
import { BooksClient, type Book, type List, type Session } from "./client.js";
import { joinSources } from "./join.js";
import { unclaimed } from "./journal.js";
import {
  bookId,
  deletedShelf,
  listId,
  listLink,
  mapBook,
  mapList,
  sessionRow,
  shelfPair,
} from "./mapping.js";
import {
  moved,
  movedMessage,
  progressOf,
  stateKey,
  type Progress,
} from "./state.js";

type BooksContext = RunContext<typeof settings>;
type Scope = ReturnType<BooksContext["forScope"]>;

const hourMs = 60 * 60 * 1000;
const goneAfterMs = 6 * hourMs;
const wholeSessionsEveryMs = 24 * hourMs;
const overlapMs = 5 * 60 * 1000;
const missingLimit = 1_000;
const booksAtOnce = 200;
// As many as one request takes.
const editedBooksPerRun = 100;
const editedKey = "unsent_books";

const isoAt = (ms: number): string => new Date(ms).toISOString();

function reasonOf(error: unknown): string {
  if (error instanceof ReadwiseAuthorizationError)
    return error.status === 403
      ? "Readwise answered HTTP 403, as it does for an account that has no Readwise Books"
      : "Readwise refused the access token (HTTP 401)";
  return error instanceof Error ? error.message : String(error);
}

/** Everything a run asks of Books, read whole before anything is written; none where any of it failed. */
async function answered<T>(
  context: BooksContext,
  read: () => Promise<T>,
): Promise<T | undefined> {
  const { signal, log } = context;
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    leaveUnread(context);
    log.unreached({ prefixes: ["readwise:books-"] });
    log.condition(
      "readwise:books",
      `Readwise Books could not be read, so nothing of it changed in this run: ${reasonOf(error)}. Highlights and Reader are unaffected`,
    );
    return undefined;
  }
}

function leaveUnread({ unread }: BooksContext): void {
  for (const type of [bookType.id, listType.id]) unread(type);
}

/** Some of the books changed in Marfa, in turn. */
async function editedBooks(
  { state, unsent }: BooksContext,
  books: ReadonlyMap<number, Item>,
): Promise<number[]> {
  const edited = (await unsent()).get(bookType.id);
  const ids = new Map(
    [...books].flatMap(([id, row]) =>
      edited?.has(linkOf(row)) === true ? [[linkOf(row), id]] : [],
    ),
  );
  const turns = takeTurns(ids.keys(), state.get(editedKey)).slice(
    0,
    editedBooksPerRun,
  );
  if (turns.length > 0) state.set(editedKey, turns.at(-1));
  return turns.flatMap((link) => ids.get(link) ?? []);
}

const active = ({ state }: Item): boolean => state === "active";
const linkOf = (row: Item): string => String(row.properties["canonical_key"]);

function byId<Id>(
  rows: readonly Item[],
  idOf: (row: Item) => Id | undefined,
): Map<Id, Item> {
  return new Map(
    rows.flatMap((row) => {
      const id = idOf(row);
      return id === undefined ? [] : [[id, row] as const];
    }),
  );
}

/** What an entry names of one connection: the links wanted, and those the row holds that `keep` says to leave. None where the row holds one to a target in the bin, which stays though Readwise no longer lists it, so a restore brings its books back, or where nothing is new: the kit reads a row twice for each connection named. */
function named(
  row: Item | undefined,
  connection: string,
  type: string,
  targets: ReadonlyMap<string, Item>,
  wanted: readonly string[],
  keep: (link: string) => boolean,
  agreed: boolean,
): readonly Target[] | undefined {
  const held = row?.edges?.[connection];
  if (held !== undefined && held.next_cursor !== null) return undefined;
  const links = new Set(wanted);
  const now = new Set<string>();
  for (const { to_id: id } of held?.data ?? []) {
    const target = targets.get(id);
    // The person's own, or one still to be made there. Left unnamed, the kit leaves it.
    if (target === undefined) continue;
    if (target.state === "trashed") return undefined;
    now.add(linkOf(target));
    if (keep(linkOf(target))) links.add(linkOf(target));
  }
  if (
    agreed &&
    links.size === now.size &&
    [...links].every((link) => now.has(link))
  )
    return undefined;
  return [...links].sort().map((id) => ({ type, id }));
}

const inTheBin = (targets: ReadonlyMap<string, Item>): Set<string> =>
  new Set(
    [...targets.values()]
      .filter(({ state }) => state === "trashed")
      .map(linkOf),
  );

const linked = (rows: readonly Item[]): Map<string, Item> =>
  new Map(
    rows
      .filter((row) => typeof row.properties["canonical_key"] === "string")
      .map((row) => [row.id, row]),
  );

const timeOf = (at: unknown): number =>
  typeof at === "string" ? Date.parse(at) : 0;

/** Whether a book in Marfa's bin is on the shelf it was on when last read, which only a person at Readwise moves it from. */
const restsInBin = (row: Item | undefined, book: Book): boolean =>
  row?.state === "trashed" &&
  timeOf(row.properties["shelved_at"]) === timeOf(book.status_changed_at);

function joinsBefore(row: Item | undefined): string[] {
  const known = row?.properties["highlights_source"];
  return Array.isArray(known) ? known.map(String) : [];
}

class Writer {
  private readonly written = new Set<number>();
  private sources: ReadonlyMap<string, Item> = new Map();
  /** The books just connected to their highlights, by link. */
  readonly joined = new Set<string>();
  constructor(
    private readonly context: BooksContext,
    private readonly scope: Scope,
    private readonly account: string,
    private readonly books: ReadonlyMap<number, Item>,
    private readonly lists: readonly Item[],
    private readonly progress: Progress,
  ) {}

  async putLists(lists: readonly List[]): Promise<void> {
    await this.scope.upsert(
      listType.id,
      lists.map((list) => mapList(this.account, list)),
    );
  }

  /**
   * Writes the books that are on a shelf, and answers which have their lists
   * agreed. `library` is every book, given only where the whole was read. The
   * kit writes each list a book is on by itself, so a large library can meet
   * Marfa's rate limit: each part is saved, and the next run goes on from it.
   */
  async putBooks(
    found: readonly Book[],
    lists: readonly List[],
    library?: readonly Book[],
  ): Promise<Progress["connected"]> {
    const { account, context, progress } = this;
    const listRows = linked(this.lists);
    const binned = inTheBin(listRows);
    const listed = new Set(lists.map(({ id }) => listLink(account, id)));
    const listsOn =
      context.written(listType.id).length > 0 &&
      !context.drops(bookType.id, "in-collection");
    const sourcesOn = context.written(sourceType.id).length > 0;
    this.sources = linked(
      sourcesOn
        ? (await context.held(sourceType.id, { state: "any" })).rows
        : [],
    );
    const matches = joinSources(
      (library ?? []).filter(({ status }) => status !== deletedShelf),
      // Readwise archives the document of a book that is finished.
      [...this.sources.values()].filter(
        (row) => active(row) || readerArchived(row.properties),
      ),
    );
    const unknown = new Set<string>();
    const shelved = found
      .filter(
        (book) =>
          book.status !== deletedShelf &&
          !restsInBin(this.books.get(book.id), book),
      )
      .sort((a, b) => a.id - b.id);
    let connected = listsOn ? progress.connected : undefined;
    const { changed = 0, through = 0 } = connected ?? {};
    const entries = shelved.map((book) => {
      if (shelfPair(book.status).shelf === undefined) unknown.add(book.status);
      const row = this.books.get(book.id);
      const entry = mapBook(account, book, row?.properties);
      const inCollection =
        listsOn &&
        named(
          row,
          "in-collection",
          listType.id,
          listRows,
          book.list_ids
            .map((id) => listLink(account, id))
            .filter((link) => listed.has(link) && !binned.has(link)),
          (link) => !listed.has(link),
          row !== undefined &&
            (book.id <= through || Date.parse(row.updated_at) <= changed),
        );
      const before = joinsBefore(row);
      const isIn =
        sourcesOn &&
        named(
          row,
          highlightsIn,
          sourceType.id,
          this.sources,
          (matches.get(book.id) ?? []).filter((link) => !before.includes(link)),
          () => true,
          true,
        );
      if (isIn) this.joined.add(entry.source_id);
      // Only a connection seen on the row: one named is written as the run ends, so a run cut off first would leave it looking removed.
      const joined = row === undefined ? [] : this.joinsOf(row);
      return {
        ...entry,
        properties: {
          ...entry.properties,
          ...(joined.length > 0 && { highlights_source: joined }),
        },
        connections: {
          ...(inCollection && { "in-collection": inCollection }),
          ...(isIn && { [highlightsIn]: isIn }),
        },
      };
    });
    let agreeing = false;
    for (let at = 0; at < entries.length; at += booksAtOnce) {
      const part = entries.slice(at, at + booksAtOnce);
      await this.scope.upsert(bookType.id, part);
      if (
        library === undefined ||
        part.every(({ connections }) => !("in-collection" in connections))
      )
        continue;
      agreeing = true;
      connected = { changed, through: shelved[at + part.length - 1]?.id };
      await this.scope.state.checkpoint(stateKey, { ...progress, connected });
    }
    for (const { id } of shelved) this.written.add(id);
    if (agreeing) {
      const { rows } = await context.held(bookType.id, { state: "any" });
      connected = {
        changed: rows.reduce(
          (latest, row) => Math.max(latest, Date.parse(row.updated_at)),
          0,
        ),
      };
    }
    if (unknown.size > 0)
      context.log.condition(
        "readwise:books-shelf",
        `Readwise Books has a shelf this connector does not know (${[...unknown].sort().join(", ")}), so the books on it have none in Marfa. Update the plugin`,
      );
    return connected;
  }

  /** Every source a book was ever connected to, so a connection a person removes is not made again. */
  private joinsOf(row: Item): string[] {
    const links = (row.edges?.[highlightsIn]?.data ?? [])
      .flatMap(({ to_id: id }) => this.sources.get(id) ?? [])
      .map(linkOf);
    return [...new Set([...joinsBefore(row), ...links])].sort();
  }

  /** Records the connections this run made, once the checkpoint has written them. */
  async recordJoins(): Promise<void> {
    if (this.joined.size === 0) return;
    const { rows } = await this.context.held(bookType.id, {
      state: "active",
      edges: true,
    });
    for (const row of rows)
      if (this.joined.has(linkOf(row)))
        await this.scope.derive(bookType.id, [linkOf(row)], {
          highlights_source: this.joinsOf(row),
        });
  }

  async putSessions(found: readonly Session[], whole: boolean): Promise<void> {
    const byBook = new Map<number, Session[]>();
    for (const session of found) {
      const id = session.book_id;
      const state = this.books.get(id)?.state ?? "trashed";
      if (state === "trashed" && !this.written.has(id)) continue;
      byBook.set(id, [...(byBook.get(id) ?? []), session]);
    }
    const { tables } = this.scope;
    for (const [id, sessions] of byBook) {
      const at = [
        bookType.id,
        identity(this.account, "book", id),
        "reading_sessions",
      ] as const;
      const rows = sessions
        .filter((session) => !session.is_deleted)
        .map(sessionRow);
      if (whole) {
        await tables.replace(...at, rows);
        continue;
      }
      if (rows.length > 0) await tables.put(...at, rows);
      const gone = sessions
        .filter((session) => session.is_deleted)
        .map(({ id }) => String(id));
      if (gone.length > 0) await tables.remove(...at, gone);
    }
  }
}

/** Reads the lists changed in Marfa, and nothing else of Books, where the owner keeps lists without books. */
export async function syncEditedLists(
  context: BooksContext,
  config: ReaderConfig,
): Promise<void> {
  const { hints, log, unread } = context;
  const { account, booksBase } = config;
  const asked = (hints ?? (await context.unsent())).get(listType.id);
  if (hints !== undefined) log.unreached({ prefixes: ["readwise:books"] });
  if (asked === undefined || asked.size === 0) return;
  unread(listType.id);
  const scope = context.forScope("books");
  if (moved(scope.state.get(stateKey), config)) {
    log.condition("readwise:books-moved", movedMessage);
    return;
  }
  const lists = await answered(context, () =>
    new BooksClient(
      booksBase,
      context.env.readwise_access_token,
      context.signal,
    ).lists(),
  );
  if (lists === undefined) return;
  const found = new Map(
    lists.map((list) => [listLink(account, list.id), list]),
  );
  await scope.upsert(
    listType.id,
    [...asked].flatMap((link) => {
      const list = found.get(link);
      return list === undefined ? [] : [mapList(account, list)];
    }),
  );
  for (const link of asked)
    if (!found.has(link))
      log.condition(
        `readwise:books-list-missing:${link}`,
        "Readwise Books no longer has this list, so the change made to it in Marfa waits",
      );
}

/** Reads Readwise Books into Marfa. What goes wrong at Readwise ends it with a condition and no error, so Highlights and Reader go on. */
export async function syncBooks(
  context: BooksContext,
  config: ReaderConfig,
  held: readonly Item[],
): Promise<void> {
  const { hints, log, signal } = context;
  const { account, booksBase } = config;
  const now = Date.now();
  const scope = context.forScope("books");
  const saved = scope.state.get(stateKey);
  if (moved(saved, config)) {
    log.unreached({ prefixes: ["readwise:books"] });
    log.condition("readwise:books-moved", movedMessage);
    leaveUnread(context);
    return;
  }
  const progress = progressOf(saved, config);
  const client = new BooksClient(
    booksBase,
    context.env.readwise_access_token,
    signal,
  );
  const books = byId(held, (row) => bookId(row, account));
  const { rows: listRows, waiting: refusedLists } = await context.held(
    listType.id,
    { state: "any" },
  );
  const lists = byId(listRows, (row) => listId(row, account));
  const bring = unclaimed(context.pendingOutbound());
  if (hints !== undefined) {
    log.unreached({ prefixes: ["readwise:books"] });
    const asked = hints.get(bookType.id);
    const ids = [...books].flatMap(([id, row]) =>
      asked?.has(linkOf(row)) === true ? [id] : [],
    );
    const read = await answered(context, async () => ({
      lists: await client.lists(),
      stillThere: ids.length === 0 ? [] : await client.books(ids),
    }));
    if (read === undefined) return;
    const writer = new Writer(
      context,
      scope,
      account,
      books,
      listRows,
      progress,
    );
    const found = bring.lists(read.lists);
    await writer.putLists(found);
    await writer.putBooks(read.stillThere, found);
    return;
  }

  const { sessions: before } = progress;
  const rested =
    progress.readAt !== undefined && now - Date.parse(progress.readAt) < hourMs;
  if (rested) context.unread(bookType.id);
  const edited = rested ? await editedBooks(context, books) : [];
  const read = await answered(context, async () => {
    const found = await client.lists();
    const library = rested ? undefined : await client.library();
    const present = new Set(library?.found.map(({ id }) => id));
    const refused = context
      .waiting(bookType.id)
      .flatMap((row) => bookId(row, account) ?? []);
    const absent =
      present.size === 0
        ? []
        : [
            ...new Set([
              ...refused,
              ...[...books].flatMap(([id, row]) => (active(row) ? [id] : [])),
            ]),
          ].filter((id) => !present.has(id));
    const isNew = library?.found.some(
      ({ id, status }) => status !== deletedShelf && !books.has(id),
    );
    const whole =
      before === undefined ||
      isNew === true ||
      now - Date.parse(before.wholeAt) >= wholeSessionsEveryMs;
    return {
      library,
      lists: found,
      // Those the library lacks that Books still knows by ID, or without the library, those changed in Marfa.
      stillThere: await client.books([
        ...edited,
        ...absent.slice(0, missingLimit),
      ]),
      whole,
      sessions: await client.sessions(
        whole || before.after === undefined
          ? undefined
          : isoAt(Date.parse(before.after) - overlapMs),
      ),
    };
  });
  if (read === undefined) return;
  const { library, stillThere, sessions, whole } = read;
  const everyBook = [...(library?.found ?? []), ...stillThere];
  const writer = new Writer(context, scope, account, books, listRows, progress);
  const broughtLists = bring.lists(read.lists);
  await writer.putLists(broughtLists);
  const connected =
    everyBook.length === 0 && library === undefined
      ? progress.connected
      : await writer.putBooks(
          bring.books(everyBook, books),
          broughtLists,
          library && everyBook,
        );

  const missing: Record<string, string> = {};
  /** Notes the held rows Books lacks, and answers those it has lacked long enough. An empty answer, or none, says nothing. */
  const gone = <Id>(
    rows: ReadonlyMap<Id, Item>,
    present: ReadonlySet<Id> | undefined,
  ): string[] => {
    const links = [...rows].flatMap(([id, row]) =>
      active(row) && present?.has(id) !== true ? [linkOf(row)] : [],
    );
    const tells = present !== undefined && present.size > 0;
    for (const link of links) {
      const since = progress.missing[link] ?? (tells ? isoAt(now) : undefined);
      if (since !== undefined && Object.keys(missing).length < missingLimit)
        missing[link] = since;
    }
    return tells
      ? links.filter(
          (link) =>
            now - Date.parse(missing[link] ?? isoAt(now)) >= goneAfterMs,
        )
      : [];
  };
  // One that Marfa refused has no row to keep, so an answer without it is enough.
  const goneRefused = (
    waiting: readonly Waiting[],
    held: ReadonlySet<string>,
    present: ReadonlySet<string>,
  ): string[] =>
    present.size === 0
      ? []
      : waiting.flatMap(({ key }) =>
          present.has(key) || held.has(key) ? [] : [key],
        );
  const activeLinks = (rows: ReadonlyMap<unknown, Item>): Set<string> =>
    new Set([...rows.values()].filter(active).map(linkOf));
  const activeOrWaiting = new Set([
    ...activeLinks(books),
    ...context.waiting(bookType.id).map(({ key }) => key),
  ]);
  const onDeletedShelf = everyBook.flatMap(({ id, status }) => {
    const link = identity(account, "book", id);
    return status === deletedShelf && activeOrWaiting.has(link) ? [link] : [];
  });
  await scope.archive(bookType.id, [
    ...onDeletedShelf,
    ...gone(books, library && new Set(everyBook.map(({ id }) => id))),
    ...goneRefused(
      context.waiting(bookType.id),
      activeLinks(books),
      new Set(
        library === undefined
          ? []
          : everyBook.map(({ id }) => identity(account, "book", id)),
      ),
    ),
  ]);
  await scope.archive(listType.id, [
    ...gone(lists, new Set(read.lists.map(({ id }) => id))),
    ...goneRefused(
      refusedLists,
      activeLinks(lists),
      new Set(read.lists.map(({ id }) => listLink(account, id))),
    ),
  ]);
  await writer.putSessions(sessions, whole);

  const newest = [
    before?.after,
    ...sessions.flatMap(({ updated, deleted_at: deleted }) => [
      updated,
      deleted ?? undefined,
    ]),
  ].reduce(
    (latest, at) =>
      at !== undefined && (latest === undefined || at > latest) ? at : latest,
    undefined,
  );
  const readAt = rested
    ? progress.readAt
    : (library?.pages ?? 0) > 1
      ? isoAt(now)
      : undefined;
  const next: Progress = {
    account,
    endpoint: booksBase,
    ...(readAt !== undefined && { readAt }),
    sessions: {
      ...(newest !== undefined && { after: newest }),
      wholeAt: whole || before === undefined ? isoAt(now) : before.wholeAt,
    },
    ...(connected && { connected }),
    missing,
  };
  // A run that learned nothing new writes nothing.
  if (
    writer.joined.size === 0 &&
    JSON.stringify(next) === JSON.stringify(saved)
  )
    return;
  const { committed } = await scope.state.checkpoint(stateKey, next);
  if (committed) await writer.recordJoins();
}
