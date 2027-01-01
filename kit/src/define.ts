import type { components } from "@withmarfa/client";
import type { AccessToken } from "./access-token.js";
import type { ConfirmedDeletes, DeleteBatch } from "./holds.js";
import type { TableReport, TableRow, TableRowRead } from "./tables.js";

/**
 * The start check compares it as the server stores it: a format that is a
 * field type of its own (`url`) counts as that type, `required` as flags.
 */
export type TypeDefinition = components["schemas"]["TypeDefinitionInput"];

export type Item = components["schemas"]["Item"];
export type Tombstone = components["schemas"]["Tombstone"];

export type FieldPolicy = "mirror" | "sync" | "observe";

export interface Archiving {
  /** Whether the row holds the field's last agreed value; false with no agreement. */
  readonly agrees: (field: string) => boolean;
}

export interface RowPolicy {
  /** False leaves the row and its agreement alone. */
  readonly owned?: boolean;
  /** Mirror puts local edits back, sync carries them, observe keeps them uncarried. */
  readonly fields?: Readonly<Record<string, FieldPolicy>>;
  /** Preserve schedules divergent mutable values; hold seeds missing fields, no outbound edit. */
  readonly firstAgreement?: "preserve" | "hold";
  /**
   * Keeps what the row holds against the entry, agreed and never sent. `true`
   * takes over a row another rule held: its state, and the fields, tags and
   * favorite changed since agreed. Entry only.
   *
   * A list names fields, `tags` and `favorite`, each kept where nothing is
   * agreed or the vendor says something new. An edit made in Marfa since they
   * were agreed is still sent.
   */
  readonly adopt?: true | readonly string[];
}

/**
 * A shipped connection type runs under the instance's own `cascade_on_delete`,
 * whatever is declared here. A custom type orphans.
 */
export type ConnectionDefinition =
  components["schemas"]["EdgeTypeRegistrationRequest"];

export interface Target {
  readonly type: string;
  /** The row's link, or its natural key where the type names none. */
  readonly id: string;
  /**
   * Where the row comes among the target's members, as the edge's `position`;
   * left out, the edge keeps its own. Only where the edge type has a `position`
   * number, such as `in-collection`; otherwise, or when not a finite number,
   * the entry is not written and a condition names it.
   */
  readonly position?: number;
}

export interface FileSource {
  readonly key: string;
  /** A stream is uploaded as it is read, never held whole. Open a new one each time: a refused upload loads it again. */
  readonly load: (signal: AbortSignal) => Promise<{
    bytes: Uint8Array | ReadableStream<Uint8Array>;
    mime_type: string;
  }>;
}

/** A row at the other end of a connection, with the edge's `position`: `null` where it has none. */
export type Placed = Item & { readonly position: number | null };

export interface Connected {
  readonly added: readonly Placed[];
  readonly removed: readonly Item[];
  /**
   * Connections whose `position` changed in Marfa since the vendor last had
   * it, with the new one, never added and removed. A position here or in
   * `added` orders the row only against the target's current order in Marfa,
   * so read that whole with `context.members`.
   */
  readonly moved: readonly {
    readonly item: Item;
    readonly position: number | null;
  }[];
}

export type SettingKind = "text" | "number" | "boolean" | "choice";

/**
 * A setting as the plugin's manifest declares it. `name` matches
 * `^[a-z][a-z0-9_]*$`, at most 64 characters; `label` is 1 to 100. A secret is
 * `text` with no `default`, and is kept out of every log line and report.
 * `multiline` is for a `text` setting whose value spans lines, such as a PEM key.
 *
 * `choices` only for `choice`. A required setting fails the start when unset.
 */
export interface Setting {
  readonly name: string;
  readonly label: string;
  readonly kind: SettingKind;
  readonly secret?: boolean;
  readonly multiline?: boolean;
  readonly default?: string | number | boolean;
  readonly required?: boolean;
  readonly choices?: readonly string[];
}

export type SettingsDeclaration = readonly Setting[];

/**
 * Sign-in through Marfa, which keeps the token as the third setting named.
 * Marfa may answer the client secret and the token as `null` while saying
 * each is set, so `ctx.env` can hold `undefined` for both.
 */
export interface SignIn {
  readonly kind: "oauth2";
  readonly provider: "google";
  readonly scopes: readonly string[];
  readonly clientIdSetting: string;
  readonly clientSecretSetting: string;
  readonly tokenSetting: string;
}

type ValueOfKind<K extends SettingKind> = K extends "boolean"
  ? boolean
  : K extends "number"
    ? number
    : string;

/** An unset setting reads as its default, or `undefined` with none. */
export type SettingValues<S extends SettingsDeclaration> = {
  readonly [Declared in S[number] as Declared["name"]]: Declared extends
    | { readonly required: true }
    | { readonly default: string | number | boolean }
    ? ValueOfKind<Declared["kind"]>
    : ValueOfKind<Declared["kind"]> | undefined;
};

export interface Entry {
  /** Unique within the connector's source, the vendor account included. */
  source_id: string;
  /** An absent or `null` property is cleared on a write; an `onChange` answer changes only those it names. */
  properties: Readonly<Record<string, unknown>>;
  /**
   * Fields whose value the connector doesn't have this time. Each keeps what Marfa
   * holds, as does a target whose template reads one.
   */
  keep?: readonly string[] | undefined;
  occurred_at?: string | undefined;
  /** When the vendor last changed the entry, always by one clock for one row: where Marfa also changed, the later wins and no time loses. */
  changed_at?: string | undefined;
  /**
   * The links (or `source_id`s) the row was known by before the vendor moved
   * it, newest first. Name them while any row may be held under them (a binned
   * row keeps its old key, a purged one its tombstone), or a new row is made.
   */
  movedFrom?: string | readonly string[] | undefined;
  /** Every connection of each type named, as the vendor holds them; a type left out stays. A target not yet in Marfa connects once it arrives. */
  connections?: Readonly<Record<string, readonly Target[]>> | undefined;
  /** A file-type row's bytes, uploaded as `blob_ref` and `mime_type` (list both in `fields`); loaded only when `key` changes. */
  file?: FileSource | undefined;
  /** Every tag the vendor holds, where the kind declares `tags`. Left out, tags stay; `[]` means none. */
  tags?: readonly string[] | undefined;
  /** Whether the vendor holds it as a favorite, where the kind declares `favorite`. Left out, it stays. */
  favorite?: boolean | undefined;
  /**
   * Why a person can't change the row in Marfa, shown beside it; left out, the row is not read only.
   * Written only on a row of the connector's own source. Blank text or more than 500 characters
   * leaves the mark as it stands and raises a condition.
   */
  readOnlyReason?: string | undefined;
}

export interface State {
  get(key: string): unknown;
  /** Kept only if every write in the run lands or is set aside, as `upsert` says. */
  set(key: string, value: unknown): void;
  /**
   * Kept at the end of the run even where a write did not land or the run
   * failed later. Only for a value worked out from a whole read of the vendor,
   * never one that holds only once this run's writes land.
   */
  setFromRead(key: string, value: unknown): void;
}

/** A scope advances only after its row and connection intent is acknowledged. */
export type CheckpointResult =
  | { committed: true }
  | {
      committed: false;
      reason:
        | "row-refused"
        | "connection-unresolved"
        | "scope-overlap"
        | "state-oversized";
      /** Marfa's refusal, where it refused every row of an upsert with `page` alike. */
      refusal?: string;
    };

