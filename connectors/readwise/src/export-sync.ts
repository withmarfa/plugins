import { createHash } from "node:crypto";
import type {
  Entry,
  SettingValues,
  RunContext,
  ScopedRunContext,
} from "@withmarfa/connector";
import {
  Client,
  endpoint,
  InvalidCursor,
  RateLimited,
  ReadwiseThrottleError,
  ReadwiseAuthorizationError,
  type ExportClient,
  type Query,
  type PictureListing,
  drainContent,
  enqueueContent,
  isAccountedContent,
  readerFileType,
  contentMaxBytes,
} from "./readwise.js";
import type { ExportPage, Highlight, Source } from "./readwise.js";
import {
  identity,
  ReaderClient,
  readerIdentity,
  validId,
  type ReaderReader,
} from "./readwise.js";
import {
  HeldRow,
  kinds,
  type Kind,
  type Prepared,
  PreservationQueueFull,
  SharedRows,
  type SharedContext,
} from "./managed.js";
import { ProgressNotSaved, type Held } from "./held.js";
import { ownSourceType } from "./own-source.js";
import { highlightReadsBack, sourceReadsBack } from "./read-back.js";
import { untilNextRun, upsertPage, waitingText, withValidIds } from "./page.js";
import { savedIds } from "./reader/checkpoint.js";
import { Returns, type ReturnedState } from "./returned.js";
import { refuseMoved } from "./saved-account.js";
import { namedRows, type Asking } from "./unsent.js";
import { settings } from "./settings.js";
import { highlightType, sourceType, stockCover } from "./readwise.js";

export type ReadScope = Pick<
  ScopedRunContext<typeof settings>,
  "state" | "upsert" | "archive" | "waiting"
>;
export interface ReadContext extends SharedContext {
  env: SettingValues<typeof settings>;
  signal: AbortSignal;
  waitUntil: RunContext<typeof settings>["waitUntil"];
  hints: RunContext<typeof settings>["hints"];
  log: RunContext<typeof settings>["log"];
  unsent: RunContext<typeof settings>["unsent"];
  written: RunContext<typeof settings>["written"];
  known?: RunContext<typeof settings>["known"];
  linked?: RunContext<typeof settings>["linked"];
  forScope: (name: string) => ReadScope;
}
interface Walk {
  lower: string | null;
  start: string;
  cursor: string | null;
  seen: string[];
  full: boolean;
}
interface Progress extends ReturnedState {
  account: string;
  endpoint: string;
  shape: string;
  completed?: string;
  // When the last walk ended, which is after everything it read was made.
  finished?: string;
  fullAt?: string;
  retryUntil?: string;
  walk?: Walk;
  pendingSources?: number[];
  // Sources of Marfa's own with highlights to place once every other source is read.
  ownSources?: number[];
  // What Readwise deleted while a row held it, archived at the end of the walk.
  gone?: Partial<Record<Kind, number[]>>;
}
const stateKey = "export";
const unlisted = (listing: unknown): ReadonlySet<string> =>
  new Set(
    savedIds((listing as { pending?: unknown } | undefined)?.pending ?? []),
  );
const fullEvery = 24 * 60 * 60 * 1000;
const overlap = 5 * 60 * 1000;
const goneLimit = 3_000;
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
function progress(
  value: unknown,
  account: string,
  base: string,
  shape: string,
): Progress {
  if (value === undefined) return { account, endpoint: base, shape };
  if (typeof value !== "object" || value === null)
    throw new Error("Readwise saved progress is invalid");
  const saved = value as Partial<Progress>;
  refuseMoved("export", saved, account, base);
  if (
    typeof saved.shape !== "string" ||
    [saved.completed, saved.finished, saved.fullAt, saved.retryUntil].some(
      (value) => value !== undefined && !timestamp(value),
    )
  )
    throw new Error("Readwise saved progress is invalid");
  for (const ids of [saved.pendingSources, saved.ownSources])
    if (
      ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
    )
      throw new Error("Readwise saved pending sources are invalid");
  const walk = saved.walk as unknown;
  if (walk !== undefined) {
    if (typeof walk !== "object" || walk === null)
      throw new Error("Readwise saved export walk is invalid");
    const row = walk as Record<string, unknown>;
    if (
      !timestamp(row["start"]) ||
      (row["lower"] !== null && !timestamp(row["lower"])) ||
      (row["cursor"] !== null &&
        (typeof row["cursor"] !== "string" || row["cursor"].length === 0)) ||
      typeof row["full"] !== "boolean" ||
      !Array.isArray(row["seen"]) ||
      row["seen"].some(
        (value: unknown) =>
          typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value),
      )
    )
      throw new Error("Readwise saved export walk is invalid");
  }
  return saved as Progress;
}
async function checkpoint(scope: ReadScope, value: Progress): Promise<void> {
  const result = await scope.state.checkpoint(stateKey, value);
  if (!result.committed)
    throw new ProgressNotSaved(
      "Readwise export progress",
      result.reason,
      result.refusal,
    );
}
interface Reading {
  shared: SharedRows;
  returns: Returns;
}
const refusedIn = (scope: ReadScope): Set<string> =>
  new Set(
    [sourceType.id, highlightType.id].flatMap((type) =>
      scope.waiting(type).map(({ key }) => key),
    ),
  );
