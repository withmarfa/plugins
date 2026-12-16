import { createHash } from "node:crypto";
import type {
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
import type { ExportPage } from "./readwise.js";
import { identity, ReaderClient, type ReaderReader } from "./readwise.js";
import {
  HeldRow,
  PreservationQueueFull,
  SharedRows,
  type SharedContext,
} from "./managed.js";
import { ProgressNotSaved, type Held } from "./held.js";
import { ownSourceType } from "./own-source.js";
import { isKeptCopy, Returns, type ReturnedState } from "./returned.js";
import { settings } from "./settings.js";
import { highlightType, sourceType } from "./readwise.js";

export type ReadScope = Pick<
  ScopedRunContext<typeof settings>,
  "state" | "upsert" | "archive" | "refusals"
>;
export interface ReadContext extends SharedContext {
  env: SettingValues<typeof settings>;
  signal: AbortSignal;
  waitUntil: RunContext<typeof settings>["waitUntil"];
  hints: RunContext<typeof settings>["hints"];
  log: RunContext<typeof settings>["log"];
  written: RunContext<typeof settings>["written"];
  known?: RunContext<typeof settings>["known"];
  linked?: RunContext<typeof settings>["linked"];
  forScope: (
    name: string,
    options?: { retry: { mode: "refetch"; context: string } },
  ) => ReadScope;
}
interface Walk {
  lower: string | null;
  start: string;
  cursor: string | null;
  seen: string[];
  full: boolean;
}
const kinds = { source: sourceType.id, highlight: highlightType.id };
type Kind = keyof typeof kinds;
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
  gone?: Partial<Record<Kind, string[]>>;
}
const stateKey = "export";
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
  if (saved.account !== account || saved.endpoint !== base)
    throw new Error(
      "Readwise account or endpoint changed against saved progress; restore the original configuration",
    );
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
    throw new ProgressNotSaved("Readwise export progress", result.reason);
}
interface Reading {
  shared: SharedRows;
  returns: Returns;
  keepMine: boolean;
}
const refusedIn = (scope: ReadScope): Set<string> =>
  new Set(
    scope.refusals
      .pending()
      .map(({ record: { identity: of } }) => of.link ?? of.sourceId),
  );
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
      kinds[kind],
      deleted[kind].map((id) => identity(saved.account, kind, id)),
      refused,
    );
    if (archive.length + waiting.length === 0) continue;
    const links = new Set([
      ...(saved.gone?.[kind] ?? []),
      ...archive,
      ...waiting,
    ]);
    saved.gone = { ...saved.gone, [kind]: [...links].slice(0, goneLimit) };
  }
}
/** Archives what Readwise deleted, once every highlight sent again has its row. */
async function archiveGone(
  scope: ReadScope,
  saved: Progress,
  shared: SharedRows,
): Promise<void> {
  for (const kind of ["source", "highlight"] as const) {
    const { archive, waiting } = await shared.deleted(
      kinds[kind],
      saved.gone?.[kind] ?? [],
      refusedIn(scope),
    );
    if (archive.length > 0) await scope.archive(kinds[kind], archive);
    saved.gone = { ...saved.gone, [kind]: waiting };
  }
}
async function write(
  scope: ReadScope,
  page: ExportPage,
  account: string,
  { shared, returns, keepMine }: Reading,
  saved: Progress,
  context: ReadContext,
  allRead = false,
): Promise<void> {
  const scheduled = context.hints === undefined;
  const refused = refusedIn(scope);
  if (scheduled) await gather(page, saved, shared, refused);
  // Saved before any row moves, so a run that stops between the two knows the row again.
  if ((await returns.prepare(page.results, saved, scheduled)) && scheduled)
    await checkpoint(scope, saved);
  const pending = new Set(saved.pendingSources ?? []);
  const own = new Set(saved.ownSources ?? []);
  for (const source of page.results) {
    const failures: unknown[] = [];
    async function prepare<T>(
      operation: () => Promise<T>,
    ): Promise<T | undefined> {
      try {
        return await operation();
      } catch (error) {
        // The row is held for an unsettled Reader write, so the export reads it again next run.
        if (error instanceof HeldRow) {
          failures.push(error);
          return undefined;
        }
        if (
          error instanceof ReadwiseThrottleError ||
          error instanceof ReadwiseAuthorizationError
        )
          throw error;
        context.signal.throwIfAborted();
        failures.push(error);
        context.log.condition(
          `readwise:coexistence:${String(source.user_book_id)}`,
          error instanceof Error
            ? error.message
            : "Readwise identity reconciliation failed",
        );
        return undefined;
      }
    }
    const placement =
      source.source === ownSourceType && source.is_deleted !== true
        ? await prepare(() => shared.placement(source, allRead))
        : { bring: true };
    own.delete(source.user_book_id);
    if (placement === undefined) {
      (failures.length > 0 ? pending : own).add(source.user_book_id);
      continue;
    }
    if (source.is_deleted !== true && placement.bring) {
      const needed =
        saved.completed === undefined ||
        returns.needs(source) ||
        refused.has(identity(account, "source", source.user_book_id));
      const entry = await prepare(() => shared.source(source, needed));
      if (entry !== undefined) await scope.upsert(sourceType.id, [entry]);
    }
    for (const highlight of source.highlights) {
      const fate = returns.fate(highlight.id);
      if (highlight.is_deleted === true || fate === "aside") continue;
      const entries = await prepare(() =>
        shared.highlight(source, highlight, {
          ...fate,
          ...(placement.under !== undefined && { under: placement.under }),
          keepMine,
        }),
      );
      if (entries === undefined || entries.length === 0) continue;
      await scope.upsert(highlightType.id, entries);
      returns.settled(highlight.id, saved);
      if (fate === undefined) returns.noticed(highlight, saved);
    }
    if (failures.length > 0) pending.add(source.user_book_id);
    else pending.delete(source.user_book_id);
  }
  if (pending.size > 1000 || own.size > 1000)
    throw new Error(
      "Readwise pending identity reconciliation is full; page progress is retained",
    );
  saved.pendingSources = [...pending];
  saved.ownSources = [...own];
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
function vendorId(
  account: string,
  kind: "source" | "highlight",
  key: string,
): number {
  const prefix = `${account}:${kind}:`;
  const raw = key.startsWith(prefix) ? key.slice(prefix.length) : "";
  const id = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id <= 0)
    throw new Error("Readwise retry identity does not match this account");
  return id;
}
async function refetch(
  scope: ReadScope,
  client: ExportClient,
  saved: Progress,
  context: ReadContext,
  reading: Reading,
): Promise<void> {
  const sources = new Set<number>(saved.pendingSources ?? []);
  for (const { record, due } of scope.refusals.pending()) {
    if (!due) {
      context.log.unreached({
        keys: [`readwise:retry-missing:${record.identity.sourceId}`],
      });
      continue;
    }
    if (record.identity.sourceId.startsWith(`${saved.account}:reader-`)) {
      await reading.shared.retry(scope, record.identity.type, {
        source_ids: [record.identity.sourceId],
      });
      continue;
    }
    // Its row is written from Marfa's own, so a later return of the same highlight makes it.
    if (isKeptCopy(record.identity.sourceId)) continue;
    if (record.identity.type === sourceType.id)
      sources.add(vendorId(saved.account, "source", record.identity.sourceId));
    else if (record.identity.type === highlightType.id) {
      const sourceId = await client.sourceForHighlight(
        vendorId(
          saved.account,
          "highlight",
          record.identity.link ?? record.identity.sourceId,
        ),
      );
      if (sourceId === undefined) {
        context.log.condition(
          `readwise:retry-missing:${record.identity.sourceId}`,
          "Readwise did not answer a pending highlight; only an explicit export tombstone can settle its deletion",
        );
      } else sources.add(sourceId);
    } else throw new Error("Readwise retry record has an unknown type");
  }
  await readSources(
    [...sources],
    false,
    scope,
    client,
    saved,
    context,
    reading,
  );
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
  for (const sourceId of ids)
    for await (const page of pagesOf(client, sourceId)) {
      await write(scope, page, saved.account, reading, saved, context, allRead);
      await checkpoint(scope, saved);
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
/** Reads the rows the kit named, so a change is sent over what Readwise holds. It saves no progress, which the kit refuses here. */
async function readNamed(
  scope: ReadScope,
  client: ExportClient,
  saved: Progress,
  context: ReadContext,
  reading: Reading,
  readerListing: boolean,
): Promise<void> {
  const { account } = saved;
  const waits = (key: string, why: string) => {
    context.log.condition(
      `readwise:missing:${key}`,
      `${why}, so a change waits for the next scheduled run`,
    );
  };
  const named = new Set<string>();
  const sources = new Set<number>();
  for (const type of [sourceType.id, highlightType.id])
    for (const key of context.hints?.get(type) ?? []) {
      const [, kind = "", id = ""] = key.startsWith(`${account}:`)
        ? key.slice(account.length).split(":")
        : [];
      if (kind.startsWith("reader-") && !readerListing)
        try {
          await reading.shared.retry(scope, type, { links: [key] });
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
      named.add(key);
      const sourceId =
        kind === "source"
          ? Number(id)
          : await client.sourceForHighlight(Number(id));
      if (sourceId === undefined)
        waits(key, "Readwise did not return this highlight");
      else sources.add(sourceId);
    }
  for (const sourceId of sources)
    for await (const page of pagesOf(client, sourceId)) {
      const results = page.results.map((source) => ({
        ...source,
        highlights: source.highlights.filter(({ id }) =>
          named.has(identity(account, "highlight", id)),
        ),
      }));
      await write(
        scope,
        { ...page, results },
        account,
        reading,
        saved,
        context,
      );
    }
}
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
    adopting?: Set<string>;
    keepMine?: boolean;
  } = {},
): Promise<void> {
  const hinted = context.hints !== undefined;
  const now = options.now ?? Date.now;
  const account = context.env.readwise_account;
  const maximumContentBytes = contentMaxBytes(
    context.env.readwise_content_max_bytes,
  );
  identity(account, "source", 1);
  const base = endpoint(context.env.readwise_api_url);
  const readerBase = endpoint(context.env.readwise_reader_api_url);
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
  );
  const shape = hash([
    readerBase,
    sourceType,
    highlightType,
    [...context.written(sourceType.id)].sort(),
    [...context.written(highlightType.id)].sort(),
  ]);
  const scope = context.forScope("export", {
    retry: { mode: "refetch", context: hash([account, base, shape]) },
  });
  let saved = progress(scope.state.get(stateKey), account, base, shape);
  if (saved.retryUntil !== undefined && Date.parse(saved.retryUntil) > now()) {
    context.log.unreached({ prefixes: ["readwise:"] });
    context.log.condition(
      "readwise:rate-limit",
      `Readwise export waits until ${saved.retryUntil}`,
    );
    return;
  }
  const client =
    options.client ??
    new Client(base, context.env.readwise_access_token, context.signal, {
      waitUntil: (until) => context.waitUntil(until),
    });
  const { adopting = new Set(), keepMine = true } = options;
  const returns = new Returns(
    account,
    context,
    client,
    keepMine,
    adopting,
    now,
  );
  const reading: Reading = { shared, returns, keepMine };
  if (hinted) {
    context.log.unreached({ prefixes: ["readwise:"] });
    try {
      await readNamed(
        scope,
        client,
        saved,
        context,
        reading,
        options.readerListing === true,
      );
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error;
      context.log.condition("readwise:rate-limit", error.message);
    }
    return;
  }
  const reachedContent = new Set<string>();
  const preserve = async () => {
    if (context.known !== undefined)
      await drainContent(
        {
          ...context,
          known: context.known,
          log: {
            ...context.log,
            unreached: ({ exceptKeys = [] }) => {
              for (const key of exceptKeys) reachedContent.add(key);
            },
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
    await refetch(scope, client, saved, context, reading);
    if (options.readerListing !== true) {
      const refreshScope = context.forScope("reader-refresh", {
        retry: { mode: "refetch", context: hash([account, readerBase, shape]) },
      });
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
        await archiveGone(scope, saved, shared);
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
        return;
      }
    }
    context.log.condition(
      "readwise:unfinished",
      "Readwise export has more pages; the next scheduled run resumes its saved cursor",
    );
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
  } finally {
    returns.report(saved);
    if (context.known !== undefined)
      await drainContent(
        {
          ...context,
          known: context.known,
          log: {
            ...context.log,
            // Independent batches must not mask jobs reached by another drain.
            unreached: (selectors) => {
              context.log.unreached({
                ...selectors,
                exceptKeys: [...reachedContent],
              });
            },
          },
        },
        reader,
        content.state,
        { maxJobs: 0 },
      );
  }
}
