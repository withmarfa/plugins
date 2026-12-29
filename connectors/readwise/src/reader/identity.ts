import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { packWithin, unpackIdentities } from "./checkpoint.js";
import { claimLimit, claimsKey, pendingClaim, readClaims } from "./claims.js";
import { Listed } from "./listed.js";
import type { CheckpointState, Item, RunContext } from "@withmarfa/connector";
import {
  accountOf,
  identity,
  InvalidCursor,
  readerIdentity,
  readerIdOf,
  readerExportPassage,
  mapSource,
  mapHighlight,
  ofAnotherAccount,
  parsePage,
  unsaidFields,
  validId,
  type ExportClient,
  type ExportPage,
  type Query,
  type ReaderDocument,
  type Source,
  type ReaderEnrichment,
} from "../readwise.js";
import type { settings } from "../settings.js";
import { ProgressNotSaved } from "../held.js";
import { colorFields } from "../mapping.js";
import { readwiseId, type OutboundContext } from "../outbound-vendor.js";
import { withReadBack } from "../read-back.js";
export type IdentityContext = Pick<
  RunContext<typeof settings>,
  "inspect" | "held" | "pendingOutbound" | "log" | "waiting"
> &
  Partial<Pick<RunContext<typeof settings>, "hints" | "written">>;
interface Alias {
  natural: string;
  readwiseId: string;
  sourceId?: number;
  parent?: string | null;
  active?: boolean;
  observed?: string;
}
interface Bridge {
  account: string;
  endpoint: string;
  aliases: Record<string, Alias[]>;
  cursor: string | null;
  seen: string[];
  complete: boolean;
  start?: string;
  lower?: string;
  walk?: string;
  // What to ask the export for again, by the walk under way or last ended, then by the last whole one until this one ends.
  toAsk?: (string | null)[];
}
export interface Resolved {
  canonical: string;
  type: "readwise.source" | "readwise.highlight";
  purged: boolean;
  enrichment: ReaderEnrichment;
  previousProperties?: Readonly<Record<string, unknown>>;
}
const maxBytes = 512 * 1024;
// The whole state shares 512 KiB with the listing's progress and the content work.
const aliasBytes = 96 * 1024;
const maxCursors = 4096;
// 16 KiB: with 20,000 documents noted, one in 16 others is asked for too.
const toAskRoom = 4_096;
const toAskSalt = "claims";
const catalogVersion = "reader-claims-with-walk-evidence";
const fullEvery = 24 * 60 * 60 * 1000;
function timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function boundedString(value: unknown, max = 512): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    return false;
  for (let at = 0; at < value.length; at++)
    if (value.charCodeAt(at) < 32 || value.charCodeAt(at) === 127) return false;
  return true;
}
function exportId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isSafeInteger(Number(value)) &&
    Number(value) > 0 &&
    String(Number(value)) === value
  );
}
function validateAliases(
  value: unknown,
  account: string,
): asserts value is Record<string, Alias[]> {
  if (!record(value)) throw new Error("Reader identity aliases are invalid");
  for (const [key, aliases] of Object.entries(value)) {
    const kind = key.startsWith(`${account}:reader-document:`)
      ? "document"
      : "highlight";
    const prefix = `${account}:reader-${kind}:`;
    if (
      !key.startsWith(prefix) ||
      !boundedString(key.slice(prefix.length)) ||
      !Array.isArray(aliases) ||
      aliases.length === 0
    )
      throw new Error("Reader identity aliases are invalid");
    for (const alias of aliases) {
      if (
        !record(alias) ||
        Object.keys(alias).some(
          (field) =>
            ![
              "natural",
              "readwiseId",
              "sourceId",
              "parent",
              "active",
              "observed",
            ].includes(field),
        ) ||
        !boundedString(alias["natural"], 8 * 1024 * 1024) ||
        !exportId(alias["readwiseId"]) ||
        (alias["sourceId"] !== undefined &&
          (typeof alias["sourceId"] !== "number" ||
            !Number.isSafeInteger(alias["sourceId"]) ||
            alias["sourceId"] <= 0)) ||
        (alias["parent"] !== undefined &&
          alias["parent"] !== null &&
          !boundedString(alias["parent"])) ||
        (alias["active"] !== undefined &&
          typeof alias["active"] !== "boolean") ||
        (alias["observed"] !== undefined &&
          (typeof alias["observed"] !== "string" ||
            !/^[a-f0-9]{32}$/.test(alias["observed"]))) ||
        (kind === "document" &&
          (alias["sourceId"] !== undefined ||
            alias["parent"] !== undefined ||
            alias["active"] !== undefined)) ||
        (alias["sourceId"] === undefined) !== (alias["parent"] === undefined)
      )
        throw new Error("Reader identity aliases are invalid");
    }
  }
}
function multipleAliases(aliases: readonly Alias[]): boolean {
  return (
    aliases.length > 1 &&
    (aliases.some(
      (alias) =>
        alias.observed !== undefined &&
        aliases.some(
          (other) =>
            other !== alias &&
            other.observed === alias.observed &&
            other.natural === alias.natural &&
            other.readwiseId === alias.readwiseId &&
            other.sourceId === alias.sourceId,
        ),
    ) ||
      new Set(aliases.map((alias) => alias.readwiseId)).size > 1 ||
      new Set(
        aliases.flatMap((alias) =>
          alias.sourceId === undefined ? [] : [alias.sourceId],
        ),
      ).size > 1 ||
      new Set(
        aliases.flatMap((alias) =>
          alias.parent === undefined ? [] : [alias.parent],
        ),
      ).size > 1)
  );
}
const naturalOf = (account: string, key: string, readwiseId: string): string =>
  identity(
    account,
    key.startsWith(`${account}:reader-document:`) ? "source" : "highlight",
    Number(readwiseId),
  );