export interface CheckpointState {
  /** A detached value from the last acknowledged state. */
  get(key: string): unknown;
  /** Await before starting dependent work. Only during a full read. Throws once a request of the run has given up on Marfa's limit. */
  checkpoint(key: string, value: unknown): Promise<CheckpointResult>;
}

export type JsonValue =
  | null
  | string
  | number
  | boolean
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type InboundEntry = Omit<Entry, "file" | "properties"> & {
  readonly properties: Readonly<Record<string, JsonValue>>;
};

/** A row Marfa refused and the kit set aside, as the connector last gave it. */
export interface Waiting extends InboundEntry {
  /** What `archive` takes: the link value, or the `source_id` for a type with no link. */
  readonly key: string;
  readonly type: string;
  /** False where the kit kept no more than the key: the connector must send the row again before it can land. */
  readonly whole: boolean;
}

/** What Marfa holds, with what it may hold later. Compare both with what the vendor lists, and `archive` what it deleted. */
export interface HeldRows {
  readonly rows: Item[];
  /** The rows of the type that Marfa refused, whether or not it holds an earlier version. */
  readonly waiting: readonly Waiting[];
}

export interface ScopedUpsertOptions {
  /** The entries are one page of the scope's read: Marfa refusing every row alike stops the scope's checkpoints and does not throw. */
  readonly page?: boolean;
}

export type ScopedRunContext<E extends SettingsDeclaration> = Omit<
  RunContext<E>,
  "state" | "forScope" | "upsert"
> & {
  readonly state: CheckpointState;
  readonly upsert: (
    type: string,
    entries: readonly Entry[],
    options?: ScopedUpsertOptions,
  ) => Promise<void>;
};

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  /**
   * Something lasting across runs, such as a feed that stopped answering. Raise
   * it on every run that holds it; only a successful scheduled run that reaches
   * its check without raising it clears it.
   */
  condition(key: string, message: string): void;
  /** Keeps conditions whose checks this run skipped, by key or literal prefix; `exceptKeys` subtracts from prefix matches only. Raises nothing. */
  unreached(selectors: {
    keys?: readonly string[];
    prefixes?: readonly string[];
    exceptKeys?: readonly string[];
  }): void;
}

/** Redacts a run-time value from every log and report; throws under 8 characters. */
export type Secret = (value: string) => void;

