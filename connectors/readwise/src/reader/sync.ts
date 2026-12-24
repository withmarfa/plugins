import { createHash } from "node:crypto";
import type {
  CheckpointState,
  Entry,
  RunContext,
  ScopedRunContext,
  Item,
} from "@withmarfa/connector";
import {
  Client,
  ReaderClient,
  InvalidCursor,
  RateLimited,
  ReadwiseThrottleError,
  ReadwiseAuthorizationError,
  parseReaderPage,
  invalidId,
  isReaderManaged,
  mapReaderSource,
  mapReaderHighlight,
  readerContentRevision,
  readerIdentity,
  readerIdOf,
  type ReaderReader,
  type ExportClient,
  type ReaderDocument,
  enqueueContent,
  drainContent,
  admitPictures,
  drainPictures,
  pausePictures,
  pictureListing,
  sourceType,
  highlightType,
  readerFileType,
  readerPictureType,
  readerMutableSourceFields,
  writableHighlightFields,
  type ContentJob,
} from "../readwise.js";
import { missingLimit, parseConfig } from "./config.js";
import type { settings } from "../settings.js";
import { ReaderIdentities } from "./identity.js";
import { packIdentities, savedIds } from "./checkpoint.js";
import { Listed } from "./listed.js";
import { heldRows, ProgressNotSaved } from "../held.js";
import { untilNextRun, upsertPage, waitingText } from "../page.js";
import { highlightReadsBack, sourceReadsBack } from "../read-back.js";
import { refuseMoved } from "../saved-account.js";
import { namedRows, type Asking } from "../unsent.js";
export const readerArchived = (
  properties: Readonly<Record<string, unknown>>,
): boolean => properties["reader_location"] === "archive";
export type ReaderScope = Pick<
  ScopedRunContext<typeof settings>,
  "state" | "upsert" | "archive" | "waiting"
>;
export interface ReaderContext extends Pick<
  RunContext<typeof settings>,
  | "env"
  | "signal"
  | "waitUntil"
  | "hints"
  | "written"
  | "held"
  | "inspect"
  | "known"
  | "waiting"
  | "unread"
  | "stillThere"
  | "archivesHeld"
  | "log"
  | "pendingOutbound"
> {
  linked?: RunContext<typeof settings>["linked"];
  forScope(name: string): ReaderScope;
}
export interface ContentWork {
  enqueue(
    state: CheckpointState,
    jobs: readonly ContentJob[],
  ): Promise<boolean>;
  drain(
    context: ReaderContext,
    reader: ReaderReader,
    state: CheckpointState,
  ): Promise<void>;
}
interface Walk {
  start: string;
  lower: string | null;
  cursor: string | null;
  seen: string[];
  // How many documents its pages held so far, and in a full walk, which.
  listed: number;
  keys?: string;
  // How many of `listed` had no ID to bring them in by.
  invalid?: number;
  full: boolean;
}
interface Reconcile {
  remaining: string[];
  confirmed: string[];
}
interface Progress {
  account: string;
  endpoint: string;
  fingerprint: string;
  completed?: string;
  fullAt?: string;
  retryUntil?: string;
  walk?: Walk;
  reconcile?: Reconcile;
  pending: string[];
  // As many documents as the last read of everything, or a walk since, left out.
  invalid?: number;
}
const fullEvery = 24 * 60 * 60 * 1000;
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const tally = (value: unknown): boolean =>
  value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
