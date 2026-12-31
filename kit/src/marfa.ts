import type { Gate, Open, Passage } from "./gate.js";
import type { HeldSettings } from "./settings.js";
import { isDeepStrictEqual } from "node:util";
import {
  CONTRACT_HEADER,
  pages,
  type components,
  type MarfaClient,
  type operations,
} from "@withmarfa/client";
import type { Item, TypeDefinition } from "./define.js";
import type {
  Mapping,
  PreviewResult,
  ResolvedType,
  Rewrite,
  StatusField,
  TypeMap,
} from "./mapping.js";

export type BulkResult = components["schemas"]["BulkResultEntry"];
// The schema types a delivery's headers as pairs, but the fetch client's
// response type turns every tuple into an array, so a row is read as one.
export type InboundDeliveryRow = Omit<
  components["schemas"]["InboundDelivery"],
  "headers"
> & { headers: string[][] };
export type InboundEndpoint = components["schemas"]["InboundEndpoint"];
export type InboundOutcome = NonNullable<InboundDeliveryRow["outcome"]>;
export type Version = components["schemas"]["Version"];
export type Key = components["schemas"]["ApiKey"];
export type Control = components["schemas"]["PluginConnectorControl"];
export type Preview = components["schemas"]["ConnectorPreview"];
export type AccessTokenAnswer = components["schemas"]["ConnectorAccessToken"];
export type Tombstone = components["schemas"]["Tombstone"];
export type Edge = components["schemas"]["Edge"];

// The tag Marfa gives the copy it writes when two edits to a `keep_both_copies`
// property collide.
export const conflictedCopyTag = "conflicted-copy";
export type EdgeType = components["schemas"]["EdgeType"];
export type TableRowOperation = components["schemas"]["RowOperation"];
export type TableRowRecord = components["schemas"]["TableRow"];
export type RowBatchResult = components["schemas"]["RowBatchResult"];

// Edges one bulk request carries, well inside the door's 5000.
const edgePage = 1000;

const agreementsPage = 200;

export interface PurgedLink {
  readonly item_id: string;
  readonly link: string;
  readonly restored_at: string | null;
}

interface AgreementRead {
  readonly item_id: string;
  readonly waiting: boolean;
  readonly record: unknown;
  readonly link: string | null;
  readonly updated_at: string;
}

// The server's cap on the ids one bulk read names.
const bulkGetIds = 100;

// The server's cap on the keys one lookup names.
const lookupCap = 500;

// The server's cap on the rows a page of a listing holds.
const listingPage = 500;

// The most rows a page of a table's rows holds.
const tablePage = 1000;

// The server's caps on the conditions and the length of a filter.
const filterConditions = 10;
const filterLength = 2048;
const filterValues = 50;

function edgeCondition(inbound: boolean, edgeType: string, id: string): string {
  return `${inbound ? "backref" : "edge"}[${edgeType}] eq ${JSON.stringify(id)}`;
}

function filterGroups(
  ids: readonly string[],
  most: number,
  condition: (id: string) => string,
  longest = filterLength,
): string[][] {
  const groups: string[][] = [];
  let group: string[] = [];
  let length = 0;
  for (const id of ids) {
    const added = condition(id).length + (group.length === 0 ? 0 : 4);
    if (
      group.length > 0 &&
      (group.length === most || length + added > longest)
    ) {
      groups.push(group);
      group = [];
      length = 0;
    }
    length += condition(id).length + (group.length === 0 ? 0 : 4);
    group.push(id);
  }
  if (group.length > 0) groups.push(group);
  return groups;
}
export type RunReport = NonNullable<
  operations["reportConnectorRun"]["requestBody"]
>["content"]["application/json"];

// `status` is absent on one entry of a bulk answer, which the page's own status
// does not describe.
export class Refusal extends Error {
  override name = "Refusal";

  constructor(
    readonly status: number | undefined,
    readonly code: string,
    readonly detail: string,
    readonly details: Readonly<Record<string, unknown>> = {},
    readonly retryAfterMs?: number | undefined,
  ) {
    super(
      `${status === undefined ? "" : `${String(status)} `}${code}: ${detail}`,
    );
  }
}

// A call that got no answer from Marfa: refused, cut, timed out or never made.
// A timeout carries no cause; any other keeps the transport's.
export class MarfaUnreachable extends Error {
  override name = "MarfaUnreachable";

  constructor(
    message: string,
    options?: ErrorOptions & {
      timedOut?: boolean;
      fault?: string | undefined;
    },
  ) {
    super(message, options);
    this.timedOut = options?.timedOut === true;
    this.fault = options?.fault;
  }

  readonly timedOut: boolean;

  // A host not found, or a certificate or TLS handshake refused: it may mend,
  // so a start exits 1, or tries again under --every, and a running connector
  // waits it out.
  readonly fault: string | undefined;
}

// The key no longer reaches what the connector writes, found on a run: every
// later write would be refused too. The next start says what mends it.
export class KeyNarrowed extends Error {
  override name = "KeyNarrowed";
}

export const typesNotWritten = (key: Key, types: Iterable<string>): string[] =>
  [...types].filter((name) => key.type_permissions[name] !== "write");

export const edgesNotWritten = (
  key: Key,
  connections: Iterable<string>,
): string[] =>
  [...connections].filter((name) => key.edge_permissions[name] !== "write");

// The address cannot be used whatever Marfa does: it redirects, or is not a
// URL. No retry mends it.
export class MarfaAddress extends Error {
  override name = "MarfaAddress";
}

const faults = new Map<string, string>([
  ["ENOTFOUND", "the host was not found"],
  ["EPROTO", "the TLS handshake was refused"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "the certificate is not trusted"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "the certificate is not trusted"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "the certificate is not trusted"],
  ["UNABLE_TO_GET_ISSUER_CERT", "the certificate is not trusted"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "the certificate is not trusted"],
  ["CERT_UNTRUSTED", "the certificate is not trusted"],
  ["CERT_HAS_EXPIRED", "the certificate has expired"],
  ["CERT_NOT_YET_VALID", "the certificate is not yet valid"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "the certificate is for another host"],
  ["HOSTNAME_MISMATCH", "the certificate is for another host"],
]);

function transportError(error: TypeError): Error {
  const cause: unknown = error.cause;
  const code = (value: unknown): unknown =>
    value instanceof Error ? (value as NodeJS.ErrnoException).code : undefined;
  const named = code(cause) ?? code(error);
  // A redirect is the one failure undici gives no code, only this message (Node
  // 26).
  if (cause instanceof Error && cause.message === "unexpected redirect") {
    return new MarfaAddress("the server redirected the request", { cause });
  }
  if (named === "ERR_INVALID_URL") {
    return new MarfaAddress(`${error.message} (ERR_INVALID_URL)`, { cause });
  }
  return new MarfaUnreachable(error.message, {
    cause,
    fault: typeof named === "string" ? faults.get(named) : undefined,
  });
}

// Marfa names its contract on every answer, a refusal included.
const fromMarfa = ({ headers }: Response): boolean =>
  headers.has(CONTRACT_HEADER);

function notMarfa(url: string, status: number): string {
  const said = `${new URL(url).origin} answered ${String(status)}, but not as Marfa: the answer has no ${CONTRACT_HEADER} header`;
  return [401, 403, 404].includes(status)
    ? `${said}. A proxy or another server may be answering at this address, asking for a sign-in of its own or removing the header. Let the connector reach Marfa there directly`
    : `${said}, so it came from a proxy in front of Marfa or from another server at this address`;
}

// How long a call may take: `whole` for all of it; `quiet` without a byte of
// its body sent and for the answer after the last, so a large upload is never
// cut off for its size.
export type Timing = "whole" | "quiet";