// Some of these are not written this run, such as one with an edit on its way.
function stillListed(
  context: ReadContext,
  account: string,
  { results }: ExportPage,
): void {
  const links = (kind: Kind, ids: readonly number[]) =>
    ids.map((id) => identity(account, kind, id));
  context.stillThere(
    sourceType.id,
    links(
      "source",
      results
        .filter((source) => source.is_deleted !== true)
        .map((source) => source.user_book_id),
    ),
  );
  context.stillThere(
    highlightType.id,
    links(
      "highlight",
      results
        .flatMap((source) => source.highlights)
        .filter((highlight) => highlight.is_deleted !== true)
        .map((highlight) => highlight.id),
    ),
  );
}
/** Adds what a page deletes while a row holds it; past the limit, the next whole read finds the rest. */
async function gather(
  { results }: ExportPage,
  saved: Progress,
  shared: SharedRows,
  refused: ReadonlySet<string>,
): Promise<void> {
  const deleted: Record<Kind, number[]> = {
    source: results
      .filter((source) => source.is_deleted === true)
      .map((source) => source.user_book_id),
    highlight: results
      .flatMap((source) => source.highlights)
      .filter((highlight) => highlight.is_deleted === true)
      .map((highlight) => highlight.id),
  };
  for (const kind of ["source", "highlight"] as const) {
    const { archive, waiting } = await shared.deleted(
      kind,
      deleted[kind],
      refused,
    );
    if (archive.length + waiting.length === 0) continue;
    const gone = new Set([
      ...(saved.gone?.[kind] ?? []),
      ...archive,
      ...waiting,
    ]);
    saved.gone = { ...saved.gone, [kind]: [...gone].slice(0, goneLimit) };
  }
}
/** Archives what Readwise deleted, once every highlight sent again has its row. */
async function archiveGone(
  scope: ReadScope,
  saved: Progress,
  { shared, returns }: Reading,
): Promise<void> {
  for (const kind of ["source", "highlight"] as const) {
    const gone = saved.gone?.[kind] ?? [];
    const later =
      kind === "highlight" ? gone.filter((id) => returns.waits(id)) : [];
    const { archive, waiting } = await shared.deleted(
      kind,
      gone.filter((id) => !later.includes(id)),
      refusedIn(scope),
    );
    if (archive.length > 0) {
      // A highlight sent again keeps the row of its old ID, so one whose write was refused stops here.
      await checkpoint(scope, saved);
      await scope.archive(
        kinds[kind],
        archive.map((id) => identity(saved.account, kind, id)),
      );
    }
    saved.gone = { ...saved.gone, [kind]: [...waiting, ...later] };
  }
}
async function write(
  scope: ReadScope,
  page: ExportPage,
  account: string,
  { shared, returns }: Reading,
  saved: Progress,
  context: ReadContext,
  allRead = false,
): Promise<void> {
  const scheduled = context.hints === undefined;
  const refused = refusedIn(scope);
  stillListed(context, account, page);
  if (scheduled) await gather(page, saved, shared, refused);
  const { results, refused: unnamed } = withValidIds(page.results);
  await returns.prepare(results, saved, scheduled);
  const pending = new Set(saved.pendingSources ?? []);
  const own = new Set(saved.ownSources ?? []);
  const failed = new Set(unnamed.keys());
  const problem = (id: number, error: unknown) => {
    context.log.condition(
      `readwise:coexistence:${String(id)}`,
      untilNextRun(error),
    );
  };
  for (const [id, message] of unnamed) problem(id, message);
  async function prepare<T>(
    source: Source,
    operation: () => T | Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof ReadwiseThrottleError ||
        error instanceof ReadwiseAuthorizationError
      )
        throw error;
      context.signal.throwIfAborted();
      failed.add(source.user_book_id);
      // The row is held for an unsettled Reader write, so the export reads it again next run.
      if (!(error instanceof HeldRow)) problem(source.user_book_id, error);
      return undefined;
    }
  }
  async function put(
    type: string,
    rows: readonly {
      source: Source;
      entry: () => Prepared | undefined;
      landed?: (entry: Entry) => void;
    }[],
  ): Promise<void> {
    const together: {
      entry: Entry;
      landed: (typeof rows)[number]["landed"];
    }[] = [];
    const alone: (() => Promise<void>)[] = [];
    for (const { source, entry: made, landed } of rows) {
      const entry = await prepare(source, made);
      if (typeof entry === "function")
        // Asking Reader can take minutes, so what each copies is read and written before the next is asked for.
        alone.push(async () => {
          const copied = await prepare(source, entry);
          if (copied === undefined) return;
          await scope.upsert(type, [copied]);
          landed?.(copied);
        });
      else if (entry !== undefined) together.push({ entry, landed });
    }
    await upsertPage(
      scope,
      type,
      together.map(({ entry }) => entry),
    );
    for (const { entry, landed } of together) landed?.(entry);
    for (const one of alone) await one();
  }
  const sources = await shared.findSources(results);
  const isOwn = (source: Source): boolean =>
    source.source === ownSourceType && source.is_deleted !== true;
  const { rows: highlights } = await shared.findHighlights(
    results.filter(isOwn),
  );
  const placed: { source: Source; under?: string; bring: boolean }[] = [];
  for (const source of results) {
    const id = source.user_book_id;
    const placement = isOwn(source)
      ? await prepare(source, () =>
          shared.placement(source, allRead, { sources, highlights }),
        )
      : { bring: true };
    own.delete(id);
    if (placement !== undefined) placed.push({ source, ...placement });
    else if (!failed.has(id)) own.add(id);
  }
  await put(
    sourceType.id,
    placed
      .filter(({ source, bring }) => source.is_deleted !== true && bring)
      .map(({ source }) => ({
        source,
        entry: () =>
          shared.source(
            source,
            sources,
            saved.completed === undefined ||
              returns.needs(source) ||
              refused.has(identity(account, "source", source.user_book_id)),
          ),
      })),
  );
  const found = await shared.findHighlights(placed.map(({ source }) => source));
  const isRenewed = ({ source, highlights }: Source): boolean =>
    source === "reader" &&
    highlights.some(({ id }) => typeof returns.fate(id) === "object");
  const unsent = results.some(isRenewed)
    ? (await context.unsent()).get(highlightType.id)
    : undefined;
  const wanted = ({ id, is_deleted: deleted }: Highlight): boolean =>
    deleted !== true && returns.fate(id) !== "aside";
  await put(
    highlightType.id,
    placed.flatMap(({ source, under }) =>
      source.highlights.filter(wanted).map((highlight) => {
        const fate = returns.fate(highlight.id);
        return {
          source,
          entry: () =>
            shared.highlight(source, highlight, found, {
              ...(typeof fate === "object" && {
                row: fate.row,
                isEdited:
                  unsent?.has(String(fate.row.properties["canonical_key"])) ===
                  true,
              }),
              ...(under !== undefined && { under }),
              isOld: returns.older(highlight, saved),
            }),
          landed: (entry: Entry) => {
            returns.settled(highlight.id, saved);
            if (fate === undefined) returns.noticed(highlight.id, entry, saved);
          },
        };
      }),
    ),
  );
  for (const { source } of placed) pending.delete(source.user_book_id);
  for (const id of failed) pending.add(id);
  if (pending.size > 1000 || own.size > 1000)
    throw new Error(
      "Readwise pending identity reconciliation is full; page progress is retained",
    );
  saved.pendingSources = [...pending];
  saved.ownSources = [...own];
  if (scheduled)
    leaveUnread(
      context,
      account,
      page.results.filter((source) => failed.has(source.user_book_id)),
    );
}
/** Holds back a change to a source that waits, or to a highlight of it, by either link its row can have. */
function leaveUnread(
  context: ReadContext,
  account: string,
  sources: readonly Source[],
): void {
  const links = (
    kind: Kind,
    id: number,
    managed: "document" | "highlight",
    external: string | null | undefined,
  ): string[] => [
    identity(account, kind, id),
    ...(validId(external) ? [readerIdentity(account, managed, external)] : []),
  ];
  context.unread(
    sourceType.id,
    sources.flatMap((source) =>
      links("source", source.user_book_id, "document", source.external_id),
    ),
  );
  context.unread(
    highlightType.id,
    sources.flatMap(({ highlights }) =>
      highlights.flatMap((one) =>
        links("highlight", one.id, "highlight", one.external_id),
      ),
    ),
  );
}
function nextSeen(seen: string[], cursor: string | null): string[] {
  if (cursor === null) return seen;
  const digest = hash(cursor);
  if (seen.includes(digest))
    throw new Error("Readwise repeated an export cursor");
  if (seen.length >= 4096)
    throw new Error(
      "Readwise export exceeds the bounded cursor history; progress is retained",
    );
  return [...seen, digest];
}
async function readSources(
  ids: readonly number[],
  allRead: boolean,
  scope: ReadScope,
  client: ExportClient,
  saved: Progress,
  context: ReadContext,
  reading: Reading,
): Promise<void> {
  for (const sourceId of ids) {
    let returned = false;
    for await (const page of pagesOf(client, sourceId)) {
      await write(scope, page, saved.account, reading, saved, context, allRead);
      returned ||= page.results.length > 0;
      if (!returned && page.nextPageCursor === null)
        saved.pendingSources = (saved.pendingSources ?? []).filter(
          (id) => id !== sourceId,
        );
      await checkpoint(scope, saved);
    }
  }
}
async function* pagesOf(
  client: ExportClient,
  sourceId: number,
): AsyncGenerator<ExportPage> {
  let cursor: string | undefined;
  let seen: string[] = [];
  do {
    const page = await client.page({
      sourceId,
      ...(cursor !== undefined && { cursor }),
    });
    if (page.results.some((source) => source.user_book_id !== sourceId))
      throw new Error("Readwise source refetch returned an unrelated source");
    seen = nextSeen(seen, page.nextPageCursor);
    yield page;
    cursor = page.nextPageCursor ?? undefined;
  } while (cursor !== undefined);
}
/** Reads each row named, so a change is sent over what Readwise holds. It saves no progress: the kit refuses it on a run a change started, and what waits for its retry must go on waiting. */
async function readNamed(
  scope: ReadScope,
  client: ExportClient,
  saved: Progress,
  context: ReadContext,
  reading: Reading,
  readerListing: boolean,
  { rows, asked }: Asking,
): Promise<void> {
  const { account } = saved;
  const waits = (key: string, why: string) => {
    context.log.condition(
      `readwise:missing:${key}`,
      `${why}, so a change waits for the next scheduled run`,
    );
  };
  const named = new Set(rows.map(({ key }) => key));
  const linkOf = (kind: Kind, id: number) => identity(account, kind, id);
  /** The rows named that a source still has, itself included. */
  const readSource = async (sourceId: number): Promise<Set<string>> => {
    const there = new Set<string>();
    for await (const page of pagesOf(client, sourceId)) {
      const results = page.results.map((source) => ({
        ...source,
        highlights: source.highlights.filter(({ id }) =>
          named.has(linkOf("highlight", id)),
        ),
      }));
      for (const source of results) {
        if (source.is_deleted === true) continue;
        there.add(linkOf("source", source.user_book_id));
        for (const { id, is_deleted: deleted } of source.highlights)
          if (deleted !== true) there.add(linkOf("highlight", id));
      }
      await write(
        scope,
        { ...page, results },
        account,
        reading,
        saved,
        context,
      );
    }
    return there;
  };
  const read = new Map<number, Set<string>>();
  for (const { type, key } of rows) {
    asked(key);
    const [, kind = "", id = ""] = key.startsWith(`${account}:`)
      ? key.slice(account.length).split(":")
      : [];
    if (kind.startsWith("reader-") && !readerListing)
      try {
        if (!(await reading.shared.retry(scope, type, { links: [key] })))
          waits(
            key,
            "The type this highlight is on lacks readwise_text or readwise_color",
          );
      } catch (error) {
        if (
          error instanceof ReadwiseThrottleError ||
          error instanceof ReadwiseAuthorizationError
        )
          throw error;
        context.signal.throwIfAborted();
        waits(key, error instanceof Error ? error.message : String(error));
      }
    if (kind !== "source" && kind !== "highlight") continue;
    const sourceId =
      kind === "source"
        ? Number(id)
        : await client.sourceForHighlight(Number(id));
    if (sourceId === undefined) {
      waits(key, "Readwise did not return this highlight");
      continue;
    }
    const there = read.get(sourceId) ?? (await readSource(sourceId));
    read.set(sourceId, there);
    if (!there.has(key)) waits(key, `Readwise no longer has this ${kind}`);
  }
}
/** How much of the export a run read: all of it, all that Readwise lists as changed, or less. */
export type ExportRead = "all" | "changed" | "part";

