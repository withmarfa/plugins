import type { Entry, Item } from "@withmarfa/connector";
import {
  identity,
  isReaderManaged,
  mapSource,
  mapHighlight,
  mapReaderSource,
  mapReaderHighlight,
  ofAnotherAccount,
  properties,
  readerIdentity,
  sourceFields,
  highlightFields,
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
import { nothingHeld, ProgressNotSaved, type Held } from "./held.js";
import { madeFrom, ownSourceType, ownSourceValues } from "./own-source.js";
import { keptCopy } from "./returned.js";
import { putBack } from "./replaced.js";

export interface IdentityInspection {
  items: readonly Item[];
  tombstones: readonly { key: string; purged_at: string; settled_at: string }[];
}
export interface SharedContext {
  signal?: AbortSignal;
  inspect(
    type: string,
    query: { links?: readonly string[]; source_ids?: readonly string[] },
  ): Promise<IdentityInspection>;
  held(type: string, options?: { state: "any" | "active" }): Promise<Item[]>;
  log: { condition(key: string, message: string): void };
}
export class PreservationQueueFull extends Error {}
export class HeldRow extends Error {}
export function exportPolicy(
  type: string,
  item: Item | undefined,
  entry?: Entry,
): {
  owned?: boolean;
  fields?: Readonly<Record<string, "observe" | "mirror">>;
  firstAgreement?: "preserve";
} {
  const managed = item !== undefined && isReaderManaged(type, item.properties);
  const incoming =
    entry !== undefined && isReaderManaged(type, entry.properties);
  if (managed && (entry === undefined || !incoming)) return { owned: false };
  if (!managed && !incoming) return {};
  const fields = type === "readwise.source" ? sourceFields : highlightFields;
  const exportFields = new Set([
    "readwise_id",
    "readwise_source_id",
    "readwise_text",
    "readwise_color",
    "location",
    "location_type",
    "highlighted_at",
    "readwise_created_at",
    "readwise_updated_at",
    "is_discard",
    "external_id",
    "asin",
    "readwise_url",
    "unique_url",
    "readable_title",
    "readwise_source",
    "cover_image_url",
  ]);
  return {
    firstAgreement: "preserve",
    fields: Object.fromEntries(
      fields.map((field) => [
        field,
        exportFields.has(field) ||
        ["canonical_key", "account", "reader_id", "reader_managed"].includes(
          field,
        )
          ? "mirror"
          : "observe",
      ]),
    ),
  };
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
  private async listing(rows: readonly { row: Item }[]): Promise<void> {
    const wanted = new Set<string>();
    for (const { row } of rows) {
      const id = row.properties["reader_id"];
      if (typeof id === "string") wanted.add(id);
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
    for (;;) {
      this.context.signal?.throwIfAborted();
      const page = parseReaderPage(
        await this.reader.page(cursor === undefined ? {} : { cursor }),
      );
      total ??= page.count;
      if (page.count !== total - identities.size)
        throw new Error(
          "Reader remaining count does not match the refresh listing progress",
        );
      for (const document of page.results) {
        if (identities.has(document.id))
          throw new Error("Reader refresh listing repeated a document");
        identities.add(document.id);
        if (wanted.has(document.id)) found.set(document.id, document);
      }
      if (
        page.results.length > page.count ||
        (page.nextPageCursor === null &&
          (page.count !== page.results.length || identities.size !== total))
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
      if (page.results.length === 0)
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
  }
  private async locate(
    type: string,
    entry: Entry,
    external?: string | null,
  ): Promise<Item | "purged" | undefined> {
    const linked = await this.context.inspect(type, {
      links: [
        entry.source_id,
        ...(external
          ? [
              readerIdentity(
                this.account,
                type === "readwise.source" ? "document" : "highlight",
                external,
              ),
            ]
          : []),
      ],
    });
    const natural = await this.context.inspect(type, {
      source_ids: [entry.source_id],
    });
    // A row made again at Readwise keeps the first ID as its natural key, so only its link says what it is now.
    const items = new Map(
      [
        ...linked.items,
        ...natural.items.filter(
          (item) =>
            item.properties["canonical_key"] === undefined ||
            isReaderManaged(type, item.properties),
        ),
      ].map((item) => [item.id, item]),
    );
    if (
      items.size > 1 ||
      (items.size > 0 &&
        (natural.tombstones.length > 0 || linked.tombstones.length > 0))
    )
      throw new Error(
        "Readwise identity conflict across existing rows or tombstones",
      );
    if (natural.tombstones.length > 0 || linked.tombstones.length > 0)
      return "purged";
    const item = items.values().next().value;
    if (item !== undefined && ofAnotherAccount(item, this.account))
      throw new Error("Readwise identity conflict across accounts");
    return item;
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
      found.tombstones.length > 0 ||
      current?.id !== held.id ||
      current.source_id !== held.source_id ||
      current.properties["reader_id"] !== held.properties["reader_id"] ||
      !isReaderManaged(type, current.properties, this.account)
    )
      throw new Error(
        "Reader managed identity changed during refresh; the row waits for retry",
      );
    return current;
  }
  private async managed(
    type: string,
    held: Item,
    exportEntry?: Entry,
  ): Promise<Entry> {
    const current = await this.currentRow(type, held);
    const id = current.properties["reader_id"];
    if (typeof id !== "string")
      throw new Error("Readwise managed row has no Reader ID");
    const document = await this.document(id);
    if (document === undefined)
      throw new Error(
        "Reader did not return the managed row; only Reader's complete reconciliation can confirm deletion",
      );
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
      Object.assign(properties, exported);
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
      const id = await this.sourceLink(parent, properties);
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
  private async sourceLink(
    documentId: string,
    highlight: Readonly<Record<string, unknown>>,
  ): Promise<string | undefined> {
    const link = readerIdentity(this.account, "document", documentId);
    const { items } = await this.context.inspect("readwise.source", {
      links: [link],
    });
    if (
      items.some((item) =>
        isReaderManaged("readwise.source", item.properties, this.account),
      )
    )
      return link;
    const id = Number(highlight["readwise_source_id"]);
    return id > 0 ? identity(this.account, "source", id) : undefined;
  }
  private sources: Promise<Item[]> | undefined;
  /**
   * Where the highlights of a source of Marfa's own go that Marfa does not
   * know. Undefined while other sources are still to be read.
   */
  async placement(
    source: Source,
    allRead: boolean,
  ): Promise<{ under?: string; bring: boolean } | undefined> {
    const own = mapSource(this.account, source);
    if ((await this.locate(sourceType.id, own)) !== undefined)
      return { under: own.source_id, bring: true };
    const unknown: Highlight[] = [];
    for (const highlight of source.highlights)
      if (
        highlight.is_deleted !== true &&
        !this.held.passage(highlight.text) &&
        (await this.locate(
          highlightType.id,
          mapHighlight(this.account, source.user_book_id, highlight),
        )) === undefined
      )
        unknown.push(highlight);
    if (unknown.length === 0) return { bring: false };
    if (!allRead) return undefined;
    this.sources ??= this.context.held(sourceType.id);
    const [from, another] = (await this.sources).filter(
      (row) =>
        !ofAnotherAccount(row, this.account) &&
        row.properties["readwise_source"] !== ownSourceType &&
        madeFrom(source, row),
    );
    return from !== undefined && another === undefined
      ? { under: String(from.properties["canonical_key"]), bring: false }
      : { under: own.source_id, bring: true };
  }
  /** Undefined for a source nothing in Marfa needs, where `needed` is false. */
  async source(source: Source, needed = true): Promise<Entry | undefined> {
    const entry = mapSource(this.account, source);
    const held = await this.locate(
      "readwise.source",
      entry,
      source.source === "reader" ? source.external_id : undefined,
    );
    if (held === "purged" || (held === undefined && !needed)) return undefined;
    if (held !== undefined) this.check(held);
    if (held !== undefined && source.source === ownSourceType)
      entry.properties = ownSourceValues(source, held, entry.properties);
    return held !== undefined &&
      isReaderManaged("readwise.source", held.properties, this.account)
      ? this.managed("readwise.source", held, entry)
      : entry;
  }
  /** The rows to write for a highlight, its own one last. */
  async highlight(
    source: Source,
    highlight: Highlight,
    to: {
      /** The source a highlight of Marfa's own source goes to where Marfa does not know it. */
      under?: string;
      /** The row that takes a highlight its source sent again. */
      row?: Item;
      keepMine?: boolean;
    } = {},
  ): Promise<Entry[]> {
    const entry = mapHighlight(
      this.account,
      source.user_book_id,
      highlight,
      source.source,
    );
    const held =
      to.row ??
      (await this.locate(
        "readwise.highlight",
        entry,
        source.source === "reader" ? highlight.external_id : undefined,
      ));
    if (held === "purged") return [];
    if (held !== undefined) this.check(held);
    if (
      held !== undefined &&
      isReaderManaged("readwise.highlight", held.properties, this.account)
    )
      return [await this.managed("readwise.highlight", held, entry)];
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
    if (to.row !== undefined) entry.movedFrom = String(link);
    entry.properties = properties({
      ...entry.properties,
      ...(to.row === undefined &&
        link !== undefined && { canonical_key: link }),
      readwise_replaced: kept["readwise_replaced"],
      ...(source.source === "reader" &&
        held !== undefined &&
        kept["text"] !== text && { readwise_text: text }),
    });
    const under = placed
      ? (to.under ??
        (source.source === "reader" && source.external_id
          ? await this.sourceLink(source.external_id, entry.properties)
          : undefined))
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
    const copy =
      held !== undefined &&
      to.keepMine === false &&
      (to.row !== undefined || putBack(held, entry.properties).length > 0)
        ? keptCopy(this.account, held, entry)
        : undefined;
    return copy === undefined ? [entry] : [copy, entry];
  }
  /** Of the IDs Readwise deleted, those an active row or a refused write still names, with the rows an unsettled write keeps apart. */
  async deleted(
    type: string,
    links: readonly string[],
    refused: ReadonlySet<string>,
  ): Promise<{ archive: string[]; waiting: string[] }> {
    const { items } =
      links.length === 0
        ? { items: [] }
        : await this.context.inspect(type, { links });
    const active = items.filter(({ state }) => state === "active");
    const linkOf = (row: Item) => String(row.properties["canonical_key"]);
    return {
      archive: [
        ...new Set([
          ...active.filter(({ id }) => !this.held.key(id)).map(linkOf),
          ...links.filter((link) => refused.has(link)),
        ]),
      ],
      waiting: active.filter(({ id }) => this.held.key(id)).map(linkOf),
    };
  }
  async retry(
    scope: { upsert(type: string, entries: readonly Entry[]): Promise<void> },
    type: string,
    named: { links: string[] } | { source_ids: string[] },
  ): Promise<void> {
    const found = await this.context.inspect(type, named);
    const row = found.items[0];
    if (
      row === undefined ||
      !isReaderManaged(type, row.properties, this.account)
    )
      throw new Error(
        "Readwise retry identity no longer resolves to a managed row",
      );
    if (this.held.key(row.id)) return;
    await scope.upsert(type, [await this.managed(type, row)]);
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
    for (const type of ["readwise.source", "readwise.highlight"])
      for (const row of await this.context.held(type))
        if (isReaderManaged(type, row.properties, this.account))
          rows.push({ type, row });
    rows.sort((a, b) => a.row.id.localeCompare(b.row.id));
    const cursor = scope.state?.get("cursor");
    if (cursor !== undefined && cursor !== null && typeof cursor !== "string")
      throw new Error("Reader refresh cursor is invalid");
    await this.listing(rows);
    let complete = true;
    for (const { type, row } of rows) {
      if (typeof cursor === "string" && row.id.localeCompare(cursor) <= 0)
        continue;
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
            error instanceof Error ? error.message : "Reader refresh failed",
          );
          if (error instanceof PreservationQueueFull) return false;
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