function unpackAliases(
  value: unknown,
  account: string,
): Record<string, Alias[]> {
  const aliases = unpackIdentities(value, "identity aliases");
  validateAliases(aliases, account);
  // A saved claim can hold the key of the row that said it, beside the export's own claim of the same ID.
  return Object.fromEntries(
    Object.entries(aliases).map(([key, saved]) => {
      const claims = saved.map((claim) => ({
        ...claim,
        natural: naturalOf(account, key, claim.readwiseId),
      }));
      const observed = new Set(
        claims
          .filter((claim) => claim.observed !== undefined)
          .map(({ readwiseId }) => readwiseId),
      );
      return [
        key,
        claims.filter(
          (claim, at) =>
            claim.observed !== undefined ||
            (!observed.has(claim.readwiseId) &&
              claims.findIndex((one) => isDeepStrictEqual(one, claim)) === at),
        ),
      ];
    }),
  );
}
/** The Highlights ID the export last gave the Reader object a row is linked to. */
export async function exportIdOf(
  row: Item,
  context: Pick<OutboundContext, "state" | "inspect" | "written">,
): Promise<number | undefined> {
  const stored = context.state.get("identities");
  const aliases = record(stored)
    ? (unpackAliases(stored["aliases"], String(accountOf(row)))[
        String(row.properties["canonical_key"])
      ] ?? [])
    : [];
  const said = (id: string, status: boolean) =>
    aliases.some((one) => one.readwiseId === id && one.active === status);
  const all = [...new Set(aliases.map(({ readwiseId }) => readwiseId))];
  const [id, another] =
    all.length > 1
      ? all.filter((one) => said(one, true) && !said(one, false))
      : all;
  if (another !== undefined) return undefined;
  if (id !== undefined) return Number(id);
  // Several claims of which none is active name no one highlight.
  if (aliases.length > 0) return undefined;
  const held = await withReadBack(row, ["readwise_id", "external_id"], context);
  const linked = readerIdOf(row.type, row.properties);
  // A copy with a highlight of its own can still hold the IDs of its original.
  return linked === undefined || held.properties["external_id"] === linked
    ? readwiseId(held)
    : undefined;
}
type RowsByKey = ReadonlyMap<string, readonly Item[]>;
const severalOf = (key: string) => `several ${key}`;
export class ReaderIdentities {
  private readonly toAsk: (Listed | undefined)[];
  // The Reader ID of each source a row holds, by its Highlights ID.
  private readonly readerParents = new Map<string, string>();
  private rowsRead: RowsByKey | undefined;
  private reading: Promise<RowsByKey> | undefined;
  private documentsRead: Promise<void> | undefined;
  private readonly pendingCreates: Item[] = [];
  private readonly claimed = new Set<string>();
  private readonly enriched = new Map<
    string,
    Readonly<Record<string, unknown>>
  >();
  private readonly exportSources = new Map<number, readonly Source[]>();
  private client?: ExportClient;
  private lifecycleReady: boolean;
  private prepared = false;
  private bridge: Bridge;
  private constructor(
    private readonly account: string,
    private readonly context: IdentityContext,
    private readonly state: CheckpointState,
    endpoint: string,
    stored: unknown,
  ) {
    this.lifecycleReady = state.get("lifecycle-ready") === catalogVersion;
    if (stored === undefined) {
      this.toAsk = [];
      this.bridge = {
        account,
        endpoint,
        aliases: {},
        cursor: null,
        seen: [],
        complete: false,
      };
    } else {
      if (
        !record(stored) ||
        Buffer.byteLength(JSON.stringify(stored)) > maxBytes ||
        Object.keys(stored)
          .filter((key) => !["start", "lower", "walk", "toAsk"].includes(key))
          .sort()
          .join(",") !== "account,aliases,complete,cursor,endpoint,seen" ||
        stored["account"] !== account ||
        stored["endpoint"] !== endpoint ||
        !Array.isArray(stored["seen"]) ||
        stored["seen"].length > 4096 ||
        stored["seen"].some(
          (entry) => typeof entry !== "string" || !/^[a-f0-9]{64}$/.test(entry),
        ) ||
        new Set(stored["seen"]).size !== stored["seen"].length ||
        typeof stored["complete"] !== "boolean" ||
        (stored["cursor"] !== null && !boundedString(stored["cursor"])) ||
        (stored["complete"] && stored["cursor"] !== null) ||
        (stored["walk"] !== undefined &&
          (typeof stored["walk"] !== "string" ||
            !/^[a-f0-9]{32}$/.test(stored["walk"]))) ||
        (stored["toAsk"] !== undefined &&
          (!Array.isArray(stored["toAsk"]) ||
            stored["toAsk"].length > 2 ||
            stored["toAsk"].some(
              (keys) => keys !== null && typeof keys !== "string",
            ))) ||
        (stored["start"] !== undefined && !timestamp(stored["start"])) ||
        (stored["lower"] !== undefined &&
          (!timestamp(stored["lower"]) || stored["start"] === undefined))
      )
        throw new Error(
          "Reader identity cache does not match this account or endpoint, or is invalid",
        );
      this.bridge = {
        account,
        endpoint,
        aliases: unpackAliases(stored["aliases"], account),
        cursor: stored["cursor"],
        seen: stored["seen"] as string[],
        complete: stored["complete"],
        ...(typeof stored["start"] === "string"
          ? { start: stored["start"] }
          : {}),
        ...(typeof stored["walk"] === "string" ? { walk: stored["walk"] } : {}),
        ...(typeof stored["lower"] === "string"
          ? { lower: stored["lower"] }
          : {}),
      };
      this.toAsk = ((stored["toAsk"] ?? []) as (string | null)[]).map((keys) =>
        keys === null ? undefined : Listed.read(keys, toAskSalt),
      );
    }
  }
  static async load(
    account: string,
    endpoint: string,
    context: IdentityContext,
    state: CheckpointState,
  ): Promise<ReaderIdentities> {
    const result = new ReaderIdentities(
      account,
      context,
      state,
      endpoint,
      state.get("identities"),
    );
    for (const intent of context.pendingOutbound())
      if (!intent.acknowledged && intent.change.kind === "created")
        result.addPendingCreate(intent.change.item);
    await result.keepClaims();
    return result;
  }
  /** The rows of each Reader object, read only once something needs them: a run that finds nothing new asks for none. */
  private rows(): Promise<RowsByKey> {
    return (this.reading ??= this.readRows());
  }
  private async readRows(): Promise<RowsByKey> {
    const found = new Map<string, Item[]>();
    for (const type of ["readwise.source", "readwise.highlight"]) {
      const { rows } = await this.context.held(type, {
        state: "any",
        includeUnlinked: true,
      });
      for (const row of rows) {
        if (ofAnotherAccount(row, this.account)) continue;
        this.addPendingCreate(row);
        const managed = readerIdOf(type, row.properties);
        const id = managed ?? row.properties["external_id"];
        if (!validId(id)) continue;
        if (
          type === "readwise.source" &&
          managed === undefined &&
          row.properties["readwise_source"] !== "reader"
        )
          continue;
        const readwiseId = row.properties["readwise_id"];
        const parentId = row.properties["readwise_source_id"];
        if (
          type === "readwise.highlight" &&
          managed === undefined &&
          row.properties["readwise_source"] !== "reader" &&
          (typeof parentId !== "string" || !this.readerParents.has(parentId))
        )
          continue;
        if (type === "readwise.source" && typeof readwiseId === "string")
          this.readerParents.set(readwiseId, id);
        const key = readerIdentity(
          this.account,
          type === "readwise.source" ? "document" : "highlight",
          id,
        );
        found.set(key, [...(found.get(key) ?? []), row]);
        if (exportId(readwiseId) && row.source_id) {
          this.alias(
            key,
            {
              natural: naturalOf(this.account, key, readwiseId),
              readwiseId,
              ...(type === "readwise.highlight" &&
              typeof parentId === "string" &&
              this.readerParents.has(parentId)
                ? {
                    sourceId: Number(parentId),
                    parent: this.readerParents.get(parentId) ?? "",
                  }
                : {}),
            },
            row.properties,
          );
        }
      }
    }
    return (this.rowsRead = found);
  }
  private async keepClaims(): Promise<void> {
    const stored = readClaims(this.state.get(claimsKey));
    const claims = new Map(stored);
    const pending = new Set<string>();
    for (const intent of this.context.pendingOutbound()) {
      const claim = pendingClaim(intent, this.account);
      if (claim === undefined) continue;
      pending.add(claim[0]);
      claims.set(...claim);
    }
    const links = [...new Set(claims.values())];
    if (links.length > 0) {
      const found = await this.context.inspect("readwise.source", { links });
      const held = new Set([
        ...found.items.map((row) => String(row.properties["canonical_key"])),
        ...found.tombstones.map((tombstone) => tombstone.key),
      ]);
      for (const [row, canonical] of claims)
        if (held.has(canonical) && !pending.has(row)) claims.delete(row);
    }
    let dropped = 0;
    for (const row of [...claims.keys()]) {
      if (claims.size <= claimLimit) break;
      if (pending.has(row)) continue;
      claims.delete(row);
      dropped += 1;
    }
    if (dropped > 0)
      this.context.log.warn(
        `Dropped the ${String(dropped)} oldest Reader claims to keep ${String(claimLimit)}; Reader objects they held back can return to the feed`,
      );
    // A run a change in Marfa started saves no progress, so the claims stay
    // in this run, and a scheduled run keeps those still pending.
    if (
      this.context.hints === undefined &&
      JSON.stringify([...claims].sort()) !== JSON.stringify([...stored].sort())
    ) {
      const saved = await this.state.checkpoint(
        claimsKey,
        Object.fromEntries(claims),
      );
      if (!saved.committed)
        throw new Error(`Reader claims were not saved: ${saved.reason}`);
    }
    for (const canonical of claims.values()) this.claimed.add(canonical);
  }
  private addPendingCreate(row: Item): void {
    if (
      row.type === "readwise.source" &&
      !ofAnotherAccount(row, this.account) &&
      row.properties["reader_create"] === true &&
      row.properties["reader_id"] == null &&
      row.properties["canonical_key"] == null
    )
      this.pendingCreates.push(row);
  }
  private isDocument(key: string): boolean {
    return key.startsWith(`${this.account}:reader-document:`);
  }
  private off(key: string): boolean {
    return (
      this.context.written?.(
        this.isDocument(key) ? "readwise.source" : "readwise.highlight",
      ).length === 0
    );
  }
  /** Whether the rows say what these claims do, so that the next run has it from them. */
  private said(key: string, aliases: readonly Alias[]): boolean {
    if (multipleAliases(aliases)) return false;
    const rows = this.rowsRead?.get(key) ?? [];
    return aliases.every(({ readwiseId, sourceId, parent }) =>
      rows.some(({ properties }) => {
        const under = properties["readwise_source_id"];
        const heldParent = this.readerParents.get(String(under));
        return (
          properties["readwise_id"] === readwiseId &&
          (sourceId === undefined || under === String(sourceId)) &&
          (parent === undefined ||
            heldParent === undefined ||
            heldParent === parent)
        );
      }),
    );
  }
  /** The claims to keep, those that matter most first. One of a kind that is turned off matters to nothing. */
  private unsaid(): [string, Alias[]][] {
    const rank = ([key, aliases]: [string, Alias[]]) =>
      multipleAliases(aliases) ? 0 : this.isDocument(key) ? 1 : 2;
    return Object.entries(this.bridge.aliases)
      .filter(([key, aliases]) => !this.off(key) && !this.said(key, aliases))
      .sort((a, b) => rank(a) - rank(b));
  }
  /** Notes what to ask the export for again. A row made under the export's key can leave only that key when it is deleted for good, and on another type always does, so what it says of its Reader object goes with it. */
  private noteToAsk(kept: ReadonlySet<string>): void {
    const ask = new Set<string>();
    for (const [key, aliases] of Object.entries(this.bridge.aliases)) {
      if (kept.has(key) || this.off(key)) continue;
      if (multipleAliases(aliases)) ask.add(severalOf(key));
      else if (
        this.rowsRead?.get(key)?.some(({ source_id: made }) => made === key)
      )
        continue;
      if (this.isDocument(key)) ask.add(key);
      else
        for (const { parent } of aliases)
          if (validId(parent))
            ask.add(readerIdentity(this.account, "document", parent));
    }
    if (ask.size === 0) return;
    const noted = (this.toAsk[0] ??= Listed.of(toAskRoom, toAskSalt));
    for (const key of ask) noted.add(key);
  }
  private asks(key: string): boolean {
    return this.toAsk.some((keys) => keys?.has(key));
  }
  private async save(): Promise<void> {
    let entries = this.unsaid();
    let { packed, kept } = packWithin(entries, aliasBytes);
    if (kept < entries.length && this.rowsRead === undefined) {
      await this.rows();
      entries = this.unsaid();
      ({ packed, kept } = packWithin(entries, aliasBytes));
    }
    this.noteToAsk(new Set(entries.slice(0, kept).map(([key]) => key)));
    const stored = {
      ...this.bridge,
      aliases: packed,
      ...(this.toAsk.some((keys) => keys !== undefined) && {
        toAsk: Array.from(this.toAsk, (keys) => keys?.toString() ?? null),
      }),
    };
    const saved = await this.state.checkpoint("identities", stored);
    if (!saved.committed)
      throw new ProgressNotSaved("Reader identity cache", saved.reason);
  }