export async function sync(
  context: ReadContext,
  options: {
    client?: ExportClient;
    reader?: ReaderReader;
    now?: () => number;
    maxPages?: number;
    // Set when Reader runs too: its listing keeps the rows it manages current, so the export leaves their refresh to it.
    readerListing?: boolean;
    pictures?: PictureListing;
    held?: Held;
    keepMine?: boolean;
    asking?: Asking;
  } = {},
): Promise<ExportRead> {
  const hinted = context.hints !== undefined;
  const now = options.now ?? Date.now;
  const account = context.env.readwise_account;
  const maximumContentBytes = contentMaxBytes(
    context.env.readwise_content_max_bytes,
  );
  identity(account, "source", 1);
  const base = endpoint(context.env.readwise_api_url, "readwise_api_url");
  const readerBase = endpoint(
    context.env.readwise_reader_api_url,
    "readwise_reader_api_url",
  );
  const reader =
    options.reader ??
    new ReaderClient(
      readerBase,
      context.env.readwise_access_token,
      context.signal,
      { waitUntil: (until) => context.waitUntil(until) },
    );
  const content = context.forScope("reader-content");
  const shared = new SharedRows(
    account,
    context,
    reader,
    context.known === undefined || hinted
      ? undefined
      : async (job) => {
          const manifest = await context.inspect(readerFileType.id, {
            links: [`${job.canonical}:content:manifest`],
          });
          if (isAccountedContent(manifest.items[0], job)) return;
          if (await enqueueContent(content.state, [job])) return;
          await preserve();
          if (!(await enqueueContent(content.state, [job])))
            throw new PreservationQueueFull(
              "Reader preservation queue is full; metadata waits for acknowledged content work",
            );
        },
    options.held,
    options.readerListing === true && !hinted
      ? unlisted(context.forScope("reader-list").state.get("listing"))
      : undefined,
  );
  const shape = hash([
    readerBase,
    sourceType,
    highlightType,
    [...context.written(sourceType.id)].sort(),
    [...context.written(highlightType.id)].sort(),
    sourceReadsBack,
    highlightReadsBack,
    // A change to the rule reads every source again, so rows saved under the old one are rewritten.
    stockCover,
  ]);
  const scope = context.forScope("export");
  let saved = progress(scope.state.get(stateKey), account, base, shape);
  if (saved.retryUntil !== undefined && Date.parse(saved.retryUntil) > now()) {
    context.log.unreached({ prefixes: ["readwise:"] });
    context.log.condition(
      "readwise:rate-limit",
      `Readwise export waits until ${saved.retryUntil}`,
    );
    return "part";
  }
  const client =
    options.client ??
    new Client(base, context.env.readwise_access_token, context.signal, {
      waitUntil: (until) => context.waitUntil(until),
    });
  const returns = new Returns(
    account,
    context,
    client,
    options.keepMine ?? true,
    now,
  );
  const reading: Reading = { shared, returns };
  if (hinted) {
    if (options.asking === undefined)
      context.log.unreached({ prefixes: ["readwise:"] });
    try {
      await readNamed(
        scope,
        client,
        saved,
        context,
        reading,
        options.readerListing === true,
        options.asking ?? {
          rows: namedRows(context.hints),
          asked: () => undefined,
        },
      );
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error;
      context.log.condition("readwise:rate-limit", error.message);
    }
    return "part";
  }
  const reached = new Set<string>();
  const preserve = async () => {
    if (context.known !== undefined)
      await drainContent(
        {
          ...context,
          known: context.known,
          log: {
            ...context.log,
            // The report below says it once for every batch.
            unreached: () => undefined,
            condition: (key, message) => {
              if (key !== "readwise:content-pending")
                context.log.condition(key, message);
            },
          },
        },
        reader,
        content.state,
        {
          now,
          exportClient: client,
          maxBytes: maximumContentBytes,
          reached,
          ...(options.pictures !== undefined && { pictures: options.pictures }),
        },
      );
  };
  try {
    await preserve();
    if (saved.retryUntil !== undefined) {
      delete saved.retryUntil;
      await checkpoint(scope, saved);
    }
    await readSources(
      saved.pendingSources ?? [],
      false,
      scope,
      client,
      saved,
      context,
      reading,
    );
    if (options.readerListing !== true) {
      const refreshScope = context.forScope("reader-refresh");
      if (await shared.refresh(refreshScope)) {
        const refreshed = await refreshScope.state.checkpoint(
          "refresh",
          new Date(now()).toISOString(),
        );
        if (!refreshed.committed)
          throw new ProgressNotSaved("Reader refresh", refreshed.reason);
      }
    }
    if (saved.shape !== shape) {
      saved = { ...saved, shape };
      delete saved.walk;
      delete saved.fullAt;
    }
    const resumed = (saved.walk?.cursor ?? null) !== null;
    if (saved.walk === undefined) {
      const full =
        saved.completed === undefined ||
        saved.fullAt === undefined ||
        now() - Date.parse(saved.fullAt) >= fullEvery;
      saved.walk = {
        lower: full
          ? null
          : new Date(Date.parse(saved.completed ?? "") - overlap).toISOString(),
        start: new Date(now()).toISOString(),
        cursor: null,
        seen: [],
        full,
      };
      await checkpoint(scope, saved);
    }
    let restarted = false;
    for (let at = 0; at < (options.maxPages ?? 50); at++) {
      context.signal.throwIfAborted();
      const walk = saved.walk;
      if (walk === undefined) throw new Error("Readwise export lost its walk");
      const query: Query = {
        ...(walk.lower !== null && { updatedAfter: walk.lower }),
        ...(walk.cursor !== null && { cursor: walk.cursor }),
      };
      let page: ExportPage;
      try {
        page = await client.page(query);
      } catch (error) {
        if (
          !(error instanceof InvalidCursor) ||
          walk.cursor === null ||
          restarted
        )
          throw error;
        saved = { ...saved, walk: { ...walk, cursor: null, seen: [] } };
        await checkpoint(scope, saved);
        restarted = true;
        at--;
        continue;
      }
      const seen = nextSeen(walk.seen, page.nextPageCursor);
      await write(scope, page, account, reading, saved, context);
      if (page.nextPageCursor === null) {
        await readSources(
          saved.ownSources ?? [],
          true,
          scope,
          client,
          saved,
          context,
          reading,
        );
        await archiveGone(scope, saved, reading);
      }
      const next: Progress = { ...saved };
      if (page.nextPageCursor === null) {
        next.completed = walk.start;
        next.finished = new Date(now()).toISOString();
        if (walk.full) next.fullAt = walk.start;
        delete next.walk;
        delete next.ownSources;
      } else next.walk = { ...walk, cursor: page.nextPageCursor, seen };
      await checkpoint(scope, next);
      saved = next;
      if (saved.walk === undefined) {
        await preserve();
        return resumed ? "part" : walk.full ? "all" : "changed";
      }
    }
    context.log.condition(
      "readwise:unfinished",
      "Readwise export has more pages; the next scheduled run resumes its saved cursor",
    );
    return "part";
  } catch (error) {
    if (!(error instanceof RateLimited)) throw error;
    // Per-record GETs can throttle after writes; retain only acknowledged progress.
    const acknowledged = progress(
      scope.state.get(stateKey),
      account,
      base,
      shape,
    );
    await checkpoint(scope, { ...acknowledged, retryUntil: error.until });
    context.log.unreached({ prefixes: ["readwise:"] });
    context.log.condition("readwise:rate-limit", error.message);
    return "part";
  } finally {
    returns.report(saved);
    const waiting = new Set([
      ...(saved.pendingSources ?? []),
      ...(saved.ownSources ?? []),
    ]);
    if (waiting.size > 0)
      context.log.condition(
        "readwise:sources-waiting",
        waitingText("Readwise source", [...waiting]),
      );
    if (context.known !== undefined)
      await drainContent(
        { ...context, known: context.known },
        reader,
        content.state,
        { maxJobs: 0, reached },
      );
  }
}
