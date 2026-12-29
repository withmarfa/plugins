import { isDeepStrictEqual } from "node:util";
import type {
  Entry,
  HeldRows,
  Item,
  RunContext,
  SettingsDeclaration,
} from "@withmarfa/connector";
import {
  exportedFields,
  identity,
  isReaderManaged,
  mapSource,
  mapHighlight,
  mapReaderSource,
  mapReaderHighlight,
  ofAnotherAccount,
  properties,
  readerIdentity,
  readerIdOf,
  sourceType,
  highlightType,
  type Source,
  type Highlight,
  type ReaderReader,
  type ReaderMapping,
  ReadwiseThrottleError,
  ReadwiseAuthorizationError,
  readerContentRevision,
  type ContentJob,
  type ReaderDocument,
  parseReaderPage,
} from "./readwise.js";
import { Found, type Inspection, type Named } from "./found.js";
import { date } from "./mapping.js";
import { untilNextRun } from "./page.js";
import { nothingHeld, ProgressNotSaved, type Held } from "./held.js";
import { madeFrom, ownSourceType, ownSourceValues } from "./own-source.js";

export interface SharedContext {
  signal?: AbortSignal;
  inspect(
    type: string,
    query: { links?: readonly string[]; source_ids?: readonly string[] },
  ): Promise<Inspection>;
  held(
    type: string,
    options?: { state: "any" | "active" },
  ): Promise<Pick<HeldRows, "rows">>;
  written(type: string): readonly string[];
  unread: RunContext<SettingsDeclaration>["unread"];
  stillThere: RunContext<SettingsDeclaration>["stillThere"];
  log: { condition(key: string, message: string): void };
}
export const kinds = { source: sourceType.id, highlight: highlightType.id };
export type Kind = keyof typeof kinds;
export class PreservationQueueFull extends Error {}
export class HeldRow extends Error {}

/** An entry to write, or for a row Reader manages, whose values it copies, the read that makes one: call it just before the write. */
export type Prepared = Entry | (() => Promise<Entry>);