// A timeout is wrapped whoever's timer it was; a call its caller aborted is
// left as it was. A `429` is the one answer sent again: Marfa's limiter, and a
// proxy's, answer in place of the operation, where a `5xx`, a `408` or a lost
// answer may follow a write that landed. A `quiet` call is never sent again
// here, since its body may be read only once: its caller waits for the gate.
export function marfaFetch(
  ms: number,
  signal?: AbortSignal,
  timing: Timing = "whole",
  gate?: Gate,
  passage: Passage = {},
): typeof fetch {
  const limitMs = Math.min(ms, passage.limitMs ?? ms);
  const send = (request: Request, ends: AbortSignal): Promise<Response> => {
    let timer = AbortSignal.timeout(limitMs);
    if (timing === "quiet" && request.body !== null) {
      const quiet = new AbortController();
      const expire = setTimeout(() => {
        quiet.abort(new DOMException("no progress", "TimeoutError"));
      }, limitMs);
      expire.unref();
      const body = request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            expire.refresh();
            controller.enqueue(chunk);
          },
          flush() {
            expire.refresh();
          },
        }),
      );
      request = new Request(request, { body, duplex: "half" });
      timer = quiet.signal;
    }
    passage.sent?.();
    // Handed to fetch as its own option: built into a copy of the request,
    // the timer's signal is collected before it fires.
    return fetch(request, { signal: AbortSignal.any([ends, timer]) });
  };
  return async (input, init) => {
    try {
      const request = new Request(input, init);
      const ends =
        signal === undefined
          ? request.signal
          : AbortSignal.any([request.signal, signal]);
      const open = timing === "whole" ? gate?.turn(passage) : undefined;
      for (;;) {
        await open?.(ends);
        if (open === undefined && gate !== undefined && gate.left > 0) {
          await request.body?.cancel();
          throw gate.refusal();
        }
        const response = await send(
          open === undefined || request.body === null
            ? request
            : request.clone(),
          ends,
        );
        // Read as Marfa's, a 401 would condemn the key, a 403 refuse a row or a
        // file for good, and a 404 say that a row or a type is gone.
        if ([401, 403, 404].includes(response.status) && !fromMarfa(response)) {
          await response.body?.cancel();
          throw new MarfaUnreachable(notMarfa(request.url, response.status));
        }
        if (response.status !== 429 || gate === undefined) return response;
        gate.close(retryAfter(response));
        if (open === undefined) return response;
        await response.body?.cancel();
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new MarfaUnreachable(error.message, { timedOut: true });
      }
      if (error instanceof TypeError) throw transportError(error);
      throw error;
    }
  };
}

// Whose failure an error is, by what it is, never what it says. `registration`:
// a connector Marfa no longer holds or a type of its own, mended by registering
// again; `key`: a key Marfa refuses or that no longer reaches the connector's
// types.
export type Cause =
  "marfa" | "refused" | "key" | "registration" | "address" | "run";

export function causeOf(error: unknown): Cause {
  for (
    let at: unknown = error, depth = 0;
    at instanceof Error && depth < 8;
    at = at.cause, depth += 1
  ) {
    if (at instanceof MarfaUnreachable) return "marfa";
    if (at instanceof MarfaAddress) return "address";
    if (at instanceof KeyNarrowed) return "key";
    if (!(at instanceof Refusal)) continue;
    if (at.status === 401) return "key";
    if (
      (at.status === 404 && at.code === "connector_not_found") ||
      at.code === "unknown_type"
    ) {
      return "registration";
    }
    if (
      at.status !== undefined &&
      (at.status >= 500 || at.status === 429 || at.status === 408)
    ) {
      return "marfa";
    }
    return "refused";
  }
  return "run";
}

export function faultOf(error: unknown): string | undefined {
  for (
    let at: unknown = error, depth = 0;
    at instanceof Error && depth < 8;
    at = at.cause, depth += 1
  ) {
    if (at instanceof MarfaUnreachable) return at.fault;
  }
  return undefined;
}

export function retryAfterOf(error: unknown): number | undefined {
  for (
    let at: unknown = error, depth = 0;
    at instanceof Error && depth < 8;
    at = at.cause, depth += 1
  ) {
    if (at instanceof Refusal) return at.retryAfterMs;
  }
  return undefined;
}

// Whether Marfa's limit on the key's requests is what an error comes from.
export function limited(error: unknown): boolean {
  for (
    let at: unknown = error, depth = 0;
    at instanceof Error && depth < 8;
    at = at.cause, depth += 1
  ) {
    if (at instanceof Refusal) return at.status === 429;
  }
  return false;
}

function retryAfter(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) return undefined;
  const seconds = Number(header);
  if (header.trim() !== "" && Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const at = Date.parse(header);
  const date = Date.parse(response.headers.get("date") ?? "");
  const from = Number.isFinite(date) ? date : Date.now();
  return Number.isFinite(at) ? Math.max(0, at - from) : undefined;
}

function changed(result: BulkResult): boolean {
  return result.outcome === "created" || result.outcome === "updated";
}

function written(
  ok: boolean,
  response: Response,
  error: unknown,
): "done" | "stale" | "gone" | { message: string } {
  if (ok) return "done";
  const refused = refusal(response, error);
  if (refused.code === "version_conflict") return "stale";
  if (response.status === 404) return "gone";
  if (response.status === 400) return { message: refused.message };
  throw refused;
}

function refusal(response: Response, error: unknown): Refusal {
  if (!fromMarfa(response))
    return new Refusal(
      response.status,
      // A proxy's own limit refuses a row for its size as surely as Marfa's.
      response.status === 413 ? "request_too_large" : "unknown",
      notMarfa(response.url, response.status),
      {},
      retryAfter(response),
    );
  const envelope = (
    error as
      | { error?: { code?: unknown; message?: unknown; details?: unknown } }
      | undefined
  )?.error;
  const code = typeof envelope?.code === "string" ? envelope.code : "unknown";
  const message =
    typeof envelope?.message === "string"
      ? envelope.message
      : response.statusText;
  const details =
    typeof envelope?.details === "object" && envelope.details !== null
      ? (envelope.details as Record<string, unknown>)
      : {};
  return new Refusal(
    response.status,
    code,
    message,
    details,
    retryAfter(response),
  );
}

export interface NewRow {
  source_id: string;
  properties: Record<string, unknown>;
  occurred_at?: string;
  read_only_reason?: string;
  tags?: string[];
  // The ids at the other end, by edge type.
  edges?: Record<string, string[]>;
}

const reportMs = 15_000;

export interface TaggedRow {
  readonly item: Item;
  // As Marfa holds it, before the mapping.
  readonly raw: Item;
  readonly tags: readonly string[];
}

// Asks again though this run has read the rows that hold a link as a plain
// property: of every row, or of the target only, where the owner's items are.
export type Fresh = "all" | "target";

interface NaturalKeys {
  source: string;
  source_ids: readonly string[];
}

export class Marfa {
  private readonly client: MarfaClient;
  private readonly uploads: MarfaClient;

  // `clientFor` makes a client every call of which `signal` ends: the hold's
  // signal aborts when the hold can no longer be trusted, so a write sent just
  // before cannot land after the hold lapsed.
  constructor(
    private readonly clientFor: (
      signal?: AbortSignal,
      timing?: Timing,
      passage?: Passage,
    ) => MarfaClient,
    private readonly signal?: AbortSignal,
    private readonly root: MarfaClient = clientFor(),
    private readonly types?: TypeMap,
    private readonly landed: { writes: number } = { writes: 0 },
    private readonly gate?: Gate,
  ) {
    this.client =
      signal === undefined ? root : clientFor(signal, "whole", { run: true });
    this.uploads = clientFor(signal, "quiet");
  }

  scoped(signal: AbortSignal): Marfa {
    return new Marfa(
      this.clientFor,
      signal,
      this.root,
      this.types,
      this.landed,
      this.gate,
    );
  }

  withTypes(types: TypeMap): Marfa {
    return new Marfa(
      this.clientFor,
      this.signal,
      this.root,
      types,
      this.landed,
      this.gate,
    );
  }

  // The writes of rows, connections, tags and table rows that changed
  // something, by this client and every copy made from it. The kit's own
  // records (state, agreements, reports) are not among them.
  get writes(): number {
    return this.landed.writes;
  }

  private out(type: string): string {
    return this.types?.out(type) ?? type;
  }

  // Every row read from Marfa comes through here, with its tags where the read
  // answers them.
  seen<T extends Item>(item: T, tags?: readonly string[], created = false): T {
    if (tags !== undefined) this.noteTags(item.id, tags, created);
    return this.types?.item(item) ?? item;
  }

  // The same of a row as it once was, which says nothing of how it stands.
  viewed(item: Item): Item {
    return this.types?.viewed(item) ?? item;
  }

  private noteTags(id: string, tags: readonly string[], created = false): void {
    this.types?.noteTag(id, tags.includes(conflictedCopyTag), created);
  }

  // Before the kit writes the link on a row, so the answer shows it.
  ownLink(id: string, link: string): void {
    if (this.types?.copies.has(id) === true) this.types.copies.set(id, link);
  }

  private async sifted(rows: readonly Item[]): Promise<Item[]> {
    await this.types?.sift?.(rows);
    return rows.map((row) => this.types?.apart(row) ?? row);
  }