function progress(
  value: unknown,
  account: string,
  endpoint: string,
  fingerprint: string,
): Progress {
  if (value === undefined)
    return { account, endpoint, fingerprint, pending: [] };
  if (typeof value !== "object" || value === null)
    throw new Error("Reader listing progress is invalid");
  const saved = structuredClone(value) as Progress;
  saved.pending = savedIds(saved.pending);
  // The walk starts again for another fingerprint, whatever it held.
  if (saved.fingerprint !== fingerprint) delete saved.walk;
  if (saved.reconcile !== undefined) {
    saved.reconcile.remaining = savedIds(saved.reconcile.remaining);
    saved.reconcile.confirmed = savedIds(saved.reconcile.confirmed);
  }
  refuseMoved("listing", saved, account, endpoint);
  if (
    typeof saved.fingerprint !== "string" ||
    !strings(saved.pending) ||
    saved.pending.length > 1000 ||
    !tally(saved.invalid) ||
    [saved.completed, saved.fullAt, saved.retryUntil].some(
      (value) => value !== undefined && !timestamp(value),
    )
  )
    throw new Error("Reader listing progress is invalid");
  if (saved.walk !== undefined) {
    const walk: Walk | undefined = saved.walk;
    if (
      !timestamp(walk.start) ||
      (walk.lower !== null && !timestamp(walk.lower)) ||
      (walk.cursor !== null && typeof walk.cursor !== "string") ||
      !strings(walk.seen) ||
      !Number.isSafeInteger(walk.listed) ||
      walk.listed < 0 ||
      (walk.keys !== undefined && typeof walk.keys !== "string") ||
      !tally(walk.invalid) ||
      typeof walk.full !== "boolean"
    )
      throw new Error("Reader saved walk is invalid");
  }
  if (
    saved.reconcile !== undefined &&
    (!strings(saved.reconcile.remaining) || !strings(saved.reconcile.confirmed))
  )
    throw new Error("Reader reconciliation progress is invalid");
  return saved;
}
async function checkpoint(scope: ReaderScope, saved: Progress): Promise<void> {
  const compact = (ids: string[]) =>
    Buffer.byteLength(JSON.stringify(ids)) <= 4096
      ? ids
      : packIdentities(ids, "listing identities");
  const stored = {
    ...saved,
    pending: compact(saved.pending),
    ...(saved.reconcile !== undefined && {
      reconcile: {
        remaining: compact(saved.reconcile.remaining),
        confirmed: compact(saved.reconcile.confirmed),
      },
    }),
  };
  if (Buffer.byteLength(JSON.stringify(stored)) > 512 * 1024)
    throw new Error(
      "Reader listing state exceeds its bounded capacity; progress is retained",
    );
  const result = await scope.state.checkpoint("listing", stored);
  if (!result.committed)
    throw new ProgressNotSaved(
      "Reader listing progress",
      result.reason,
      result.refusal,
    );
}
function idFromKey(account: string, key: string): string {
  for (const kind of ["document", "highlight"]) {
    const prefix = `${account}:reader-${kind}:`;
    if (key.startsWith(prefix) && key.length > prefix.length)
      return key.slice(prefix.length);
  }
  throw new Error("Reader retry identity does not belong to this account");
}
function stableRevision(document: ReaderDocument): string {
  return readerContentRevision(document);
}
interface HeldRow extends Pick<Item, "type" | "state" | "properties"> {
  // Marfa refused it and holds no active row of it.
  readonly waits?: true;
}
async function held(
  context: ReaderContext,
  account: string,
): Promise<Map<string, HeldRow>> {
  const found = new Map<string, HeldRow>();
  for (const type of ["readwise.source", "readwise.highlight"]) {
    const { rows, waiting } = await context.held(type, { state: "any" });
    for (const row of rows)
      if (isReaderManaged(type, row.properties, account))
        found.set(String(row.properties["canonical_key"]), row);
    for (const row of waiting)
      if (
        row.key.startsWith(`${account}:reader-`) &&
        found.get(row.key)?.state !== "active"
      )
        found.set(row.key, {
          type,
          state: "active",
          properties: row.properties,
          waits: true,
        });
  }
  return found;
}
// Whether the row, or a document it is under, is in Reader's feed.
function inFeed(
  account: string,
  inventory: ReadonlyMap<string, HeldRow>,
  key: string,
): boolean {
  const seen = new Set<string>();
  for (let at = key, row = inventory.get(at); row !== undefined;) {
    if (seen.has(at))
      throw new Error("Reader stored parent graph contains a cycle");
    seen.add(at);
    if (row.properties["reader_location"] === "feed") return true;
    const parent: unknown = row.properties["reader_parent_id"];
    if (typeof parent !== "string") return false;
    at = readerIdentity(account, "document", parent);
    row = inventory.get(at);
  }
  return false;
}
/** Answers whether this run read the listing from its start to its end. */
export async function sync(
  context: ReaderContext,
  options: {
    content?: ContentWork;
    reader?: ReaderReader;
    exportClient?: ExportClient;
    now?: () => number;
    maxPages?: number;
    pictures?: Pick<Parameters<typeof drainPictures>[3], "fetch" | "budget">;
    asking?: Asking;
  } = {},
): Promise<boolean> {
  const config = parseConfig(context.env);
  const hinted = context.hints !== undefined;
  const waiting = heldRows(context.pendingOutbound(), config.account);
  const now = options.now ?? Date.now;
  const maxPages = options.maxPages ?? 15;
  const fingerprint = hash([
    config.includeFeed,
    sourceType,
    highlightType,
    readerFileType,
    readerPictureType,
    readerMutableSourceFields,
    writableHighlightFields,
    [...context.written("readwise.source")].sort(),
    [...context.written("readwise.highlight")].sort(),
    [...context.written("readwise.file")].sort(),
    sourceReadsBack,
    highlightReadsBack,
  ]);
  const scope = context.forScope("reader-list");
  const queueScope = context.forScope("reader-content");
  const pictureScope = context.forScope("reader-pictures");
  let saved = progress(
    scope.state.get("listing"),
    config.account,
    config.readerBase,
    fingerprint,
  );
  if (saved.retryUntil !== undefined && Date.parse(saved.retryUntil) > now()) {
    context.log.condition(
      "readwise:reader-rate-limit",
      `Reader waits until ${saved.retryUntil}`,
    );
    context.log.unreached({ prefixes: ["readwise:"] });
    return false;
  }
  const reader =
    options.reader ??
    new ReaderClient(
      config.readerBase,
      context.env.readwise_access_token,
      context.signal,
      { waitUntil: (until) => context.waitUntil(until) },
    );
  const exportClient =
    options.exportClient ??
    new Client(
      config.exportBase,
      context.env.readwise_access_token,
      context.signal,
      { waitUntil: (until) => context.waitUntil(until) },
    );
  const pictures = context.written(readerPictureType.id).length > 0;
  const reached = new Set<string>();
  const content: ContentWork = options.content ?? {
    enqueue: enqueueContent,
    drain: (ctx, client, state) =>
      drainContent(ctx, client, state, {
        now,
        exportClient,
        maxBytes: config.contentMaxBytes,
        reached,
        ...(pictures && { pictures: pictureListing(pictureScope.state) }),
      }),
  };
  const linkOf = ({ id, category }: ReaderDocument): string =>
    readerIdentity(
      config.account,
      category === "highlight" ? "highlight" : "document",
      id,
    );
  const cached = new Map<string, ReaderDocument | undefined>();
  // Reader has these, whatever then keeps one out of Marfa, such as the feed or a full queue.
  const found = (documents: readonly ReaderDocument[]): void => {
    for (const document of documents) cached.set(document.id, document);
    const links = new Set(documents.map(linkOf));
    for (const type of [sourceType.id, highlightType.id])
      context.stillThere(type, links);
    if (saved.reconcile !== undefined)
      saved.reconcile.confirmed = saved.reconcile.confirmed.filter(
        (key) => !links.has(key),
      );
  };
  const get = async (id: string): Promise<ReaderDocument | undefined> => {
    if (cached.has(id)) return cached.get(id);
    const value = await reader.document(id);
    if (value === undefined) cached.set(id, value);
    else found([value]);
    return value;
  };
  const contain = (error: unknown, key: string): void => {
    if (
      error instanceof ReadwiseThrottleError ||
      error instanceof ReadwiseAuthorizationError
    )
      throw error;
    context.signal.throwIfAborted();
    context.log.condition(`readwise:reader-retry:${key}`, untilNextRun(error));
  };
  const identities = await ReaderIdentities.load(
    config.account,
    config.exportBase,
    context,
    context.forScope("reader-identities").state,
    config.keepMine,
  );
  const inScope = async (document: ReaderDocument): Promise<boolean> => {
    if (config.includeFeed) return true;
    let current: ReaderDocument | undefined = document;
    const seen = new Set<string>();
    while (current !== undefined) {
      if (seen.has(current.id))
        throw new Error("Reader parent graph contains a cycle");
      seen.add(current.id);
      if (current.location === "feed") return false;
      if (!current.parent_id) return true;
      if (seen.size > 3)
        throw new Error(
          "Reader parent graph exceeds the supported document hierarchy",
        );
      current = await get(current.parent_id);
    }
    return true;
  };
  /** By link, the row that the connector read of each of these and of the documents they are under. */
  const rowsFor = async (
    documents: readonly ReaderDocument[],
  ): Promise<ReadonlyMap<string, Item>> => {
    const links = new Set(
      documents.flatMap((document) => [
        linkOf(document),
        ...(document.parent_id
          ? [readerIdentity(config.account, "document", document.parent_id)]
          : []),
      ]),
    );
    const rows = new Map<string, Item>();
    for (const type of [sourceType.id, highlightType.id]) {
      const fields = context.written(type);
      if (fields.length === 0) continue;
      const { items } = await context.inspect(type, { links: [...links] });
      // A link can be typed onto any item, so it doesn't say that the connector read the document.
      const read = fields.includes("reader_id")
        ? ({ properties }: Item) =>
            properties["reader_id"] === readerIdOf(type, properties)
        : ({ source, source_id }: Item) =>
            source === "readwise" && source_id != null;
      for (const row of items)
        if (read(row)) rows.set(String(row.properties["canonical_key"]), row);
    }
    return rows;
  };
  const followsReader = (row: Item | undefined): boolean =>
    row !== undefined &&
    (row.state === "active" || readerArchived(row.properties));
  // A row archived while Reader had no such document comes back with it, though
  // the feed is left out. It keeps the place it had, since a row in the feed is
  // never found gone.
  const returned = (
    document: ReaderDocument,
    rows: ReadonlyMap<string, Item>,
  ): ReaderDocument | undefined => {
    const row = rows.get(linkOf(document));
    const parent = document.parent_id
      ? rows.get(readerIdentity(config.account, "document", document.parent_id))
      : undefined;
    const place = (one: Item | undefined) => one?.properties["reader_location"];
    if (
      row?.state !== "archived" ||
      readerArchived(row.properties) ||
      [row, parent].some((one) => place(one) === "feed")
    )
      return undefined;
    const location = place(row);
    return {
      ...document,
      location: typeof location === "string" ? location : null,
    };
  };
  const importDocuments = async (
    documents: readonly ReaderDocument[],
  ): Promise<boolean> => {
    found(documents);
    const combined = new Map<string, ReaderDocument>();
    const notes = new Map<string, ReaderDocument[]>();
    const pending = new Set(saved.pending);
    for (const document of documents) {
      if (document.category !== "note") {
        combined.set(document.id, document);
        continue;
      }
      if (!document.parent_id) {
        pending.add(document.id);
        context.log.condition(
          `readwise:reader-parent:${document.id}`,
          "Reader note has no highlight parent; its import remains pending",
        );
        continue;
      }
      notes.set(document.parent_id, [
        ...(notes.get(document.parent_id) ?? []),
        document,
      ]);
      let parent: ReaderDocument | undefined;
      try {
        parent = await get(document.parent_id);
      } catch (error) {
        contain(error, document.id);
        pending.add(document.id);
        continue;
      }
      if (parent?.category !== "highlight") {
        pending.add(document.id);
        context.log.condition(
          `readwise:reader-parent:${document.id}`,
          "Reader note's highlight is unavailable; its import remains pending",
        );
        continue;
      }
      combined.set(parent.id, parent);
    }
    const settled = ({ id }: ReaderDocument): void => {
      pending.delete(id);
      for (const note of notes.get(id) ?? []) pending.delete(note.id);
    };
    const entries: { type: string; entry: Entry }[] = [];
    const jobs: ContentJob[] = [];
    const sorted = [...combined.values()].sort(
      (a, b) =>
        Number(a.category === "highlight") - Number(b.category === "highlight"),
    );
    // Asked for once for the whole page, and only where one of it is in the feed.
    let pageRows: ReturnType<typeof rowsFor> | undefined;
    for (const document of sorted) {
      context.signal.throwIfAborted();
      try {
        const rows = (await inScope(document))
          ? undefined
          : await (pageRows ??= rowsFor(sorted));
        const shown =
          rows === undefined || followsReader(rows.get(linkOf(document)))
            ? document
            : returned(document, rows);
        if (shown === undefined) {
          settled(document);
          continue;
        }
        const resolved = await identities.resolve(document);
        if (resolved.purged) {
          settled(document);
          continue;
        }
        const parent =
          document.category === "highlight" && document.parent_id
            ? await get(document.parent_id)
            : undefined;
        const enrichment = {
          ...resolved.enrichment,
          ...(notes.has(document.id)
            ? { notes: notes.get(document.id) ?? [] }
            : {}),
        };
        if ((notes.get(document.id)?.length ?? 0) > 256)
          throw new Error(
            "Reader note preservation exceeds the bounded identity list; metadata remains pending",
          );
        const mapped =
          document.category === "highlight"
            ? mapReaderHighlight(config.account, shown, enrichment)
            : mapReaderSource(config.account, shown, enrichment);
        if (
          waiting.entry(mapped.entry) ||
          (document.category === "highlight" &&
            resolved.previousProperties === undefined &&
            waiting.passage(document.content))
        ) {
          pending.add(document.id);
          for (const note of notes.get(document.id) ?? []) pending.add(note.id);
          continue;
        }
        const initial = resolved.previousProperties;
        if (
          document.category !== "highlight" &&
          initial !== undefined &&
          !isReaderManaged(resolved.type, initial) &&
          readerMutableSourceFields.some(
            (field) =>
              JSON.stringify(initial[field] ?? null) !==
              JSON.stringify(mapped.entry.properties[field] ?? null),
          )
        )
          context.log.condition(
            `readwise:reader-adoption:${document.id}`,
            "Reader took over this row, and some of its values differ from what Marfa held. A difference takes Reader's value, except a value changed in Marfa since it was agreed, which stays and is not sent to Reader.",
          );
        if (document.category === "highlight" && document.parent_id) {
          if (parent === undefined) {
            mapped.entry.connections = { "excerpt-of": [], references: [] };
            mapped.conditions.push("unresolved-parent");
          } else if (
            parent.category === "highlight" ||
            parent.category === "note"
          )
            throw new Error("Reader highlight parent is not a source document");
          else {
            const parentIdentity = await identities.resolve(parent);
            if (parentIdentity.purged) {
              mapped.entry.connections = { "excerpt-of": [], references: [] };
              mapped.conditions.push("purged-parent");
            } else if (
              shown === document &&
              !combined.has(parent.id) &&
              (rows === undefined || followsReader(rows.get(linkOf(parent))))
            ) {
              combined.set(parent.id, parent);
              const parentMapped = mapReaderSource(
                config.account,
                parent,
                parentIdentity.enrichment,
              );
              entries.push({
                type: parentIdentity.type,
                entry: parentMapped.entry,
              });
              jobs.push({
                id: parent.id,
                canonical: parentIdentity.canonical,
                type: parentIdentity.type,
                revision: stableRevision(parent),
              });
            }
          }
        }
        for (const condition of mapped.conditions)
          context.log.condition(
            `readwise:reader-${condition}:${document.id}`,
            `Reader metadata requires attention: ${condition}`,
          );
        let exportIds:
          { exportSourceId: number; exportHighlightId: number } | undefined;
        if (mapped.textFiles.some((file) => file.field === "readwise_text")) {
          const sourceId = Number(
            resolved.enrichment.properties?.["readwise_source_id"],
          );
          const highlightId = Number(
            resolved.enrichment.properties?.["readwise_id"],
          );
          if (
            !Number.isSafeInteger(sourceId) ||
            sourceId <= 0 ||
            !Number.isSafeInteger(highlightId) ||
            highlightId <= 0
          )
            throw new Error(
              "Reader export text cannot be preserved without verified export identities",
            );
          exportIds = {
            exportSourceId: sourceId,
            exportHighlightId: highlightId,
          };
        }
        if (document.category !== "highlight" || mapped.textFiles.length > 0)
          jobs.push({
            id: document.id,
            canonical: resolved.canonical,
            type: resolved.type,
            revision: readerContentRevision(
              document,
              notes.get(document.id),
              mapped.textFiles,
            ),
            ...exportIds,
            ...((notes.get(document.id)?.length ?? 0) > 0
              ? {
                  noteIds: (notes.get(document.id) ?? []).map(
                    (note) => note.id,
                  ),
                }
              : {}),
          });
        if (
          mapped.textFiles.length > 0 &&
          resolved.previousProperties !== undefined
        ) {
          const values = { ...mapped.entry.properties };
          for (const file of mapped.textFiles) {
            const previous =
              resolved.previousProperties[file.field] ??
              (file.field === "readwise_text" &&
              !isReaderManaged(resolved.type, resolved.previousProperties)
                ? resolved.previousProperties["text"]
                : undefined);
            if (previous !== undefined) values[file.field] = previous;
          }
          if (resolved.previousProperties["reader_text_files"] !== undefined)
            values["reader_text_files"] =
              resolved.previousProperties["reader_text_files"];
          mapped.entry.properties = values;
        }
        entries.push({
          type: resolved.type,
          entry: mapped.entry,
        });
        settled(document);
      } catch (error) {
        if (
          error instanceof ReadwiseThrottleError ||
          error instanceof ReadwiseAuthorizationError
        )
          throw error;
        context.signal.throwIfAborted();
        pending.add(document.id);
        for (const note of notes.get(document.id) ?? []) pending.add(note.id);
        context.log.condition(
          `readwise:reader-import:${document.id}`,
          untilNextRun(error),
        );
      }
    }
    // A run a change in Marfa started saves no progress: it sends the edit
    // over the rows it read, and the scheduled run queues their content.
    if (!hinted) {
      if (pending.size > 1000)
        throw new Error(
          "Reader pending metadata queue is full; page progress is retained",
        );
      // The files of a row that is never written have nothing to go with.
      const kept = jobs.filter(({ type }) => context.written(type).length > 0);
      if (!(await content.enqueue(queueScope.state, kept))) {
        context.log.condition(
          "readwise:reader-content-backlog",
          "Reader listing is paused until bounded content work has room",
        );
        return false;
      }
      if (pictures) await admitPictures(pictureScope.state, kept, context.log);
    }
    const entriesOf = (type: string) =>
      entries.filter((one) => one.type === type).map(({ entry }) => entry);
    const sources = entriesOf(sourceType.id);
    await upsertPage(scope, sourceType.id, sources);
    // Reader's archive is Marfa's archived state. Highlights and pictures
    // keep their own state, and the kit's hold never counts it.
    const archived = sources.filter(({ properties }) =>
      readerArchived(properties),
    );
    if (archived.length > 0)
      await scope.archive(
        sourceType.id,
        archived.map(({ properties }) => String(properties["canonical_key"])),
      );
    await upsertPage(scope, highlightType.id, entriesOf(highlightType.id));
    if (!hinted) saved.pending = [...pending];
    return true;
  };
  const archive = async (
    inventory: ReadonlyMap<string, HeldRow>,
    keys: readonly string[],
  ): Promise<void> => {
    for (const type of ["readwise.highlight", "readwise.source"]) {
      const named = keys.filter((key) => inventory.get(key)?.type === type);
      if (named.length > 0) await scope.archive(type, named);
    }
  };
  // With the feed left out, what came from it stays as Marfa holds it, and what
  // Marfa refused may not arrive.
  const leaveFeed = async (): Promise<void> => {
    const refused = ["readwise.source", "readwise.highlight"].some(
      (type) => scope.waiting(type).length > 0,
    );
    if (config.includeFeed || !refused) return;
    const inventory = await held(context, config.account);
    await archive(
      inventory,
      [...inventory].flatMap(([key, row]) =>
        row.waits === true && inFeed(config.account, inventory, key)
          ? [key]
          : [],
      ),
    );
  };
  // Of these, the active rows to ask Reader about by ID.
  const toConfirm = (
    inventory: ReadonlyMap<string, HeldRow>,
    keys: readonly string[],
  ): string[] => {
    // Confirmed gone by an earlier read, and not found since.
    const batch = new Set(
      [sourceType.id, highlightType.id].flatMap((type) => [
        ...context.archivesHeld(type, keys),
      ]),
    );
    return keys.filter(
      (key) =>
        inventory.get(key)?.state === "active" &&
        !batch.has(key) &&
        (config.includeFeed || !inFeed(config.account, inventory, key)),
    );
  };
  const reconcile = async (): Promise<void> => {
    if (saved.reconcile === undefined) return;
    const inventory = await held(context, config.account);
    const current = saved.reconcile;
    current.remaining = toConfirm(inventory, current.remaining);
    for (const key of [...current.remaining]) {
      try {
        const answer = await get(idFromKey(config.account, key));
        // An answer means the item survives: it is out of scope, never a confirmed deletion.
        if (answer === undefined) current.confirmed.push(key);
      } catch (error) {
        contain(error, key);
        continue;
      }
      current.remaining = current.remaining.filter(
        (candidate) => candidate !== key,
      );
      await checkpoint(scope, saved);
    }
    if (current.remaining.length > 0) return;
    // The kit keeps the keys of a large batch until it is confirmed.
    await archive(
      inventory,
      current.confirmed.filter((key) => !waiting.key(key)),
    );
    delete saved.reconcile;
    await checkpoint(scope, saved);
  };
  const list = async (): Promise<boolean> => {
    if (saved.retryUntil !== undefined) {
      delete saved.retryUntil;
      await checkpoint(scope, saved);
    }
    if (saved.fingerprint !== fingerprint) {
      saved = { ...saved, fingerprint };
      delete saved.walk;
      delete saved.fullAt;
      delete saved.reconcile;
      await checkpoint(scope, saved);
    }
    await content.drain(context, reader, queueScope.state);
    if (
      !(await identities.prepare(
        exportClient,
        maxPages,
        saved.walk === undefined &&
          saved.completed !== undefined &&
          (saved.fullAt === undefined ||
            now() - Date.parse(saved.fullAt) >= fullEvery),
      ))
    ) {
      context.log.condition(
        "readwise:reader-identities",
        "Reader waits for complete export identity reconciliation",
      );
      return false;
    }
    await reconcile();
    await leaveFeed();
    for (const pending of [...saved.pending]) {
      let document: ReaderDocument | undefined;
      try {
        document = await get(pending);
      } catch (error) {
        contain(error, pending);
        continue;
      }
      if (document === undefined) {
        // The full listing archives its row, if it has one.
        saved.pending = saved.pending.filter((id) => id !== pending);
        continue;
      }
      if (!(await importDocuments([document]))) return false;
      await checkpoint(scope, saved);
    }
    await checkpoint(scope, saved);
    const resumed = (saved.walk?.cursor ?? null) !== null;
    if (saved.walk === undefined) {
      const full =
        saved.completed === undefined ||
        saved.fullAt === undefined ||
        now() - Date.parse(saved.fullAt) >= fullEvery;
      saved.walk = {
        start: new Date(now()).toISOString(),
        lower: full
          ? null
          : new Date(Date.parse(saved.completed ?? "") - 300_000).toISOString(),
        cursor: null,
        seen: [],
        listed: 0,
        full,
      };
      await checkpoint(scope, saved);
    }
    let restarted = false;
    let total: number | undefined;
    // A walk of several runs goes on while someone uses Reader, which moves its count. A row that no page then listed is asked for by ID, and the next walk reads what changed since this one began.
    let moves = resumed;
    const here = new Set<string>();
    for (let at = 0; at < maxPages; at++) {
      context.signal.throwIfAborted();
      const walk: Walk | undefined = saved.walk;
      let page;
      try {
        page = parseReaderPage(
          await reader.page({
            ...(walk.lower ? { updatedAfter: walk.lower } : {}),
            ...(walk.cursor ? { cursor: walk.cursor } : {}),
          }),
        );
      } catch (error) {
        if (
          !(error instanceof InvalidCursor) ||
          walk.cursor === null ||
          restarted
        )
          throw error;
        saved.walk = {
          start: walk.start,
          lower: walk.lower,
          full: walk.full,
          cursor: null,
          seen: [],
          listed: 0,
        };
        total = undefined;
        moves = false;
        here.clear();
        await checkpoint(scope, saved);
        restarted = true;
        at--;
        continue;
      }
      const incomplete = async (message: string): Promise<never> => {
        delete saved.walk;
        delete saved.fullAt;
        await checkpoint(scope, saved);
        throw new Error(message);
      };
      const left = page.leftOut?.length ?? 0;
      const count = page.results.length + left;
      if (total === undefined || moves) total = walk.listed + page.count;
      if (page.count !== total - walk.listed)
        await incomplete(
          "Reader remaining count does not match the listing progress",
        );
      const unique = page.results.every(({ id }) => !here.has(id));
      for (const { id } of page.results) here.add(id);
      if (
        (!unique && !moves) ||
        count > page.count ||
        (page.nextPageCursor === null && page.count !== count)
      )
        await incomplete(
          "Reader listing count does not match its unique documents",
        );
      if (count === 0 && page.nextPageCursor !== null)
        await incomplete("Reader returned an empty intermediate listing page");
      if (page.nextPageCursor !== null) {
        const digest = hash(page.nextPageCursor).slice(0, 16);
        if (walk.seen.includes(digest))
          throw new Error("Reader repeated a listing cursor");
        if (walk.seen.length >= 4096)
          throw new Error("Reader cursor history is full");
        walk.seen.push(digest);
      }
      if (!(await importDocuments(page.results))) return false;
      const listed = !walk.full
        ? undefined
        : walk.keys === undefined
          ? Listed.of(total, walk.start)
          : Listed.read(walk.keys, walk.start);
      for (const document of page.results)
        if (document.category !== "note") listed?.add(linkOf(document));
      walk.listed += count;
      walk.invalid = (walk.invalid ?? 0) + left;
      if (listed !== undefined) walk.keys = listed.toString();
      if (page.nextPageCursor === null) {
        saved.completed = walk.start;
        // Only a read of everything shows that Reader lists fewer.
        saved.invalid = walk.full
          ? walk.invalid
          : Math.max(saved.invalid ?? 0, walk.invalid);
        if (listed !== undefined) {
          saved.fullAt = walk.start;
          const inventory = await held(context, config.account);
          const missing = [...inventory.keys()].filter(
            (key) => !listed.has(key),
          );
          saved.reconcile = {
            remaining: toConfirm(inventory, missing).slice(0, missingLimit),
            confirmed: [],
          };
        }
        delete saved.walk;
        await checkpoint(scope, saved);
        await reconcile();
        context.log.info(
          "Reader listing completed; content preservation continues independently",
        );
        await content.drain(context, reader, queueScope.state);
        return !resumed;
      }
      walk.cursor = page.nextPageCursor;
      await checkpoint(scope, saved);
      await content.drain(context, reader, queueScope.state);
    }
    context.log.condition(
      "readwise:reader-unfinished",
      "Reader listing has more pages; the next run resumes its saved cursor",
    );
    return false;
  };
  // Reads each Reader document named, so the kit can send what changed over what Reader holds. It saves no progress: the kit refuses it on a run a change started, and the listing goes on from where it was.
  const lookup = async (): Promise<void> => {
    // Reading a highlight's export identity needs the export client, which
    // only the scheduled run's preparation hands over, and that saves.
    identities.useClient(exportClient);
    const { asking } = options;
    for (const { key } of asking?.rows ?? namedRows(context.hints)) {
      if (!key.startsWith(`${config.account}:reader-`)) continue;
      asking?.asked(key);
      let document: ReaderDocument | undefined;
      try {
        document = await get(idFromKey(config.account, key));
      } catch (error) {
        contain(error, key);
        if (asking !== undefined) return;
        continue;
      }
      if (document === undefined) {
        context.log.condition(
          `readwise:reader-retry:${key}`,
          "Reader did not return a document for this row, so a change waits for the next scheduled run",
        );
        continue;
      }
      await importDocuments([document]);
    }
  };
  try {
    if (hinted) {
      await lookup();
      return false;
    }
    const whole = await list();
    // Picture work has its own queue and limits, after the listing and content work.
    if (pictures)
      await drainPictures(context, reader, pictureScope.state, {
        account: config.account,
        contentState: queueScope.state,
        now,
        ...options.pictures,
      });
    else await pausePictures(pictureScope.state);
    return whole;
  } catch (error) {
    if (!(error instanceof RateLimited) || options.asking !== undefined)
      throw error;
    const acknowledged = progress(
      scope.state.get("listing"),
      config.account,
      config.readerBase,
      fingerprint,
    );
    await checkpoint(scope, { ...acknowledged, retryUntil: error.until });
    context.log.unreached({ prefixes: ["readwise:"] });
    context.log.condition("readwise:reader-rate-limit", error.message);
    return false;
  } finally {
    if (!hinted) {
      if (saved.pending.length > 0)
        context.log.condition(
          "readwise:reader-waiting",
          waitingText("Reader document", saved.pending),
        );
      const invalid = Math.max(saved.invalid ?? 0, saved.walk?.invalid ?? 0);
      if (invalid > 0)
        context.log.condition(
          "readwise:reader-invalid-id",
          `At least ${String(invalid)} Reader ${invalid === 1 ? "document was" : "documents were"} left out: ${invalid === 1 ? "its ID" : "the ID of each"}, or that of the highlight it is under, ${invalidId}`,
        );
      const left = saved.reconcile?.remaining ?? [];
      for (const [type, kind] of [
        [sourceType.id, "document"],
        [highlightType.id, "highlight"],
      ] as const)
        context.unread(type, [
          ...left,
          ...saved.pending.map((id) =>
            readerIdentity(config.account, kind, id),
          ),
        ]);
    }
  }
}