export interface RunContext<E extends SettingsDeclaration> {
  /** Acknowledges a vendor retry deadline before waiting; restart honors it. */
  readonly waitUntil: (retryAt: string) => Promise<void>;
  /**
   * A fresh access token for the provider the connector's `signIn` names, kept
   * out of the log. Throws `AccessTokenRefused` where Marfa will not give one.
   */
  readonly accessToken: () => Promise<AccessToken>;
  /** Detached snapshots of unresolved writes; a definitively rejected request does not block inbound reconciliation. */
  readonly pendingOutbound: () => readonly OutboundIntent[];
  readonly env: SettingValues<E>;
  /**
   * Aborts on a stop, or when the run's hold can no longer be trusted (five
   * sixths of the hold window after the last renewal, possibly one second).
   *
   * Hand it to every vendor call: one that ignores it can outlast the hold, and
   * what it did at the vendor cannot be fenced or undone, though later writes to
   * Marfa are refused.
   */
  readonly signal: AbortSignal;
  readonly state: State;
  /** Binds a serial read scope; unfinished scopes sharing an item cannot checkpoint. */
  readonly forScope: (scope: string) => ScopedRunContext<E>;
  readonly log: Log;
  readonly secret: Secret;
  /**
   * What to fetch, by type: the ids deliveries named and the links of rows with
   * a change waiting. Leave any sync cursor alone, since the rest was not read.
   * `undefined` means everything, as on the schedule, and on a run for a change
   * in Marfa where `readsOnCarry` is `true`.
   */
  readonly hints: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /**
   * Whether this is the scheduled run, or the one `changed` starts in its place.
   * Work that grows with the account belongs in it alone: a look can start the others every ten seconds.
   */
  readonly scheduled: boolean;
  /**
   * The rows with a change to send, or whose last change got no answer, by type, named as `hints` names them, for a run that can't read everything.
   * It leaves out each row this run already handed over and each whose change the vendor refused and that stands.
   */
  readonly unsent: () => Promise<ReadonlyMap<string, ReadonlySet<string>>>;
  /**
   * Says that this run, asked for everything, didn't read a type, or the rows of it that `which` names by the vendor's id or answers `true` for.
   * The kit then sends no edit of such a row, its tags, favorite and connections included, unless the run hands the row over or the kind has `comparesBeforeWrite`. The edit waits for a run that reads it.
   * Where a run for everything says nothing of a row, and names it neither here nor in `stillThere`, a change to it that got no answer counts as one the vendor didn't take.
   * Read what this names by its ID in a later run: such a change isn't settled before.
   *
   * A function is asked once the run has read. Give it before the read, and have it answer from what was read whole, so that a read that stops short needs no call of its own.
   */
  readonly unread: (
    type: string,
    which?: Iterable<string> | ((row: Pick<Item, "properties">) => boolean),
  ) => void;
  /**
   * Says that the vendor still has these, by the keys `archive` takes, for what a run finds there and doesn't upsert.
   * Each leaves the archives a kind with `holdArchives` holds, as an upsert of it would, unless `archive` names it later in the run.
   * Name only what the vendor answered with in this run: a key taken out is archived only once `archive` names it again.
   * It writes nothing: a row already archived comes back only with an upsert.
   */
  readonly stillThere: (type: string, keys: Iterable<string>) => void;
  /** Of these keys, those `archive` named that a kind with `holdArchives` holds and has not archived, so the vendor need not be asked again. */
  readonly archivesHeld: (
    type: string,
    keys: readonly string[],
  ) => ReadonlySet<string>;
  /**
   * A row Marfa refuses for its values is set aside with a condition that names
   * it, so `state` and `checkpoint` still move past it.
   */
  readonly upsert: (type: string, entries: readonly Entry[]) => Promise<void>;
  /** The rows of the type that are set aside, as `held` answers them, without a read of Marfa. */
  readonly waiting: (type: string) => readonly Waiting[];
  /** A trashed row is left alone; one archived here returns when the vendor sends it again. */
  readonly archive: (
    type: string,
    keys: readonly string[],
    options?: ArchiveOptions,
  ) => Promise<void>;
  /**
   * Trashes, then purges, the rows under these keys, only for content the vendor withdrew, never for what it no longer lists.
   * A row someone else changed in Marfa stays in the bin and raises a condition; one whose state a person or another app moved is put in the bin as well, and its purge is refused; one a person restored from the kit's own trash is left.
   * A run purges at most 1,000 rows; the rest raise `purges-waiting` and wait for a later run that names them again.
   * A kind that holds its archives holds these with them.
   */
  readonly purge: (type: string, keys: readonly string[]) => Promise<void>;
  /**
   * Sets derived fields on the rows under these keys where the vendor's answer
   * is not to hand. A binned row is left and takes the value on return.
   *
   * `when` names fields the derive does not write and the values a row must
   * hold, checked on the version written (such as the picture address a
   * thumbnail came from); any other row is left.
   */
  readonly derive: (
    type: string,
    keys: readonly string[],
    values: Readonly<Record<string, unknown>>,
    options?: { readonly when?: Readonly<Record<string, unknown>> },
  ) => Promise<void>;
  /**
   * `rows` lists connected rows the vendor has been told about. It is empty
   * for a missing target. A target in the bin still answers. `rows: "all"`
   * answers every active connected row, whoever wrote it and whether or not this
   * process holds an agreement for it.
   *
   * `waiting` lists refused entries that name the target, even if it is missing.
   *
   * `state: "any"` adds archived and trashed rows.
   *
   * Connections a run names are written when it ends, so they show from the
   * next run, and a row this run moves elsewhere is left out now.
   *
   * `undefined` where the owner's mapping dropped the connection or turned off
   * the kind at either end: which rows it would hold is not known, so none of
   * them may be taken as gone.
   */
  readonly linked: (
    type: string,
    connection: string,
    target: Target,
    options?: { rows?: "told" | "all"; state?: "active" | "any" },
  ) => Promise<HeldRows | undefined>;
  /** `linked` for many targets of one type, keyed by id (empty where none), in a few requests. */
  readonly linkedEach: (
    type: string,
    connection: string,
    targets: { type: string; ids: readonly string[] },
    options?: { rows?: "told" | "all"; state?: "active" | "any" },
  ) => Promise<ReadonlyMap<string, HeldRows> | undefined>;
  /**
   * Whether the owner's mapping dropped this connection of the type, because
   * the edge type does not take the type one of its ends lands on, or turned off
   * the type or every type it reaches. Throws for a connection the type does not
   * declare.
   */
  readonly drops: (type: string, connection: string) => boolean;
  /**
   * Of the natural keys (vendor IDs for a linked type) asked, those whose rows
   * have an agreement: active, archived or trashed, never missing, purged or
   * manually assigned without an agreement. Proves an imported identity, not that the vendor still has it.
   */
  readonly known: (
    type: string,
    keys: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /**
   * The type's active rows that carry a link value (or, with no link, were
   * written under the connector's source), whether or not the vendor was told.
   * Connections a run names show from the next run.
   *
   * - `state: "any"` adds same-source rows without a link, archived and trashed
   *   included.
   * - `includeUnlinked` adds visible rows from other sources without a link or
   *   natural key.
   * - The owner's items on a mapped kind's target are listed only where the
   *   mapping sets `owner_items` and they sync.
   * - `edges` reads each row's outbound edges (`Item.edges`, the first page per
   *   type), in pages of 500 rows.
   * - `most` stops at that many rows, the newest made first.
   */
  readonly held: (
    type: string,
    options?: {
      state: "any" | "active";
      includeUnlinked?: boolean;
      edges?: boolean;
      most?: number;
    },
  ) => Promise<HeldRows>;
  /**
   * The rows `held` answers, in pages of up to 500, each row with its own columns
   * and, of its properties, only `fields`. No page stays in memory once the next
   * is asked for, so use it for a type that may hold many rows.
   *
   * - A read that fails throws, so a walk that ends has read every row. Walk
   *   again from the start after a failure.
   * - The run may write between pages. Each row comes once, as it stands when
   *   its page is read, and one made during the walk may be left out.
   * - An owner's item on a mapped kind's target is never among them, whatever the
   *   mapping's `owner_items`.
   * - A kind that is off has no page.
   */
  readonly heldPages: (
    type: string,
    options: {
      fields: readonly string[];
      state?: "any" | "active";
      edges?: boolean;
    },
  ) => AsyncIterable<Item[]>;
  /** Fresh identity evidence, no agreement needed, every item state and purge tombstones. A failed read throws and never proves absence. */
  readonly inspect: (
    type: string,
    by: { links: readonly string[] } | { source_ids: readonly string[] },
  ) => Promise<{ items: Item[]; tombstones: Tombstone[] }>;
  /**
   * The fields the kit writes now: declared `fields` less any the key may not
   * add to the server's type, until a later scheduled run finds them added. It
   * changes between runs, so a delta reader must include it in its full-read
   * marker, with a mark of the owner's mapping where that moves the fields.
   */
  readonly written: (type: string) => readonly string[];
  /**
   * Rows of the tables the types declare, on the connector's items, named by
   * link or `source_id` as `linked` names a target. A binned item's rows are
   * left alone, and nothing is written for an item Marfa lacks, so upsert it
   * first.
   *
   * Each call reports the server's refusal of a row (a value over `max_length`),
   * also raised as a condition while the rest is written.
   */
  readonly tables: Tables;
}

export interface Tables {
  put(
    type: string,
    key: string,
    table: string,
    rows: readonly TableRow[],
  ): Promise<TableReport>;
  /** Sets the named columns, keeping the rest; a row the table lacks is refused. `null` clears. */
  patch(
    type: string,
    key: string,
    table: string,
    rows: readonly TableRow[],
  ): Promise<TableReport>;
  /** Deletes the rows with these keys; a row already gone is counted absent. */
  remove(
    type: string,
    key: string,
    table: string,
    rowKeys: readonly string[],
  ): Promise<TableReport>;
  /** Makes the table hold exactly these rows, writing only what differs; a repeat writes nothing. */
  replace(
    type: string,
    key: string,
    table: string,
    rows: readonly TableRow[],
  ): Promise<TableReport>;
  /** The table's rows, or `undefined` where unreadable: no such item, it is binned, or the server's type lacks the table. */
  read(
    type: string,
    key: string,
    table: string,
  ): Promise<readonly TableRowRead[] | undefined>;
}

export type ChangeKind =
  "created" | "updated" | "restored" | "archived" | "trashed" | "purged";

export interface Change {
  readonly kind: ChangeKind;
  /** Where the owner's items sync, one of them, whose `source` and `source_id` are not the connector's. */
  readonly item: Item;
  /** Set in `preflight` only: the links of the rows that went to the bin with this one and were purged since, less any whose purge Marfa's log no longer shows. */
  readonly purgedWith?: readonly string[];
  /**
   * Fields changed in Marfa and not yet carried, read-only fields and the link
   * excluded; empty for a trash or purge. A field whose later value from the
   * vendor Marfa refuses is left out, and `item` holds that value, except in a
   * change of the tags or the favorite alone.
   */
  readonly changed: ReadonlySet<string>;
  /**
   * For each field in `changed`, the value the vendor held when the two sides
   * last agreed, or the row's where Marfa's history doesn't hold that, `null`
   * for none: diff the person's edit against it. `holdIfMoved` tells whether
   * the vendor changed the item since.
   *
   * Set only on a kind with `agreedBase`. A field is left out where Marfa's
   * version history holds neither value. Absent for a create, where
   * `made` is set, and where `changed` is empty.
   *
   * A trash has it only where it overtook an edit in Marfa of a field in the
   * kind's `merges`, and without that field (`null` for none), so keep no such
   * value of `item` for a restore.
   */
  readonly agreed?: Readonly<Record<string, JsonValue>>;
  /**
   * When a create or remake was first sent, so the vendor may hold what it
   * made: look there before making another, or delete it.
   *
   * A trash or purge has it only where it overtakes one in the outbound journal.
   * A trash also has it where a create never linked its row, and goes with no
   * link even if the row has one since.
   *
   * It may be long ago, so a match can belong to another row, which `setLink`
   * refuses.
   */
  readonly attempted?: string;
  /**
   * For a create that made and linked the vendor's object but did not return:
   * when it was first sent. Nothing was agreed, so `changed` holds every field
   * the vendor has not sent back, though it holds what the create sent: send a
   * field only if it differs from the vendor's object. Absent once carried.
   */
  readonly made?: string;
  readonly was?: "trashed" | "archived";
  /**
   * On a remake, that the row went to the bin with another row and came back
   * with one, and the vendor was sent no trash of it. `remake` may then answer
   * `"gone"`. Absent on a row that was restored by itself.
   */
  readonly withAnother?: true;
  /**
   * On a trash of a kind with `revive: "delivered"`, that the vendor took an
   * earlier trash of the row, or may have, where its answer was lost. Where it
   * has the item deleted, answer an entry as for that trash, or the row can no
   * longer come back.
   */
  readonly delivered?: true;
  /** On a remake, that nobody has changed the status in Marfa since the vendor last had it: `changed` names it all the same, for a vendor that starts from nothing. */
  readonly statusAsAgreed?: true;
  /**
   * What `keepBeforeTrash` kept of the vendor's object, for a restore or remake
   * of the row and for a trash sent again. Absent where nothing was kept, as
   * for a row trashed before the connector kept any, so check its shape.
   */
  readonly beforeTrash?: JsonValue;
  /** Connections made, removed or moved in Marfa since the vendor last had them, by type, each target with its agreed link. An untold target waits; a purged one is never carried. */
  readonly connections?: Readonly<Record<string, Connected>>;
  /**
   * While the vendor's refusal of an earlier change stands, a mark of it. A
   * refused write made nothing, so a repeated create takes a fresh idempotency
   * key from it; a kept key would get the refusal again.
   */
  readonly refused?: string;
  /** Read-only fields the row holds other than as agreed, where putting them back failed; none is the vendor's. */
  readonly unagreed?: ReadonlySet<string>;
  /** Per read-only connection type (the repository an issue sits in), the rows the agreed connections name, never what a person drew since. */
  readonly placement?: Readonly<Record<string, readonly Item[]>>;
  /**
   * Tags added and removed in Marfa since the vendor last had them, where the
   * kind declares `tags`. Apply to the vendor's list, never replace it. Sent in
   * a change of its own with `changed` empty; a remake lists every tag as `added`.
   */
  readonly tags?: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
  };
  /** The favorite as Marfa holds it, where it changed since the vendor had it; a remake carries it. */
  readonly favorite?: boolean;
}