  // The rows tagged as conflicted copies where the link is a plain property.
  async taggedCopies(type: string): Promise<Item[]> {
    if (this.types?.holdsLink(type) !== true) return [];
    const rows: Item[] = [];
    const target = this.out(type);
    for await (const { item, tags } of this.raw.walkOwnRows(
      target,
      "any",
      "metadata",
      undefined,
      { tags: conflictedCopyTag },
    ))
      if (item.type === target) rows.push(this.seen(item, tags));
    return rows;
  }

  private unmapped: Marfa | undefined;

  get raw(): Marfa {
    return (this.unmapped ??= new Marfa(
      this.clientFor,
      this.signal,
      this.root,
      undefined,
      this.landed,
      this.gate,
    ));
  }

  // The refusal by Marfa's limit that a request of the run gave up on.
  get gaveUp(): Refusal | undefined {
    return this.gate?.gaveUp;
  }

  // Work whose giving up on the limit leaves the run as it was.
  spare<T>(work: () => Promise<T>): Promise<T> {
    return this.gate === undefined ? work() : this.gate.spare(work);
  }

  // What an upload waits on before each time its bytes are loaded.
  uploading(): Open | undefined {
    return this.gate?.turn(this.signal === undefined ? {} : { run: true });
  }

  private within(limitMs: number): MarfaClient {
    return this.clientFor(this.signal, "whole", { limitMs });
  }