  private alias(
    key: string,
    value: Alias,
    properties: Readonly<Record<string, unknown>>,
  ): void {
    const previous = this.bridge.aliases[key] ?? [];
    const matching = (alias: Alias) =>
      alias.natural === value.natural &&
      alias.readwiseId === value.readwiseId &&
      (alias.sourceId === undefined ||
        value.sourceId === undefined ||
        alias.sourceId === value.sourceId);
    const held = previous.filter(matching);
    if (held.length === 0) this.bridge.aliases[key] = [...previous, value];
    else if (value.observed !== undefined) {
      // Parent and status are observations, not identity: a later walk replaces old evidence, and disagreeing observations in one walk stay a conflict.
      const current = held.filter((alias) => alias.observed === value.observed);
      const retained = previous.filter((alias) => !matching(alias));
      this.bridge.aliases[key] = [
        ...retained,
        ...current,
        ...(current.some(
          (alias) =>
            alias.parent === value.parent && alias.active === value.active,
        )
          ? []
          : [value]),
      ];
    } else if (!held.some((alias) => alias.observed !== undefined)) {
      const compatible = previous.findIndex(matching);
      previous[compatible] = { ...previous[compatible], ...value };
    }
    this.enriched.set(key, properties);
  }
  private walk(): string {
    if (this.bridge.walk === undefined)
      throw new Error("Reader identity walk is unavailable");
    return this.bridge.walk;
  }
  private observe(source: Source, walk: string): void {
    // The Reader listing brings in nothing under an ID that is not valid.
    if (
      source.source !== "reader" ||
      (source.external_id && !validId(source.external_id))
    )
      return;
    if (source.external_id)
      this.alias(
        readerIdentity(this.account, "document", source.external_id),
        {
          natural: identity(this.account, "source", source.user_book_id),
          readwiseId: String(source.user_book_id),
        },
        source.is_deleted ? {} : mapSource(this.account, source).properties,
      );
    for (const highlight of source.highlights) {
      if (!validId(highlight.external_id)) continue;
      this.alias(
        readerIdentity(this.account, "highlight", highlight.external_id),
        {
          natural: identity(this.account, "highlight", highlight.id),
          readwiseId: String(highlight.id),
          observed: walk,
          sourceId: source.user_book_id,
          parent:
            source.external_id === "" ? null : (source.external_id ?? null),
          ...(typeof source.is_deleted === "boolean" &&
          typeof highlight.is_deleted === "boolean"
            ? { active: !source.is_deleted && !highlight.is_deleted }
            : {}),
        },
        highlight.is_deleted
          ? {}
          : mapHighlight(
              this.account,
              source.user_book_id,
              highlight,
              source.source,
            ).properties,
      );
    }
  }
  useClient(client: ExportClient): void {
    this.client = client;
  }
  async prepare(
    client: ExportClient,
    maxPages: number,
    refresh = false,
  ): Promise<boolean> {
    this.client = client;
    if (
      (this.bridge.complete &&
        (refresh || !this.prepared || !this.lifecycleReady)) ||
      this.bridge.start === undefined ||
      this.bridge.walk === undefined
    ) {
      const previous = this.bridge.start;
      const full =
        refresh ||
        this.bridge.walk === undefined ||
        !this.lifecycleReady ||
        previous === undefined ||
        Date.now() - Date.parse(previous) >= fullEvery ||
        Date.parse(previous) > Date.now();
      await this.setLifecycleReady(false);
      if (full)
        for (const aliases of Object.values(this.bridge.aliases))
          for (const alias of aliases) delete alias.active;
      this.bridge = {
        ...this.bridge,
        cursor: null,
        seen: [],
        complete: false,
        start: new Date().toISOString(),
        walk: randomUUID().replaceAll("-", ""),
      };
      if (full) {
        delete this.bridge.lower;
        this.toAsk.splice(0, Infinity, undefined, this.toAsk[0]);
      }
      // Overlap the prior walk to discover claims added while its pages were read.
      else this.bridge.lower = previous;
      this.prepared = false;
      this.exportSources.clear();
      await this.save();
    }
    if (this.bridge.complete) {
      await this.save();
      return true;
    }
    let restarted = false;
    let fromStart = this.bridge.cursor === null;
    const collected = new Map<number, Source[]>();
    for (let at = 0; at < maxPages; at++) {
      let page;
      try {
        page = parsePage(
          await client.page({
            ...(this.bridge.cursor ? { cursor: this.bridge.cursor } : {}),
            ...(this.bridge.lower ? { updatedAfter: this.bridge.lower } : {}),
          }),
        );
      } catch (error) {
        if (
          !(error instanceof InvalidCursor) ||
          this.bridge.cursor === null ||
          restarted
        )
          throw error;
        await this.setLifecycleReady(false);
        for (const aliases of Object.values(this.bridge.aliases))
          for (const alias of aliases) delete alias.active;
        this.bridge.walk = randomUUID().replaceAll("-", "");
        this.bridge.cursor = null;
        this.bridge.seen = [];
        fromStart = true;
        collected.clear();
        this.exportSources.clear();
        await this.save();
        restarted = true;
        at--;
        continue;
      }
      const walk = this.walk();
      if (page.results.some(({ source }) => source === "reader"))
        await this.rows();
      for (const source of page.results) {
        const held = collected.get(source.user_book_id) ?? [];
        held.push(source);
        collected.set(source.user_book_id, held);
        this.observe(source, walk);
      }
      if (page.nextPageCursor !== null) {
        const digest = createHash("sha256")
          .update(page.nextPageCursor)
          .digest("hex");
        if (this.bridge.seen.includes(digest))
          throw new Error("Readwise export repeated an identity cursor");
        if (this.bridge.seen.length >= maxCursors)
          throw new Error("Readwise identity cursor history is full");
        this.bridge.seen.push(digest);
      }
      this.bridge.cursor = page.nextPageCursor;
      this.bridge.complete = page.nextPageCursor === null;
      if (this.bridge.complete) this.toAsk.splice(1);
      await this.save();
      if (this.bridge.complete) {
        if (fromStart && this.bridge.lower === undefined) {
          for (const [id, sources] of collected)
            this.exportSources.set(id, sources);
        }
        await this.save();
        await this.setLifecycleReady(true);
        this.prepared = true;
        return true;
      }
    }
    return false;
  }
  private async setLifecycleReady(value: boolean): Promise<void> {
    const saved = await this.state.checkpoint(
      "lifecycle-ready",
      value ? catalogVersion : false,
    );
    if (!saved.committed)
      throw new ProgressNotSaved("Reader lifecycle evidence", saved.reason);
    this.lifecycleReady = value;
  }
  private activeAlias(
    document: ReaderDocument,
    aliases: readonly Alias[],
  ): Alias {
    if (!this.bridge.complete || !this.lifecycleReady || !this.prepared)
      throw new Error("Reader lifecycle identity requires a complete export");
    if (typeof document.parent_id !== "string" || !document.parent_id)
      throw new Error("Reader lifecycle identity requires a verified parent");
    if (
      aliases.some(
        (alias) =>
          typeof alias.active !== "boolean" ||
          typeof alias.parent !== "string" ||
          !alias.parent,
      )
    )
      throw new Error(
        "Reader identity conflict: multiple export IDs have incomplete lifecycle evidence",
      );
    const active = aliases.filter((alias) => alias.active);
    if (active.length !== 1)
      throw new Error(
        "Reader identity conflict: multiple export IDs claim one Reader object",
      );
    const selected = active[0];
    if (selected?.parent !== document.parent_id)
      throw new Error(
        "Reader identity conflict: export parent differs from Reader parent",
      );
    return selected;
  }
  /** Of the export sources that claim a document, the one Readwise has not deleted, if any. */
  private async activeSource(
    document: ReaderDocument,
    aliases: readonly Alias[],
  ): Promise<Alias | undefined> {
    const active: Alias[] = [];
    for (const alias of aliases)
      if (
        (await this.sourceEvidence(Number(alias.readwiseId))).some(
          (source) =>
            source.source === "reader" &&
            source.external_id === document.id &&
            source.is_deleted !== true,
        )
      )
        active.push(alias);
    if (active.length > 1)
      throw new Error(
        "Reader identity conflict: multiple export IDs claim one Reader object",
      );
    return active[0];
  }
  /** What the export says of an object, asked for where what was read of it is not kept. */
  private async aliasesOf(
    kind: "document" | "highlight",
    id: string,
    parentId?: string | null,
  ): Promise<readonly Alias[]> {
    const key = readerIdentity(this.account, kind, id);
    const { aliases } = this.bridge;
    if (
      !this.off(key) &&
      (aliases[key] === undefined || this.asks(severalOf(key)))
    )
      if (kind === "document") await this.askDocument(key);
      else if (validId(parentId)) {
        const under = readerIdentity(this.account, "document", parentId);
        if (this.asks(under)) await this.askHighlight(id, under);
      }
    return aliases[key] ?? [];
  }
  private async askDocument(key: string): Promise<void> {
    if (this.asks(key)) await (this.documentsRead ??= this.readDocuments());
  }
  private async askHighlight(id: string, under: string): Promise<void> {
    const { aliases } = this.bridge;
    if (aliases[under] === undefined || this.asks(severalOf(under)))
      await this.askDocument(under);
    for (const { readwiseId } of aliases[under] ?? [])
      for (const source of await this.sourceEvidence(Number(readwiseId)))
        this.observe(
          {
            ...source,
            highlights: source.highlights.filter(
              ({ external_id: external }) => external === id,
            ),
          },
          this.walk(),
        );
  }
  private async readDocuments(): Promise<void> {
    for await (const { results } of this.exportPages({}))
      for (const source of results)
        this.observe({ ...source, highlights: [] }, this.walk());
  }
  private async *exportPages(query: Query): AsyncGenerator<ExportPage> {
    if (this.client === undefined)
      throw new Error("Reader export client is unavailable");
    const seen = new Set<string>();
    for (let cursor: string | undefined; ;) {
      const page = parsePage(
        await this.client.page({ ...query, ...(cursor && { cursor }) }),
      );
      yield page;
      if (page.nextPageCursor === null) return;
      if (seen.has(page.nextPageCursor))
        throw new Error("Reader export preservation repeated a cursor");
      if (seen.size >= maxCursors)
        throw new Error("Reader export preservation cursor history is full");
      seen.add(page.nextPageCursor);
      cursor = page.nextPageCursor;
    }
  }
  private async sourceEvidence(sourceId: number): Promise<readonly Source[]> {
    const cached = this.exportSources.get(sourceId);
    if (cached !== undefined) return cached;
    const sources: Source[] = [];
    for await (const { results } of this.exportPages({ sourceId }))
      sources.push(...results);
    this.exportSources.set(sourceId, sources);
    return sources;
  }
  private async verifyCurrentAliases(
    document: ReaderDocument,
    aliases: readonly Alias[],
  ): Promise<void> {
    if (
      aliases.some((alias, at) =>
        aliases
          .slice(at + 1)
          .some(
            (other) =>
              alias.natural === other.natural &&
              alias.readwiseId === other.readwiseId &&
              alias.sourceId === other.sourceId,
          ),
      )
    )
      throw new Error(
        "Reader lifecycle identity has conflicting export observations",
      );
    const claims: Alias[] = [];
    for (const sourceId of new Set(aliases.map((alias) => alias.sourceId))) {
      if (sourceId === undefined)
        throw new Error("Reader lifecycle identity lacks its export source");
      const sources = await this.sourceEvidence(sourceId);
      if (sources.length === 0)
        throw new Error("Reader lifecycle export source is unavailable");
      for (const source of sources) {
        if (
          source.user_book_id !== sourceId ||
          source.source !== "reader" ||
          typeof source.is_deleted !== "boolean"
        )
          throw new Error(
            "Reader lifecycle export source identity is unverified",
          );
        for (const highlight of source.highlights) {
          if (highlight.external_id !== document.id) continue;
          if (!source.external_id || typeof highlight.is_deleted !== "boolean")
            throw new Error(
              "Reader lifecycle identity has an unknown parent or status",
            );
          claims.push({
            natural: identity(this.account, "highlight", highlight.id),
            readwiseId: String(highlight.id),
            sourceId,
            parent: source.external_id,
            active: !source.is_deleted && !highlight.is_deleted,
          });
        }
      }
    }
    const same = (a: Alias, b: Alias) =>
      a.natural === b.natural &&
      a.readwiseId === b.readwiseId &&
      a.sourceId === b.sourceId &&
      a.parent === b.parent &&
      a.active === b.active;
    if (
      aliases.some(
        (held) => claims.filter((claim) => same(held, claim)).length !== 1,
      ) ||
      claims.some((claim) => !aliases.some((held) => same(held, claim)))
    )
      throw new Error(
        "Reader lifecycle identity needs complete export reconciliation",
      );
  }
  /** The export source of a claim, which the row alone says where Marfa holds no row of the source. */
  private sourceOf(key: string, alias: Alias): number | undefined {
    if (alias.sourceId !== undefined) return alias.sourceId;
    const under = this.rowsRead
      ?.get(key)
      ?.find(({ properties }) => properties["readwise_id"] === alias.readwiseId)
      ?.properties["readwise_source_id"];
    return exportId(under) ? Number(under) : undefined;
  }
  /** Whether a person deleted a highlight in Marfa under one of the IDs the export gave it. */
  private async deletedInMarfa(
    type: string,
    aliases: readonly Alias[],
  ): Promise<boolean> {
    const keys = aliases.map(({ natural }) => natural);
    for (const query of [{ links: keys }, { source_ids: keys }]) {
      const { items, tombstones } = await this.context.inspect(type, query);
      if (
        tombstones.length > 0 ||
        items.some(({ state }) => state === "trashed")
      )
        return true;
    }
    return false;
  }
  async resolve(document: ReaderDocument): Promise<Resolved> {
    const kind = document.category === "highlight" ? "highlight" : "document";
    const type =
      kind === "highlight" ? "readwise.highlight" : "readwise.source";
    const canonical = readerIdentity(this.account, kind, document.id);
    const held = await this.rows();
    if (this.claimed.has(canonical))
      return {
        canonical,
        type,
        purged: true,
        enrichment: { sourceId: canonical, properties: {} },
      };
    if (
      kind === "document" &&
      typeof document.source_url === "string" &&
      this.pendingCreates.some(
        (row) => row.properties["url"] === document.source_url,
      )
    )
      throw new Error(
        "Reader identity admission is blocked by a pending explicit create; only its outbound confirmation can link the local row",
      );
    const aliases = await this.aliasesOf(kind, document.id, document.parent_id);
    const multiple = multipleAliases(aliases);
    if (multiple && kind === "highlight") {
      if (!this.bridge.complete || !this.lifecycleReady || !this.prepared)
        throw new Error("Reader lifecycle identity requires a complete export");
      try {
        await this.verifyCurrentAliases(document, aliases);
      } catch (error) {
        await this.setLifecycleReady(false);
        throw error;
      }
    }
    const alias = multiple
      ? kind === "highlight"
        ? this.activeAlias(document, aliases)
        : await this.activeSource(document, aliases)
      : aliases.reduce<Alias | undefined>(
          (previous, value) => ({ ...previous, ...value }),
          undefined,
        );
    const sourceId = alias && this.sourceOf(canonical, alias);
    if (
      kind === "highlight" &&
      alias?.parent !== undefined &&
      alias.parent !== document.parent_id
    )
      throw new Error(
        "Reader identity conflict: export parent differs from Reader parent",
      );
    let exportText: string | undefined;
    let exportColor: string | null | undefined;
    // What the export says of it, which is nothing where a whole read of it found none.
    let exported: Readonly<Record<string, unknown>> | undefined =
      alias === undefined && this.prepared ? {} : undefined;
    if (kind === "highlight" && alias && sourceId !== undefined) {
      const sources = await this.sourceEvidence(sourceId);
      try {
        if (multiple) {
          const selected = sources.flatMap((source) =>
            source.highlights
              .filter(
                (highlight) =>
                  source.is_deleted === false &&
                  source.user_book_id === sourceId &&
                  source.external_id === document.parent_id &&
                  source.source === "reader" &&
                  highlight.id === Number(alias.readwiseId) &&
                  highlight.external_id === document.id &&
                  highlight.is_deleted === false,
              )
              .map((highlight) => ({ source, highlight })),
          );
          if (selected.length !== 1)
            throw new Error(
              "Reader lifecycle active alias needs complete export reconciliation",
            );
        }
        exportText = readerExportPassage(sources, {
          sourceId,
          highlightId: Number(alias.readwiseId),
          readerId: document.id,
          parentId: document.parent_id,
        });
      } catch (error) {
        if (multiple) await this.setLifecycleReady(false);
        throw error;
      }
      this.exportSources.set(sourceId, sources);
      const [found] = sources.flatMap((source) =>
        source.highlights
          .filter(({ id }) => id === Number(alias.readwiseId))
          .map((highlight) => ({ source, highlight })),
      );
      exportColor = found?.highlight.color;
      if (found !== undefined && found.highlight.is_deleted !== true)
        exported = mapHighlight(
          this.account,
          found.source.user_book_id,
          found.highlight,
          found.source.source,
        ).properties;
    }
    const linked = await this.context.inspect(type, { links: [canonical] });
    const rows = held.get(canonical) ?? [];
    const existing = rows.filter(
      (row) =>
        !multiple ||
        row.source_id === alias?.natural ||
        (alias !== undefined &&
          row.properties["readwise_id"] === alias.readwiseId) ||
        row.properties["canonical_key"] === canonical,
    );
    const naturals = [
      canonical,
      ...(multiple && alias
        ? [alias.natural]
        : aliases.flatMap((value) => [
            value.natural,
            identity(
              this.account,
              kind === "highlight" ? "highlight" : "source",
              Number(value.readwiseId),
            ),
          ])),
      ...existing.flatMap((row) => (row.source_id ? [row.source_id] : [])),
    ];
    const keyed = await this.context.inspect(type, {
      source_ids: [...new Set(naturals)],
    });
    const candidates = new Map(
      [...existing, ...linked.items, ...keyed.items].map((row) => [
        row.id,
        row,
      ]),
    );
    const purged =
      linked.tombstones.length > 0 ||
      keyed.tombstones.length > 0 ||
      (multiple &&
        kind === "highlight" &&
        candidates.size === 0 &&
        (await this.deletedInMarfa(type, aliases)));
    if (candidates.size > 1 || (purged && candidates.size > 0))
      throw new Error(
        "Reader identity conflict across existing states or tombstones",
      );
    const row = candidates.values().next().value;
    if (row === undefined && !purged && rows.length > 0)
      throw new Error(
        "Reader identity waits until the export read moves its row to the active ID",
      );
    // A row made in Marfa has no natural key, and its link alone names it.
    const natural =
      row?.source_id ??
      (row?.properties["canonical_key"] === canonical ? canonical : undefined);
    if (
      row !== undefined &&
      (ofAnotherAccount(row, this.account) || natural === undefined)
    )
      throw new Error(
        "Reader identity conflict: existing identity has a different account or no natural key",
      );
    // A row keeps the key of the ID it was made with once the export read moves it to the active one.
    if (
      multiple &&
      row !== undefined &&
      ((natural !== canonical &&
        !aliases.some((claim) => claim.natural === natural)) ||
        (alias !== undefined &&
          row.properties["readwise_id"] !== undefined &&
          row.properties["readwise_id"] !== alias.readwiseId))
    )
      throw new Error(
        "Reader canonical holder differs from the verified active alias",
      );
    const written = this.context.written?.(type) ?? [];
    if (
      kind === "document" &&
      alias !== undefined &&
      written.length > 0 &&
      unsaidFields(
        "source",
        { ...this.enriched.get(canonical), ...row?.properties },
        written,
      ).length > 0
    ) {
      const source = (await this.sourceEvidence(Number(alias.readwiseId))).find(
        (one) => one.external_id === document.id && one.is_deleted !== true,
      );
      if (source !== undefined)
        exported = mapSource(this.account, source).properties;
    }
    const properties = {
      ...this.enriched.get(canonical),
      ...exported,
      ...row?.properties,
      // Reader never says the color, so one a mapped type lacks or Readwise later changed is in the export alone.
      ...(exportColor !== undefined && {
        readwise_color: colorFields(exportColor).readwise_color,
      }),
      ...(exportText !== undefined ? { readwise_text: exportText } : {}),
      ...(alias
        ? {
            readwise_id: alias.readwiseId,
            ...(sourceId !== undefined
              ? { readwise_source_id: String(sourceId) }
              : {}),
          }
        : {}),
    };
    // The export's row that Marfa refused is this same row, so Reader's goes
    // under its key and takes its place.
    const waiting = this.context
      .waiting(type)
      .find(
        ({ key }) =>
          key === canonical || aliases.some((one) => one.natural === key),
      );
    return {
      canonical,
      type,
      purged,
      ...(row ? { previousProperties: row.properties } : {}),
      enrichment: {
        // A row this key can't see, on a type the kind left, was made under the export's key.
        sourceId: natural ?? waiting?.source_id ?? alias?.natural ?? canonical,
        properties,
        ...(exported === undefined && { written }),
      },
    };
  }
}