export interface OutboundIntent {
  readonly token: string;
  /** Without `beforeTrash`, which the change handed to the replay has. */
  readonly change: Change;
  readonly request: JsonValue;
  readonly baseline: JsonValue;
  readonly acknowledged: boolean;
  /** The last rejected request is proven not applied; consume before retrying. */
  readonly requestNotApplied?: true;
  /** Only from `pendingOutbound`: kept without replay, so the kit skips the new inbound entries of the type of a created row that has no link; a reader that moves a cursor past them loses them. */
  readonly suspended?: true;
}

export interface OutboundJournal {
  /** A detached snapshot. */
  get(itemId: string): OutboundIntent | undefined;
  /** Detached snapshots of every write the vendor hasn't answered. */
  pending(): readonly OutboundIntent[];
  /**
   * Await the durable acknowledgment before sending the exact request; a
   * pending intent is never replaced by a newer one. Throws where the state has
   * no room for a trash's or purge's, which then waits for a later run.
   */
  save(
    change: Change,
    intent: { request: JsonValue; baseline: JsonValue },
  ): Promise<OutboundIntent>;
  /**
   * After proving a step complete, durably replace it with the next exact
   * request; the captured change stays fixed.
   *
   * A step under a trash or purge that overtakes a pending create or remake is
   * the trash's: if the row is restored before acknowledgment, `get` returns
   * the create or remake again with its own request and token.
   */
  advance(
    itemId: string,
    token: string,
    intent: { request: JsonValue; baseline: JsonValue },
  ): Promise<OutboundIntent>;
  /** Durably consumes known-not-applied evidence before retrying. */
  prepareRetry(itemId: string, token: string): Promise<void>;
  /**
   * Keeps confirmed success before returning; recovery settles the captured
   * change without repeating HTTP, using captured values where `answer` is
   * omitted. Under an overtaking trash or purge it settles that instead. The kit
   * removes the record only after its agreement is acknowledged.
   */
  acknowledge(itemId: string, token: string, answer?: Entry): Promise<void>;
}

/**
 * `"id"` where the vendor's answer named the item that the connector links, or it
 * carries an ID or a mark that the connector gave it, and `"likeness"` where only
 * what it holds, such as its title, tells it. The kit sends no trash or purge of a
 * row linked by likeness, since a person can have made that item.
 */
export type FoundBy = "id" | "likeness";