  private async lookupMapped(
    type: string,
    by:
      | { links: readonly string[]; fresh?: Fresh }
      | NaturalKeys
      | { ids: readonly string[] },
  ): Promise<{ data: Item[]; tombstones: Tombstone[] }> {
    const fresh = "links" in by ? by.fresh : undefined;
    let reads = this.types?.reads(type) ?? [type];
    if ("ids" in by) reads = [this.types?.readable(type) ?? type];
    else if (fresh === "target") reads = reads.slice(0, 1);
    // The target last, since that is where a person can add a row.
    else if (fresh === "all") reads.reverse();
    const found = { data: [] as Item[], tombstones: [] as Tombstone[] };
    const seen = new Set<string>();
    for (const read of reads) {
      let answer: { data: Item[]; tombstones: Tombstone[] };
      if (this.types?.heldLink(read) !== undefined && "links" in by) {
        answer = {
          data: await this.holdersOf(read, by.links, fresh !== undefined),
          tombstones: [],
        };
      } else {
        const listed = await this.raw.lookup(read, by);
        answer = { ...listed, data: listed.data.map((row) => this.seen(row)) };
      }
      for (const row of answer.data) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        found.data.push(row);
      }
      found.tombstones.push(...answer.tombstones);
    }
    return found;
  }

  // The rows of a target that holds the link as a plain property.
  private async holdersOf(
    target: string,
    links: readonly string[],
    fresh: boolean,
  ): Promise<Item[]> {
    const named = new Set(links);
    let rows = fresh ? await this.holdersNow(target, [...named]) : undefined;
    if (rows === undefined) {
      // The target finds no row by a link it does not name as its own, so
      // the rows are read by id and kept where they hold the link now.
      const ids = await this.linksOf(target);
      const holders = links.flatMap((link) => [...(ids.get(link) ?? [])]);
      rows = (await this.raw.lookup(target, { ids: [...new Set(holders)] }))
        .data;
    }
    return (await this.sifted(rows.map((row) => this.seen(row)))).filter(
      (row) => {
        const link = this.types?.linkBy(row);
        return link !== undefined && named.has(link);
      },
    );
  }

  // Whether a mapped kind has rows on its own type still, by that type.
  private readonly leavesOwn = new Map<string, Promise<boolean>>();

  // The rows that hold the link where Marfa wouldn't refuse it to another: it
  // compares only the rows of one type, by the link that the type names as its own.
  async sharersOf(type: string, link: string): Promise<Item[]> {
    const found: Item[] = [];
    for (const read of this.types?.reads(type) ?? [])
      if (this.types?.heldLink(read) !== undefined)
        found.push(...(await this.holdersOf(read, [link], false)));
      else if (read !== this.out(type)) {
        const leaves = this.leavesOwn.get(read) ?? this.raw.holdsRows(read);
        this.leavesOwn.set(read, leaves);
        if (!(await leaves)) continue;
        const { data } = await this.raw.lookup(read, { links: [link] });
        found.push(...data.map((row) => this.seen(row)));
      }
    return found;
  }

  private async holdsRows(type: string): Promise<boolean> {
    const { done } = await this.walkOwnRows(type, "any", undefined, 1).next();
    return done !== true;
  }

  // What was purged on the types that the kind has left, where a rewrite lets
  // the key read them.
  async tombstonesLeft(type: string, by: NaturalKeys): Promise<Tombstone[]> {
    const found: Tombstone[] = [];
    if (by.source_ids.length > 0)
      for (const left of this.types?.leftBy(type) ?? [])
        found.push(...(await this.raw.lookup(left, by)).tombstones);
    return found;
  }

  // A link held as a plain property is unique to no row, so each names all.
  private readonly heldLinks = new Map<
    string,
    Promise<Map<string, Set<string>>>
  >();
  // How many pages reading those links took.
  private readonly heldPages = new Map<string, number>();

  private linksOf(target: string): Promise<Map<string, Set<string>>> {
    let held = this.heldLinks.get(target);
    if (held === undefined) {
      held = (async () => {
        const ids = new Map<string, Set<string>>();
        let rows = 0;
        for await (const { item: row, tags } of this.raw.walkOwnRows(
          target,
          "any",
          "metadata",
        )) {
          rows += 1;
          this.noteTags(row.id, tags);
          const link = this.types?.linkBy(row);
          if (row.type === target && link !== undefined)
            ids.set(link, (ids.get(link) ?? new Set()).add(row.id));
        }
        this.heldPages.set(target, Math.ceil(rows / listingPage));
        return ids;
      })();
      held.catch(() => this.heldLinks.delete(target));
      this.heldLinks.set(target, held);
    }
    return held;
  }

  // The rows that hold one of the links now, or none where a listing by link
  // costs more than reading every row again, which the caller then does.
  private async holdersNow(
    target: string,
    links: readonly string[],
  ): Promise<Item[] | undefined> {
    const quoted = (link: string): string =>
      `"${link.replace(/["\\]/g, "\\$&")}"`;
    const field = `properties.${this.types?.heldLink(target) ?? ""}`;
    const longest = filterLength - `${field} in []`.length;
    const groups = filterGroups(links, filterValues, quoted, longest);
    if (
      groups.length > Math.max(1, this.heldPages.get(target) ?? 1) ||
      links.some((link) => quoted(link).length > longest)
    ) {
      this.heldLinks.delete(target);
      return undefined;
    }
    const rows: Item[] = [];
    for (const group of groups)
      for await (const { item, tags } of this.raw.walkOwnRows(
        target,
        "any",
        "metadata",
        listingPage,
        { filter: `${field} in [${group.map(quoted).join(",")}]` },
      )) {
        this.noteTags(item.id, tags);
        this.noteLink(item);
        if (item.type === target) rows.push(item);
      }
    return rows;
  }

  private noteLink(
    item: Pick<Item, "id" | "type" | "properties">,
    made = false,
  ): void {
    const held = this.heldLinks.get(item.type);
    if (held === undefined) return;
    const link = this.types?.linkBy(item);
    void held.then((ids) => {
      if (!made) for (const holders of ids.values()) holders.delete(item.id);
      if (link !== undefined)
        ids.set(link, (ids.get(link) ?? new Set()).add(item.id));
    });
  }

  // `plugins/reach-owner-source`, from the control answer's `held_sources`.
  // `"unlisted"` when the server omits it: the plugin list names only an
  // installed connector's source, so a claim, a registration, a state
  // document, an agreement or an inbound endpoint cannot be told from an
  // owner's source.
  async connectorSources(
    plugin: string,
    signal?: AbortSignal,
  ): Promise<ReadonlySet<string> | "unlisted"> {
    const control = await this.control(plugin, signal);
    const named = (control as { held_sources?: unknown }).held_sources;
    if (!Array.isArray(named)) return "unlisted";
    const sources = new Set<string>();
    for (const source of named) {
      if (typeof source === "string" && source !== "") sources.add(source);
    }
    return sources;
  }

  async mapping(plugin: string, signal?: AbortSignal): Promise<Mapping> {
    const { data, error, response } = await this.client.GET(
      "/plugins/{name}/connector/mapping",
      {
        params: { path: { name: plugin } },
        ...(signal !== undefined && { signal }),
      },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async control(
    plugin: string,
    signal?: AbortSignal,
    limitMs?: number,
  ): Promise<Control> {
    const client = limitMs === undefined ? this.client : this.within(limitMs);
    const { data, error, response } = await client.GET(
      "/plugins/{name}/connector",
      {
        params: { path: { name: plugin } },
        ...(signal !== undefined && { signal }),
      },
    );
    if (data === undefined) throw refusal(response, error);
    if (typeof (data as { paused?: unknown } | null)?.paused !== "boolean")
      throw new Error("Marfa's answer does not say whether it is paused");
    return data;
  }

  async pendingPreviews(
    plugin: string,
    signal?: AbortSignal,
  ): Promise<Preview[]> {
    const { data, error, response } = await this.client.GET(
      "/plugins/{name}/connector/previews",
      {
        params: { path: { name: plugin }, query: { status: "pending" } },
        ...(signal !== undefined && { signal }),
      },
    );
    if (data === undefined) throw refusal(response, error);
    return data.data;
  }

  async answerPreview(
    plugin: string,
    id: string,
    answer: { result: PreviewResult } | { error: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const { data, error, response } = await this.client.POST(
      "/plugins/{name}/connector/previews/{id}",
      {
        params: { path: { name: plugin, id } },
        body: answer,
        ...(signal !== undefined && { signal }),
      },
    );
    if (data === undefined) throw refusal(response, error);
  }

  async rewriteDone(plugin: string, number: number): Promise<Rewrite[]> {
    const { data, error, response } = await this.client.POST(
      "/plugins/{name}/connector/mapping/rewrite/done",
      { params: { path: { name: plugin } }, body: { number } },
    );
    if (data === undefined) throw refusal(response, error);
    return data.rewrites;
  }

  async retype(
    id: string,
    version: number,
    type: string,
    properties: Record<string, unknown>,
    clear: readonly string[],
  ): Promise<Item> {
    const { data, error, response } = await this.client.PATCH("/items/{id}", {
      params: { path: { id } },
      body: {
        version,
        type,
        retype: true,
        version_match: "exact",
        properties,
        ...(clear.length > 0 && { clear_properties: [...clear] }),
      },
    });
    if (data === undefined) throw refusal(response, error);
    this.landed.writes += 1;
    return data.item;
  }

  // A type given by its declaration is taken as declared, whatever Marfa holds
  // under its ID, and only what it hangs from is read.
  async resolvedType(
    type: string | TypeDefinition,
  ): Promise<ResolvedType | undefined> {
    const id = typeof type === "string" ? type : type.id;
    const fields = new Set<string>();
    const tables = new Set<string>();
    const above: string[] = [];
    const roles = new Set<string>();
    let link: string | undefined;
    let status: StatusField | undefined;
    let titleField: string | undefined;
    let next: string | undefined = id;
    while (next !== undefined) {
      if (next !== id && (above.includes(next) || above.length > 32)) break;
      const data: TypeDefinition | undefined =
        next === id && typeof type !== "string"
          ? type
          : await this.typeHeld(next);
      if (data === undefined) {
        if (next === id) return undefined;
        break;
      }
      for (const field of Object.keys(data.fields)) fields.add(field);
      for (const table of Object.keys(data.tables ?? {})) tables.add(table);
      for (const role of data.roles ?? []) roles.add(role);
      link ??= data.link_field;
      titleField ??= data.display_hints?.title_field;
      if (status === undefined) {
        const declared = Object.entries(data.fields).find(
          ([, definition]) => definition.type === "status",
        );
        if (declared !== undefined)
          status = {
            field: declared[0],
            words: declared[1].status_values ?? [],
          };
      }
      if (next !== id) above.push(next);
      next = data.parent;
    }
    return { id, fields, tables, link, above, roles, status, titleField };
  }

  async register(
    name: string,
    description: string | undefined,
    readOnlyTypes: readonly string[],
  ): Promise<string> {
    const { data, error, response } = await this.client.POST("/connectors", {
      body: {
        name,
        ...(description !== undefined && { description }),
        ...(readOnlyTypes.length > 0 && {
          read_only_types: [...readOnlyTypes],
        }),
      },
    });
    if (data === undefined) throw refusal(response, error);
    return data.id;
  }

  private async registration(id: string, signal?: AbortSignal) {
    const { data, error, response } = await this.client.GET(
      "/connectors/{id}",
      { params: { path: { id } }, ...(signal !== undefined && { signal }) },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async readOnlyTypes(id: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.registration(id, signal)).read_only_types;
  }

  // What Marfa says of each type of the connector's own that an enabled kind
  // lands on and the key does not write.
  async typeProblems(id: string): Promise<Map<string, string>> {
    const { problems } = await this.registration(id);
    const named = "type_not_written:";
    return new Map(
      Object.entries(problems).flatMap(([key, said]) =>
        key.startsWith(named) ? [[key.slice(named.length), said]] : [],
      ),
    );
  }

  private async typeHeld(id: string) {
    const { data, error, response } = await this.client.GET("/types/{id}", {
      params: { path: { id } },
    });
    if (response.status === 404 || response.status === 403) return undefined;
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async heldReadOnlyTypes(keyId: string): Promise<string[] | undefined> {
    const { data, error, response } = await this.client.GET("/connectors");
    if (data === undefined) throw refusal(response, error);
    return data.data.find((one) => one.key_id === keyId)?.read_only_types;
  }

  async settings(id: string, signal?: AbortSignal): Promise<HeldSettings> {
    const { data, error, response } = await this.client.GET(
      "/connectors/{id}/settings",
      { params: { path: { id } }, ...(signal !== undefined && { signal }) },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async accessToken(
    id: string,
    signal: AbortSignal,
  ): Promise<AccessTokenAnswer> {
    const { data, error, response } = await this.client.POST(
      "/connectors/{id}/access-token",
      { params: { path: { id } }, signal },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async heartbeat(
    id: string,
    signal: AbortSignal,
    passage: Passage,
  ): Promise<void> {
    const { data, error, response } = await this.clientFor(
      this.signal,
      "whole",
      passage,
    ).POST("/connectors/{id}/heartbeat", { params: { path: { id } }, signal });
    if (data === undefined) throw refusal(response, error);
  }

  // Sent after a fence too, so it is not held to a run's signal.
  async report(id: string, run: RunReport): Promise<void> {
    const { data, error, response } = await this.clientFor(undefined, "whole", {
      limitMs: reportMs,
    }).POST("/connectors/{id}/runs", { params: { path: { id } }, body: run });
    if (data === undefined) throw refusal(response, error);
  }

  async instance(): Promise<string> {
    const { data, error, response } = await this.client.GET("/");
    if (data === undefined) throw refusal(response, error);
    return data.instance_id;
  }

  async currentKey(): Promise<Key> {
    const { data, error, response } = await this.client.GET("/keys/current");
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async narrower(
    types: ReadonlySet<string>,
    connections: ReadonlySet<string>,
  ): Promise<string[]> {
    const key = await this.currentKey();
    return [
      ...typesNotWritten(key, types).map((name) => `type ${name}`),
      ...edgesNotWritten(key, connections).map((name) => `edge ${name}`),
    ];
  }

  async source(code: string): Promise<components["schemas"]["Source"]> {
    const { data, error, response } = await this.client.GET(
      "/sources/{source}",
      {
        params: { path: { source: code } },
      },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async nameSource(
    code: string,
    body: { name?: string; mark?: string },
  ): Promise<void> {
    const { data, error, response } = await this.client.PATCH(
      "/sources/{source}",
      {
        params: { path: { source: code } },
        body,
      },
    );
    if (data === undefined) throw refusal(response, error);
  }

  async normalizeType(
    type: TypeDefinition,
  ): Promise<components["schemas"]["NormalizedType"]> {
    const { data, error, response } = await this.client.POST(
      "/types/normalize",
      { body: type },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async tableRows(id: string, table: string): Promise<TableRowRecord[]> {
    const rows: TableRowRecord[] = [];
    const walk = pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/items/{id}/tables/{table}/rows",
        {
          params: {
            path: { id, table },
            query: {
              limit: tablePage,
              ...(cursor !== undefined && { cursor }),
            },
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      return data;
    });
    for await (const row of walk) rows.push(row);
    return rows;
  }

  // One batch of changes to an item's table, which the server writes whole or
  // not at all; a batch sent again under its key writes nothing again.
  async writeTableRows(
    id: string,
    table: string,
    operations: readonly TableRowOperation[],
    idempotencyKey: string,
  ): Promise<RowBatchResult> {
    const { data, error, response } = await this.client.POST(
      "/items/{id}/tables/{table}/rows",
      {
        params: {
          path: { id, table },
          header: { "Idempotency-Key": idempotencyKey },
        },
        body: { operations: [...operations] },
      },
    );
    if (data === undefined) throw refusal(response, error);
    if (data.batch !== null) this.landed.writes += 1;
    return data;
  }

  async edgeTypes(): Promise<EdgeType[]> {
    const { data, error, response } = await this.client.GET("/edge-types");
    if (data === undefined) throw refusal(response, error);
    return data.data;
  }

  async edgesFrom(
    type: string,
    ids: readonly string[],
    edgeTypes: ReadonlySet<string>,
  ): Promise<Map<string, { item: Item; edges: Edge[] }>> {
    const found = new Map<string, { item: Item; edges: Edge[] }>();
    for (let at = 0; at < ids.length; at += lookupCap) {
      const { data, error, response } = await this.client.POST(
        "/items/lookup",
        {
          body: {
            type: this.types?.readable(type) ?? type,
            ids: ids.slice(at, at + lookupCap),
            include: ["edges"],
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      for (const item of data.data) {
        const edges: Edge[] = [];
        for (const [edgeType, page] of Object.entries(item.edges ?? {})) {
          if (!edgeTypes.has(edgeType)) continue;
          edges.push(
            ...page.data,
            ...(page.next_cursor === null
              ? []
              : await this.moreEdges(item.id, edgeType, page.next_cursor)),
          );
        }
        const row: Item = this.seen({ ...item });
        Reflect.deleteProperty(row, "edges");
        found.set(item.id, { item: row, edges });
      }
    }
    return found;
  }

  private async moreEdges(
    id: string,
    edgeType: string,
    from: string,
  ): Promise<Edge[]> {
    const edges: Edge[] = [];
    const walk = pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/items/{id}/edges",
        {
          params: {
            path: { id },
            query: { edge_type: edgeType, limit: 200, cursor: cursor ?? from },
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      return data;
    });
    for await (const edge of walk) edges.push(edge);
    return edges;
  }

  async edgesInto(id: string, edgeType: string): Promise<Edge[]> {
    const edges: Edge[] = [];
    const walk = pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/items/{id}/backrefs",
        {
          params: {
            path: { id },
            query: {
              edge_type: edgeType,
              limit: 200,
              ...(cursor !== undefined && { cursor }),
            },
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      return data;
    });
    for await (const edge of walk) edges.push(edge);
    return edges;
  }

  // The server cuts pages of 500 from every edge of the type before leaving out
  // ones the key may not read, so a page can be short or empty. It holds edges
  // whatever their ends' types, so a caller keeps those it asked about.
  async edgesOfType(
    edgeType: string,
    budget: number,
  ): Promise<Edge[] | undefined> {
    const edges: Edge[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < budget; page += 1) {
      const { data, error, response } = await this.client.GET("/edges", {
        params: {
          query: {
            edge_type: edgeType,
            limit: 500,
            ...(cursor !== undefined && { cursor }),
          },
        },
      });
      if (data === undefined) throw refusal(response, error);
      edges.push(...data.data);
      if (data.next_cursor === null) return edges;
      cursor = data.next_cursor;
    }
    return undefined;
  }

  async connect(
    edges: readonly {
      from_id: string;
      to_id: string;
      edge_type: string;
      properties?: Record<string, unknown>;
    }[],
  ): Promise<BulkResult[]> {
    const results: BulkResult[] = [];
    for (let at = 0; at < edges.length; at += edgePage) {
      const page = edges.slice(at, at + edgePage);
      const { data, error, response } = await this.client.POST("/edges/bulk", {
        body: { edges: [...page], atomic: false },
      });
      if (data === undefined) throw refusal(response, error);
      this.landed.writes += data.results.filter(changed).length;
      results.push(
        ...data.results.map((result) => ({
          ...result,
          index: result.index + at,
        })),
      );
    }
    return results;
  }

  async connectExact(
    item: Item,
    type: string,
    target: string,
    properties?: Record<string, unknown>,
  ): Promise<void> {
    const { data, error, response } = await this.client.POST("/edges", {
      body: {
        from_id: item.id,
        to_id: target,
        edge_type: type,
        ...(properties !== undefined && { properties }),
      },
      querySerializer: () => `from_version=${String(item.version)}`,
    });
    if (data === undefined) {
      const failed = refusal(response, error);
      if (
        failed.code === "edge_constraint_violation" &&
        failed.details["constraint"] === "duplicate"
      )
        return;
      throw failed;
    }
    this.landed.writes += 1;
  }

  async createEndpoint(
    id: string,
    options: { label?: string; duplicateHeader?: string },
  ): Promise<InboundEndpoint> {
    const { data, error, response } = await this.client.POST(
      "/connectors/{id}/endpoints",
      {
        params: { path: { id } },
        body: {
          ...(options.label !== undefined && { label: options.label }),
          ...(options.duplicateHeader !== undefined && {
            duplicate_header: options.duplicateHeader,
          }),
        },
      },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async retireEndpoint(id: string, endpointId: string): Promise<void> {
    const { data, error, response } = await this.client.DELETE(
      "/connectors/{id}/endpoints/{endpoint_id}",
      { params: { path: { id, endpoint_id: endpointId } } },
    );
    if (data === undefined) throw refusal(response, error);
  }

  async upload(
    bytes: Uint8Array | ReadableStream<Uint8Array>,
    mimeType: string,
  ): Promise<{ hash: string; mime_type: string }> {
    const { data, error, response } = await this.uploads.POST("/blobs", {
      body: bytes,
      // The client labels bytes `application/octet-stream` unless told; the
      // blob keeps the type of its first upload.
      headers: { "Content-Type": mimeType },
    });
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async disconnect(id: string, sourceVersion?: number): Promise<void> {
    const { error, response } = await this.client.DELETE("/edges/{id}", {
      params: { path: { id } },
      ...(sourceVersion !== undefined && {
        querySerializer: () => `from_version=${String(sourceVersion)}`,
      }),
    });
    if (response.ok) this.landed.writes += 1;
    if (response.ok || response.status === 404) return;
    throw refusal(response, error);
  }

  async setEdges(
    id: string,
    version: number,
    edgeType: string,
    read: readonly Pick<Edge, "id" | "version">[],
    targets: readonly string[],
  ): Promise<void> {
    const { error, response } = await this.client.PATCH("/items/{id}", {
      params: { path: { id } },
      body: {
        version,
        version_match: "exact",
        edges: { [edgeType]: [...targets] },
        read_edges: {
          [edgeType]: read.map(({ id, version }) => ({ id, version })),
        },
      },
    });
    if (!response.ok) throw refusal(response, error);
    this.landed.writes += 1;
  }

  async placeEdge(
    id: string,
    version: number,
    position: number | null,
  ): Promise<void> {
    const { error, response } = await this.client.PATCH("/edges/{id}", {
      params: { path: { id } },
      body: { version, properties: { position } },
    });
    if (!response.ok) throw refusal(response, error);
    this.landed.writes += 1;
  }

  async moveEdge(
    id: string,
    version: number,
    end: "from_id" | "to_id",
    to: string,
  ): Promise<void> {
    const { error, response } = await this.client.PATCH("/edges/{id}", {
      params: { path: { id } },
      body: { version, [end]: to },
    });
    if (!response.ok) throw refusal(response, error);
    this.landed.writes += 1;
  }

  private included(
    type: string,
    edges: boolean,
  ): "edges" | "metadata" | "edges,metadata" | undefined {
    if (this.types?.holdsLink(type) !== true)
      return edges ? "edges" : undefined;
    return edges ? "edges,metadata" : "metadata";
  }

  /**
   * `/items?type=` matches subtypes, so callers filter by exact type.
   *
   * With `bound`, listing stops once `most` rows that `counts` accepts are
   * listed, the first page asking for no more than `most` rows. The rows
   * returned are then only those listed.
   */
  async ownRows(
    type: string,
    state: "any" | "active" = "any",
    edges = false,
    bound?: { most: number; counts: (row: Item) => boolean },
  ): Promise<Item[]> {
    let rows: Item[] = [];
    let counted = 0;
    const tagged = this.types?.holdsLink(type) === true;
    const walk = this.walkReads(
      type,
      state,
      this.included(type, edges),
      bound?.most,
    );
    for await (const { item, tags } of walk) {
      const row = this.seen(item, tagged ? tags : undefined);
      rows.push(row);
      if (bound?.counts(row) !== true || (counted += 1) < bound.most) continue;
      rows = await this.sifted(rows);
      counted = rows.filter((one) => bound.counts(one)).length;
      if (counted >= bound.most) return rows;
    }
    return this.sifted(rows);
  }

  // The rows of `ownRows`, each once, up to a listing page at a time.
  async *rowPages(
    type: string,
    state: "any" | "active",
    edges: boolean,
  ): AsyncGenerator<Item[]> {
    const include = this.included(type, edges);
    for await (const page of this.listedPages(type, state, include))
      yield page.map(({ item }) => item);
  }

  // The same in every state, each with its tags where they are asked for.
  taggedPages(type: string, withTags: boolean): AsyncGenerator<TaggedRow[]> {
    const include = withTags ? "metadata" : this.included(type, false);
    return this.listedPages(type, "any", include);
  }

  private async *listedPages(
    type: string,
    state: "any" | "active",
    include: "edges" | "metadata" | "edges,metadata" | undefined,
  ): AsyncGenerator<TaggedRow[]> {
    const reads = this.types?.reads(type) ?? [type];
    const tagged = include?.includes("metadata") === true;
    let page: TaggedRow[] = [];
    for (const read of reads)
      for await (const { item: raw, tags } of this.raw.walkOwnRows(
        read,
        state,
        include,
      )) {
        // One of a type below the target is listed with it, and again as its own.
        if (raw.type !== read && reads.includes(raw.type)) continue;
        page.push({
          item: this.seen(raw, tagged ? tags : undefined),
          raw,
          tags,
        });
        if (page.length < listingPage) continue;
        yield await this.siftedPage(type, page);
        page = [];
      }
    if (page.length > 0) yield await this.siftedPage(type, page);
  }

  // Only a row with no `source_id` can be a copy, and what tells it apart is
  // every row under its link, which other pages may hold.
  private async siftedPage(
    type: string,
    rows: readonly TaggedRow[],
  ): Promise<TaggedRow[]> {
    const links = rows.flatMap(({ item }) =>
      typeof item.source_id === "string"
        ? []
        : (this.types?.linkBy(item) ?? []),
    );
    if (links.length > 0) await this.lookup(type, { links });
    return this.siftedRows(rows);
  }

  private async siftedRows(rows: readonly TaggedRow[]): Promise<TaggedRow[]> {
    const items = await this.sifted(rows.map(({ item }) => item));
    return rows.map((row, at) => ({ ...row, item: items[at] ?? row.item }));
  }

  // Subtypes included, each under its own name.
  async countRows(
    types: readonly string[],
    source: string,
    state: string,
  ): Promise<Readonly<Record<string, number>>> {
    const { data, error, response } = await this.client.GET("/items/stats", {
      params: { query: { by: "type", type: types.join(","), source, state } },
    });
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async taggedRows(type: string): Promise<TaggedRow[]> {
    const rows: TaggedRow[] = [];
    for await (const { item: raw, tags } of this.walkReads(
      type,
      "any",
      "metadata",
    ))
      rows.push({ item: this.seen(raw, tags), raw, tags });
    return this.siftedRows(rows);
  }

  private async *walkReads(
    type: string,
    state: "any" | "active",
    include: "edges" | "metadata" | "edges,metadata" | undefined,
    first?: number,
  ): AsyncGenerator<{ item: Item; tags: string[] }> {
    for (const read of this.types?.reads(type) ?? [type])
      yield* (this.types === undefined ? this : this.raw).walkOwnRows(
        read,
        state,
        include,
        first,
      );
  }

  private async *walkOwnRows(
    type: string,
    state: "any" | "active",
    include: "edges" | "metadata" | "edges,metadata" | undefined,
    first = listingPage,
    only: { tags?: string; filter?: string } = {},
  ): AsyncGenerator<{ item: Item; tags: string[] }> {
    const walk = pages(async (cursor) => {
      const { data, error, response } = await this.client.GET("/items", {
        params: {
          query: {
            type,
            state,
            ...(include !== undefined && { include }),
            ...only,
            limit:
              cursor === undefined ? Math.min(first, listingPage) : listingPage,
            ...(cursor !== undefined && { cursor }),
          },
        },
      });
      if (data === undefined) throw refusal(response, error);
      return data;
    });
    // A page asked for without `include` carries bare items.
    for await (const row of walk)
      yield "item" in row
        ? { item: row.item, tags: row.metadata.tags }
        : { item: row, tags: [] };
  }

  // A filter names at most ten targets joined by `OR`, so many targets are
  // first sought in a listing of the edge type, given up once it takes as many
  // pages as the filters would take requests (never over twice the cheaper
  // read). An inbound filter names one target, since a row's inbound edges are
  // not listed with it.
  async connectedTo(
    type: string,
    edgeType: string,
    targetIds: readonly string[],
    inbound = false,
    state: "active" | "any" = "active",
  ): Promise<Map<string, Item[]>> {
    if (this.types !== undefined) {
      const merged = new Map<string, Item[]>(targetIds.map((id) => [id, []]));
      for (const read of this.types.reads(type)) {
        const found = await this.raw.connectedTo(
          read,
          edgeType,
          targetIds,
          inbound,
          state,
        );
        for (const [target, rows] of found)
          merged.get(target)?.push(...rows.map((row) => this.seen(row)));
      }
      return merged;
    }
    const found = new Map<string, Item[]>(targetIds.map((id) => [id, []]));
    if (found.size === 0) return found;
    const groups = filterGroups(
      [...found.keys()],
      inbound ? 1 : filterConditions,
      (id) => edgeCondition(inbound, edgeType, id),
    );
    const listed =
      groups.length < 2
        ? undefined
        : await this.edgesOfType(edgeType, groups.length);
    if (listed !== undefined) {
      const pairs = listed.flatMap((edge) => {
        const [target, row] = inbound
          ? [edge.from_id, edge.to_id]
          : [edge.to_id, edge.from_id];
        return found.has(target) ? [{ target, row }] : [];
      });
      const rows = new Map(
        (
          await this.lookup(type, {
            ids: [...new Set(pairs.map((p) => p.row))],
          })
        ).data
          .filter(
            (row) =>
              row.type === type && (state === "any" || row.state === "active"),
          )
          .map((row) => [row.id, row] as const),
      );
      for (const { target, row } of pairs) {
        const item = rows.get(row);
        if (item !== undefined) found.get(target)?.push(item);
      }
      return found;
    }
    for (const group of groups) {
      const walk = pages(async (cursor) => {
        const { data, error, response } = await this.client.GET("/items", {
          params: {
            query: {
              type,
              state,
              filter: group
                .map((id) => edgeCondition(inbound, edgeType, id))
                .join(" OR "),
              ...(group.length > 1 && { include: "edges" }),
              limit: listingPage,
              ...(cursor !== undefined && { cursor }),
            },
          },
        });
        if (data === undefined) throw refusal(response, error);
        return data;
      });
      for await (const listed of walk) {
        const row: Item = { ...("item" in listed ? listed.item : listed) };
        const block = row.edges?.[edgeType];
        Reflect.deleteProperty(row, "edges");
        const held =
          group.length === 1
            ? group
            : [
                ...(block?.data ?? []),
                ...(block === undefined || block.next_cursor === null
                  ? []
                  : await this.moreEdges(row.id, edgeType, block.next_cursor)),
              ]
                .map((edge) => edge.to_id)
                .filter((target) => group.includes(target));
        for (const target of new Set(held)) found.get(target)?.push(row);
      }
    }
    return found;
  }

  async lookup(
    type: string,
    by:
      | { links: readonly string[]; fresh?: Fresh }
      | NaturalKeys
      | { ids: readonly string[] },
  ): Promise<{ data: Item[]; tombstones: Tombstone[] }> {
    if (this.types !== undefined) return this.lookupMapped(type, by);
    const keys =
      "links" in by ? by.links : "ids" in by ? by.ids : by.source_ids;
    const found: { data: Item[]; tombstones: Tombstone[] } = {
      data: [],
      tombstones: [],
    };
    for (let at = 0; at < keys.length; at += lookupCap) {
      const page = keys.slice(at, at + lookupCap);
      const { data, error, response } = await this.client.POST(
        "/items/lookup",
        {
          body: {
            type,
            ...("links" in by
              ? { links: page }
              : "ids" in by
                ? { ids: page }
                : { source: by.source, source_ids: page }),
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      found.data.push(...data.data);
      found.tombstones.push(...data.tombstones);
    }
    return found;
  }

  // Answers the named tombstones as they then stand.
  async settleTombstones(
    type: string,
    by:
      | { links: readonly string[] }
      | { source: string; source_ids: readonly string[] },
    at: string,
  ): Promise<Tombstone[]> {
    const found: Tombstone[] = [];
    if (this.types !== undefined) {
      for (const read of this.types.reads(type)) {
        // A link's tombstone names no source, so a target that is not the
        // connector's own type settles none by link: its natural key does.
        if ("links" in by && read !== type) continue;
        found.push(...(await this.raw.settleTombstones(read, by, at)));
      }
      return found;
    }
    const keys = "links" in by ? by.links : by.source_ids;
    for (let from = 0; from < keys.length; from += lookupCap) {
      const page = keys.slice(from, from + lookupCap);
      const { data, error, response } = await this.client.POST(
        "/items/tombstones",
        {
          body: {
            type,
            settled_at: at,
            ...("links" in by
              ? { links: page }
              : { source: by.source, source_ids: page }),
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      found.push(...data.data);
    }
    return found;
  }

  async transition(
    id: string,
    state: "active" | "archived",
    version?: number,
  ): Promise<Item> {
    const { data, error, response } = await this.client.POST(
      "/items/{id}/transition",
      {
        params: { path: { id } },
        body: { state },
        ...(version !== undefined && {
          querySerializer: () => `version=${String(version)}`,
        }),
      },
    );
    if (data === undefined) throw refusal(response, error);
    this.landed.writes += 1;
    return this.seen(data.item);
  }

  // Both at the version read, which a trash leaves as it was.
  async trash(id: string, version: number): Promise<void> {
    const { error, response } = await this.client.DELETE("/items/{id}", {
      params: { path: { id }, query: { version } },
    });
    if (!response.ok) throw refusal(response, error);
    this.landed.writes += 1;
  }

  async purge(id: string, version: number): Promise<void> {
    const { error, response } = await this.client.POST("/items/{id}/purge", {
      params: { path: { id }, query: { version } },
    });
    if (!response.ok) throw refusal(response, error);
    this.landed.writes += 1;
  }

  async item(id: string, includeWriter = false): Promise<Item | undefined> {
    const { data, error, response } = await this.client.GET("/items/{id}", {
      params: {
        path: { id },
        ...(includeWriter && { query: { include: "writer", state: "any" } }),
      },
    });
    if (response.status === 404) return undefined;
    if (data === undefined) throw refusal(response, error);
    return this.seen(data.item, data.metadata.tags);
  }

  async tags(id: string): Promise<string[] | undefined> {
    const { data, error, response } = await this.client.GET("/items/{id}", {
      params: { path: { id } },
    });
    if (response.status === 404) return undefined;
    if (data === undefined) throw refusal(response, error);
    return data.metadata.tags;
  }

  async tagged(id: string): Promise<TaggedRow | undefined> {
    const { data, error, response } = await this.client.GET("/items/{id}", {
      params: { path: { id } },
    });
    if (response.status === 404) return undefined;
    if (data === undefined) throw refusal(response, error);
    return {
      item: this.seen(data.item, data.metadata.tags),
      raw: data.item,
      tags: data.metadata.tags,
    };
  }

  async taggedMany(
    ids: readonly string[],
    includeWriter = false,
  ): Promise<Map<string, TaggedRow>> {
    const found = new Map<string, TaggedRow>();
    for (let at = 0; at < ids.length; at += bulkGetIds) {
      const { data, error, response } = await this.client.POST(
        "/items/bulk-get",
        {
          body: {
            ids: ids.slice(at, at + bulkGetIds),
            include: [
              "metadata",
              ...(includeWriter ? ["writer" as const] : []),
            ],
          },
        },
      );
      if (data === undefined) throw refusal(response, error);
      const metadata = data.metadata ?? [];
      if (metadata.length !== data.data.length)
        throw new Error("a bulk read answered without each item's metadata");
      data.data.forEach((raw, at) => {
        const tags = metadata[at]?.tags ?? [];
        found.set(raw.id, { item: this.seen(raw, tags), raw, tags });
      });
    }
    return found;
  }

  // The rows as Marfa holds them with who last wrote and moved each, less those
  // that are gone. A bulk read leaves out the bin, so `binned` are read singly.
  async withWriters(
    ids: readonly string[],
    binned: readonly string[],
  ): Promise<Item[]> {
    const found: Item[] = [];
    for (let at = 0; at < ids.length; at += bulkGetIds) {
      const { data, error, response } = await this.client.POST(
        "/items/bulk-get",
        {
          body: { ids: ids.slice(at, at + bulkGetIds), include: ["writer"] },
        },
      );
      if (data === undefined) throw refusal(response, error);
      found.push(...data.data);
    }
    for (const id of binned) {
      const item = await this.raw.item(id, true);
      if (item !== undefined) found.push(item);
    }
    return found;
  }

  async replaceTags(
    id: string,
    tags: readonly string[],
    read: readonly string[],
  ): Promise<"done" | "stale" | "gone" | { message: string }> {
    const { data, error, response } = await this.client.PUT(
      "/items/{id}/tags",
      {
        params: { path: { id } },
        body: { tags: [...tags], read_tags: [...read] },
      },
    );
    if (data !== undefined) this.landed.writes += 1;
    return written(data !== undefined, response, error);
  }

  async writeField(
    id: string,
    version: number,
    field: string,
    value: unknown,
  ): Promise<"done" | "stale" | "gone" | { message: string }> {
    const { data, error, response } = await this.client.PATCH("/items/{id}", {
      params: { path: { id } },
      body: { version, properties: { [field]: value } },
    });
    if (data !== undefined && data.acknowledged !== true)
      this.landed.writes += 1;
    return written(data !== undefined, response, error);
  }

  async versions(id: string): Promise<Version[]> {
    const walk = pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/items/{id}/versions",
        {
          params: {
            path: { id },
            query: { limit: 200, ...(cursor !== undefined && { cursor }) },
          },
        },
      );
      // An item in the bin shows none.
      if (response.status === 404) return { data: [], next_cursor: null };
      if (data === undefined) throw refusal(response, error);
      return data;
    });
    const types = this.types;
    const versions: Version[] = [];
    for await (const version of walk)
      versions.push(
        types === undefined
          ? version
          : {
              ...version,
              properties: types.view(id, version.properties),
            },
      );
    return versions;
  }

  async merge(
    id: string,
    version: number,
    properties: Record<string, unknown>,
    exact = false,
  ): Promise<Item> {
    const { data, error, response } = await this.client.PATCH("/items/{id}", {
      params: { path: { id } },
      body: {
        version,
        properties: this.types?.properties(properties, { id }) ?? properties,
        ...(exact && { version_match: "exact" }),
      },
    });
    if (data === undefined) throw refusal(response, error);
    if (data.acknowledged !== true) this.landed.writes += 1;
    this.noteLink(data.item);
    return this.seen(data.item);
  }

  // The types a log read names for these: each with the types it reads
  // through, once. The log's filter takes ten, so a caller reads in groups.
  eventTypes(types: readonly string[]): string[] {
    return [
      ...new Set(types.flatMap((type) => this.types?.reads(type) ?? [type])),
    ];
  }

  // The log from a cursor, as frames: head, retained events plus anything
  // written meanwhile, a marker, then new events.
  async events(
    types: readonly string[],
    cursor: string | undefined,
    signal: AbortSignal,
    edges: boolean,
  ): Promise<ReadableStream<Uint8Array>> {
    const { data, error, response } = await this.client.GET("/events", {
      params: {
        query: {
          type: types.join(","),
          edges: edges ? "all" : "none",
        },
        ...(cursor !== undefined && { header: { "Last-Event-ID": cursor } }),
      },
      parseAs: "stream",
      signal,
    });
    if (data === undefined || data === null) throw refusal(response, error);
    return data;
  }

  // A create names no tier: the server gives the one the owner's mapping chose
  // for the kind, the feed by default.
  async create(
    type: string,
    source: string,
    rows: readonly NewRow[],
  ): Promise<BulkResult[]> {
    const items = rows.map((row) => ({
      type: this.out(type),
      source,
      source_id: row.source_id,
      properties:
        this.types?.properties(row.properties, { type }) ?? row.properties,
      ...(row.occurred_at !== undefined && {
        occurred_at: row.occurred_at,
      }),
      ...(row.read_only_reason !== undefined && {
        read_only_reason: row.read_only_reason,
      }),
      ...(row.tags !== undefined && { tags: row.tags }),
      ...(row.edges !== undefined && { edges: row.edges }),
      version: 0,
    }));
    const { data, error, response } = await this.client.POST("/items/bulk", {
      body: { items, atomic: false },
    });
    if (data === undefined) throw refusal(response, error);
    this.landed.writes += data.results.filter(changed).length;
    for (const result of data.results) {
      const sent = items[result.index];
      if (sent !== undefined && result.id !== undefined && changed(result))
        this.noteLink({ ...sent, id: result.id }, result.outcome === "created");
    }
    return data.results;
  }

  // A repeat under the same `id` is answered with the copy as it stands, which
  // may be in the bin.
  async copyOf(
    original: Item,
    id: string,
    properties: Record<string, unknown>,
  ): Promise<Item> {
    const type = this.types?.servedAs(original.id) ?? this.out(original.type);
    const view = { ...properties };
    const link = this.types?.heldLink(type);
    if (link !== undefined) Reflect.deleteProperty(view, link);
    const { data, error, response } = await this.client.POST("/items", {
      body: {
        id,
        conflicted_copy_of: original.id,
        type,
        ...(original.tier !== undefined && { tier: original.tier }),
        occurred_at: original.occurred_at,
        properties: this.types?.properties(view, { id: original.id }) ?? view,
      },
    });
    if (data === undefined) throw refusal(response, error);
    if (data.acknowledged !== true) this.landed.writes += 1;
    return this.seen(data.item, data.metadata.tags);
  }

  // Replaces a row's properties at the version read; on a moved version the
  // server merges over what landed, shown by a jump past one. Says whether
  // Marfa found the write changed nothing.
  async update(
    id: string,
    version: number,
    properties: Record<string, unknown>,
    occurredAt: string | undefined,
    sourceId?: string,
    exact = false,
    readOnlyReason?: string | null,
  ): Promise<{ item: Item; unchanged: boolean }> {
    const { data, error, response } = await this.client.PATCH("/items/{id}", {
      params: { path: { id } },
      body: {
        version,
        properties: this.types?.properties(properties, { id }) ?? properties,
        properties_mode: "replace",
        ...(exact && { version_match: "exact" }),
        ...(occurredAt !== undefined && { occurred_at: occurredAt }),
        ...(sourceId !== undefined && { source_id: sourceId }),
        ...(readOnlyReason !== undefined && {
          read_only_reason: readOnlyReason,
        }),
      },
    });
    if (data === undefined) throw refusal(response, error);
    if (data.acknowledged !== true) this.landed.writes += 1;
    this.noteLink(data.item);
    // Marfa answers a write that leaves the item as it stood this way, and
    // writes no version for it.
    return {
      item: this.seen(data.item),
      unchanged: data.acknowledged === true,
    };
  }

  async endpoints(id: string): Promise<InboundEndpoint[]> {
    const { data, error, response } = await this.client.GET(
      "/connectors/{id}/endpoints",
      { params: { path: { id } } },
    );
    if (data === undefined) throw refusal(response, error);
    return data.data;
  }

  async pendingDeliveries(
    id: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<InboundDeliveryRow[]> {
    const rows: InboundDeliveryRow[] = [];
    const walk = pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/connectors/{id}/deliveries",
        {
          params: {
            path: { id },
            query: {
              state: "pending",
              limit: Math.min(200, limit - rows.length),
              ...(cursor !== undefined && { cursor }),
            },
          },
          signal,
        },
      );
      if (data === undefined) throw refusal(response, error);
      return data;
    });
    for await (const row of walk) {
      rows.push(row);
      if (rows.length >= limit) break;
    }
    return rows;
  }

  async deliveryBody(
    id: string,
    deliveryId: string,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const { data, error, response } = await this.client.GET(
      "/connectors/{id}/deliveries/{delivery_id}/body",
      {
        params: { path: { id, delivery_id: deliveryId } },
        parseAs: "arrayBuffer",
        signal,
      },
    );
    if (!response.ok) throw refusal(response, error);
    // A zero-length `200` is an empty body, and the client reads it as no data.
    return new Uint8Array(data ?? new ArrayBuffer(0));
  }

  // The first mark stands.
  async handled(
    id: string,
    ids: readonly string[],
    outcome: InboundOutcome,
  ): Promise<void> {
    for (let at = 0; at < ids.length; at += 200) {
      const { data, error, response } = await this.client.POST(
        "/connectors/{id}/deliveries/handled",
        {
          params: { path: { id } },
          body: { ids: ids.slice(at, at + 200), outcome },
        },
      );
      if (data === undefined) throw refusal(response, error);
    }
  }

  async hold(
    id: string,
    process: string,
    passage: Passage,
  ): Promise<
    | {
        elsewhere: false;
        until: string;
        renewed: boolean;
        ttlMs: number;
      }
    | { elsewhere: true; until: string }
  > {
    const { data, error, response } = await this.clientFor(
      this.signal,
      "whole",
      passage,
    ).POST("/connectors/{id}/hold", {
      params: { path: { id } },
      body: { process },
    });
    if (data !== undefined) {
      // A window that is no positive number would never fence a run.
      if (!Number.isFinite(data.ttl_seconds) || data.ttl_seconds <= 0) {
        throw new Refusal(
          response.status,
          "invalid_hold_window",
          `the hold answered no usable hold window (ttl_seconds ${String(data.ttl_seconds)})`,
        );
      }
      return {
        elsewhere: false,
        until: data.expires_at,
        renewed: data.renewed,
        ttlMs: data.ttl_seconds * 1000,
      };
    }
    const refused = refusal(response, error);
    const until = refused.details["expires_at"];
    if (refused.code === "connector_held" && typeof until === "string") {
      return { elsewhere: true, until };
    }
    throw refused;
  }

  async release(id: string, process: string): Promise<void> {
    const { data, error, response } = await this.clientFor(
      this.signal,
      "whole",
      { last: true },
    ).DELETE("/connectors/{id}/hold", {
      params: { path: { id }, query: { process } },
    });
    if (data === undefined) throw refusal(response, error);
  }

  async connectorState(id: string): Promise<unknown> {
    const { data, error, response } = await this.client.GET(
      "/connectors/{id}/state",
      { params: { path: { id } } },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  async putConnectorState(
    id: string,
    process: string,
    state: Record<string, unknown>,
    problems: Record<string, string>,
  ): Promise<string> {
    const intended = JSON.parse(JSON.stringify({ state, problems })) as {
      state: Record<string, unknown>;
      problems: Record<string, string>;
    };
    const { data, error, response } = await this.client.PUT(
      "/connectors/{id}/state",
      { params: { path: { id } }, body: { process, ...intended } },
    );
    if (data === undefined) throw refusal(response, error);
    if (
      !isDeepStrictEqual(data.state, intended.state) ||
      !isDeepStrictEqual(data.problems, intended.problems)
    ) {
      throw new Error(
        "invalid state acknowledgment; restart before writing again",
      );
    }
    return data.updated_at;
  }

  async lookupAgreements(
    id: string,
    itemIds: readonly string[],
  ): Promise<{
    data: AgreementRead[];
    purged: { item_id: string; link: string }[];
  }> {
    const { data, error, response } = await this.client.POST(
      "/connectors/{id}/agreements/lookup",
      { params: { path: { id } }, body: { item_ids: [...itemIds] } },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }

  // Those a restore brought too, which the lookup leaves out.
  purgedLinks(id: string, signal: AbortSignal): AsyncIterable<PurgedLink> {
    return pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/connectors/{id}/agreements/purged",
        {
          params: {
            path: { id },
            query: {
              limit: agreementsPage,
              ...(cursor !== undefined && { cursor }),
            },
          },
          signal,
        },
      );
      if (data === undefined) throw refusal(response, error);
      return data;
    });
  }

  agreements(
    id: string,
    signal: AbortSignal,
    { waiting = false }: { waiting?: boolean } = {},
  ): AsyncIterable<AgreementRead> {
    return pages(async (cursor) => {
      const { data, error, response } = await this.client.GET(
        "/connectors/{id}/agreements",
        {
          params: {
            path: { id },
            query: {
              ...(waiting && { waiting: true as const }),
              limit: agreementsPage,
              ...(cursor !== undefined && { cursor }),
            },
          },
          signal,
        },
      );
      if (data === undefined) throw refusal(response, error);
      return data;
    });
  }

  async writeAgreements(
    id: string,
    process: string,
    set: readonly {
      item_id: string;
      waiting: boolean;
      record: object;
      link?: string;
    }[],
    clear: readonly string[],
  ): Promise<{ written: number; cleared: number; skipped: string[] }> {
    const { data, error, response } = await this.client.POST(
      "/connectors/{id}/agreements",
      {
        params: { path: { id } },
        body: {
          process,
          set: set.map((entry) => ({
            ...entry,
            record: entry.record as Record<string, unknown>,
          })),
          clear: [...clear],
        },
      },
    );
    if (data === undefined) throw refusal(response, error);
    return data;
  }
}