export interface FoundHighlights {
  rows: Found;
  /** The links of the documents Reader manages among those the highlights are from. */
  documents: ReadonlySet<string>;
}
export class SharedRows {
  private readonly fetched = new Map<
    string,
    ReturnType<ReaderReader["document"]>
  >();
  private readonly refreshed = new Set<string>();
  constructor(
    private readonly account: string,
    private readonly context: SharedContext,
    private readonly reader: ReaderReader,
    private readonly preserve?: (job: ContentJob) => Promise<void>,
    private readonly held: Held = nothingHeld,
    // Set where Reader's own listing keeps the rows it manages current, all but those with these Reader IDs, which it could not import.
    private readonly unlisted?: ReadonlySet<string>,
  ) {}
  private check(row: Item): void {
    if (this.held.key(row.id))
      throw new HeldRow("A write of this row to Readwise is not yet settled");
  }
  private document(id: string) {
    let value = this.fetched.get(id);
    if (value === undefined) {
      value = this.reader.document(id);
      this.fetched.set(id, value);
    }
    return value;
  }
  /** Undefined where Reader doesn't say, so that an edit in Marfa stays. */
  private async changedInReader(id: string): Promise<string | undefined> {
    try {
      return date((await this.document(id))?.updated_at);
    } catch (error) {
      this.context.signal?.throwIfAborted();
      if (error instanceof ReadwiseThrottleError) throw error;
      return undefined;
    }
  }
  private async listing(rows: readonly { row: Item }[]): Promise<void> {
    const wanted = new Set<string>();
    for (const { row } of rows) {
      const id = readerIdOf(row.type, row.properties);
      if (id !== undefined) wanted.add(id);
      const notes = row.properties["reader_notes"];
      if (notes !== null && typeof notes === "object" && !Array.isArray(notes))
        for (const id of Object.keys(notes)) wanted.add(id);
    }
    // Small sets fit in one LIST window without scanning an unrelated feed.
    if (wanted.size <= 20) return;
    const found = new Map<string, ReaderDocument>();
    const identities = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let total: number | undefined;
    let leftOut = 0;
    for (;;) {
      this.context.signal?.throwIfAborted();
      const page = parseReaderPage(
        await this.reader.page(cursor === undefined ? {} : { cursor }),
      );
      total ??= page.count;
      if (page.count !== total - identities.size - leftOut)
        throw new Error(
          "Reader remaining count does not match the refresh listing progress",
        );
      for (const document of page.results) {
        if (identities.has(document.id))
          throw new Error("Reader refresh listing repeated a document");
        identities.add(document.id);
        if (wanted.has(document.id)) found.set(document.id, document);
      }
      const listed = page.results.length + (page.leftOut?.length ?? 0);
      leftOut += page.leftOut?.length ?? 0;
      if (
        listed > page.count ||
        (page.nextPageCursor === null &&
          (page.count !== listed || identities.size + leftOut !== total))
      )
        throw new Error(
          "Reader refresh listing count does not match its unique documents",
        );
      // A large unrelated account can cost more pages than direct managed lookups.
      if (
        cursor === undefined &&
        page.results.length > 0 &&
        Math.ceil(total / page.results.length) > wanted.size
      )
        return;
      if (page.nextPageCursor === null) break;
      if (listed === 0)
        throw new Error(
          "Reader returned an empty intermediate refresh listing page",
        );
      if (cursors.has(page.nextPageCursor))
        throw new Error("Reader repeated a refresh listing cursor");
      if (cursors.size >= 4096)
        throw new Error("Reader refresh cursor history is full");
      cursors.add(page.nextPageCursor);
      cursor = page.nextPageCursor;
    }
    for (const id of wanted)
      this.fetched.set(id, Promise.resolve(found.get(id)));
    for (const { row } of rows)
      if (found.has(readerIdOf(row.type, row.properties) ?? ""))
        this.stillThere(row);
  }
  private stillThere({ type, properties }: Item): void {
    this.context.stillThere(type, [String(properties["canonical_key"])]);
  }
  private namedSource(source: Source): Named {
    return {
      key: identity(this.account, "source", source.user_book_id),
      readerLink:
        source.source === "reader" && source.external_id
          ? readerIdentity(this.account, "document", source.external_id)
          : undefined,
    };
  }
  private namedHighlight(source: Source, highlight: Highlight): Named {
    return {
      key: identity(this.account, "highlight", highlight.id),
      readerLink:
        source.source === "reader" && highlight.external_id
          ? readerIdentity(this.account, "highlight", highlight.external_id)
          : undefined,
    };
  }
  private find(type: string, rows: readonly Named[]): Promise<Found> {
    return Found.ask(
      (query) => this.context.inspect(type, query),
      type,
      this.account,
      rows,
    );
  }
  findSources(sources: readonly Source[]): Promise<Found> {
    return this.find(
      kinds.source,
      sources.map((source) => this.namedSource(source)),
    );
  }
  /** Ask once the sources are written: a highlight goes under its document's row, which the same page can make. */
  async findHighlights(sources: readonly Source[]): Promise<FoundHighlights> {
    return {
      rows: await this.find(
        kinds.highlight,
        sources.flatMap((source) =>
          source.highlights
            .filter((highlight) => highlight.is_deleted !== true)
            .map((highlight) => this.namedHighlight(source, highlight)),
        ),
      ),
      documents: await this.managedDocuments(
        sources.flatMap((source) => this.namedSource(source).readerLink ?? []),
      ),
    };
  }
  private async managedDocuments(
    links: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (links.length === 0) return new Set();
    const { items } = await this.context.inspect(kinds.source, {
      links: [...new Set(links)],
    });
    return new Set(
      items
        .filter((item) =>
          isReaderManaged(kinds.source, item.properties, this.account),
        )
        .map((item) => String(item.properties["canonical_key"])),
    );
  }
  private result(mapped: ReaderMapping, existing?: Item): Entry {
    for (const condition of mapped.conditions)
      this.context.log.condition(
        `readwise:${condition}:${mapped.entry.source_id}`,
        `Reader mapping requires attention: ${condition}`,
      );
    if (mapped.textFiles.length > 0 && this.preserve === undefined)
      throw new Error(
        "Reader text requires durable content preservation; the last stored row is retained",
      );
    if (existing?.source_id) mapped.entry.source_id = existing.source_id;
    if (existing !== undefined && mapped.textFiles.length) {
      const properties = { ...mapped.entry.properties };
      for (const file of mapped.textFiles) {
        const previous = existing.properties[file.field];
        if (previous !== undefined) properties[file.field] = previous;
      }
      if (existing.properties["reader_text_files"] !== undefined)
        properties["reader_text_files"] =
          existing.properties["reader_text_files"];
      mapped.entry.properties = properties;
    }
    return mapped.entry;
  }
  private async currentRow(type: string, held: Item): Promise<Item> {
    const found = await this.context.inspect(type, {
      links: [String(held.properties["canonical_key"])],
    });
    const current = found.items[0];
    if (
      found.items.length !== 1 ||
      current?.id !== held.id ||
      current.source_id !== held.source_id ||
      current.properties["canonical_key"] !==
        held.properties["canonical_key"] ||
      !isReaderManaged(type, current.properties, this.account)
    )
      throw new Error(
        "Reader managed identity changed during refresh; the row waits for retry",
      );
    return current;
  }
  // Reader never says a color or a passage's formatting. Where a mapped type lacks the fields that keep the export's, an entry from Reader alone would clear both.
  private readerSaysAll(type: string): boolean {
    const written = this.context.written(type);
    return (
      type === kinds.source ||
      ["readwise_text", "readwise_color"].every((field) =>
        written.includes(field),
      )
    );
  }
  /** Whether asking Reader for a row would bring nothing the row lacks, so that a daily read of a large library asks it for none. */
  private saidAlready(kind: Kind, row: Item, entry: Entry): boolean {
    const id = readerIdOf(row.type, row.properties);
    if (
      this.unlisted === undefined ||
      id === undefined ||
      this.unlisted.has(id)
    )
      return false;
    const { properties: held } = row;
    const written = new Set(this.context.written(kinds[kind]));
    const same = (field: string, value: unknown, was = held[field]) =>
      !written.has(field) || isDeepStrictEqual(was ?? null, value ?? null);
    const { properties: said } = entry;
    const refused = (from: Item["properties"]) =>
      Object.fromEntries(
        Object.entries(
          (from["original_values"] ?? {}) as Record<string, unknown>,
        ).filter(([field]) => !field.startsWith("reader_")),
      );
    return (
      // On another type, Reader's daily listing brings what a row lacks.
      exportedFields[kind].every(
        (field) =>
          (held[field] === undefined && !written.has(field)) ||
          isDeepStrictEqual(held[field] ?? null, said[field] ?? null),
      ) &&
      same("original_values", refused(said), refused(held)) &&
      (kind === "source" ||
        ((written.has("readwise_color") || same("color", said["color"])) &&
          same(
            "text",
            said["text"],
            held["readwise_text"] ?? held["reader_passage"] ?? held["text"],
          )))
    );
  }
  private async managed(
    type: string,
    held: Item,
    exportEntry?: Entry,
  ): Promise<Entry> {
    const current = await this.currentRow(type, held);
    const id = readerIdOf(type, current.properties);
    if (id === undefined)
      throw new Error("Readwise managed row has no Reader ID");
    const document = await this.document(id);
    if (document === undefined)
      throw new Error(
        "Reader did not return the managed row; only Reader's complete reconciliation can confirm deletion",
      );
    this.stillThere(current);
    const notes: ReaderDocument[] = [];
    const priorNotes = current.properties["reader_notes"];
    if (
      priorNotes !== null &&
      typeof priorNotes === "object" &&
      !Array.isArray(priorNotes)
    )
      for (const noteId of Object.keys(priorNotes)) {
        const note = await this.document(noteId);
        if (note === undefined) continue;
        if (note.category !== "note" || note.parent_id !== id)
          throw new Error(
            "Reader annotation lookup did not verify its original identity",
          );
        notes.push(note);
      }
    const properties = { ...current.properties };
    if (exportEntry !== undefined) {
      delete properties["readwise_color"];
      const { original_values: refused, ...exported } = exportEntry.properties;
      Object.assign(properties, exported, {
        canonical_key: current.properties["canonical_key"],
      });
      // The export's refused values replace its earlier ones: a field it now refuses no longer holds the value it sent before.
      if (typeof refused === "object" && refused !== null) {
        for (const field of Object.keys(refused))
          Reflect.deleteProperty(properties, field);
        properties["original_values"] = refused;
      } else delete properties["original_values"];
    }
    const enrichment = {
      notes,
      ...(current.source_id ? { sourceId: current.source_id } : {}),
      properties,
      ...(exportEntry === undefined && { written: this.context.written(type) }),
    };
    // An export key and passage never replace Reader's established canonical fields.
    if (type === "readwise.highlight" && exportEntry !== undefined)
      enrichment.properties["readwise_text"] = exportEntry.properties["text"];
    const mapped =
      type === "readwise.source"
        ? mapReaderSource(this.account, document, enrichment)
        : mapReaderHighlight(this.account, document, enrichment);
    if (
      this.preserve !== undefined &&
      (type === "readwise.source" || mapped.textFiles.length)
    ) {
      const exportSourceId = Number(
        enrichment.properties["readwise_source_id"],
      );
      const exportHighlightId = Number(enrichment.properties["readwise_id"]);
      const needsExport = mapped.textFiles.some(
        (file) => file.field === "readwise_text",
      );
      if (
        needsExport &&
        (!Number.isSafeInteger(exportSourceId) ||
          exportSourceId <= 0 ||
          !Number.isSafeInteger(exportHighlightId) ||
          exportHighlightId <= 0)
      )
        throw new Error(
          "Reader export-text preservation needs verified export identities",
        );
      await this.preserve({
        id,
        type,
        canonical: String(mapped.entry.properties["canonical_key"]),
        revision: readerContentRevision(document, notes, mapped.textFiles),
        ...(notes.length && { noteIds: notes.map((note) => note.id) }),
        ...(needsExport && { exportSourceId, exportHighlightId }),
      });
    }
    const parent = document.parent_id;
    if (type === "readwise.highlight" && parent) {
      const { connections = {} } = mapped.entry;
      const link = readerIdentity(this.account, "document", parent);
      const id = this.sourceLink(
        link,
        properties,
        await this.managedDocuments([link]),
      );
      if (id === undefined) delete mapped.entry.connections;
      else
        mapped.entry.connections = {
          ...connections,
          "excerpt-of": [{ type: "readwise.source", id }],
        };
    }
    const result = this.result(
      mapped,
      mapped.textFiles.length ? await this.currentRow(type, current) : current,
    );
    this.refreshed.add(held.id);
    return result;
  }
  /** The link of a highlight's source: until Reader manages the document, its row is linked by its Highlights ID. */
  private sourceLink(
    document: string,
    highlight: Readonly<Record<string, unknown>>,
    managed: ReadonlySet<string>,
  ): string | undefined {
    if (managed.has(document)) return document;
    const id = Number(highlight["readwise_source_id"]);
    return id > 0 ? identity(this.account, "source", id) : undefined;
  }
  private sources: ReturnType<SharedContext["held"]> | undefined;
  /**
   * Where the highlights of a source of Marfa's own go that Marfa does not
   * know. Undefined while other sources are still to be read.
   */
  async placement(
    source: Source,
    allRead: boolean,
    found: { sources: Found; highlights: Found },
  ): Promise<{ under?: string; bring: boolean } | undefined> {
    const own = this.namedSource(source);
    if (found.sources.row(own) !== undefined)
      return { under: own.key, bring: true };
    const unknown = source.highlights.some(
      (highlight) =>
        highlight.is_deleted !== true &&
        !this.held.passage(highlight.text) &&
        found.highlights.row(this.namedHighlight(source, highlight)) ===
          undefined,
    );
    if (!unknown) return { bring: false };
    if (!allRead) return undefined;
    this.sources ??= this.context.held(sourceType.id);
    const [from, another] = (await this.sources).rows.filter(
      (row) =>
        !ofAnotherAccount(row, this.account) &&
        row.properties["readwise_source"] !== ownSourceType &&
        madeFrom(source, row),
    );
    return from !== undefined && another === undefined
      ? { under: String(from.properties["canonical_key"]), bring: false }
      : { under: own.key, bring: true };
  }
  /** Undefined for a source nothing in Marfa needs, where `needed` is false. */
  source(source: Source, found: Found, needed = true): Prepared | undefined {
    const entry = mapSource(this.account, source);
    const held = found.row(this.namedSource(source));
    if (held === "purged" || (held === undefined && !needed)) return undefined;
    if (held !== undefined) this.check(held);
    if (held !== undefined && source.source === ownSourceType)
      entry.properties = ownSourceValues(source, held, entry.properties);
    if (
      held === undefined ||
      !isReaderManaged(kinds.source, held.properties, this.account)
    )
      return entry;
    return this.saidAlready("source", held, entry)
      ? undefined
      : () => this.managed(kinds.source, held, entry);
  }
  highlight(
    source: Source,
    highlight: Highlight,
    found: FoundHighlights,
    to: {
      /** The source a highlight of Marfa's own source goes to where Marfa does not know it. */
      under?: string;
      row?: Item;
      /** Whether that row has an edit to send. */
      isEdited?: boolean;
      /** Whether an earlier read can have made its row. */
      isOld?: boolean;
    } = {},
  ): Prepared | undefined {
    const entry = mapHighlight(
      this.account,
      source.user_book_id,
      highlight,
      source.source,
    );
    const named = this.namedHighlight(source, highlight);
    const held = to.row ?? found.rows.row(named);
    if (held === "purged") return undefined;
    if (held !== undefined) this.check(held);
    if (
      held !== undefined &&
      isReaderManaged(kinds.highlight, held.properties, this.account)
    )
      return to.row === undefined && this.saidAlready("highlight", held, entry)
        ? undefined
        : () => this.managed(kinds.highlight, held, entry);
    const kept = held?.properties ?? {};
    if (held === undefined && this.held.passage(highlight.text))
      throw new HeldRow(
        "A highlight made in Marfa is not yet settled at Readwise",
      );
    const text = entry.properties["text"];
    const link = kept["canonical_key"];
    // A row that took another ID keeps its source, since its app can send the highlight again under a second one.
    const placed =
      held === undefined ||
      (to.row === undefined &&
        source.source !== ownSourceType &&
        (held.source_id === link ||
          kept["readwise_source_id"] !==
            entry.properties["readwise_source_id"]));
    if (held?.source_id != null) entry.source_id = held.source_id;
    const isRenewed = to.row !== undefined && source.source === "reader";
    if (to.row !== undefined) entry.movedFrom = String(link);
    // Its row can wait on a type the kind left, known there by its Reader ID alone.
    else if (held === undefined && to.isOld && named.readerLink !== undefined)
      entry.movedFrom = named.readerLink;
    entry.properties = properties({
      ...entry.properties,
      ...(to.row === undefined &&
        link !== undefined && { canonical_key: link }),
      readwise_replaced: kept["readwise_replaced"],
      ...(source.source === "reader" &&
        held !== undefined &&
        kept["text"] !== text && { readwise_text: text }),
    });
    const document = this.namedSource(source).readerLink;
    const under = placed
      ? (to.under ??
        (document === undefined
          ? undefined
          : this.sourceLink(document, entry.properties, found.documents)))
      : undefined;
    const { "excerpt-of": own, ...others } = entry.connections ?? {};
    entry.connections = {
      ...others,
      ...(placed && {
        "excerpt-of":
          under === undefined
            ? (own ?? [])
            : [{ type: sourceType.id, id: under }],
      }),
    };
    if (!isRenewed) return entry;
    // Readwise's time is when it gave the new ID, not when anyone changed the highlight.
    delete entry.changed_at;
    const { external_id: external } = highlight;
    return to.isEdited === true && external
      ? async () => ({
          ...entry,
          changed_at: await this.changedInReader(external),
        })
      : entry;
  }
  /** Of the IDs Readwise deleted, those an active row or a refused write still names, with those an unsettled write keeps apart. */
  async deleted(
    kind: Kind,
    ids: readonly number[],
    refused: ReadonlySet<string>,
  ): Promise<{ archive: number[]; waiting: number[] }> {
    if (ids.length === 0) return { archive: [], waiting: [] };
    const linkOf = (id: number) => identity(this.account, kind, id);
    const { items } = await this.context.inspect(kinds[kind], {
      links: ids.map(linkOf),
    });
    const rows = new Map(
      items
        .filter(({ state }) => state === "active")
        .map((row) => [row.properties["canonical_key"], row.id]),
    );
    const waits = (id: number) => this.held.key(rows.get(linkOf(id)) ?? "");
    return {
      archive: ids.filter(
        (id) => !waits(id) && (rows.has(linkOf(id)) || refused.has(linkOf(id))),
      ),
      waiting: ids.filter(waits),
    };
  }
  /** False for a row that only the export can say. */
  async retry(
    scope: { upsert(type: string, entries: readonly Entry[]): Promise<void> },
    type: string,
    named: { links: string[] },
  ): Promise<boolean> {
    if (!this.readerSaysAll(type)) return false;
    const found = await this.context.inspect(type, named);
    const row = found.items[0];
    if (
      row === undefined ||
      !isReaderManaged(type, row.properties, this.account)
    )
      throw new Error(
        "Readwise retry identity no longer resolves to a managed row",
      );
    if (this.held.key(row.id)) return true;
    await scope.upsert(type, [await this.managed(type, row)]);
    return true;
  }
  async refresh(scope: {
    upsert(type: string, entries: readonly Entry[]): Promise<void>;
    state?: {
      get(key: string): unknown;
      checkpoint(
        key: string,
        value: unknown,
      ): Promise<{ committed: boolean; reason?: string }>;
    };
  }): Promise<boolean> {
    const rows: { type: string; row: Item }[] = [];
    for (const type of Object.values(kinds).filter((type) =>
      this.readerSaysAll(type),
    ))
      for (const row of (await this.context.held(type)).rows)
        if (isReaderManaged(type, row.properties, this.account))
          rows.push({ type, row });
    rows.sort((a, b) => a.row.id.localeCompare(b.row.id));
    const cursor = scope.state?.get("cursor");
    if (cursor !== undefined && cursor !== null && typeof cursor !== "string")
      throw new Error("Reader refresh cursor is invalid");
    await this.listing(rows);
    let complete = true;
    const leave = (left: typeof rows): void => {
      for (const type of Object.values(kinds)) {
        const keys = left.flatMap((one) =>
          one.type === type
            ? [String(one.row.properties["canonical_key"])]
            : [],
        );
        if (keys.length > 0) this.context.unread(type, keys);
      }
    };
    const readBefore = ({ row }: (typeof rows)[number]): boolean =>
      typeof cursor === "string" && row.id.localeCompare(cursor) <= 0;
    leave(rows.filter(readBefore));
    for (const [at, { type, row }] of rows.entries()) {
      if (readBefore({ type, row })) continue;
      let entry: Entry | undefined;
      if (!this.refreshed.has(row.id) && !this.held.key(row.id)) {
        try {
          entry = await this.managed(type, row);
        } catch (error) {
          if (
            error instanceof ReadwiseThrottleError ||
            error instanceof ReadwiseAuthorizationError
          )
            throw error;
          this.context.signal?.throwIfAborted();
          this.context.log.condition(
            `readwise:reader-refresh:${row.id}`,
            untilNextRun(error),
          );
          if (error instanceof PreservationQueueFull) {
            leave(rows.slice(at));
            return false;
          }
          leave([{ type, row }]);
          complete = false;
        }
      }
      if (entry !== undefined) await scope.upsert(type, [entry]);
      // Later healthy rows can land, but a restart must replay the failed prefix.
      if (complete) {
        const saved = await scope.state?.checkpoint("cursor", row.id);
        if (saved !== undefined && !saved.committed)
          throw new ProgressNotSaved(
            "Reader refresh progress",
            saved.reason ?? "unknown",
          );
      }
    }
    const saved = await scope.state?.checkpoint("cursor", null);
    if (saved !== undefined && !saved.committed)
      throw new ProgressNotSaved(
        "Reader refresh completion",
        saved.reason ?? "unknown",
      );
    return complete;
  }
}