export interface WatchContext<E extends SettingsDeclaration> {
  readonly env: SettingValues<E>;
  /** As `RunContext.accessToken` does. */
  readonly accessToken: () => Promise<AccessToken>;
  /** Aborts as `RunContext.signal` does; hand it to every vendor call. */
  readonly signal: AbortSignal;
  readonly state: State;
  readonly outbound: OutboundJournal;
  /** Acknowledges a vendor retry deadline before waiting; restart honors it. */
  readonly waitUntil: (retryAt: string) => Promise<void>;
  readonly log: Log;
  /** Something the run did that needs nothing of the owner, such as a completion it left out. Its report says so where there is room, and nothing stands after it. */
  readonly remark: (message: string) => void;
  readonly secret: Secret;
  /** Writes the vendor's id onto the link property at the change's version, retrying once if the row moved. A value another row carries is refused, naming both. */
  readonly setLink: (
    item: Item,
    value: string,
    foundBy: FoundBy,
  ) => Promise<void>;
  /**
   * Keeps an edit from replacing a field the vendor has changed since the two
   * sides last agreed, by throwing. Call it once the change is known to be one
   * to send and nothing is sent yet, and let the error through.
   *
   * The kit then settles the fields with `now`, as a read of it would, and
   * calls `onChange` once more with what is left of the change. Where the
   * vendor has changed a field again by then, the edit waits for the next run,
   * with a condition.
   *
   * `now` is the vendor's item as read just before the write, mapped as `run`
   * maps it. Name in `sends` the fields the write sends, where it leaves out
   * some of `change.changed`: only those are compared.
   *
   * It never throws for a field of `merges`, or for a create or the rest of
   * one, a trash, a purge or a change of no field.
   */
  readonly holdIfMoved: (
    change: Change,
    now: Entry,
    sends?: Iterable<string>,
  ) => void;
  /**
   * Ends a create or a remake that finds what an earlier try with no answer made,
   * by throwing. Read the item, link the row to it with `setLink`, then call this
   * with no request in between. Send nothing, and let the error through.
   *
   * The kit goes by what each try sent, what the row held then, and what both sides
   * hold now, so it brings in what somebody changed at the vendor since, and calls
   * `onChange` with what a person has changed in Marfa, as an update.
   *
   * `now` is the vendor's item as just read, mapped as `run` maps it. In `starts`,
   * name what the vendor starts an item at in each field that the create sends by a
   * request of its own once the row is linked, such as an open status.
   */
  readonly settleFound: (
    change: Change,
    now: Entry,
    starts?: Readonly<Record<string, string>>,
  ) => never;
  /**
   * Whether the row left the bin because the vendor brought it back, or the
   * row whose trash took it, and not because a person restored it.
   */
  readonly isRevived: (item: Item) => Promise<boolean>;
  /**
   * Keeps what a restore needs of the vendor's object and the row does not
   * hold, before the trash being carried is sent. `item` is the row trashed, or
   * any row in the bin, whichever change is carried.
   *
   * `now` is the object as read just before the delete, mapped as `run` maps it.
   * Give it wherever the vendor deletes for good: a restore then has what the
   * vendor changed since the two sides agreed. Without room for that, or anything
   * agreed yet, it throws, so that nothing is deleted: let the error through.
   *
   * `value` is for what no field of the row holds: a restore has it as
   * `change.beforeTrash`, even where the trash got no answer. A function is given
   * what the row has kept, and answers what takes its place, or `undefined` to
   * leave it, as where the vendor no longer shows the object as it was.
   *
   * `false` means that `value` alone was not kept: with what `now` adds, it is
   * over 8 KiB, or the row has no room for it beside what a restore adds, so
   * decline a delete the vendor cannot undo.
   */
  readonly keepBeforeTrash: (
    item: Pick<Item, "id">,
    value:
      JsonValue | ((kept?: JsonValue) => JsonValue | undefined) | undefined,
    now?: Entry,
  ) => Promise<boolean>;
  /**
   * The names of the fields and connections that the vendor changed since the two
   * sides last agreed on the row, with `tags` and `favorite`, by an entry of the
   * vendor's item as just read. The row holds an older value of each, so a delete
   * of the item loses the newer one.
   */
  readonly changedSince: (
    item: Pick<Item, "id">,
    now: Entry,
  ) => Promise<readonly string[]>;
  /**
   * As `RunContext.linked` does, for the rows whose connection ends at the one
   * being carried, which `change.connections` does not name, such as a list's
   * members. Ask under the link the row holds now, before `setLink` gives it another.
   */
  readonly linked: RunContext<E>["linked"];
  /**
   * As `RunContext.drops` does. `change.connections` and `change.placement`
   * leave a dropped connection out, which says nothing of where the row sits.
   */
  readonly drops: RunContext<E>["drops"];
  /**
   * What `change.placement` says of the changed row, for another one, such as
   * the row that a new comment is on. `undefined` where nothing is agreed.
   */
  readonly placementOf: (
    item: Pick<Item, "id" | "type">,
  ) => Promise<Change["placement"]>;
  /**
   * Every active row connected that way to the row `target` names, whoever
   * wrote it, with its `position` (`null` if none), in no set order: a list's
   * whole order in Marfa. Empty where Marfa lacks the target; a row of a type
   * the key cannot read is left out, since Marfa hides its connection.
   *
   * `undefined` where the owner's mapping dropped the connection or turned off
   * the target's kind.
   */
  readonly members: (
    connection: string,
    target: Target,
  ) => Promise<
    { readonly item: Item; readonly position: number | null }[] | undefined
  >;
  /** As `RunContext.inspect` does, such as to tell the rows a trash took with it. */
  readonly inspect: RunContext<E>["inspect"];
  /** As `RunContext.written` does: a field the row lacks is empty only if named here, and otherwise not the row's to say. */
  readonly written: RunContext<E>["written"];
}

export interface ArchiveOptions {
  /**
   * The owner confirmed deleting these at the vendor, as `confirmDeletes` asks,
   * so a kind with `holdArchives` archives them at once and does not count them.
   */
  readonly confirmed?: true;
}

export interface PreflightContext<
  E extends SettingsDeclaration,
> extends WatchContext<E> {
  /**
   * Holds the batch (raises `deletes-held` and throws) where it would delete
   * more than the limit and a quarter of a whole, or more than 100 of it,
   * cascades counted, unless `<connector>_confirm_deletes` names exactly that
   * batch: every delete of every whole and what each cascade takes.
   *
   * A confirmation passes one batch, and is spent once the vendor takes the
   * first delete of it. What is left of a held batch stays held, however few,
   * until its value is given, so call this on every run with a trash or purge
   * to send. Only from `preflight`.
   */
  readonly holdDeletes: (batch: DeleteBatch) => void;
  /**
   * Asks the owner before each named trash is sent, whatever its size: only
   * those wait, and the rest of the run goes on. A named purge is never sent.
   *
   * Raises `deletes-waiting` with the value `<connector>_confirm_deletes` takes
   * for exactly these deletes and what each takes. Once confirmed they go after
   * every other change, and not while a row `takes` names has one unsettled.
   *
   * Read what it takes again in `onChange`, and throw `Unreachable` where the
   * owner was not shown all of it.
   *
   * Name each on every run it is among the trashes or purges, except one the
   * vendor says is already gone: left out, it is sent again and settled. Throw
   * where the vendor can't say.
   *
   * Leave each out of `holdDeletes`. Throws for a row that is in neither, one
   * named twice, or a `type` with no link. Only from `preflight`.
   */
  readonly confirmDeletes: (batch: ConfirmedDeletes) => void;
}

export interface ChangedContext<E extends SettingsDeclaration> {
  /** The settings as the last run read them. */
  readonly env: SettingValues<E>;
  /** As `RunContext.accessToken` does; it aborts with `signal`. */
  readonly accessToken: () => Promise<AccessToken>;
  /** Aborts on a stop, and after the ten seconds an answer may take; hand it to every vendor call. */
  readonly signal: AbortSignal;
  readonly log: Pick<Log, "info" | "warn">;
}

export interface LocalCallback {
  readonly url: string;
  readonly callback: string;
  /** Resolves with the query of the vendor's redirect, or of the page's own form, to `callback`, from this machine's browser. */
  readonly redirected: Promise<URLSearchParams>;
  /** Throws before the redirect arrives. A browser not sent on is told at the end that setup is done or failed. The callback answers once. */
  readonly onward: (address: string) => void;
}

export interface SetupContext<E extends SettingsDeclaration> {
  readonly env: Readonly<Partial<SettingValues<E>>>;
  readonly signal: AbortSignal;
  readonly log: Pick<Log, "info" | "warn">;
  readonly secret: Secret;
  /** Resolves once the local server listens; build a page that must name the return address (a manifest's `redirect_url`) from it. */
  readonly listen: (
    page?: string | ((callback: string) => string),
  ) => Promise<LocalCallback>;
  /** Makes an inbound endpoint: its full path, shown once, and the address as the kit reaches the instance, which a vendor may need as the public one. */
  readonly endpoint: (options?: {
    label?: string;
    duplicateHeader?: string;
  }) => Promise<{ path: string; url: string }>;
}

export interface Delivery {
  readonly id: string;
  readonly endpointId: string;
  readonly receivedAt: string;
  /** In the order and case they arrived. */
  readonly headers: readonly (readonly [string, string])[];
  /** The first value, whatever its case. */
  header(name: string): string | undefined;
  readonly query: string;
  readonly body: Uint8Array;
}

export interface Hint {
  readonly type: string;
  readonly id: string;
}

/** The names of a declaration's secret settings; any name where the declaration is not a literal one. */
export type SecretSettingName<E extends SettingsDeclaration> =
  SettingsDeclaration extends E
    ? string
    : Extract<E[number], { readonly secret: true }>["name"];

export type HmacAlgorithm = "sha256" | "sha1" | "sha512";
export type HmacEncoding = "hex" | "base64";

/**
 * Lets the server check the sender's signature on the raw body at receipt and
 * decline with `202`, storing nothing, a delivery only turned-off kinds read or
 * one whose event is `unread`. A delivery whose event no list names, or that
 * repeats the event header, is stored.
 *
 * Header names are lowercased by the server. Each list holds 1 to 200
 * characters per event, with no event twice; `prefix` is at most 100.
 */
export interface InboundDeclaration<
  E extends SettingsDeclaration,
  K extends string = string,
> {
  /** The header that names a delivery's event. */
  readonly eventHeader: string;
  /** The events each kind reads, by the kind's `name`; a kind left out reads none, and a list is never empty. */
  readonly events: Readonly<Partial<Record<K, readonly string[]>>>;
  /** Events stored while any kind is on and declined once every kind is off: the ones that make a run read everything. */
  readonly whenAnyKind: readonly string[];
  /** Events no kind reads, declined whatever kinds are on; never one `events` or `whenAnyKind` names. */
  readonly unread?: readonly string[];
  readonly signature: {
    readonly header: string;
    /** What the header's value starts with before the digest, such as `sha256=`; empty for none. */
    readonly prefix: string;
    readonly algorithm: HmacAlgorithm;
    readonly encoding: HmacEncoding;
    /** The secret `text` setting that holds the sender's secret. */
    readonly secretSetting: SecretSettingName<E>;
  };
}

export interface Inbound<
  E extends SettingsDeclaration,
  K extends string = string,
> {
  /** Written to the generated `plugin.json` as `connector.inbound`; a connector that declares none leaves it out. */
  readonly declaration?: InboundDeclaration<E, K>;
  /**
   * Whether the vendor sent it, by signature. A delivery that fails or throws is
   * rejected for good, so a check that can fail for a passing reason (a network
   * call) rejects genuine ones. `signal` aborts on a stop or after ten seconds,
   * leaving the delivery for a later run.
   */
  verify(
    delivery: Delivery,
    env: SettingValues<E>,
    signal: AbortSignal,
  ): boolean | Promise<boolean>;
  /** The type and id of each thing to fetch, or `"everything"` (also what a throw means). Under `--every`, a delivery naming nothing a kind that is on reads, an empty list included, is marked processed with no run. */
  hints(delivery: Delivery): readonly Hint[] | "everything";
}

export type Direction = "in" | "out" | "both";

export interface Kind<K extends string = string> {
  /** The manifest name: lowercase snake case, unique in the connector; the generator refuses a published connector's unnamed kind. */
  readonly name?: K;
  readonly direction?: Direction;
  /** `false` ships it off (reads and writes nothing, `written` empty) until the owner enables it; published as `default_mapping.enabled`, so the owner's choice wins. */
  readonly enabled?: boolean;
  /**
   * Synchronous row ownership and field rules, re-evaluated on each concurrency
   * retry. `entry` is set for inbound writes, creates included; `item` is absent
   * for a new row; `archiving` only when about to archive, a retry included.
   * Both hold the fields of `readsBack` whatever type the row lands on.
   *
   * Unspecified rules keep the type defaults; the link stays mirrored.
   */
  readonly policy?:
    | ((
        item: Item | undefined,
        entry?: Entry,
        archiving?: Archiving,
      ) => RowPolicy)
    | undefined;
  /**
   * Fields where the row says in more detail what the entry says, such as
   * `in_progress` for open. The row's value stays where nothing is agreed, or
   * where Marfa has no change waiting and the vendor reads back a coarser word
   * of what it was sent. A name the kind doesn't declare fails the run.
   */
  readonly finer?:
    | ((
        row: Readonly<Record<string, unknown>>,
        entry: Readonly<Record<string, unknown>>,
      ) => readonly string[])
    | undefined;
  /**
   * What the vendor reads back for each status word it holds more coarsely, such
   * as `completed` for `canceled`. The row keeps its word over that one, even
   * where an answer was lost or a person's change waits.
   */
  readonly readBack?: Readonly<Record<string, string>> | undefined;
  /**
   * For items that repeat, such as a task that goes to its next date once it is
   * completed. A person completes the occurrence that the row shows.
   *
   * Where the vendor went on to another one, no completion is sent, the row takes
   * the vendor's values of `completedBy`, and the run's report says so. A date
   * that the person set as well is an edit like any other.
   *
   * `onChange` hands `holdIfMoved` the vendor's item right before the write, for
   * one that moved on since the run read it.
   */
  readonly occurrences?:
    | {
        /** Names the occurrence an entry is at, such as its date, in the words of the run's report. `undefined` for an item that doesn't repeat. */
        readonly of: (
          entry: Readonly<Record<string, unknown>>,
        ) => string | undefined;
        /** Whether the row shows the occurrence the entry is at, however a person wrote its date. The entry is whole, and the row lacks what the owner's mapping leaves out. */
        readonly isShown: (
          row: Readonly<Record<string, unknown>>,
          entry: Readonly<Record<string, unknown>>,
        ) => boolean;
        /** The fields that name the occurrence, the date itself first, such as the date and its time zone. */
        readonly dates: readonly [string, ...string[]];
        /** The fields by which the row is completed, such as the status and its time, or none for a row that isn't. One of `dates` is refused. */
        readonly completedBy: (
          row: Readonly<Record<string, unknown>>,
        ) => readonly string[];
      }
    | undefined;
  /**
   * Fields `onChange` merges, such as a list both sides add to. One changed in
   * Marfa and at the vendor is carried whichever side was later, and is no
   * conflict: merge `change.agreed`, `change.item` and the vendor's object.
   *
   * Answer with the value Marfa sent, neither the merge nor an entry without
   * the field, so the next read writes the merge to the row.
   *
   * Needs `agreedBase`, `direction: "both"` and `onChange`.
   */
  readonly merges?: readonly string[];
  /**
   * A `link_field` holds the vendor's id: every row of the type is then the
   * connector's, found by link first and natural key second, and one without a
   * value is untold.
   */
  readonly type: TypeDefinition;
  /** The properties the vendor holds; the rest are Marfa's and never touched. */
  readonly fields: readonly string[];
  /**
   * Names what the kind carries back. Change it when a new version carries rows
   * the last one did not: that run settles every row of the kind as it stands,
   * so nothing done before it is sent.
   */
  readonly carriesFrom?: string;
  /**
   * Fields never carried back: Marfa mirrors them by putting back a local
   * change. Every field of a kind not carried back is read-only, and so is the
   * link.
   *
   * May also name connection types (the project an issue sits in), mirrored
   * alike but handed to a create, which waits until the vendor knows each
   * target. `remake` gets every connection.
   */
  readonly readOnly?: readonly string[];
  /** Whether a stored value is unreadable (a shape the type dropped): the vendor's value replaces it next read, never carried back. */
  readonly unreadable?:
    ((field: string, value: unknown) => boolean) | undefined;
  /**
   * Read-only fields saying where a row sits (its container's visibility), not
   * what happened to it: a change is never vendor activity, so it neither
   * revives a trashed row nor returns a restored one, and a field no agreement
   * held is no change.
   *
   * A binned row is left (the instance refuses the write) and takes the value
   * on return.
   */
  readonly derived?: readonly string[];
  /**
   * Fields the connector reads off its own rows in a later run, such as a
   * file's address, the most needed first. `held`, `linked`, `linkedEach` and
   * `inspect` answer the value the last entry, answer of `onChange` or `derive`
   * gave, whatever type the row is on and whoever changed it since.
   *
   * Together the values take at most 8 KiB a row, or none where its agreement
   * is nearly full. One with no room is answered only where the row still holds
   * it, so name no field that is often long.
   */
  readonly readsBack?: readonly string[];
  /**
   * Properties an earlier version wrote: the next write of a row on the kind's
   * own type removes them, except one the owner's mapping fills or keeps tags in.
   *
   * A name the type dropped stays one release, then is deleted; one it still
   * declares (a published plugin never narrows) stays while declared and unwritten.
   */
  readonly retired?: readonly string[];
  /**
   * A binned row returns when the vendor changes it after its trash reached the vendor; carrying that trash must answer the vendor's entry, or the vendor's own close reads as a change.
   *
   * With `"delivered"`, only a trash that `onChange` answered with an entry can
   * be undone this way: answer nothing where the vendor took no delete.
   */
  readonly revive?: boolean | "delivered";
  /**
   * Hands each change `onChange` is called with its agreed base in
   * `change.agreed`, read from the row's version history in Marfa, a request
   * more for each change sent.
   */
  readonly agreedBase?: boolean;
  /**
   * Whether `onChange` compares the vendor's item with what was agreed before it writes any edit, with `holdIfMoved` or a precondition such as an `etag`.
   *
   * An edit of a row that `unread` names is then sent all the same.
   */
  readonly comparesBeforeWrite?: boolean;
  /**
   * Whether the properties say the vendor holds the row archived. An entry that
   * says so leaves an archived row so; else the row returns if its stored
   * properties said so or this connector archived it. It archives nothing:
   * follow the upsert with `archive`, which `holdArchives` then doesn't count.
   */
  readonly archived?: (
    properties: Readonly<Record<string, unknown>>,
  ) => boolean;
  /**
   * How the kind treats a conflicted copy, a row tagged `conflicted-copy`: the
   * kit leaves it in Marfa, raises a condition naming it, and by default
   * creates it at the vendor once its tag is removed.
   *
   * - `create: false` never creates one at the vendor, whether or not the tag
   *   stays: the vendor holds the original, and a second row there would be a
   *   second note, task or file. The copy waits for a person to put it in the
   *   bin. On a kind that lands on its own type, a copy Marfa writes itself
   *   under `conflict=auto` is known as one only once a run meets it still
   *   tagged, so one whose tag is removed before then is created.
   * - `condition` words the condition the kit raises for each copy that stands,
   *   in place of its own.
   *
   * A copy a `Declined` asked to keep (`keepCopy`) is one of these. Declaring
   * this also keeps, as a copy, a person's edit that the vendor's later change
   * replaces, before the vendor's value is written.
   *
   * Where Marfa refuses that copy for good (`type_not_permitted`,
   * `type_mismatch`), the vendor's value is written all the same, and that
   * run's `conflict-lost:<id>` names the refusal. A refusal that may mend
   * writes neither side until Marfa takes the copy.
   */
  readonly conflictedCopy?: {
    readonly create?: boolean;
    readonly condition?: (copy: Item) => string;
  };
  /** Entries carry the vendor's tags as `tags`, kept both ways tag by tag as the owner's mapping says. */
  readonly tags?: boolean;
  /** Entries carry the vendor's favorite as `favorite`, kept as Marfa's `favorite` tag both ways. */
  readonly favorite?: boolean;
  /**
   * Holds the run's archives of the kind when they would take every active row
   * of it, are over 20 rows and a quarter of its active rows, or are over 100
   * rows: none is written, the rest of the run is, and `archives-held` names the
   * value `<connector>_confirm_archives` needs to pass that batch once.
   *
   * What is left of a held batch stays held, however few, until then.
   *
   * Counted after a whole vendor read, a retry's archive included; unwritten
   * ones are counted again next run, so none is lost. Where the server names
   * the sources connectors hold, another source on this kind's own type counts,
   * as does an owner's item it syncs. Another connector's rows do not.
   */
  readonly holdArchives?: boolean;
}

export interface Connector<
  E extends SettingsDeclaration = SettingsDeclaration,
  K extends string = string,
> {
  readonly name: string;
  readonly description?: string;
  /** The plugin's manifest name, Iconify icon ID and maker; a connector under `connectors/` sets all three or the generator refuses it. */
  readonly title?: string;
  readonly mark?: string;
  readonly maker?: string;
  /** The oldest Marfa release the connector's runs need; the generator writes it where it is later than the one every connector needs. */
  readonly marfa?: string;
  /** How often the connector runs by default, in whole minutes from 5 to 1440; the generator refuses any other value. Left out, the host's default stands. The owner's own choice replaces it. */
  readonly runEvery?: number;
  readonly source: string;
  /** The name an owner reads for `source` (`GitHub`): the system, not the route or account. Set at start, only where the owner set none. */
  readonly sourceName?: string;
  /** An Iconify ID from `lucide` or `simple-icons` (`simple-icons:github`), left out where neither has a mark. Set like `sourceName`. */
  readonly sourceMark?: string;
  /** The connector's README path from the repository root, where its owner learns to mint its key; messages name the template's without it. */
  readonly readme?: string;
  /** Each kind in its widest shape: a setting-dependent type declares every field it can hold, since the host's key writes only these. */
  readonly types: readonly Kind<K>[];
  readonly connections?: readonly ConnectionDefinition[];
  /**
   * Connections once written and no longer, each also declared in `connections`.
   * Naming one with `[]` removes only edges the kit agreed, in every mode, so a
   * person's link stays and a local change is never put back. Otherwise an
   * unnamed connection stays on an older row.
   */
  readonly retired?: readonly { type: string; connection: string }[];
  /**
   * The connection types, each `many-to-many` between the same types, that mean the same from both ends, such as two related issues.
   * Name each such connection on the entries of both its items. Marfa then shows one, from the end that a person or the kit drew it from, and a person can remove it or draw it from either.
   */
  readonly symmetric?: readonly string[];
  /**
   * The connection types by which the vendor keeps an item in one place, such as a reminder's list. Where both sides moved an item, one move then stands and a condition names the other, as for any type that allows an item one.
   * Answer a change that takes an item out of its place with where the vendor then has it, so that a condition says so where it stays.
   */
  readonly onePlace?: readonly string[];
  /**
   * The connection types for which a move at the vendor changes the entry's `changed_at`. Where both sides moved an item by one that is also in `onePlace`, or that allows an item one, the later move then stands. By a type that isn't listed here, Marfa's does.
   * List a type only where the vendor's documentation or a look at its live service shows it: many a service leaves an item's time as it was.
   */
  readonly timedMoves?: readonly string[];
  /**
   * Types whose changes go back to the vendor, by settings, so any kind can run read only; every type when `onChange` is set and this is not.
   * Asked at each run start once `checkEnv` accepts the settings: a `SettingsRefused` it throws stops the run and the process exits 4, and any other error fails the run.
   */
  readonly carries?: (env: SettingValues<E>) => readonly string[];
  /**
   * Whether a run that carries a change back between scheduled runs also reads what changed at the vendor, with `context.hints` `undefined`; otherwise it reads only the rows it carries.
   * A person's edits can start such a run at every look, so set it only where a read asks for what changed since the last one in a few requests. It does nothing beside `inbound`.
   */
  readonly readsOnCarry?: boolean;
  readonly settings?: E;
  readonly signIn?: SignIn;
  /** Throws on settings it cannot run with (a malformed address list). Asked at each run start: the run stops before any read or write and the process exits 4. The message must not hold a secret. */
  readonly checkEnv?: (env: SettingValues<E>) => void | Promise<void>;
  /** Run once with `--setup`: registers with the vendor and answers the values made, by setting name. The kit prints the `marfa plugins settings` and `secret` commands and writes no file. */
  readonly setup?: (
    context: SetupContext<E>,
  ) => Promise<Readonly<Record<string, string>>>;
  run(context: RunContext<E>): Promise<void>;
  /**
   * Says whether the vendor changed since the last scheduled run read it; `true` starts the scheduled run now.
   *
   * Asked under `--every` at each look between runs that finds nothing waiting
   * in Marfa. Declaring it is enough for the kit to look between runs. Not
   * asked after a failed scheduled run until one succeeds.
   *
   * A run it started that wrote nothing to Marfa and carried nothing to the
   * vendor doubles the wait before it may start another, from twice the look
   * interval up to the run's. Only a run that did either ends the wait; a
   * `false` leaves it.
   *
   * It holds no hold on the registration, so it writes nothing. Keep what it
   * compares at module level, since a `ConnectorOf` is built again at every run
   * start, and set it only in a run that read the vendor whole (`context.hints`
   * is `undefined`).
   *
   * A throw, or no answer in ten seconds, is logged once and starts no run.
   */
  changed?(context: ChangedContext<E>): Promise<boolean>;
  /**
   * Runs before any outbound callback with two lists, each change as `onChange`
   * sees it: every pending purge whose link the kit can vouch for (cascaded,
   * journaled and overtaking ones too), less a refused one until it is due, and
   * every trash the run would send (carried, replayed or overtaking).
   *
   * Not among the trashes: a cascade's, a refused one still standing, a
   * journaled one answered or awaiting replay. A row trashed then purged is
   * among the purges alone.
   *
   * Throw to hold the whole batch: the run fails before the vendor is read,
   * nothing is carried, and it is offered again next run; `context.holdDeletes`
   * holds a large one, and `context.confirmDeletes` holds named trashes alone.
   *
   * A trash the hook did not see is not sent. An incomplete watch never enters
   * it. It must not mutate the vendor.
   */
  preflight?(
    inventory: {
      readonly purges: readonly Change[];
      readonly trashes: readonly Change[];
    },
    context: PreflightContext<E>,
  ): Promise<void>;
  /**
   * Carries a Marfa change to the vendor, once per row: a `created` change
   * before `run` reads the vendor, the rest after.
   *
   * It may answer the entry as the write left it: the vendor's state of what
   * the change carried, connections included (one the vendor refused is taken
   * back in Marfa), which is otherwise the carried values. Any other field it
   * states differently is written onto the row unless Marfa changed it too.
   *
   * Answer a `restored` change even where there was nothing to send, or have the
   * run read the item again: what the vendor changed in the bin was not written.
   *
   * Resolving means the vendor took it or there was nothing to send, never a
   * refusal. Otherwise throw:
   * - `Unreachable` for a failure that may pass (rate limit, server error, no
   *   answer): nothing is agreed, connections it names apart, and it is sent
   *   again next run; changes sharing a `scope` raise one condition between
   *   them, saying how many wait.
   * - `Refused` for one that will not (a value the vendor rejects): a condition
   *   names the row and reason; the same change is not resent, a different one
   *   is. A refused trash waits for the row's restore, a refused purge is asked
   *   again a day after.
   * - `Declined` where the vendor is not to take it at all (an edit to
   *   another person's work): changed fields, tags and connections are put
   *   back (a field the vendor changed since to its current value, each
   *   connection type in one write where Marfa allows), except a create's or one
   *   carrying `made`, where nothing was agreed and the condition stands each
   *   run; state stays, nothing is retried until the row changes, and the
   *   message is a condition. A type whose put-back Marfa refused, held or did
   *   not finish is worked out afresh next run. `new Declined(message, { keepCopy: true })`
   *   first keeps the person's version of the row as a conflicted copy, which
   *   Marfa writes beside the row and the kit never creates at the vendor where
   *   the kind sets `conflictedCopy.create` to `false`; only once the copy
   *   stands are the fields put back. Where Marfa refuses the copy, nothing is
   *   put back and the change is treated as `Refused`.
   *   `new Declined(message, { leave: true })`, for an update, restore or
   *   archive the vendor cannot take yet, settles the move between states and
   *   leaves the row, its tags and favorite as the person has them, agrees
   *   nothing and raises no condition; the read that sees the vendor's
   *   own change to the field then keeps the edit as a conflicted copy where
   *   the kind declares one, and otherwise the edit is offered again.
   *
   * Any other throw fails the run and the change waits. For a purge, and a
   * change whose row was purged before the vendor answered, the answer's
   * `changed_at` keeps the purge remembered past the vendor's own change.
   */
  onChange?(
    change: Change,
    context: WatchContext<E>,
  ): Promise<Entry | undefined>;
  /**
   * Remakes a restored row at a vendor that no longer has it and links it.
   * Asked before `run` reads the vendor, so a failure between answer and link
   * cannot read the vendor's copy and create a twin.
   *
   * Answers `true` only once made and linked; if the vendor still has it,
   * `false`, and `onChange` carries it after the read.
   *
   * Throws as `onChange` does, `Declined` leaving the row restored in Marfa
   * alone. `change.attempted` says when a failed remake was first asked;
   * `change.connections`, `tags` and `favorite` hold everything the row has.
   *
   * A row back from another row's trash is offered after each row above it with
   * `change.was` `trashed`; `false` returns it to active, carrying no restore.
   *
   * With `change.withAnother`, `"gone"` says that the vendor no longer has the
   * item and that no delete of the connector's took it, not even of a row above
   * it: the row is archived. Without it, `"gone"` fails the run.
   */
  remake?(change: Change, context: WatchContext<E>): Promise<boolean | "gone">;
  /** Each run first collects arrivals. Under `--every` the kit also looks between runs (10 s, `--look-every`) and starts one for a waiting delivery that names something a kind that is on reads, handing `run` the hints. */
  readonly inbound?: Inbound<E, K>;
}

/**
 * A definition that depends on settings (a type written only when one is on):
 * rebuilt from the settings at each run start, and for the start's checks from
 * the settings giving its widest shape, where an unset one reads `undefined`.
 *
 * The `--look-every` check builds it as a run would, from defaults with those
 * settings over them.
 */
export type ConnectorOf<E extends SettingsDeclaration> = (
  settings: SettingValues<E>,
) => Connector<E>;

export function defineConnector<
  const E extends SettingsDeclaration = SettingsDeclaration,
  const K extends string = string,
>(connector: Connector<E, K>): Connector<E, K> {
  return connector;
}
