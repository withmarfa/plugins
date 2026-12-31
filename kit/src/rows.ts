import { isDeepStrictEqual } from "node:util";
import {
  agreeAnswered,
  agreedLink,
  agreedOn,
  agreedState,
  at,
  besideKey,
  changedInMarfa,
  connectionsIn,
  createKey,
  held,
  lastEdited,
  isUnfilled,
  isUntold,
  lastTriedBut,
  laterThan,
  leftAsHeld,
  mark,
  marksOf,
  merge,
  type MergeInput,
  outOfBin,
  saidSinceBin,
  sideOf,
  startedWith,
  stateEdited,
  stateKey,
  unchangedAtVendor,
  unwrittenKey,
  withConnections,
  without as withoutFields,
  alikeBy,
  withoutSent,
  withoutWriting,
  earlier,
  madeIn,
  type Adopt,
  type Agreement,
  type AgreedTags,
  type Merged,
  nextOccurrence,
  noteWaiting,
  occurrenceOf,
  type Occurrence,
  sentIn,
  statedKey,
  type SentValue,
} from "./agreement.js";
import { namedField, stampStatus, unviewed, type FieldMap } from "./mapping.js";
import {
  asViewed,
  isUnheard,
  pairedAsMade,
  literalOf,
  startedOn,
  lastVendorWord,
  pairedOn,
  settleInbound,
  statusAsRead,
  statusAsSeen,
  statusLiteralKey,
  statusTypeKey,
  statusVendorKey,
} from "./status.js";
import { retryDeadline } from "./outbound.js";
import type {
  Archiving,
  Entry,
  FoundBy,
  Item,
  JsonValue,
  Target,
} from "./define.js";
import {
  causeOf,
  limited,
  KeyNarrowed,
  MarfaUnreachable,
  Refusal,
  type BulkResult,
  type Fresh,
  type Marfa,
  type NewRow,
  type Tombstone,
} from "./marfa.js";
import {
  besideOf,
  fits,
  fitsWhole,
  quoted,
  theirsBytes,
  type Store,
} from "./store.js";
import type { OwnerLinks } from "./owner-links.js";
import {
  agreeAnsweredTags,
  agreedOfNew,
  fitTags,
  notedTags,
  tagsOfNew,
  vendorTagsOf,
  withOriginalTags,
  type TagChoice,
} from "./tags.js";
import { ownWord, unsentMark } from "./unsent.js";
import {
  cleaned,
  copied,
  instant,
  isInstant,
  isOtherForm,
  uuidV7,
} from "./values.js";

export interface Counts {
  created: number;
  updated: number;
  archived: number;
  purged: number;
  unchanged: number;
  skipped: number;
  conflicts: number;
}

type Counted = "created" | "purged" | "archived" | "updated" | "unchanged";

const STRENGTH: Readonly<Record<Counted, number>> = {
  purged: 5,
  created: 4,
  archived: 3,
  updated: 2,
  unchanged: 1,
};

export class Stopped extends Error {
  override name = "Stopped";
  override message = "stopped before the run finished";
}

export class LinkTaken extends Error {
  override name = "LinkTaken";

  constructor(
    message: string,
    // The link another item holds, where Marfa named no such item.
    readonly unnamed?: string,
  ) {
    super(message);
  }
}

export const notKept = (id: string): string =>
  `Marfa didn't keep what was agreed for ${id}, so its change waits`;

/** Thrown by `onChange` or `remake` for a failure that may pass; `scope` names the part of the vendor changes wait on. See `Connector.onChange`. */
export class Unreachable extends Error {
  override name = "Unreachable";
  readonly scope: string | undefined;
  /** Pauses all vendor callbacks until this deadline, across restarts. */
  readonly retryAt: string | undefined;
  readonly requestNotApplied: true | undefined;
  /**
   * The row's connections as the vendor holds them now, where it took some of
   * the ones the change carried. Those are agreed at once, and the next run
   * sends only the rest. Ignored from `remake`, for a create before `setLink`
   * and for a change with a pending intent.
   */
  readonly connections: Entry["connections"];

  constructor(
    message: string,
    options?: {
      scope?: string;
      retryAt?: string;
      requestNotApplied?: true;
      connections?: Entry["connections"];
    },
  ) {
    super(message);
    this.scope = options?.scope;
    this.retryAt = retryDeadline(options?.retryAt);
    this.requestNotApplied = options?.requestNotApplied;
    this.connections = options?.connections;
    if (this.requestNotApplied && this.retryAt === undefined)
      throw new Error("known-no-apply evidence requires a retry deadline");
  }
}

// Thrown for the connector by `holdIfMoved`.
export class Moved extends Unreachable {
  override name = "Moved";

  constructor(
    message: string,
    readonly now: Entry,
    readonly compared: readonly string[],
  ) {
    super(message);
  }
}

/** Thrown by `onChange` or `remake` where the vendor will not take the change as it stands. See `Connector.onChange`. */
export class Refused extends Error {
  override name = "Refused";
}

/** Thrown by `onChange` or `remake` where the vendor is not to take the change at all. See `Connector.onChange`. */
export class Declined extends Error {
  override name = "Declined";

  /** Whether the person's version is kept as a conflicted copy before the vendor's value is put back. */
  readonly keepCopy: boolean;

  /** Whether a change to a row the vendor holds, tags and favorite included, is left in the row, unagreed and with no condition, for the next read of the vendor's own change to keep as a conflicted copy. */
  readonly leave: boolean;

  constructor(
    message?: string,
    options?: { keepCopy?: boolean; leave?: boolean },
  ) {
    super(message);
    this.keepCopy = options?.keepCopy === true;
    this.leave = options?.leave === true;
  }
}

export interface Spec {
  readonly policy?: import("./define.js").Kind["policy"];
  readonly finer?: import("./define.js").Kind["finer"];
  readonly readBack?: import("./define.js").Kind["readBack"];
  readonly occurrences?: import("./define.js").Kind["occurrences"];
  readonly merges?: import("./define.js").Kind["merges"];
  readonly unreadable?: import("./define.js").Kind["unreadable"];
  // Runtime admission for an identity whose durable write cannot yet recover.
  readonly suspended?: (
    item: Item | undefined,
    entry: Entry | undefined,
    earlier: readonly string[],
  ) => boolean;
  readonly owned?: boolean;
  readonly observed?: ReadonlySet<string>;
  readonly firstAgreement?: "preserve" | "hold";
  readonly adopt?: Adopt;
  // The fields `finer` and `readBack` name for this row and entry.
  readonly finerNow?: ReadonlySet<string>;
  readonly type: string;
  readonly source: string;
  readonly link: string | undefined;
  readonly fields: readonly string[];
  readonly omitted: ReadonlySet<string>;
  readonly readsBack: readonly string[];
  // What is kept beside a row whose agreement the run has read.
  readonly besideOf?: (id: string) => Agreement["beside"];
  readonly readOnly: ReadonlySet<string>;
  readonly derived: ReadonlySet<string>;
  readonly retired: readonly string[];
  readonly twoWay: boolean;
  readonly revive: boolean | "delivered";
  readonly agreedBase?: boolean;
  readonly comparesBeforeWrite?: boolean;
  readonly copies?: import("./define.js").Kind["conflictedCopy"];
  readonly archived?: import("./define.js").Kind["archived"];
  readonly connections: ReadonlySet<string>;
  // Connections whose edges hold a `position`.
  readonly positioned?: ReadonlySet<string>;
  readonly unfit?: ReadonlySet<string>;
  readonly off?: string;
  // The types that may hold rows an earlier mapping put there, which the key can
  // no longer write and may not see.
  readonly formerTypes?: ReadonlySet<string>;
  // Rows outside the bin may be on one.
  readonly formerLive?: boolean;
  // The keys of the rows known to be on one, in the bin or not.
  readonly behind?: ReadonlySet<string>;
  // How the kind stands on the type of a row that waits on one for its move.
  readonly there?: (id: string) => Spec | undefined;
  readonly fieldMap?: FieldMap;
  readonly tags?: TagChoice;
  readonly statusField?: string;
  readonly outboundStatusField?: string;
  readonly statusWords?: ReadonlySet<string>;
  // Those of them that a new item starts at.
  readonly startWords?: ReadonlySet<string>;
  // Only for a kind mapped onto another type, where the owner's items may sit.
  readonly ownerItems?: {
    readonly sync: boolean;
    readonly servedAs: (id: string) => string | undefined;
    // Each owner's item whose link another row also holds, by the other row.
    readonly linkHeld: Map<string, string>;
  };
  // The own type of the other kind that the vendor holds an item of this one's
  // type as.
  readonly otherKind?: (item: Item) => string | undefined;
}

// An item on the kind's target whose source no connector holds. A row of
// another source on the kind's own type stays the connector's, as before any
// mapping; one whose type was not read is taken as the owner's.
export function ownersItem(kind: Spec, item: Item): boolean {
  return (
    kind.ownerItems !== undefined &&
    item.source !== kind.source &&
    kind.ownerItems.servedAs(item.id) !== kind.type
  );
}

function clearedFrom(kind: Spec, row: Item): readonly string[] {
  return kind.ownerItems === undefined ||
    kind.ownerItems.servedAs(row.id) === kind.type
    ? kind.retired
    : [];
}

export function suspended(
  kind: Spec,
  item: Item | undefined,
  entry?: Entry,
): boolean {
  return (
    kind.suspended?.(item, entry, entry === undefined ? [] : earlier(entry)) ===
    true
  );
}

export function specFor(kind: Spec, id: string): Spec {
  const there = kind.there?.(id);
  if (there === undefined) return kind;
  const { suspended } = kind;
  return { ...there, ...(suspended !== undefined && { suspended }) };
}

export function forRow(
  kind: Spec,
  item: Item | undefined,
  entry?: Entry,
  archiving?: Archiving,
): Spec {
  if (kind.off !== undefined) return kind;
  const there = item && specFor(kind, item.id);
  if (there !== undefined && there !== kind)
    return forRowOf(there, item, entry, archiving);
  const owners = item !== undefined && ownersItem(kind, item);
  if (
    (owners &&
      (kind.ownerItems?.sync !== true ||
        kind.ownerItems.linkHeld.has(item.id))) ||
    (item && kind.otherKind?.(item)) !== undefined
  )
    return { ...kind, owned: false, twoWay: false };
  const spec = forRowOf(kind, item, entry, archiving);
  if (!owners) return spec;
  // The owner's values stand where nothing was agreed, as a person made them,
  // and in every field the vendor or the mapping alone would fill.
  return {
    ...spec,
    fields: spec.fields.filter(
      (field) =>
        field === spec.link ||
        !(spec.readOnly.has(field) || spec.derived.has(field)),
    ),
    firstAgreement: spec.firstAgreement ?? "preserve",
  };
}

// With the values its type has no place for, which are kept beside the row, and
// the row's own value of each field the entry keeps.
function whole(kind: Spec, entry: Entry, row: Item | undefined): Entry {
  const beside = entry.properties[besideKey] as
    Readonly<Record<string, unknown>> | undefined;
  if (beside === undefined) return entry;
  const values: Record<string, unknown> = { ...beside };
  for (const field of kind.readsBack)
    if (entry.keep?.includes(field)) values[field] = row?.properties[field];
  return {
    ...entry,
    properties: { ...cleaned(values), ...entry.properties },
  };
}

function wholeRow(kind: Spec, item: Item): Item {
  const beside = kind.besideOf?.(item.id);
  return beside === undefined
    ? item
    : { ...item, properties: cleaned({ ...item.properties, ...beside }) };
}

function forRowOf(
  kind: Spec,
  item: Item | undefined,
  entry: Entry | undefined,
  archiving: Archiving | undefined,
): Spec {
  if (suspended(kind, item, entry))
    return { ...kind, owned: false, twoWay: false };
  const row = item && wholeRow(kind, item);
  const policy = kind.policy?.(
    row,
    entry && whole(kind, entry, row),
    archiving,
  );
  const finerNow = finerOf(kind, item, entry);
  const base = finerNow === undefined ? kind : { ...kind, finerNow };
  if (policy === undefined) return base;
  const readOnly = new Set(kind.readOnly);
  const observed = new Set<string>();
  for (const [field, mode] of Object.entries(policy.fields ?? {})) {
    if (kind.omitted.has(field)) continue;
    if (!kind.fields.includes(field))
      throw new Error(`undeclared policy field ${field}`);
    if (field === kind.link) continue;
    if (mode === "mirror") readOnly.add(field);
    else if (mode === "sync") {
      if (kind.twoWay) readOnly.delete(field);
    } else {
      readOnly.delete(field);
      observed.add(field);
    }
  }
  return {
    ...base,
    readOnly,
    observed,
    ...(policy.owned !== undefined && { owned: policy.owned }),
    ...(policy.firstAgreement !== undefined && {
      firstAgreement: policy.firstAgreement,
    }),
    ...(policy.adopt !== undefined &&
      entry !== undefined && { adopt: adoptOf(kind, policy.adopt) }),
    twoWay: kind.twoWay && policy.owned !== false,
  };
}

function adoptOf(kind: Spec, adopt: true | readonly string[]): Adopt {
  if (adopt === true) return true;
  for (const name of adopt)
    if (
      name !== "tags" &&
      name !== "favorite" &&
      !kind.fields.includes(name) &&
      !kind.omitted.has(name)
    )
      throw new Error(`undeclared policy field ${name}`);
  return new Set(adopt.filter((name) => name !== kind.link));
}

export function finerOf(
  kind: Spec,
  item: Pick<Item, "properties"> | undefined,
  entry: Entry | undefined,
): ReadonlySet<string> | undefined {
  if (item === undefined || entry === undefined) return undefined;
  const status = readBackIn(kind, item, entry);
  const names = [
    ...(kind.finer?.(item.properties, entry.properties) ?? []),
    ...(status === undefined ? [] : [status]),
    // Marfa keeps the form that an instant was written in, and a vendor its own.
    ...kind.fields.filter((field) =>
      isOtherForm(held(item.properties, field), held(entry.properties, field)),
    ),
  ];
  for (const name of names)
    if (!kind.fields.includes(name) && !kind.omitted.has(name))
      throw new Error(`undeclared finer field ${name}`);
  const fields = names.filter((name) => name !== kind.link);
  return fields.length === 0 ? undefined : new Set(fields);
}

// A finer value is a word, a date or a name, never a long text.
const finerLength = 100;

// What is kept of these fields before they are sent.
export function sentValues(
  { finer, readBack, occurrences }: Spec,
  fields: Iterable<string>,
  properties: Readonly<Record<string, unknown>>,
): Record<string, SentValue> {
  const isKept = [finer, readBack, occurrences].some(
    (option) => option !== undefined,
  );
  return Object.fromEntries(
    Object.entries(marksOf(fields, properties)).map(([field, marked]) => {
      const value = held(properties, field) as JsonValue | undefined;
      return [
        field,
        (isKept || isInstant(value)) &&
        marked !== "" &&
        value !== undefined &&
        JSON.stringify(value).length <= finerLength
          ? [marked, value]
          : marked,
      ];
    }),
  );
}

const statedIn = (
  entry: Entry,
): Readonly<Record<string, unknown>> | undefined =>
  entry.properties[statedKey] as Readonly<Record<string, unknown>> | undefined;

// The status field, where the entry says what the vendor reads back for the
// row's own word.
function readBackIn(
  kind: Spec,
  item: Pick<Item, "properties">,
  entry: Entry,
): string | undefined {
  const field = kind.fieldMap?.statusField() ?? kind.statusField;
  if (field === undefined || kind.readBack === undefined) return undefined;
  const word = held(item.properties, field);
  return typeof word === "string" &&
    Object.hasOwn(kind.readBack, word) &&
    kind.readBack[word] === held(entry.properties, field)
    ? field
    : undefined;
}

// Whether the vendor still says what its answer to the row's trash said, as the
// row's restore is yet to be sent.
const saidByTrash = (
  agreement: Agreement | undefined,
  merged: Merged,
  field: string,
): boolean =>
  agreement?.state === "trashed" &&
  agreement.waiting?.[stateKey] !== undefined &&
  agreement.newer?.properties[field] === undefined &&
  agreement.vendor[field] === merged.agreement.vendor[field];

export function unreadableIn(
  kind: Spec,
  field: string,
  properties: Readonly<Record<string, unknown>>,
): boolean {
  return kind.unreadable?.(field, held(properties, field)) === true;
}

export interface RowTally {
  readonly rows: number;
  readonly first: readonly string[];
}

export function tallied(tally: RowTally | undefined, id: string): RowTally {
  return {
    rows: (tally?.rows ?? 0) + 1,
    first: [...(tally?.first ?? []), id].slice(0, 3),
  };
}

export function sayRows({ rows, first }: RowTally): string {
  const more = rows - first.length;
  return rows === 1
    ? first.join()
    : `${String(rows)} rows (${first.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""})`;
}

// A field the vendor's value replaces whatever Marfa holds: a change made to it
// in Marfa is put back, never carried.
export function mirrors(
  kind: Spec,
  field: string,
  properties: Readonly<Record<string, unknown>>,
): boolean {
  return kind.readOnly.has(field) || unreadableIn(kind, field, properties);
}

export function putBackText(id: string, fields: readonly string[]): string {
  return `${fields.map(namedField).join(", ")} on ${id} ${fields.length === 1 ? "was" : "were"} changed in Marfa and put back from the vendor, whose value is the one kept`;
}

export function watchedFields(kind: Spec): string[] {
  return kind.fields.filter((field) => !kind.observed?.has(field));
}

export function linkOf(
  { link }: Pick<Spec, "link">,
  properties: Readonly<Record<string, unknown>>,
): string | undefined {
  if (link === undefined) return undefined;
  const value = held(properties, link);
  return typeof value === "string" && value !== "" ? value : undefined;
}

// What the vendor knows the row by: its link, or its natural key where its type
// names none.
export function keyUnder(
  kind: Pick<Spec, "link">,
  { properties, source_id: key }: Pick<Item, "properties" | "source_id">,
): string | undefined {
  return kind.link === undefined ? key : linkOf(kind, properties);
}

type Held = Pick<Item, "properties">;

// Whether the two sides agreed on the row under the link it holds.
export function isTold(
  kind: Pick<Spec, "link">,
  { properties }: Held,
  agreement: Agreement | undefined,
): boolean {
  if (agreement === undefined) return false;
  if (kind.link === undefined) return true;
  const link = linkOf(kind, properties);
  return link !== undefined && link === agreement.link;
}

// Whether the row holds a link and nothing was agreed under any. Nothing of
// such a row goes to the vendor.
export function unpaired(
  kind: Pick<Spec, "link">,
  { properties }: Held,
  agreement: Agreement | undefined,
): boolean {
  return (
    linkOf(kind, properties) !== undefined && agreement?.link === undefined
  );
}

/** Whether Marfa's own clean-up put the item in the bin, as at the end of a feed window. */
export function trashedByMarfa(item: Item): boolean {
  return item.trashed_by_server === true;
}

/** Whether the item is in the bin though nobody chose to delete it itself. */
export function unchosenTrash(item: Item): boolean {
  return item.trashed_by_cascade === true || trashedByMarfa(item);
}

/** Whether a person, an app or a key is known to have binned the item itself. */
export function chosenTrash(item: Item): boolean {
  return item.trashed_by_server === false && !unchosenTrash(item);
}

// Restored and binned again since the vendor took its last trash, by which the
// vendor still holds it as deleted. Worked out for each run, never agreed: a
// restore must go to the vendor until another trash has.
export const isBinnedAgain = (
  {
    delivered,
    state,
    stateBy,
  }: Pick<Agreement, "delivered" | "state"> & {
    readonly stateBy?: Agreement["stateBy"] | undefined;
  },
  item: Item,
): boolean =>
  state === "trashed" &&
  stateBy === undefined &&
  delivered !== undefined &&
  item.state === "trashed" &&
  item.trashed_at !== delivered;

const fileFields = ["blob_ref", "mime_type"];

export const connectKey = "@connect";

export function carriable(
  waiting: Readonly<Record<string, string>> | undefined,
): boolean {
  return Object.keys(waiting ?? {}).some((key) => key !== connectKey);
}

const raced = new Set([
  "version_conflict",
  "ancestor_unavailable",
  "item_not_found",
  "invalid_transition",
]);

// A row whose type the key may not write, or that is now of another type:
// sending it again cannot mend it, so it holds nothing back, and its condition
// stands for as long as the vendor names it.
const unmendable = new Set(["type_not_permitted", "type_mismatch"]);

interface Batch {
  tried: number;
  refused: number;
  setAside: number;
  codes: Map<string, Refusal>;
}

// The mark an entry asks for: its reason, `null` for none, or `undefined` for a
// reason Marfa would refuse, which leaves the mark as it stands.
function markOf(entry: Entry): string | null | undefined {
  const reason = entry.readOnlyReason;
  if (reason === undefined) return null;
  // Marfa trims as Rust's `trim` does, by Unicode White_Space, and counts
  // Unicode scalar values, as `Array.from` does.
  if (/^\p{White_Space}*$/u.test(reason) || Array.from(reason).length > 500)
    return undefined;
  return reason;
}

interface Plan {
  readonly kind: Spec;
  readonly merged: Merged;
  readonly rekey: string | undefined;
  readonly readOnlyReason: string | null | undefined;
}

interface Merging {
  readonly entry: Entry;
  readonly row: Item;
  readonly agreement: Agreement | undefined;
  // Brought back for the entry, in this run.
  readonly moved: boolean;
  // Set where the entry speaks for these fields alone.
  readonly part?: readonly string[];
}

interface Write extends Merging {
  readonly plan: Plan;
}

const keepable = ({
  entry,
  row,
  agreement,
  part,
  plan: { merged },
}: Write) => ({
  entry,
  row,
  agreement,
  part,
  properties: merged.properties,
  next: merged.agreement,
  lost: merged.lost,
});

// What the vendor answered a change of the row, which `sent` these fields as
// `captured` holds them.
export interface Answer {
  readonly id: string;
  readonly answered: Entry;
  readonly sent: ReadonlySet<string>;
  readonly captured: Item;
}

interface Adoption {
  readonly row: Item;
  readonly agreement: Agreement;
  readonly properties: Readonly<Record<string, unknown>>;
  // What is agreed once they are written.
  readonly next: Agreement;
  readonly back: readonly string[];
}

// Marfa keeps no agreement for a row that was purged meanwhile.
const gone = (id: string): Refusal =>
  new Refusal(404, "item_not_found", `${id} is gone`);

// What an agreement adds to the values and connections of a new row, such as its
// tags.
const madeBytes = 1024;

function batch(): Batch {
  return { tried: 0, refused: 0, setAside: 0, codes: new Map() };
}

// A bulk request's bounds, well inside the door's 5000 entries and 16 MiB. The
// bytes leave out tags and connections; a page refused for its size is split.
const pageEntries = 500;
const pageBytes = 4 * 1024 * 1024;

interface Making {
  readonly row: NewRow;
  readonly entry: Entry;
}

function without({ row, entry }: Making, ...said: ("tags" | "edges")[]) {
  const bare = { ...row };
  for (const one of said) Reflect.deleteProperty(bare, one);
  return { row: bare, entry };
}

// Marfa answers so for a whole page where one entry breaks a rule on its text,
// and names the code; a `400` from elsewhere, as a proxy's, says nothing of any.
function refusesPage(error: unknown): error is Refusal {
  return (
    error instanceof Refusal &&
    causeOf(error) === "refused" &&
    (error.status === 413 || (error.status === 400 && error.code !== "unknown"))
  );
}

function paged(creates: readonly Making[]): Making[][] {
  const pages: Making[][] = [];
  let page: Making[] = [];
  let bytes = 0;
  for (const making of creates) {
    const size = Buffer.byteLength(JSON.stringify(making.row));
    if (
      page.length > 0 &&
      (page.length === pageEntries || bytes + size > pageBytes)
    ) {
      pages.push(page);
      page = [];
      bytes = 0;
    }
    page.push(making);
    bytes += size;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

// An upload that failed on the vendor's side (its stream broke, or the upload
// went quiet while it waited on the vendor) is told apart from one Marfa cut
// off, such as by resetting the connection.
function vendorRead(bytes: Uint8Array | ReadableStream<Uint8Array>): {
  body: Uint8Array | ReadableStream<Uint8Array>;
  failed: (error: unknown) => boolean;
} {
  if (!(bytes instanceof ReadableStream)) {
    return { body: bytes, failed: () => false };
  }
  const reader = bytes.getReader();
  let waiting = false;
  let waitingWhenCut = false;
  let broke = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      waiting = true;
      let next;
      try {
        next = await reader.read();
      } catch (error) {
        broke = true;
        controller.error(error);
        return;
      } finally {
        waiting = false;
      }
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => {
      waitingWhenCut = waiting;
      return reader.cancel(reason);
    },
  });
  return {
    body,
    failed: (error) =>
      broke ||
      (error instanceof MarfaUnreachable &&
        error.timedOut &&
        (waiting || waitingWhenCut)),
  };
}

export interface CopyKept {
  copy?: string;
  refused?: string;
  // The code of a refusal that sending the copy again cannot mend.
  lasting?: string;
}

export interface Hooks {
  narrowed(): Promise<string[]>;
  refused(sourceId: string, reason: string): void;
  inboundRefused?(): void;
  // Sets the entry aside, as the vendor gave it, unless there is no room.
  setAside?(type: string, given: Entry, error: Refusal): boolean;
  dealtWith?(type: string, entry: Entry): void;
  unwritten?(rows: readonly Unwritten[]): Promise<void>;
  omitted?(): void;
  // A connection is not as the vendor has it, and nothing is kept to mend it.
  unresolved?(): void;
  // Before new rows, so that no other kind takes the type they land on if the
  // run stops.
  landing?(type: string): Promise<void>;
  // The ids a new row's create connects it to, by edge type.
  connectionsOfNew?(entry: Entry): Record<string, string[]>;
  // The row is on this kind's type, and the vendor holds it as one of another.
  ofOtherKind?(item: Item, own: string): void;
  condition(key: string, message: string): void;
  note(message: string): void;
  // As `note`, and in the run's report.
  remark(message: string): void;
  fenced(): boolean;
  withdrawn?: Withdrawn;
  ownTombstones?: OwnTombstones;
  // By when none of the rows under these keys that were on a former type was
  // purged there, which Marfa doesn't show the key without a rewrite.
  buriedSince?(type: string, keys: readonly string[]): string | undefined;
  buried?(type: string, key: string, since: string): void;
  // The row's link isn't the one its natural key was made from.
  renamed?(type: string, link: string): void;
  // An entry says that a row on a former type is known by another link.
  movedOn?(type: string, from: readonly string[], to: string): void;
  // Whether a row is under one of these links, but not under the natural key, on
  // a former type that the key can't read.
  leftUnder?(type: string, links: readonly string[]): boolean;
  // The rows a purge of `host` takes with it, by `with-hosts` connections.
  parts?(host: Item): Promise<readonly Item[]>;
  // Notes the tombstones the kit's purges left, each row with the parts its
  // purge took, of any type.
  purged?(purges: readonly Purged[]): Promise<void>;
}

// An entry of a row in the bin whose item the vendor still has.
export interface Unwritten {
  readonly row: Item;
  readonly given: Entry;
  // It says something that the two sides haven't agreed.
  readonly isTold: boolean;
  // A restore makes the item again, from what is kept of it.
  readonly isKept: boolean;
}

export interface Purged {
  readonly row: Item;
  readonly parts: readonly Item[];
}

// The rows the kit puts in the bin to purge, kept across runs until the
// watch passes the purge or the vendor sends the row again once it is out of
// the bin: a two-way kind's watch carries no purge of one back. A trash sent
// and not answered may not have taken, so it is kept apart from one that did,
// with the row's `updated_at` before it.
export interface Withdrawn {
  of(id: string): "trashed" | { before: string } | undefined;
  // Names in the state, before any trash, as many of `rows` as the run may
  // still purge, and gives those back.
  admit(rows: readonly Item[]): Promise<readonly Item[]>;
  sending(row: Item): Promise<void>;
  trashed(id: string): void;
  unsent(id: string): void;
  drop(id: string): void;
}

// The tombstones the kit's own purge left, by key (`link:` or `key:` and the
// value) and `purged_at`: an entry under one is new, not a row a person
// purged. A later purge under the key moves `purged_at`, so one the kit did
// not note here is someone else's. One purge leaves every key of a row with
// the same `purged_at`, so one key of each row is noted.
// Each goes once a row holds its key again.
export interface OwnTombstones {
  has(type: string, key: string, purgedAt: string): boolean;
  cleared(type: string, keys: readonly string[]): void;
}

export interface OwnTombstone {
  readonly type: string;
  readonly key: string;
  readonly purgedAt: string;
}

export interface LaterRefused {
  readonly values: ReadonlyMap<string, unknown>;
  readonly why: string;
}

// A shorter text is kept as it is, since its mark would save little.
const outlinedText = 100;

interface Outline {
  readonly item: Item;
  readonly agreement: Agreement | undefined;
  // By field, the mark of each long text that the item is kept without.
  readonly texts: Readonly<Record<string, string>>;
}

export class Rows {
  private given: ReadonlyMap<string, Entry> = new Map();
  // What the kit set aside and sends again, by source ID: the fields for which
  // each entry says what was last agreed.
  private again: ReadonlyMap<string, readonly string[]> | undefined;
  readonly counts: Counts = {
    created: 0,
    updated: 0,
    archived: 0,
    purged: 0,
    unchanged: 0,
    skipped: 0,
    conflicts: 0,
  };
  private readonly counted = new Map<string, Counted>();
  held = 0;
  seeded = 0;
  remembered = 0;
  // One of those may be in the bin still, on a type that the key can't read.
  maybeBinned = false;
  readonly heldBack: string[] = [];
  ownersCopies = 0;
  revived = 0;
  private batch = batch();
  private unwritten: Unwritten[] = [];
  private readonly buried = new Map<string, Tombstone>();
  private readonly asked = new Set<string>();
  readonly marked = new Set<string>();
  // Rows whose copy Marfa may take later: nothing of them is carried this run.
  readonly awaitingCopy = new Set<string>();
  // Changes of the vendor's that Marfa refused, by row: the vendor's value of
  // each field where sending an older edit would replace it there.
  readonly laterRefused = new Map<string, LaterRefused>();
  // Why Marfa refused the last write of a row.
  readonly refusedFor = new Map<string, string>();
  private readonly lostSaid = new Map<string, string>();
  private readonly replacing = new Map<string, RowTally>();
  private readonly vendorSaid = new Map<string, Entry>();
  readonly reached = new Set<string>();
  readonly tagged = new Map<string, Entry>();
  private readonly files = new WeakMap<
    Entry,
    { key: string; ref: string; mime: string }
  >();
  readonly connecting = new Map<
    string,
    Entry & { connections: Readonly<Record<string, readonly Target[]>> }
  >();
  // On a run for what deliveries named, the keys it may archive: the rest of
  // the vendor was not read, so its silence says nothing.
  archivable: ReadonlySet<string> | undefined;
  private readonly apart = new Map<string, Item>();
  private readonly byId = new Map<string, Item>();
  private readonly byLink = new Map<string, string>();
  private readonly byKey = new Map<string, string>();
  private readonly linkByRow = new Map<string, string>();
  // Each an `Outline` as JSON, by the link that finds the row, or its natural key
  // where its kind has no link.
  private readonly outlines = new Map<string, string>();

  constructor(
    private readonly marfa: Marfa,
    private readonly kind: Spec,
    private readonly store: Store,
    private readonly signal: AbortSignal,
    private readonly hooks: Hooks,
    private readonly keyId: string,
    private readonly ownKeys: readonly string[],
    private readonly ownerLinks?: OwnerLinks,
  ) {}

  private count(id: string, state: Counted): void {
    const before = this.counted.get(id);
    if (before !== undefined) {
      if (STRENGTH[before] >= STRENGTH[state]) return;
      this.counts[before] -= 1;
    }
    this.counted.set(id, state);
    this.counts[state] += 1;
  }

  known(id: string): Item | undefined {
    return this.byId.get(id);
  }

  adopt(item: Item): void {
    if (item.type !== this.kind.type) return;
    if (this.kind.there?.(item.id) === undefined) this.index(item);
    else this.apart.set(item.id, item);
  }

  // Keeps a row that stands as agreed without its long texts, and answers how much
  // that takes. An entry that holds the same texts gives the row back.
  outline(item: Item, agreement: Agreement | undefined): number {
    const key = this.outlineKey(item);
    if (key === undefined) return 0;
    const properties: Record<string, unknown> = {};
    const texts: Record<string, string> = {};
    for (const [field, value] of Object.entries(item.properties))
      if (typeof value === "string" && value.length >= outlinedText)
        texts[field] = mark(value);
      else properties[field] = value;
    const outline: Outline = {
      item: { ...item, properties },
      agreement,
      texts,
    };
    const kept = JSON.stringify(outline);
    this.outlines.set(key, kept);
    return kept.length;
  }

  dropOutlines(): void {
    this.outlines.clear();
  }

  private outlineKey(item: Item): string | undefined {
    const link = this.linkOf(item.properties);
    if (this.kind.link !== undefined)
      return link === undefined ? undefined : `link:${link}`;
    return item.source === this.kind.source && item.source_id !== undefined
      ? `key:${item.source_id}`
      : undefined;
  }

  private outlined(key: string): Outline | undefined {
    const kept = this.outlines.get(key);
    if (kept === undefined) return undefined;
    const outline = JSON.parse(kept) as Outline;
    return this.byId.has(outline.item.id) ? undefined : outline;
  }

  // The rows of these entries that were kept in outline and are whole again.
  private recalled(entries: readonly Entry[]): Item[] {
    if (this.outlines.size === 0) return [];
    return entries.flatMap((entry) => {
      const link = this.linkOf(cleaned(entry.properties));
      const key =
        this.kind.link === undefined
          ? `key:${entry.source_id}`
          : `link:${link ?? ""}`;
      const kept = this.outlined(key);
      if (kept === undefined || (link !== undefined && this.byLink.has(link)))
        return [];
      const { item, agreement, texts } = kept;
      const properties = { ...item.properties };
      for (const [field, wanted] of Object.entries(texts)) {
        const text = held(entry.properties, field);
        if (typeof text !== "string" || mark(text) !== wanted) return [];
        properties[field] = text;
      }
      const row = { ...item, properties };
      this.store.recall(row.id, agreement);
      this.adopt(row);
      return [row];
    });
  }

  // Lets go of a row that its entry left as it was, which its outline still holds.
  private letGo(row: Item): void {
    const { id, source_id: key } = row;
    if (
      this.kind.twoWay ||
      this.byId.get(id) !== row ||
      this.connecting.has(id)
    )
      return;
    const link = this.linkByRow.get(id);
    if (link !== undefined && this.byLink.get(link) === id)
      this.byLink.delete(link);
    if (key !== undefined && this.byKey.get(key) === id) this.byKey.delete(key);
    this.linkByRow.delete(id);
    this.byId.delete(id);
    this.vendorSaid.delete(id);
  }

  // A row on a type that its kind has left, which no entry finds. It's shown under
  // the link it is agreed under, since the key can't write one there.
  waiting(id: string): Item | undefined {
    const row = this.apart.get(id);
    return row && this.underAgreed(row);
  }

  underAgreed(item: Item): Item {
    const { link } = this.kind;
    const agreed = this.store.get(item.id)?.link;
    return link === undefined || agreed === undefined
      ? item
      : { ...item, properties: { ...item.properties, [link]: agreed } };
  }

  // The row an id names, where what the run has read settles it: an owner's item
  // may share its link with a row of the connector not read yet.
  standing(id: string): Item | undefined {
    const key = this.kind.link === undefined ? `key:${id}` : `link:${id}`;
    const row = this.byId.get(this.idOf(id) ?? "") ?? this.outlined(key)?.item;
    return row === undefined ||
      row.state === "trashed" ||
      ownersItem(this.kind, row)
      ? undefined
      : row;
  }

  private idOf(id: string): string | undefined {
    return this.kind.link === undefined
      ? this.byKey.get(id)
      : this.byLink.get(id);
  }

  // Only a tombstone proves an id's row purged: one with neither a row nor a
  // tombstone may not be written yet.
  async named(
    ids: readonly string[],
  ): Promise<{ found: Map<string, Item>; purged: Set<string> }> {
    const byLink = this.kind.link !== undefined;
    await this.know(byLink ? { links: ids } : { keys: ids });
    const found = new Map<string, Item>();
    const purged = new Set<string>();
    for (const id of ids) {
      const row = this.byId.get(this.idOf(id) ?? "");
      if (row !== undefined) found.set(id, row);
      else if (this.buried.has(`${byLink ? "link" : "key"}:${id}`))
        purged.add(id);
    }
    return { found, purged };
  }

  askAgain(keys: Iterable<string>): void {
    const prefix = this.kind.link === undefined ? "key" : "link";
    for (const key of keys) this.asked.delete(`${prefix}:${key}`);
  }

  // The keys whose rows a person put in the bin, or purged. A trash already
  // agreed with the vendor is older than what the vendor sent since.
  async binned(
    keys: readonly string[],
  ): Promise<{ trashed: string[]; purged: string[] }> {
    const { found, purged } = await this.named(keys);
    const inBin = [...found].filter(([, row]) => row.state === "trashed");
    await this.store.fetch(inBin.map(([, row]) => row.id));
    const prefix = this.kind.link === undefined ? "key" : "link";
    return {
      trashed: inBin
        .filter(([, row]) => {
          const agreement = this.store.get(row.id);
          return (
            agreement?.state !== "trashed" ||
            agreement.waiting?.[stateKey] !== undefined
          );
        })
        .map(([key]) => key),
      purged: [...purged].filter((key) => {
        const at = this.buried.get(`${prefix}:${key}`)?.purged_at;
        return (
          at !== undefined &&
          this.hooks.ownTombstones?.has(
            this.kind.type,
            `${prefix}:${key}`,
            at,
          ) !== true
        );
      }),
    };
  }

  // The source IDs of the entries whose rows a person purged for good.
  async purgedOf(entries: readonly Entry[]): Promise<string[]> {
    await this.knowOf(entries);
    return entries.flatMap((entry) => {
      const value = this.linkOf(cleaned(entry.properties));
      return this.find(value, earlier(entry), entry.source_id) === undefined &&
        this.staysPurged(entry, value)
        ? [entry.source_id]
        : [];
    });
  }

  // The values the rows these keys name now hold.
  async valuesOf(
    keys: readonly string[],
  ): Promise<Map<string, Readonly<Record<string, unknown>>>> {
    const found = [...(await this.named(keys)).found];
    const rows = await this.answered(found.map(([, row]) => row));
    return new Map(
      found.flatMap(([key], at) => {
        const row = rows[at];
        return row === undefined ? [] : [[key, row.properties] as const];
      }),
    );
  }

  narrowed(given: Entry, isTrashed = false): Entry {
    let entry = given;
    const mapped = this.kind.fieldMap;
    if (mapped !== undefined) {
      // Mapped from every field the vendor gave, before any is left out.
      const shaped = mapped.entry(given, undefined, isTrashed);
      for (const [key, message] of shaped.faults)
        this.hooks.condition(key, message);
      entry = shaped.entry;
      const field = mapped.statusField();
      // A full fresh entry that omits the field is a vendor clear. A shaped
      // journal is not, and `cleaned` would drop a null marker on its own.
      if (
        field !== undefined &&
        !Object.keys(given.properties).some((key) => key.startsWith("@")) &&
        !Object.hasOwn(entry.properties, statusVendorKey) &&
        !Object.hasOwn(given.properties, field) &&
        given.keep?.includes(field) !== true
      ) {
        entry = {
          ...entry,
          properties: { ...entry.properties, [statusVendorKey]: null },
        };
      }
    }
    const identity = this.kind.statusField;
    if (
      mapped === undefined &&
      identity !== undefined &&
      (Object.hasOwn(entry.properties, statusVendorKey) ||
        (typeof entry.properties[identity] === "string" &&
          this.kind.statusWords?.has(entry.properties[identity]) === false))
    ) {
      const properties = { ...entry.properties };
      const original = Object.hasOwn(properties, statusVendorKey)
        ? properties[statusVendorKey]
        : (properties[identity] ?? null);
      if (original === null || typeof original === "string") {
        properties[statusVendorKey] = original;
        Reflect.deleteProperty(properties, statusLiteralKey);
        const unwritten = Array.isArray(properties[unwrittenKey])
          ? properties[unwrittenKey].filter(
              (field: unknown) => field !== identity,
            )
          : [];
        if (original === null) Reflect.deleteProperty(properties, identity);
        else if (this.kind.statusWords?.has(original) === false) {
          Reflect.deleteProperty(properties, identity);
          unwritten.push(identity);
          this.hooks.condition(
            `mapping-status:${this.kind.type}:${original}`,
            `the status word ${original} of ${entry.source_id} is not written, since ${this.kind.type} does not declare it`,
          );
        } else properties[identity] = original;
        if (unwritten.length > 0) properties[unwrittenKey] = unwritten;
        else Reflect.deleteProperty(properties, unwrittenKey);
        entry = { ...entry, properties };
      }
    }
    const unfit = this.kind.unfit ?? new Set<string>();
    const fields = Object.keys(entry.properties).some((f) =>
      this.kind.omitted.has(f),
    );
    const connections = Object.keys(entry.connections ?? {}).some((type) =>
      unfit.has(type),
    );
    if (!fields && !connections) return entry;
    return {
      ...entry,
      properties: Object.fromEntries(
        Object.entries(entry.properties).filter(
          ([field]) => !this.kind.omitted.has(field),
        ),
      ),
      ...(entry.connections !== undefined && {
        connections: Object.fromEntries(
          Object.entries(entry.connections).filter(
            ([type]) => !unfit.has(type),
          ),
        ),
      }),
    };
  }

  // With what the mapping may leave out of it: the values the connector reads
  // back, and those that say what else it states.
  private withBeside(given: Entry, narrowed: Entry): Entry {
    if ((this.kind.finer ?? this.kind.occurrences) !== undefined)
      narrowed = {
        ...narrowed,
        properties: { ...narrowed.properties, [statedKey]: given.properties },
      };
    if (this.kind.readsBack.length === 0) return narrowed;
    const beside = besideOf(
      this.kind.readsBack.filter((field) => !given.keep?.includes(field)),
      cleaned(given.properties),
    );
    return {
      ...narrowed,
      properties: { ...narrowed.properties, [besideKey]: beside },
    };
  }

  // What was kept, with the fields these values name in place of their own.
  private besideWith(
    agreement: Agreement,
    values: Readonly<Record<string, unknown>>,
  ): Record<string, JsonValue> {
    const read: Record<string, unknown> = { ...agreement.beside };
    for (const field of this.kind.readsBack)
      if (Object.hasOwn(values, field)) read[field] = values[field];
    return besideOf(
      this.kind.readsBack.filter((field) => Object.hasOwn(read, field)),
      read,
    );
  }

  // Never what a write starts from: the row may hold none of what this adds.
  async answered(rows: readonly Item[]): Promise<Item[]> {
    if (this.kind.readsBack.length === 0) return [...rows];
    await this.store.fetch(rows.map(({ id }) => id));
    return rows.map((row) => this.readBack(row, this.store.get(row.id)));
  }

  // As `answered`, with these properties alone, and keeping no agreement.
  async shown(
    rows: readonly Item[],
    fields: readonly string[],
  ): Promise<Item[]> {
    const agreed = this.kind.readsBack.some((field) => fields.includes(field))
      ? await this.store.peek(rows.map(({ id }) => id))
      : undefined;
    return rows.map((row) => {
      const { properties } =
        agreed === undefined ? row : this.readBack(row, agreed.get(row.id));
      return {
        ...row,
        properties: Object.fromEntries(
          fields
            .filter((field) => Object.hasOwn(properties, field))
            .map((field) => [field, structuredClone(properties[field])]),
        ),
      };
    });
  }

  private readBack(row: Item, agreement: Agreement | undefined): Item {
    const fields = this.kind.readsBack;
    if (fields.length === 0 || row.type !== this.kind.type) return row;
    const beside = agreement?.beside ?? {};
    const properties = { ...row.properties };
    const { carriedAs, byHand } = agreement ?? {};
    // A changed mapping can have put another field's value in a field's place,
    // until an entry gives its own.
    const inPlace =
      carriedAs === undefined ||
      (carriedAs.entered ??
        (this.kind.fieldMap === undefined &&
          this.kind.ownerItems === undefined));
    for (const field of fields) {
      const found = held(properties, field);
      const wrote =
        inPlace &&
        byHand?.includes(field) !== true &&
        at(agreement?.marfa ?? {}, field) === mark(found);
      const value = Object.hasOwn(beside, field)
        ? beside[field]
        : wrote
          ? found
          : undefined;
      if (value === undefined || value === null)
        Reflect.deleteProperty(properties, field);
      else properties[field] = value;
    }
    return { ...row, properties };
  }

  // Marfa may refuse every one of the entries that `again` names.
  async upsert(
    sent: readonly Entry[],
    {
      again,
      refusedAlike,
    }: {
      again?: ReadonlyMap<string, readonly string[]> | undefined;
      refusedAlike?: ((refusal: Refusal) => void) | undefined;
    } = {},
  ): Promise<void> {
    this.batch = batch();
    this.again = again;
    // Copied, since the connector may change its entry while Marfa answers.
    const entries = sent.map((entry) => copied(entry));
    this.given = new Map(entries.map((given) => [given.source_id, given]));
    // The last of a repeated key wins, as the vendor's latest word on it.
    const latest = new Map(
      entries.map((given) => {
        const entry = withOriginalTags(
          this.withBeside(given, this.narrowed(given)),
          this.kind,
        );
        return [entry.source_id, entry];
      }),
    );
    const recalled = this.recalled([...latest.values()]);
    await this.knowOf([...latest.values()]);
    // A create that waits holds back every entry but those of rows agreed before.
    if (this.kind.suspended !== undefined)
      await this.store.fetch(
        [...latest.values()].flatMap((entry) => {
          const value = this.linkOf(cleaned(entry.properties));
          const row = this.find(value, earlier(entry), entry.source_id);
          return typeof row === "object" ? [row.id] : [];
        }),
      );
    const matched: [Entry, Item][] = [];
    const creates: [Entry, NewRow][] = [];
    for (const entry of latest.values()) {
      const properties = cleaned(entry.properties);
      const stray = [
        ...Object.keys(properties).filter(
          (field) =>
            field !== unwrittenKey &&
            !field.startsWith("@") &&
            !this.kind.fields.includes(field),
        ),
        ...Object.keys(entry.connections ?? {}).filter(
          (type) => !this.kind.connections.has(type),
        ),
      ];
      if (stray.length > 0) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `undeclared:${entry.source_id}`,
          `the entry ${entry.source_id} carries ${stray.join(", ")}, which the connector does not declare among its fields or its type's connections, so it is not written`,
        );
        continue;
      }
      const misplaced = Object.entries(entry.connections ?? {}).flatMap(
        ([type, targets]) =>
          targets.some(
            ({ position }) =>
              position !== undefined &&
              (this.kind.positioned?.has(type) !== true ||
                !Number.isFinite(position)),
          )
            ? [type]
            : [],
      );
      if (misplaced.length > 0) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `connection-position:${entry.source_id}`,
          `the entry ${entry.source_id} gives a position on ${misplaced.join(", ")} that is not a finite number or that its edge type does not hold, so it is not written`,
        );
        continue;
      }
      if (
        entry.file !== undefined &&
        fileFields.some((field) => !this.kind.fields.includes(field))
      ) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `file-fields:${entry.source_id}`,
          `the entry ${entry.source_id} carries a file, and its type's fields do not list ${fileFields.join(" and ")}, so it is not written`,
        );
        continue;
      }
      if (markOf(entry) === undefined) {
        this.hooks.condition(
          `read-only-reason:${entry.source_id}`,
          `the entry ${entry.source_id} gives a read-only reason that is blank or more than 500 characters, so the row's mark is left as it stands`,
        );
      }
      const value = this.linkOf(properties);
      if (this.kind.link !== undefined && value === undefined) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `unlinked:${entry.source_id}`,
          `the entry ${entry.source_id} names no ${this.kind.link}, so it is not written`,
        );
        continue;
      }
      const row = this.find(value, earlier(entry), entry.source_id);
      if (row === "elsewhere") {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `held-key:${entry.source_id}`,
          `the entry ${entry.source_id} names ${value ?? "no link"}, and a row linked to another of the vendor's items holds its natural key, so it is not written`,
        );
        continue;
      }
      if (forRow(this.kind, row, entry).owned === false) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.dealtWith?.(this.kind.type, entry);
        continue;
      }
      if (row !== undefined) {
        if (row.source_id !== entry.source_id) this.noteRenamed(row, value);
        matched.push([entry, row]);
        continue;
      }
      const keys = this.keysOfEntry(entry, value);
      if (keys.some((key) => this.kind.behind?.has(key) === true)) {
        this.noteMoved(entry, value);
        this.waitsOnFormer(entry);
        continue;
      }
      if (this.staysPurged(entry, value)) {
        this.counts.skipped += 1;
        this.remembered += 1;
        this.hooks.dealtWith?.(this.kind.type, entry);
        continue;
      }
      if (value !== undefined && this.ownerLinks?.has(this.kind.type, value)) {
        this.counts.skipped += 1;
        this.ownersCopies += 1;
        this.hooks.dealtWith?.(this.kind.type, entry);
        continue;
      }
      // In the bin on a former type when a run last looked, or purged there.
      if (this.staysBuried(entry, keys)) {
        this.remembered += 1;
        this.maybeBinned = true;
        this.waitsOnFormer(entry);
        continue;
      }
      if (this.hooks.leftUnder?.(this.kind.type, keys) === true) {
        this.noteMoved(entry, value);
        this.waitsOnFormer(entry);
        continue;
      }
      // Its row may be on a former target under the key it had before, and a
      // create would make a second.
      if (this.kind.formerLive === true && earlier(entry).length > 0) {
        this.heldBack.push(entry.source_id);
        this.noteMoved(entry, value);
        this.waitsOnFormer(entry);
        continue;
      }
      const occurredAt = instant(entry.occurred_at);
      const mark = markOf(entry);
      creates.push([
        entry,
        {
          source_id: entry.source_id,
          properties,
          ...(occurredAt !== undefined && { occurred_at: occurredAt }),
          ...(typeof mark === "string" && { read_only_reason: mark }),
        },
      ]);
    }
    await this.store.fetch(matched.map(([, row]) => row.id));
    await this.recallMade(matched);
    const writes = new Map<string, Write>();
    for (const [given, found] of matched) {
      if (writes.has(found.id)) await this.writeAll(writes);
      const row = this.byId.get(found.id) ?? found;
      const write = await this.ready(given, row);
      if (write !== undefined) writes.set(found.id, write);
    }
    await this.writeAll(writes);
    const { unwritten } = this;
    this.unwritten = [];
    if (unwritten.length > 0) await this.hooks.unwritten?.(unwritten);
    const making: Making[] = [];
    for (const [given, row] of creates) {
      const entry = await this.uploaded(given);
      if (entry === undefined) continue;
      making.push({
        row: { ...row, properties: cleaned(entry.properties) },
        entry,
      });
    }
    for (const page of paged(making)) {
      await this.createPage(page.map((one) => this.whole(one)));
    }
    for (const row of recalled) this.letGo(row);
    this.again = undefined;
    this.given = new Map();
    if (again === undefined) this.judge(refusedAlike);
  }

  private agreedFile(
    entry: Entry,
    agreement: Agreement | undefined,
  ): { entry: Entry; fresh: boolean } {
    if (entry.file === undefined) return { entry, fresh: false };
    const held = agreement?.file;
    if (held?.key !== entry.file.key) return { entry, fresh: true };
    const withFile = {
      ...entry,
      properties: {
        ...entry.properties,
        blob_ref: held.ref,
        mime_type: held.mime,
      },
    };
    this.files.set(withFile, held);
    return { entry: withFile, fresh: false };
  }

  // Loaded and uploaded within the run that writes it, since an unnamed blob is
  // swept.
  private async uploaded(entry: Entry): Promise<Entry | undefined> {
    const source = entry.file;
    if (source === undefined) return entry;
    this.checkStopped();
    const unloaded = (): void => {
      this.counts.skipped += 1;
      this.hooks.omitted?.();
      this.hooks.condition(
        `file-unloaded:${entry.source_id}`,
        // Not quoted: a loader's error can hold a signed address.
        `the file for ${entry.source_id} could not be fetched from the vendor, so its row waits`,
      );
    };
    const open = this.marfa.uploading();
    let loaded: Awaited<ReturnType<typeof source.load>> | undefined;
    let stored;
    while (stored === undefined) {
      // Before the bytes are asked for, since a vendor drops a stream nobody
      // reads.
      await open?.(this.signal);
      if (loaded === undefined || !(loaded.bytes instanceof Uint8Array)) {
        try {
          loaded = await source.load(this.signal);
        } catch (error) {
          if (this.signal.aborted) throw error;
          unloaded();
          return undefined;
        }
      }
      const read = vendorRead(loaded.bytes);
      try {
        stored = await this.marfa.upload(read.body, loaded.mime_type);
      } catch (error) {
        if (this.signal.aborted) throw error;
        if (open !== undefined && limited(error)) continue;
        if (read.failed(error)) unloaded();
        else await this.absorb(error, entry.source_id, false, entry);
        return undefined;
      }
    }
    const withFile = {
      ...entry,
      properties: {
        ...entry.properties,
        blob_ref: stored.hash,
        mime_type: stored.mime_type,
      },
    };
    this.files.set(withFile, {
      key: source.key,
      ref: stored.hash,
      mime: stored.mime_type,
    });
    return withFile;
  }

  // A row that moves to another of the vendor's items has the time of the one it
  // stood for before, which can come from another clock.
  private comparable<T extends Agreement | undefined>(
    agreement: T,
    row: Item,
    entry: Entry,
  ): T {
    const key =
      this.kind.link === undefined
        ? row.source_id
        : this.linkOf(row.properties);
    if (agreement === undefined || !earlier(entry).includes(key ?? ""))
      return agreement;
    const other = { ...agreement };
    Reflect.deleteProperty(other, "changedAt");
    return other;
  }

  // The row ready to take the entry, and what is to be written on it; none where
  // that is settled.
  private async ready(given: Entry, found: Item): Promise<Write | undefined> {
    const { owned, twoWay } = forRow(this.kind, found, given);
    if (owned === false) {
      this.hooks.omitted?.();
      this.hooks.dealtWith?.(this.kind.type, given);
      return undefined;
    }
    this.reached.add(found.id);
    this.hooks.ownTombstones?.cleared(this.kind.type, this.keysOf(found));
    let agreement = this.comparable(this.store.get(found.id), found, given);
    const agreed = this.agreedFile(given, agreement);
    let entry = agreed.entry;
    if (
      entry.changed_at !== undefined &&
      laterThan(agreement?.changedAt, entry.changed_at)
    ) {
      // Older than what the two sides agreed on: a read that lagged.
      this.counts.skipped += 1;
      this.hooks.dealtWith?.(this.kind.type, entry);
      return undefined;
    }
    if (found.state === "trashed" && !this.revives(entry, found, agreement)) {
      if (agreement?.sent !== undefined) {
        const kept = leftAsHeld(entry);
        const states = (field: string): boolean => !kept.has(field);
        const stated = new Set(Object.keys(agreement.sent).filter(states));
        const next = this.afterSent(agreement, found, entry, states);
        this.store.set(found.id, withoutSent(next, stated));
      }
      const { tags: choice } = this.kind;
      const vendor = choice && vendorTagsOf(entry, choice);
      const held = this.store.get(found.id);
      if (held?.tags?.sent !== undefined && vendor !== undefined)
        this.store.set(found.id, {
          ...held,
          tags: agreeAnsweredTags(held.tags, vendor),
        });
      if (held?.edges?.sent !== undefined) this.connects(found.id, entry);
      if (twoWay) this.keepUnwritten(found, entry);
      this.counts.skipped += 1;
      this.hooks.dealtWith?.(this.kind.type, entry);
      return undefined;
    }
    let row = found;
    let moved = false;
    let reopen = false;
    if (found.state === "archived") {
      try {
        reopen = await this.reopens(entry, found);
      } catch (error) {
        await this.absorb(error, entry.source_id, false, entry);
        return undefined;
      }
    }
    if (found.state === "trashed" || reopen) {
      const back: Item = { ...found, state: "active" };
      const { agreement: next } = this.merged(
        entry,
        back,
        agreement && { ...outOfBin(agreement), state: "active" },
      );
      if (!this.hasRoom(back, next, entry)) {
        this.leaveRoomless(found, entry, true);
        return undefined;
      }
      this.checkStopped();
      this.batch.tried += 1;
      try {
        const revived = await this.transition(found, "active", entry);
        if (revived === undefined) return undefined;
        row = revived;
      } catch (error) {
        await this.absorb(error, entry.source_id, false, entry);
        return undefined;
      }
      this.index(row);
      moved = true;
      // A row matched in the bin keeps the kit's record of its trash until
      // it is out of the bin: the watch reads a purge of it by that record.
      this.hooks.withdrawn?.drop(row.id);
      if (found.state === "trashed") {
        this.revived += 1;
        this.hooks.condition(
          `revived:${found.id}`,
          `the vendor changed ${found.id} while it was in the bin, so it was brought back`,
        );
      }
      if (agreement !== undefined) {
        agreement = { ...outOfBin(agreement), state: "active" };
        Reflect.deleteProperty(agreement, "stateBy");
        Reflect.deleteProperty(agreement, "stateAt");
      }
    }
    // Out of the bin before its trash was sent, so no restore's answer settles it.
    if (
      agreement?.state === row.state &&
      agreement.doubted !== true &&
      agreement.waiting?.[stateKey] === undefined
    )
      agreement = outOfBin(agreement);
    if (agreed.fresh) {
      const loaded = await this.uploaded(entry);
      if (loaded === undefined) return undefined;
      entry = loaded;
    }
    if (
      agreement !== undefined &&
      agreement.state !== "active" &&
      row.state === "active" &&
      !this.kind.revive &&
      laterThan(
        entry.changed_at,
        agreement.waiting?.[stateKey] ?? row.updated_at,
      ) &&
      !this.unchangedSince(agreement, entry)
    ) {
      // Where a trash deletes at the vendor, a change there after the restore
      // means it has the row again; where it only closes, the restore reopens.
      const waiting = { ...agreement.waiting };
      Reflect.deleteProperty(waiting, stateKey);
      agreement = { ...outOfBin(agreement), state: "active" };
      Reflect.deleteProperty(agreement, "waiting");
      if (Object.keys(waiting).length > 0) agreement.waiting = waiting;
    } else if (agreement?.stateBy === "cascade" && row.state !== "trashed") {
      // Out of another row's trash, which carried nothing either way.
      agreement = { ...agreement, state: agreedState(row.state) };
      Reflect.deleteProperty(agreement, "stateBy");
      Reflect.deleteProperty(agreement, "stateAt");
    } else if (
      this.kind.twoWay &&
      agreement !== undefined &&
      row.state !== agreement.state &&
      agreement.waiting?.[stateKey] === undefined
    ) {
      // A transition the log has not shown yet: carried this run.
      agreement = stateEdited(agreement, row);
    }
    // Restored, an edit from before the trash meets what the vendor had changed
    // by then. The rest waits for the restore, which reopens what was closed.
    if (agreement?.state === "trashed" && row.state !== "trashed") {
      const status = this.statusField();
      if (
        this.kind.revive !== false &&
        agreement.doubted === true &&
        status !== undefined &&
        !leftAsHeld(entry).has(status)
      )
        agreement = saidSinceBin(
          agreement,
          status,
          mark(held(cleaned(entry.properties), status)),
        );
      const { carriedAs } = agreement;
      // The trash closed none of those that the mapping moved meanwhile.
      const moved = carriedAs?.entered === false ? carriedAs.fields : [];
      agreement = outOfBin(
        agreement,
        [
          ...moved,
          ...changedInMarfa(agreement, this.kind.fields, row.properties),
        ].filter((field) => field !== status),
      );
    }
    const merging = { entry, row, agreement, moved };
    const plan = this.plan(merging);
    return typeof plan === "boolean" ? undefined : { ...merging, plan };
  }

  // Of an entry the vendor may say only once, for a row in the bin whose own trash
  // it hasn't taken: once the row is restored, a full read brings what isn't kept.
  private keepUnwritten(row: Item, entry: Entry): void {
    const agreement = this.store.get(row.id);
    if (agreement === undefined) return;
    const isCascaded = agreement.stateBy === "cascade";
    const isDeclined = agreement.state === "trashed" && !isCascaded;
    if (isDeclined && agreement.missed === undefined) return;
    const isChanged = !this.unchangedSince(agreement, entry);
    const isTold =
      isChanged || laterThan(entry.changed_at, agreement.changedAt);
    // Where a trash closes the item, what it says now can be the trash's own.
    const isKept = this.kind.revive === false && !isDeclined;
    this.unwritten.push({
      row,
      given: this.given.get(entry.source_id) ?? entry,
      isTold: isKept ? isTold : isChanged,
      isKept,
    });
    if (isKept || isDeclined) return;
    const tags = this.tagsNoted(agreement, agreement.tags, entry);
    if (tags === undefined && (agreement.doubted === true || !isTold)) return;
    const next: Agreement = {
      ...(isCascaded ? agreement : stateEdited(agreement, row)),
      ...(tags !== undefined && { tags }),
      doubted: true,
    };
    if (!this.store.hasRoomFor(row.id, next)) {
      this.hooks.inboundRefused?.();
      this.held += 1;
    }
    this.store.set(row.id, next);
  }

  // Whether the entry is older than what is known of the vendor's item.
  isBehind(agreement: Agreement, row: Item, given: Entry): boolean {
    const { changedAt } = this.comparable(agreement, row, given);
    return (
      given.changed_at !== undefined &&
      [changedAt, agreement.newer?.changed_at].some((known) =>
        laterThan(known, given.changed_at),
      )
    );
  }

  // Each field of the row that the vendor changed since the two sides agreed, with
  // its value there. One that the entry leaves out stays as an earlier one had it.
  newerOf(
    row: Item,
    agreement: Agreement,
    given: Entry,
  ): Readonly<Record<string, JsonValue>> {
    const { link, derived } = this.kind;
    const compared = this.kind.fields.filter(
      (field) =>
        field !== link &&
        !derived.has(field) &&
        !fileFields.includes(field) &&
        !field.startsWith("@"),
    );
    const said = Object.fromEntries(
      this.movedIn(given, row, compared).flatMap((field) => {
        const value = given.properties[field] ?? null;
        // Changed in Marfa alone, a field of the vendor's is only to be put back.
        const isNews =
          !mirrors(this.kind, field, row.properties) ||
          mark(value) !== at(agreement.vendor, field);
        return isNews ? [[field, value]] : [];
      }),
    );
    return {
      ...Object.fromEntries(
        Object.entries(agreement.newer?.properties ?? {}).filter(([field]) =>
          given.keep?.includes(field),
        ),
      ),
      ...(JSON.parse(JSON.stringify(said)) as Record<string, JsonValue>),
    };
  }

  // What the entry says of the occurrence that the vendor's item is at, where that
  // isn't the one that the two sides agreed on. A long text names none.
  movedOnIn(
    row: Item,
    agreed: Agreement,
    given: Entry,
  ): Readonly<Record<string, JsonValue>> | undefined {
    const { occurrences, omitted } = this.kind;
    if (occurrences?.dates.some((field) => given.keep?.includes(field)))
      return agreed.newer?.movedOn;
    const agreement = this.comparable(agreed, row, given);
    if (
      occurrences?.of(given.properties) === undefined ||
      this.isAsAgreed(agreement, this.narrowed(given), given.properties)
    )
      return undefined;
    return Object.fromEntries(
      [
        ...omitted,
        ...this.withCompletion(occurrences.dates, row, given),
      ].flatMap((field) => {
        const value = (held(given.properties, field) ?? null) as JsonValue;
        return JSON.stringify(value).length <= finerLength
          ? [[field, value]]
          : [];
      }),
    );
  }

  // Writes that on the row, now out of the bin, as a read of the vendor would have.
  // `false` where that waits for a later run. What Marfa refuses, and a field that
  // the mapping has since left out, stay in `newer`.
  async takeNewer(id: string): Promise<boolean> {
    const row = this.known(id);
    const agreement = this.store.get(id);
    if (row === undefined || agreement?.newer === undefined) return true;
    const { newer, attempted, delivered } = agreement;
    const { movedOn, ...left } = newer;
    const said = { ...movedOn, ...newer.properties };
    const fields = Object.keys(said).filter((field) =>
      this.kind.fields.includes(field),
    );
    if (fields.length === 0) return true;
    this.refusedFor.delete(id);
    this.store.set(id, outOfBin(agreement, fields));
    const settled = await this.settleFields(
      {
        source_id: row.source_id ?? "",
        // The whole item, since a kind's policy reads more of it than what changed.
        properties: { ...unviewed(row.properties), ...said },
        ...(newer.changed_at !== undefined && { changed_at: newer.changed_at }),
      },
      id,
      fields,
      movedOn !== undefined,
    );
    // A date settles together with what else tells of a completion.
    const isSettled = fields.every((field) => settled.includes(field));
    const now = this.store.get(id);
    if (now === undefined) return false;
    this.store.set(id, {
      ...now,
      ...(attempted !== undefined && { attempted }),
      ...(delivered !== undefined && { delivered }),
      newer: {
        ...(isSettled ? left : newer),
        properties: withoutFields(newer.properties, new Set(settled)) ?? {},
      },
    });
    return isSettled || (this.refusedFor.has(id) && !this.awaitingCopy.has(id));
  }

  // What the entry says of the tags is kept with the agreement until they are
  // settled, so a run that stops first leaves it for the next.
  private tagsNoted(
    agreement: Agreement,
    was: AgreedTags | undefined,
    entry: Entry,
    adopt?: Adopt,
  ): AgreedTags | undefined {
    if (this.kind.tags === undefined) return undefined;
    const tags = notedTags(this.kind.tags, was, entry, adopt);
    if (tags === undefined || fits({ ...agreement, tags })) return tags;
    const left = { ...tags };
    delete left.seen;
    return left;
  }

  // What is to be written, or whether the entry is agreed with nothing to write.
  private plan({
    entry,
    row,
    agreement,
    moved,
    part,
  }: Merging): Plan | boolean {
    const kind = forRow(this.kind, row, entry);
    if (kind.owned === false) {
      this.hooks.omitted?.();
      if (part === undefined) this.hooks.dealtWith?.(this.kind.type, entry);
      return false;
    }
    const merged = this.merged(entry, row, agreement);
    if (merged.note !== undefined) this.hooks.note(merged.note);
    const rekey =
      this.kind.link === undefined && row.source_id !== entry.source_id
        ? entry.source_id
        : undefined;
    const wanted = row.source === this.kind.source ? markOf(entry) : undefined;
    const readOnlyReason =
      wanted !== undefined && wanted !== row.read_only_reason
        ? wanted
        : undefined;
    const writes =
      merged.write || rekey !== undefined || readOnlyReason !== undefined;
    if (!this.hasRoom(row, merged.agreement, entry, kind.adopt, part)) {
      const isNews =
        writes ||
        !isDeepStrictEqual(merged.agreement.vendor, agreement?.vendor);
      this.leaveRoomless(row, entry, isNews, part);
      return false;
    }
    if (writes) return { kind, merged, rekey, readOnlyReason };
    this.hooks.withdrawn?.drop(row.id);
    this.agree(row.id, merged.agreement, entry, kind.adopt, part);
    this.report(row.id, merged);
    this.count(row.id, moved ? "updated" : "unchanged");
    return true;
  }

  private hasRoom(
    row: Item,
    agreement: Agreement,
    entry: Entry,
    adopt?: Adopt,
    part?: readonly string[],
  ): boolean {
    return this.store.hasRoomFor(
      row.id,
      this.agreedWith(row.id, agreement, entry, adopt, part),
    );
  }

  // An entry with news is read again from where it was until that can be agreed.
  // One with none meets an edit in Marfa that the agreement has no room to note.
  private leaveRoomless(
    row: Item,
    entry: Entry,
    isNews: boolean,
    part?: readonly string[],
  ): void {
    // Fewer connections make room for the rest.
    if (part === undefined && row.state !== "trashed")
      this.connects(row.id, entry);
    if (!isNews) {
      if (!this.store.oversized.has(row.id))
        this.store.oversized.set(row.id, "unsaved");
      this.count(row.id, "unchanged");
      return;
    }
    this.store.oversized.set(row.id, "vendor");
    this.counts.skipped += 1;
    if (this.again) return;
    this.hooks.inboundRefused?.();
    this.held += 1;
  }

  private statusField(): string | undefined {
    return this.kind.fieldMap?.statusField() ?? this.kind.statusField;
  }

  // The agreement with what is about to be written on the row, or none where the
  // row takes nothing that a later run could mistake for an edit. An agreement
  // with no room for the fields goes without them.
  private withWrite(
    row: Item,
    agreement: Agreement | undefined,
    properties: Readonly<Record<string, unknown>>,
    next: Agreement,
    lost: readonly string[] = [],
    occurrence?: Occurrence,
  ): Agreement | undefined {
    if (agreement === undefined) return undefined;
    const { copying } = this.store.get(row.id) ?? {};
    const status = this.statusField();
    const before = marksOf(this.kind.fields, row.properties);
    const marks = Object.fromEntries(
      Object.entries(marksOf(this.kind.fields, properties)).filter(
        ([field, value]) =>
          field !== status &&
          // Agreed alone, a moved link would lose what the entry that moved it
          // had the row keep, so the next run puts it back and moves it again.
          field !== this.kind.link &&
          value !== before[field],
      ),
    );
    const { paired } = next;
    const writesStatus =
      status !== undefined &&
      paired !== undefined &&
      paired.row !== literalOf(row.properties, status);
    if (Object.keys(marks).length === 0 && !writesStatus) return undefined;
    const kept: Agreement = {
      ...withoutWriting(agreement),
      ...(copying !== undefined && { copying }),
      ...(writesStatus && {
        statusWrite: {
          version: row.version,
          key: this.keyId,
          field: status,
          physical:
            paired.type === this.kind.fieldMap?.target
              ? (this.kind.fieldMap.targetStatusField() ?? status)
              : status,
          paired,
          vendorMark: at(next.vendor, status),
          localMark: at(next.marfa, status),
          ...(occurrence !== undefined && { occurrence }),
        },
      }),
    };
    const whole = {
      ...kept,
      writing: {
        version: row.version,
        marks,
        ...(lost.length > 0 && { lost }),
      },
    };
    if (Object.keys(marks).length + lost.length > 0 && fitsWhole(whole))
      return whole;
    return writesStatus ? kept : undefined;
  }

  private async writeAll(writes: Map<string, Write>): Promise<void> {
    const batch = [...writes.values()];
    writes.clear();
    const unkept = await this.keepWrites(batch.map(keepable));
    for (const write of batch) {
      const { id } = write.row;
      if (unkept.has(id)) await this.absorb(gone(id), write.entry.source_id);
      else await this.write(write);
    }
  }

  // Answers the rows that must not be written, since Marfa kept nothing.
  private async keepWrites(
    writes: readonly {
      readonly row: Item;
      readonly agreement: Agreement | undefined;
      readonly properties: Readonly<Record<string, unknown>>;
      readonly next: Agreement;
      readonly lost?: readonly string[];
      readonly entry?: Entry;
      readonly part?: readonly string[] | undefined;
    }[],
  ): Promise<ReadonlySet<string>> {
    const keeping: string[] = [];
    for (const write of writes) {
      const { row, agreement, properties, next, lost, entry, part } = write;
      const kept = this.withWrite(
        row,
        agreement,
        properties,
        next,
        lost,
        entry && this.occurrenceSettled(entry, part),
      );
      if (kept === undefined) continue;
      this.store.set(row.id, kept);
      keeping.push(row.id);
    }
    return this.store.keep(keeping, () => {
      this.checkStopped();
    });
  }

  // Merges the entry into the row and into what was agreed, and answers whether
  // that is agreed.
  private async mergeIn(merging: Merging): Promise<boolean> {
    const plan = this.plan(merging);
    if (typeof plan === "boolean") return plan;
    const write = { ...merging, plan };
    return (await this.keepWrite(write)) && this.write(write);
  }

  private async keepWrite(write: Write): Promise<boolean> {
    const { id } = write.row;
    if (!(await this.keepWrites([keepable(write)])).has(id)) return true;
    await this.absorb(gone(id), write.entry.source_id);
    return false;
  }

  private async write({ plan: planned, ...merging }: Write): Promise<boolean> {
    const { entry, part } = merging;
    let { row, agreement } = merging;
    let plan: Plan = planned;
    this.batch.tried += 1;
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) {
        const again = { ...merging, row, agreement };
        const next = this.plan(again);
        if (typeof next === "boolean") return next;
        plan = next;
        if (!(await this.keepWrite({ ...again, plan }))) return false;
      }
      const { kind, merged, rekey, readOnlyReason } = plan;
      this.checkStopped();
      const keeping: CopyKept = {};
      const losing = [...merged.lost, ...merged.replaced];
      if (
        losing.length > 0 &&
        this.kind.copies !== undefined &&
        agreement !== undefined
      ) {
        try {
          await this.keepCopy(row, losing, keeping);
        } catch (error) {
          await this.absorb(error, entry.source_id, false, entry);
          return false;
        }
        if (keeping.copy === undefined && keeping.lasting === undefined) {
          this.awaitCopy(row, agreement, losing, keeping);
          return false;
        }
      }
      const field = this.statusField();
      const { paired } = merged.agreement;
      const writesStatus =
        field !== undefined &&
        paired !== undefined &&
        paired.row !== literalOf(row.properties, field);
      try {
        const written = await this.marfa.update(
          row.id,
          row.version,
          merged.properties,
          merged.occurredAt,
          rekey,
          writesStatus ||
            this.kind.policy !== undefined ||
            this.kind.finer !== undefined ||
            this.kind.readBack !== undefined ||
            this.kind.fieldMap?.statusField() !== undefined,
          readOnlyReason,
        );
        this.index(written.item);
        this.hooks.withdrawn?.drop(row.id);
        this.agree(row.id, merged.agreement, entry, kind.adopt, part);
        if (keeping.copy !== undefined || keeping.lasting !== undefined)
          this.dropCopying(row.id);
        this.report(row.id, merged, keeping);
        this.count(row.id, written.unchanged ? "unchanged" : "updated");
        return true;
      } catch (error) {
        if (
          attempt === 0 &&
          error instanceof Refusal &&
          error.code === "version_conflict"
        ) {
          const current = await this.marfa.item(row.id);
          if (current !== undefined) {
            if (writesStatus && agreement && !agreement.paired) {
              // The refused exact write cannot have changed this version.
              // Keep its before-image when merging the intervening edit.
              const before = literalOf(row.properties, field);
              agreement = {
                ...agreement,
                paired: { type: paired.type, row: before, base: before },
              };
            }
            this.index(current);
            row = current;
            continue;
          }
        }
        const why =
          error instanceof Refusal
            ? `${error.code}, ${error.detail}`
            : String(error);
        if (error instanceof Refusal && !raced.has(error.code))
          this.refusedFor.set(row.id, why);
        if (merged.lost.length > 0)
          this.laterRefused.set(row.id, {
            values: new Map(
              [
                ...merged.lost,
                ...(field !== undefined && merged.lost.includes(field)
                  ? [statusLiteralKey]
                  : []),
              ].map((key) => [key, held(merged.properties, key)]),
            ),
            why,
          });
        await this.absorb(error, entry.source_id, false, entry, true);
        return false;
      }
    }
  }

  // An archived row comes back when the vendor moves it out of its archive, or
  // sends it again after this connector archived it. The agreement is saved
  // after the archive, so a host replacing the key between the two writes
  // leaves it saying active: the sign-in that archived the row decides.
  private async reopens(entry: Entry, found: Item): Promise<boolean> {
    const archived = this.kind.archived;
    if (archived?.(entry.properties) === true) return false;
    if (archived?.(found.properties) === true) return true;
    const item = await this.marfa.item(found.id, true);
    return item !== undefined && this.isOwn(item.state_writer);
  }

  private revives(
    entry: Entry,
    found: Item,
    agreement: Agreement | undefined,
  ): boolean {
    return (
      this.kind.revive !== false &&
      agreement?.state === "trashed" &&
      // Another row's trash never reached the vendor.
      agreement.stateBy !== "cascade" &&
      (this.kind.revive !== "delivered" ||
        agreement.stateBy === "vendor" ||
        (agreement.delivered !== undefined &&
          agreement.delivered === found.trashed_at)) &&
      agreement.waiting?.[stateKey] === undefined &&
      !this.unchangedSince(agreement, entry)
    );
  }

  private unchangedSince(agreement: Agreement, entry: Entry): boolean {
    const { fields, derived } = this.kind;
    const { trashWord } = agreement;
    const compared = fields.filter((field) => !derived.has(field));
    const status = compared.find((field) => field === this.statusField());
    if (
      trashWord !== undefined &&
      status !== undefined &&
      entry.keep?.includes(status) !== true
    ) {
      // Where each landed says nothing: two of the vendor's words can land as one,
      // and the mapping can have moved one since.
      const word =
        held(entry.properties, statusVendorKey) ??
        held(entry.properties, status);
      const { vendor } = this.asRead({
        ...agreement,
        vendor: { ...agreement.vendor, [status]: trashWord },
      });
      return (
        mark(word) === at(vendor, status) &&
        unchangedAtVendor(
          agreement,
          compared.filter((field) => field !== status),
          entry,
        )
      );
    }
    const word = held(entry.properties, statusVendorKey);
    const last = agreement.paired && lastVendorWord(agreement.paired);
    // A word the row has no place for is still a word the vendor gave.
    if (
      status !== undefined &&
      typeof word === "string" &&
      !Object.hasOwn(entry.properties, status) &&
      last !== undefined &&
      last !== word
    )
      return false;
    return unchangedAtVendor(this.asRead(agreement), compared, entry);
  }

  private afterSent(
    agreement: Agreement,
    row: Item,
    entry: Entry,
    states: (field: string) => boolean,
  ): Agreement {
    if (agreement.sent === undefined) return agreement;
    const stated = cleaned(entry.properties);
    const taken = this.sentTaken(
      agreement,
      Object.keys(agreement.sent).filter(
        (field) =>
          states(field) &&
          !isUnfilled(agreement, field, mark(held(row.properties, field))),
      ),
      row.properties,
      entry,
    );
    const next = this.withOccurrenceSent(
      agreeAnswered(agreement, taken, row, stated),
      agreement,
      row,
      entry,
      taken,
    );
    const status = this.statusField();
    const sent = status === undefined ? undefined : taken.get(status);
    if (
      status === undefined ||
      sent === undefined ||
      next.paired === undefined ||
      (next.vendor[status] === agreement.vendor[status] &&
        next.marfa[status] === agreement.marfa[status])
    )
      return next;
    const word = Object.hasOwn(stated, statusVendorKey)
      ? stated[statusVendorKey]
      : stated[status];
    return {
      ...next,
      paired: pairedOn(
        this.kind.fieldMap,
        next.paired,
        typeof word === "string" ? word : null,
        ...(sent.mark !== next.vendor[status] && typeof sent.value === "string"
          ? [sent.value]
          : []),
      ),
    };
  }

  // What a read first says of a field that a create made the item without is where
  // the vendor started it, if the item is as it was made. A status says so by its
  // word too: one that a new item starts at, or that it was handed over with. After
  // a try with no answer it can be a change instead, so an edit made before it is
  // `doubted`, and one made since is any conflict's.
  private asStarted(
    { changed_at, properties }: Entry,
    row: Item,
    agreement: Agreement,
    states: (field: string) => boolean,
  ): { agreement: Agreement; doubted: readonly string[] } {
    const { attempted, byHand, edited, vendor, waiting } = agreement;
    const status = this.statusField();
    const paired =
      agreement.paired ??
      (attempted === undefined || status === undefined
        ? undefined
        : // Its create was never settled, so nothing was agreed.
          pairedAsMade(this.kind.fieldMap, status, {
            type: row.type,
            properties: {},
          }));
    const made = madeIn(agreement, changed_at);
    const isEdited = (field: string): boolean =>
      changedInMarfa(agreement, [field], row.properties).length > 0;
    const isStart = (field: string): boolean =>
      made !== undefined &&
      (made.lost !== true ||
        !isEdited(field) ||
        laterThan(
          changed_at,
          lastEdited(
            waiting?.[field],
            edited?.[field],
            mark(held(row.properties, field)),
            row.updated_at,
          ),
        ));
    const starts = sideOf(
      this.kind.fields.filter(
        (field) =>
          field !== status &&
          isStart(field) &&
          states(field) &&
          at(vendor, field) === "" &&
          byHand?.includes(field) !== true,
      ),
      cleaned(properties),
    );
    const next = startedWith(agreement, starts);
    const doubted =
      made?.lost === true
        ? Object.keys(starts).filter(
            (field) =>
              isEdited(field) &&
              starts[field] !== mark(held(row.properties, field)),
          )
        : [];
    if (
      status === undefined ||
      paired === undefined ||
      !isUnheard({ ...agreement, paired }, status) ||
      literalOf(row.properties, status) === paired.base
    )
      return { agreement: next, doubted };
    const word = held(properties, statusVendorKey) ?? held(properties, status);
    const { base, type } = paired;
    const { fieldMap } = this.kind;
    const handed =
      typeof base === "string" && type !== this.kind.type
        ? fieldMap?.wordBack(base)
        : base;
    const isStartWord =
      word === handed || this.kind.startWords?.has(String(word)) === true;
    if (typeof word !== "string" || !(isStartWord || isStart(status)))
      return { agreement: next, doubted };
    return {
      agreement: startedOn({ ...next, paired }, status, word, properties),
      doubted:
        isStartWord ||
        made?.lost !== true ||
        literalOf(row.properties, status) === held(properties, status)
          ? doubted
          : [...doubted, status],
    };
  }

  // What the two sides last agreed on of an item that a create with no answer made.
  // The vendor changed each field that it holds as no try sent it, and a person each
  // that the row held otherwise at a try.
  agreeFound(
    id: string,
    given: Entry,
    starts: Readonly<Record<string, string>>,
    // As it was kept before the try that found the item.
    before: Agreement | undefined,
  ): void {
    const row = this.known(id);
    const agreement = this.store.get(id);
    if (row === undefined || agreement === undefined) return;
    const { properties } = row;
    const { fieldMap, link, merges = [], statusWords = [] } = this.kind;
    const status = this.statusField();
    const entry = this.withBeside(given, this.narrowed(given));
    const kept = leftAsHeld(entry);
    const fields = watchedFields(this.kind).filter(
      (field) => field !== link && !mirrors(this.kind, field, properties),
    );
    const stated = cleaned(entry.properties);
    // Moved by the mapping since they were sent, so an empty one is no edit.
    const unfilled = before?.carriedAs?.unheard ?? [];
    const untold = fields.filter(
      (field) =>
        before !== undefined &&
        isUntold(before, field) &&
        !Object.hasOwn(starts, field) &&
        !unfilled.includes(field),
    );
    const unsettled = untold.filter((field) =>
      [properties, stated].every((one) => mark(held(one, field)) !== ""),
    );
    const states = (field: string): boolean =>
      ![...kept, ...unfilled, ...unsettled].includes(field);

    const sent = { ...agreement.sent };
    for (const field of fields.filter(states)) {
      const start = starts[field];
      // Of a row that never held one, nothing was asked beside what it starts at.
      if (
        start !== undefined &&
        lastTriedBut(agreement, field, "") !== undefined
      )
        sent[field] = [
          mark(field === status ? asViewed(fieldMap, start) : start),
        ];
      else if (untold.includes(field) || !Object.hasOwn(sent, field))
        sent[field] = [""];
    }
    const paired =
      status === undefined ? undefined : pairedAsMade(fieldMap, status, row);
    const made = { ...agreement, sent, ...(paired && { paired }) };
    const taken = this.sentTaken(made, fields, properties, entry);
    const theirs: Record<string, string> = {};
    const ours: Record<string, string> = {};
    for (const field of fields) {
      if (!states(field) || taken.has(field)) continue;
      const now = mark(held(properties, field));
      // The try that finds the item may not have sent what the row holds.
      theirs[field] = lastTriedBut({ sent }, field, now) ?? now;
      ours[field] =
        lastTriedBut(agreement, field, now) ??
        (merges.includes(field) ? "" : now);
    }

    // What a person has where one was moved to gives way to the vendor's, with a word.
    const standing = [
      ...unsettled,
      ...unfilled.filter((field) => agreement.byHand?.includes(field)),
    ];
    const next = startedWith(
      agreedOn(this.afterSent(made, row, entry, states), theirs, ours),
      marksOf(
        unfilled.filter(
          (field) => taken.has(field) && !standing.includes(field),
        ),
        stated,
      ),
    );
    next.marfa = { ...next.marfa, ...sideOf(standing, properties) };
    next.byHand = [...new Set([...(next.byHand ?? []), ...standing])];
    if (status !== undefined && paired !== undefined && status in theirs) {
      const wordOf = (marked: string | undefined): string | null =>
        [properties[status], starts[status], ...statusWords].find(
          (one): one is string =>
            typeof one === "string" && one !== "" && mark(one) === marked,
        ) ?? null;
      next.paired = {
        ...(ours[status] === mark(held(properties, status))
          ? paired
          : pairedOn(fieldMap, paired, wordOf(ours[status]))),
        vendor: wordOf(theirs[status]),
      };
    }
    const noted = noteWaiting(
      next,
      fields.filter(
        (field) =>
          !unfilled.includes(field) || mark(held(properties, field)) !== "",
      ),
      properties,
      row.updated_at,
    );
    const waiting: Readonly<Record<string, string>> = {
      ...withoutFields(
        agreement.waiting,
        new Set([createKey, ...this.kind.fields]),
      ),
      ...noted.waiting,
    };
    for (const key of ["sent", "tried", "waiting"] as const)
      Reflect.deleteProperty(next, key);
    // Such a field is merged from what the create left at the vendor, which only the
    // vendor can tell.
    const isMerging = (field: string): boolean =>
      Object.hasOwn(theirs, field) && Object.hasOwn(waiting, field);
    if (!merges.some(isMerging)) Reflect.deleteProperty(next, "made");
    this.store.set(id, {
      ...next,
      ...(Object.keys(waiting).length > 0 && { waiting, edited: noted.edited }),
    });
    this.reached.add(id);
  }

  // The occurrence that the vendor states follows the dates that it was sent.
  private withOccurrenceSent(
    next: Agreement,
    before: Agreement,
    { properties }: Item,
    entry: Entry,
    taken: ReturnType<typeof sentIn>,
  ): Agreement {
    const { occurrences, fields } = this.kind;
    const stated = this.repeatingIn(entry);
    if (
      occurrences === undefined ||
      stated === undefined ||
      !occurrences.dates.some((field) => taken.has(field))
    )
      return next;
    // A date that was sent can move the others with it.
    const asSent = { ...properties };
    for (const [field, { value }] of taken) asSent[field] = value;
    const isAsSent =
      occurrences.isShown(asSent, stated) ||
      occurrences.dates.every(
        (field) =>
          !fields.includes(field) ||
          taken.has(field) ||
          unchangedAtVendor(before, [field], entry),
      );
    const occurrence = occurrenceOf(occurrences, stated);
    return isAsSent && occurrence !== undefined
      ? { ...next, occurrence }
      : next;
  }

  // The fields by which the row completes an occurrence that the vendor isn't at,
  // where a completion sent now would use up another, and what to say of it.
  // `lost` names the fields that go to the vendor's later value.
  private passesIn(
    row: Item,
    entry: Entry,
    agreement: Agreement,
    lost: readonly string[],
  ): { fields: ReadonlySet<string>; notCompleted: string } | undefined {
    const { occurrences, fields } = this.kind;
    const { properties } = row;
    const stated = this.repeatingIn(entry);
    const status = this.statusField();
    if (
      occurrences === undefined ||
      stated === undefined ||
      status === undefined ||
      // Of an item whose create got no answer, no occurrence was agreed.
      agreement.made !== undefined ||
      // What was edited once the completion was sent is of the next one.
      changedInMarfa(agreement, [status], properties).length === 0
    )
      return undefined;
    const { dates } = occurrences;
    const completes = occurrences.completedBy(properties);
    for (const field of completes)
      if (dates.includes(field))
        throw new Error(
          `${field} is a date of an occurrence, not a completion`,
        );
    if (completes.length === 0) return undefined;
    const isShown = occurrences.isShown(properties, stated);
    const isDated = fields.includes(dates[0]);
    const completedAt = lastEdited(
      agreement.waiting?.[status],
      agreement.edited?.[status],
      mark(held(properties, status)),
      row.updated_at,
    );
    // Where no occurrence was kept, what the vendor changed after the completion
    // can have come onto the row beside it, its next date too.
    const isUnsure =
      agreement.occurrence === undefined &&
      (isShown || !isDated) &&
      laterThan(agreement.changedAt, completedAt);
    const isDateSet =
      changedInMarfa(
        agreement,
        dates.filter((field) => fields.includes(field)),
        properties,
      ).length > 0;
    const isStillThere =
      (agreement.occurrence === nextOccurrence
        ? isDateSet
        : this.isAsAgreed(agreement, entry, stated)) &&
      // The person completed the date that they set, which the vendor's replaces.
      !lost.some((field) => dates.includes(field));
    if (!isUnsure && (isShown || isStillThere)) return undefined;
    const now = occurrences.of(stated) ?? "";
    const then = !isDated
      ? undefined
      : occurrences.of({
          ...stated,
          ...(isDateSet || agreement.occurrence === nextOccurrence
            ? occurrenceOf(occurrences, properties)
            : agreement.occurrence
          )?.dates,
        });
    return {
      fields: new Set(completes),
      notCompleted: `${row.id} was completed in Marfa${then === undefined || then === now ? "" : ` for ${then}`}, but the vendor has it at ${now}, so no completion is sent now`,
    };
  }

  // Whether the vendor is still at the occurrence that the two sides last agreed
  // on. It leaves one by a completion there or a new date, which look the same.
  private isAsAgreed(
    agreement: Agreement,
    entry: Entry,
    stated: Readonly<Record<string, unknown>>,
  ): boolean {
    const { occurrences, fields } = this.kind;
    if (occurrences === undefined) return true;
    // Where the completion that was sent took it isn't known.
    if (agreement.occurrence === nextOccurrence) return false;
    if (agreement.occurrence !== undefined)
      return occurrences.isShown(agreement.occurrence.dates, stated);
    if (
      entry.changed_at !== undefined &&
      entry.changed_at === agreement.changedAt
    )
      return true;
    const dates = occurrences.dates.filter((field) => fields.includes(field));
    return dates.length > 0 && unchangedAtVendor(agreement, dates, entry);
  }

  // What the entry states of an item that repeats.
  private repeatingIn(
    entry: Entry,
  ): Readonly<Record<string, unknown>> | undefined {
    const stated = statedIn(entry);
    return stated && this.kind.occurrences?.of(stated) === undefined
      ? undefined
      : stated;
  }

  private sentTaken(
    agreement: Agreement,
    fields: readonly string[],
    properties: Readonly<Record<string, unknown>>,
    entry: Entry,
  ): ReturnType<typeof sentIn> {
    const whole = {
      ...entry,
      properties: { ...statedIn(entry), ...entry.properties },
    };
    return sentIn(agreement, fields, properties, {
      properties: cleaned(entry.properties),
      coarsely: (row) => finerOf(this.kind, { properties: row }, whole),
      words: this.kind.statusWords,
    });
  }

  private asRead(agreement: Agreement): Agreement {
    return statusAsRead(
      this.kind.readBack,
      this.kind.fieldMap?.statusField() ?? this.kind.statusField,
      agreement,
    );
  }

  private merged(
    entry: Entry,
    row: Item,
    agreed: Agreement | undefined,
    fields?: readonly string[],
    // What to say once it is written, since not every comparison is.
  ): Merged & { readonly note?: string } {
    const kind = forRow(this.kind, row, entry);
    const unstated = leftAsHeld(entry);
    const states = (field: string): boolean => !unstated.has(field);
    const { agreement, doubted = [] } =
      agreed === undefined
        ? {}
        : this.asStarted(
            entry,
            row,
            statusAsSeen(
              this.kind.fieldMap,
              this.asRead(this.afterSent(agreed, row, entry, states)),
              row.properties,
            ),
            states,
          );
    const carriedBefore = this.again?.get(entry.source_id);
    const merging: MergeInput = {
      fields: (fields ?? kind.fields).filter((field) =>
        kind.fields.includes(field),
      ),
      readOnly: (field) => mirrors(kind, field, row.properties),
      unreadable: (field) => unreadableIn(kind, field, row.properties),
      observe: (field) => kind.observed?.has(field) === true,
      retired: clearedFrom(kind, row).filter(
        (field) => entry.keep?.includes(field) !== true,
      ),
      preserveFirst: kind.firstAgreement === "preserve",
      firstHold: kind.firstAgreement === "hold",
      adopt: kind.adopt,
      finer: kind.finerNow,
      readBack: readBackIn(kind, row, entry),
      merges: kind.merges,
      asAgreed: carriedBefore && new Set(carriedBefore),
      agreement,
      row: {
        properties: row.properties,
        occurred_at: row.occurred_at,
        updated_at: row.updated_at,
        state: row.state,
      },
      entry,
    };
    const usual = merge(merging);
    const passes =
      agreement && this.passesIn(row, entry, agreement, usual.lost);
    const plain =
      passes === undefined
        ? usual
        : merge({ ...merging, passes: passes.fields });
    const merged = {
      ...this.withStatus(
        entry,
        row.properties,
        agreement,
        this.byOwnWord(entry, agreement, plain, kind),
        kind,
      ),
      ...(plain.passed.length > 0 &&
        passes && { notCompleted: passes.notCompleted }),
      doubted,
    };
    if (agreement === undefined) return merged;
    const replaces = (field: string): boolean =>
      unsentMark(kind, row, field) !== unsentMark(kind, merged, field);
    const lost = [
      ...merged.lost,
      ...Object.entries(agreement.unsent ?? {}).flatMap(
        ([field, { mark: edit }]) =>
          edit === unsentMark(kind, row, field) &&
          replaces(field) &&
          ![...merged.lost, ...merged.replaced].includes(field)
            ? [field]
            : [],
      ),
    ];
    const word = ownWord(kind, row, agreement);
    const status = this.statusField();
    if (word === undefined || status === undefined) return { ...merged, lost };
    const others = (fields: readonly string[]): string[] =>
      fields.filter((field) => field !== status);
    const settled = {
      ...merged,
      lost: others(lost),
      kept: others(merged.kept),
    };
    if (!replaces(status)) return settled;
    // What a person wrote in a field of text is no word of the item's own type.
    if (kind.fieldMap?.plainStatus === true && word !== null)
      return { ...settled, lost: [...settled.lost, status] };
    return {
      ...settled,
      note: `the vendor's change to ${status} on ${row.id} replaces ${word ?? "none"}, which the vendor was not told of`,
    };
  }

  // Two of the vendor's words can read as one of the row's, so the marks miss a
  // change between them. The later of it and the edit still wins.
  private byOwnWord(
    entry: Entry,
    agreement: Agreement | undefined,
    merged: Merged,
    kind: Spec,
  ): Merged {
    const status = this.kind.fieldMap?.statusField();
    const word = entry.properties[statusVendorKey];
    const last = agreement?.paired && lastVendorWord(agreement.paired);
    if (
      status === undefined ||
      typeof word !== "string" ||
      last === undefined ||
      last === word ||
      saidByTrash(agreement, merged, status) ||
      entry.keep?.includes(status) === true ||
      kind.observed?.has(status) === true ||
      kind.merges?.includes(status) === true ||
      [
        ...merged.kept,
        ...merged.lost,
        ...merged.taken,
        ...merged.finerKept,
      ].includes(status)
    )
      return merged;
    const since = merged.agreement.waiting?.[status];
    if (since === undefined) return merged;
    const side = laterThan(entry.changed_at, since) ? "lost" : "kept";
    return { ...merged, [side]: [...merged[side], status] };
  }

  // The entry as it speaks for these fields alone, once it is mapped whole.
  private partOf(given: Entry, row: Item, fields: readonly string[]): Entry {
    const keep = [
      ...(given.keep ?? []),
      ...[
        ...this.kind.fields,
        ...this.kind.readsBack,
        ...this.kind.retired,
      ].filter((field) => !fields.includes(field)),
    ];
    const { properties } = this.withBeside(
      { ...given, keep },
      this.narrowed(given),
    );
    return {
      source_id: row.source_id ?? given.source_id,
      properties,
      keep,
      ...(given.changed_at !== undefined && { changed_at: given.changed_at }),
      ...(typeof row.read_only_reason === "string" && {
        readOnlyReason: row.read_only_reason,
      }),
    };
  }

  // Agrees on the date that the vendor states as it was sent, before a completion
  // moves it on: the next one that the vendor states is then no conflict with it.
  agreeDates(given: Entry, item: Item): void {
    const { dates } = this.kind.occurrences ?? {};
    const agreement = this.store.get(item.id);
    if (dates === undefined || agreement?.sent === undefined) return;
    const entry = this.withBeside(given, this.narrowed(given));
    if (this.repeatingIn(entry) === undefined) return;
    const unstated = leftAsHeld(entry);
    const next = this.afterSent(
      agreement,
      this.known(item.id) ?? item,
      entry,
      (field) => dates.includes(field) && !unstated.has(field),
    );
    if (next !== agreement) this.store.set(item.id, next);
  }

  // Those of the fields that a read of the entry would write to the row, or
  // find changed on both sides.
  movedIn(
    given: Entry,
    item: Item,
    fields: readonly string[],
  ): readonly string[] {
    const agreement = this.comparable(this.store.get(item.id), item, given);
    if (
      agreement === undefined ||
      // Older than what was agreed: a read skips it too.
      (given.changed_at !== undefined &&
        laterThan(agreement.changedAt, given.changed_at))
    )
      return [];
    const entry = this.partOf(given, item, fields);
    const merged = this.merged(entry, item, agreement);
    const { kept, taken, doubted = [] } = merged;
    const moved = new Set([...kept, ...taken, ...doubted]);
    // Two of the vendor's words can read as one of the row's.
    const status = this.kind.fieldMap?.statusField();
    const word = entry.properties[statusVendorKey];
    const last = agreement.paired && lastVendorWord(agreement.paired);
    if (
      status !== undefined &&
      typeof word === "string" &&
      last !== undefined &&
      ![last, item.properties[status]].includes(word) &&
      !saidByTrash(agreement, merged, status)
    )
      moved.add(status);
    return fields.filter((field) => moved.has(field));
  }

  // Settles these fields of the row with the vendor's item as a read of it
  // would, and answers those it settled.
  async settleCompared(
    given: Entry,
    id: string,
    compared: readonly string[],
  ): Promise<readonly string[]> {
    const row = this.known(id);
    return row === undefined
      ? []
      : this.settleFields(given, id, this.withCompletion(compared, row, given));
  }

  // Where Marfa refuses a value of the vendor's, the fields that keep Marfa's need
  // no write, so they still settle: these alone, or the refusal would repeat.
  private async settleFields(
    given: Entry,
    id: string,
    fields: readonly string[],
    // Otherwise what the row holds beside the fields is no word of the vendor's.
    isStated = true,
  ): Promise<readonly string[]> {
    const row = this.known(id);
    const agreement = this.store.get(id);
    if (row === undefined || agreement === undefined) return [];
    const entry = this.partOf(given, row, fields);
    if (!isStated) Reflect.deleteProperty(entry.properties, statedKey);
    // As for what the kit sends again, a refusal holds no progress back.
    this.again = new Map();
    try {
      const merging = { entry, row, agreement, moved: false, part: fields };
      if (await this.mergeIn(merging)) return fields;
    } finally {
      this.again = undefined;
    }
    const { kept } = this.merged(
      entry,
      this.known(id) ?? row,
      this.store.get(id),
    );
    return kept.length > 0 && kept.length < fields.length
      ? this.settleFields(given, id, kept, isStated)
      : [];
  }

  // The next date that goes to the row alone would have a completion of the one
  // before, which a person can still make until the row is written, count for it.
  private withCompletion(
    fields: readonly string[],
    { properties }: Item,
    given: Entry,
  ): readonly string[] {
    const { occurrences, statusWords = [] } = this.kind;
    const status = this.statusField();
    if (
      status === undefined ||
      occurrences?.of(given.properties) === undefined ||
      !occurrences.dates.some((field) => fields.includes(field))
    )
      return fields;
    const completes = [...statusWords].flatMap((word) =>
      occurrences.completedBy({ ...properties, [status]: word }),
    );
    return [
      ...new Set([...fields, ...occurrences.dates, status, ...completes]),
    ].filter((field) => this.kind.fields.includes(field));
  }

  private withStatus(
    entry: Entry,
    rowProperties: Readonly<Record<string, unknown>>,
    agreement: Agreement | undefined,
    merged: Merged,
    kind: Spec = this.kind,
  ): Merged {
    const map = this.kind.fieldMap;
    const field = map === undefined ? this.kind.statusField : map.statusField();
    if (field === undefined) return merged;
    // A status the vendor couldn't give is no observation of it. Where nothing
    // is agreed, an edit is told from the word the row holds now.
    if (entry.keep?.includes(field) === true) {
      const type = rowProperties[statusTypeKey];
      const row = literalOf(rowProperties, field);
      const paired =
        agreement === undefined && merged.agreement.byHand?.includes(field)
          ? {
              row,
              type: typeof type === "string" ? type : this.kind.type,
              base: row,
            }
          : agreement?.paired;
      return paired === undefined
        ? merged
        : { ...merged, agreement: { ...merged.agreement, paired } };
    }
    const last = agreement?.paired && lastVendorWord(agreement.paired);
    if (map === undefined) {
      const observation = Object.hasOwn(entry.properties, statusVendorKey)
        ? entry.properties[statusVendorKey]
        : entry.properties[field];
      const written = merged.properties[field];
      const literal = typeof written === "string" ? written : null;
      const vendor = typeof observation === "string" ? observation : null;
      const pending = merged.agreement.waiting?.[field] !== undefined;
      const apart = pending || agreement?.unsent?.[field] !== undefined;
      return {
        ...merged,
        agreement: {
          ...merged.agreement,
          paired: {
            // The trash gave it, and the restore's answer is compared with the
            // word from before.
            vendor:
              last !== undefined &&
              saidByTrash(agreement, merged, field) &&
              !merged.taken.includes(field)
                ? last
                : vendor,
            row: literal,
            type: this.kind.type,
            base: apart ? vendor : literal,
            ...(pending && { choice: literal }),
          },
        },
      };
    }
    const settled = settleInbound({
      map,
      entry,
      rowProperties,
      agreement,
      merged,
      ownType: map.own,
      targetType: map.target,
      preserveLocal:
        kind.observed?.has(field) === true ||
        (kind.adopt === true && !mirrors(kind, field, rowProperties)),
      adopted: kind.adopt instanceof Set && kind.adopt.has(field),
      finer: merged.finerKept.includes(field),
      coarser:
        last !== undefined &&
        finerOf(
          this.kind,
          { properties: { ...rowProperties, [field]: last } },
          entry,
        )?.has(field) === true,
      passed: merged.passed.includes(field),
      fromTrash: saidByTrash(agreement, merged, field),
    });
    for (const [key, message] of settled.faults)
      this.hooks.condition(key, message);
    return {
      ...merged,
      properties: settled.properties,
      agreement: settled.agreement,
      write: settled.write,
    };
  }

  private report(id: string, merged: Merged, keeping: CopyKept = {}): void {
    if (merged.seeded.length > 0) this.seeded += 1;
    const { doubted = [] } = merged;
    if (merged.lost.length + merged.kept.length + doubted.length > 0) {
      this.counts.conflicts += 1;
    }
    if (merged.lost.length > 0) {
      this.sayLost(
        id,
        merged.lost,
        keeping.copy !== undefined
          ? `; it is kept in Marfa as the conflicted copy ${keeping.copy}`
          : keeping.lasting !== undefined
            ? `; Marfa refused to keep it as a conflicted copy (${keeping.lasting}), so it is only in the item's history`
            : "",
      );
    }
    if (keeping.copy === undefined) this.sayReplaced(id, merged.replaced);
    if (merged.kept.length > 0) {
      this.sayKept(id, merged.kept);
    }
    if (doubted.length > 0) this.sayDoubted(id, doubted);
    if (merged.putBack.length > 0) {
      this.hooks.condition(`put-back:${id}`, putBackText(id, merged.putBack));
    }
    if (merged.notCompleted !== undefined)
      this.hooks.remark(merged.notCompleted);
  }

  sayReplaced(id: string, fields: readonly string[]): void {
    if (fields.length > 0) this.store.settled(id, "replaced", fields);
    for (const field of fields) {
      const place = this.kind.fieldMap?.placeOf(field) ?? field;
      const tally = tallied(this.replacing.get(place), id);
      this.replacing.set(place, tally);
      this.hooks.condition(
        `replaced:${this.kind.type}:${place}`,
        `the connector now fills ${place}, so what was in it before on ${sayRows(tally)} is replaced; the earlier versions of each item still hold it`,
      );
    }
  }

  // The occurrence that the entry settles the row at. What was settled of the row
  // alone, without its date, leaves it at the last.
  private occurrenceSettled(
    entry: Entry,
    part: readonly string[] | undefined,
  ): Occurrence | undefined {
    const stated = statedIn(entry);
    const { occurrences } = this.kind;
    if (stated === undefined || occurrences === undefined) return undefined;
    const settles =
      part === undefined ||
      [this.statusField() ?? "", ...occurrences.dates].every(
        (field) => part.includes(field) || !this.kind.fields.includes(field),
      );
    return settles ? occurrenceOf(occurrences, stated) : undefined;
  }

  private agree(
    id: string,
    agreement: Agreement,
    entry: Entry,
    adopt?: Adopt,
    part?: readonly string[],
  ): void {
    if (part === undefined) {
      this.hooks.dealtWith?.(this.kind.type, entry);
      this.laterRefused.delete(id);
    }
    if (this.kind.tags !== undefined && part === undefined)
      this.tagged.set(id, entry);
    this.vendorSaid.set(id, entry);
    this.store.set(id, this.agreedWith(id, agreement, entry, adopt, part));
    const value =
      part === undefined ? this.linkOf(cleaned(entry.properties)) : undefined;
    if (value !== undefined) this.byLink.set(value, id);
    if (carriable(agreement.waiting)) this.marked.add(id);
    this.connects(id, entry);
  }

  private agreedWith(
    id: string,
    agreement: Agreement,
    entry: Entry,
    adopt?: Adopt,
    part?: readonly string[],
  ): Agreement {
    const value =
      part === undefined ? this.linkOf(cleaned(entry.properties)) : undefined;
    const was = this.store.get(id);
    const file = this.files.get(entry) ?? was?.file;
    const tags =
      part === undefined
        ? this.tagsNoted(agreement, was?.tags, entry, adopt)
        : undefined;
    const theirs = this.theirsOf(agreement, entry, was);
    const occurrence = this.occurrenceSettled(entry, part);
    // Kept with nothing beside the row, so what stands in its place there can
    // be another field's still.
    const unsaid = this.kind.readsBack.some(
      (field) =>
        entry.keep?.includes(field) === true &&
        !Object.hasOwn(was?.beside ?? {}, field) &&
        at(agreement.marfa, field) !== "",
    );
    return {
      ...agreement,
      ...(occurrence !== undefined && { occurrence }),
      // The entry is later than what was kept of the vendor before the row's trash.
      ...(part === undefined && { newer: { properties: {} } }),
      ...(theirs !== undefined && { theirs }),
      ...(tags !== undefined && { tags }),
      ...(value !== undefined && { link: agreedLink(value) }),
      ...connectionsIn(was),
      ...(file !== undefined && { file }),
      ...(was?.refused !== undefined &&
        carriable(agreement.waiting) && { refused: was.refused }),
      ...(was?.declined !== undefined &&
        carriable(agreement.waiting) && { declined: was.declined }),
      ...(was?.doubted === true &&
        agreement.waiting?.[stateKey] !== undefined && { doubted: true }),
      ...(was?.made !== undefined &&
        carriable(agreement.waiting) && { made: was.made }),
      ...(was?.copying !== undefined &&
        (carriable(agreement.waiting) || was.tags?.due === true) && {
          copying: was.copying,
        }),
      ...(was?.copy !== undefined && { copy: was.copy }),
      ...(was?.carriedAs !== undefined && {
        carriedAs: {
          ...was.carriedAs,
          ...(!unsaid && { entered: true }),
          unheard: (was.carriedAs.unheard ?? this.kind.fields).filter((field) =>
            leftAsHeld(entry).has(field),
          ),
        },
      }),
      ...(this.kind.readsBack.length > 0 && {
        beside: {
          ...Object.fromEntries(
            Object.entries(was?.beside ?? {}).filter(([field]) =>
              entry.keep?.includes(field),
            ),
          ),
          ...(entry.properties[besideKey] as Record<string, JsonValue>),
        },
      }),
    };
  }

  private connects(id: string, entry: Entry): void {
    if (entry.connections === undefined) return;
    const { file, ...content } = entry;
    this.connecting.set(id, {
      ...structuredClone(content),
      connections: structuredClone(entry.connections),
      ...(file !== undefined && { file: { ...file } }),
    });
  }

  // What the create put on the row beside its content is agreed at once. The
  // run may name the row again with less, and what is gone from the entry would
  // otherwise read as added by a person: kept, and carried to the vendor.
  private agreeMade(
    id: string,
    agreement: Agreement,
    { tags, edges }: NewRow,
    entry: Entry,
  ): void {
    const choice = this.kind.tags;
    let made = agreement;
    for (const [type, ids] of Object.entries(edges ?? {}))
      made = withConnections(made, type, ids, ids);
    if (tags !== undefined && choice !== undefined)
      made =
        fitTags(id, made, agreedOfNew(entry, choice, tags), () => undefined) ??
        made;
    if (made !== agreement) this.store.set(id, made);
  }

  // A run that ends between a create and its save leaves the row with nothing
  // agreed, as a person's own would be. Where this connector made it and nobody
  // has touched it since, both sides held all it holds: a tag write moves
  // `updated_at` and no version. Read before anything is written on the row.
  private async recallMade(
    matched: readonly (readonly [Entry, Item])[],
  ): Promise<void> {
    const choice = this.kind.tags;
    const untouched = (row: Item): boolean =>
      row.source === this.kind.source &&
      row.version === 1 &&
      row.created_at === row.updated_at;
    const asked = matched.filter(([entry, row]) => {
      const agreement = this.store.get(row.id);
      const said = cleaned(entry.properties);
      return (
        untouched(row) &&
        ((choice !== undefined &&
          agreement?.tags === undefined &&
          vendorTagsOf(entry, choice) !== undefined) ||
          (agreement === undefined &&
            this.kind.fields.some(
              (field) =>
                mark(held(said, field)) !== mark(held(row.properties, field)),
            )))
      );
    });
    const read = await this.marfa.taggedMany(
      asked.map(([, row]) => row.id),
      true,
    );
    for (const [entry, { id }] of asked) {
      const found = read.get(id);
      if (
        found === undefined ||
        !untouched(found.raw) ||
        !this.isOwn(found.raw.writer)
      )
        continue;
      const agreement = this.store.get(id) ?? this.agreementOf(found.item);
      const tags =
        choice === undefined || agreement.tags !== undefined
          ? undefined
          : agreedOfNew(entry, choice, found.tags);
      this.store.set(
        id,
        (tags && fitTags(id, agreement, tags, () => undefined)) ?? agreement,
      );
    }
  }

  private agreementOf({ type, state, properties }: Item): Agreement {
    const side = sideOf(this.kind.fields, properties);
    const link = this.linkOf(properties);
    const status = this.statusField();
    const row = status === undefined ? null : literalOf(properties, status);
    const on = properties[statusTypeKey];
    return {
      vendor: side,
      marfa: side,
      state: agreedState(state),
      ...(link !== undefined && { link: agreedLink(link) }),
      ...(status !== undefined && {
        paired: { type: typeof on === "string" ? on : type, row, base: row },
      }),
    };
  }

  private theirsOf(
    agreement: Agreement,
    entry: Entry,
    was: Agreement | undefined,
  ): Record<string, JsonValue> | undefined {
    const status = this.kind.fieldMap?.statusField() ?? this.kind.statusField;
    const theirs: Record<string, JsonValue> = {};
    for (const field of Object.keys(agreement.waiting ?? {})) {
      const wanted = agreement.vendor[field] ?? "";
      if (
        !this.kind.fields.includes(field) ||
        field === this.kind.link ||
        field === status ||
        wanted === (agreement.marfa[field] ?? "")
      )
        continue;
      const said = held(entry.properties, field) ?? null;
      const kept = was?.theirs?.[field];
      const value =
        mark(said) === wanted
          ? (said as JsonValue)
          : kept !== undefined && mark(kept) === wanted
            ? kept
            : undefined;
      if (value === undefined) continue;
      const next = { ...theirs, [field]: value };
      if (Buffer.byteLength(JSON.stringify(next)) <= theirsBytes)
        theirs[field] = value;
    }
    return Object.keys(theirs).length > 0 ? theirs : undefined;
  }

  private find(
    value: string | undefined,
    before: readonly string[],
    sourceId: string,
  ): Item | "elsewhere" | undefined {
    const byLink = (key: string | undefined): Item | undefined => {
      const id = key === undefined ? undefined : this.byLink.get(key);
      return id === undefined ? undefined : this.byId.get(id);
    };
    const linked =
      byLink(value) ??
      before
        .map((key) => {
          const row = byLink(key);
          if (key === sourceId && this.byKey.get(sourceId) !== row?.id)
            return undefined;
          return row;
        })
        .find((row) => row !== undefined);
    if (linked !== undefined) return linked;
    const id =
      this.byKey.get(sourceId) ??
      (this.kind.link === undefined
        ? before
            .map((key) => this.byKey.get(key))
            .find((found) => found !== undefined)
        : undefined);
    const keyed = id === undefined ? undefined : this.byId.get(id);
    if (keyed === undefined) return undefined;
    const held = this.linkOf(keyed.properties);
    return held === undefined || held === value ? keyed : "elsewhere";
  }

  linkOf(properties: Readonly<Record<string, unknown>>): string | undefined {
    return linkOf(this.kind, properties);
  }

  private asMade(id: string, row: NewRow): Item {
    const now = new Date().toISOString();
    return {
      id,
      type: this.kind.type,
      state: "active",
      properties: row.properties,
      source: this.kind.source,
      source_id: row.source_id,
      version: 1,
      created_at: now,
      updated_at: now,
      occurred_at: row.occurred_at ?? now,
      read_only_reason: row.read_only_reason ?? null,
    } as Item;
  }

  // With what the connection and tag steps would write on the row once it is
  // made. They still run, and agree on what they find.
  private whole({ row, entry }: Making): Making {
    if (forRow(this.kind, this.asMade("", row), entry).owned === false)
      return { row, entry };
    const tags =
      this.kind.tags === undefined ? [] : tagsOfNew(entry, this.kind.tags);
    const edges = this.hooks.connectionsOfNew?.(entry) ?? {};
    // Drawn afterwards otherwise, as far as they can be agreed.
    const hasRoom = fits(
      Object.entries(edges).reduce(
        (made, [type, ids]) => withConnections(made, type, ids, ids),
        this.agreementOf(this.asMade("", row)),
      ),
      madeBytes,
    );
    return {
      row: {
        ...row,
        ...(tags.length > 0 && { tags }),
        ...(Object.keys(edges).length > 0 && hasRoom && { edges }),
      },
      entry,
    };
  }

  private async createPage(page: readonly Making[]): Promise<void> {
    const [first] = page;
    if (first === undefined) return;
    await this.hooks.landing?.(this.kind.type);
    this.checkStopped();
    let results;
    try {
      results = await this.marfa.create(
        this.kind.type,
        this.kind.source,
        page.map(({ row }) => row),
      );
    } catch (error) {
      if (!refusesPage(error)) throw error;
      const { row, entry } = first;
      if (page.length > 1) {
        const half = Math.ceil(page.length / 2);
        await this.createPage(page.slice(0, half));
        await this.createPage(page.slice(half));
      } else if (row.tags !== undefined || row.edges !== undefined) {
        await this.createPage([without(first, "tags", "edges")]);
      } else {
        this.batch.tried += 1;
        await this.absorb(error, row.source_id, true, entry, true);
      }
      return;
    }
    // One bad edge refuses its whole entry, under codes a bad row can have too,
    // so only what Marfa says of the row without them judges it.
    const again: Making[] = [];
    for (const result of results) {
      const made = page[result.index];
      if (made === undefined) continue;
      if (result.outcome === "errored" && made.row.edges !== undefined)
        again.push(without(made, "edges"));
      else await this.settle(result, made.row, made.entry);
    }
    await this.createPage(again);
  }

  async derive(
    keys: readonly string[],
    given: Readonly<Record<string, unknown>>,
    when?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const values = Object.fromEntries(
      Object.entries(given).filter(([field]) => !this.kind.omitted.has(field)),
    );
    const kept = this.kind.readsBack.filter((field) =>
      Object.hasOwn(given, field),
    );
    const fields = Object.keys(values);
    const undeclared = fields.filter((field) => !this.kind.derived.has(field));
    if (undeclared.length > 0) {
      throw new Error(
        `${this.kind.type} declares no derived field ${undeclared.join(", ")}`,
      );
    }
    // A field the installed type lacks holds nothing to check.
    const guards = Object.keys(when ?? {}).filter(
      (field) => !this.kind.omitted.has(field),
    );
    const written = guards.filter((field) => Object.hasOwn(given, field));
    if (written.length > 0) {
      throw new Error(
        `a derive of ${this.kind.type} cannot guard on ${written.join(", ")}, which it writes`,
      );
    }
    const holds = (row: Item): boolean => {
      if (when === undefined) return true;
      const { properties } = this.readBack(row, this.store.get(row.id));
      return guards.every(
        (field) => mark(held(properties, field)) === mark(held(when, field)),
      );
    };
    await this.know(this.kind.link === undefined ? { keys } : { links: keys });
    const rows = [...new Set(keys)].flatMap((key) => {
      const id =
        this.kind.link === undefined
          ? this.byKey.get(key)
          : this.byLink.get(key);
      const row = id === undefined ? undefined : this.byId.get(id);
      return row === undefined || row.state === "trashed" ? [] : [row];
    });
    await this.store.fetch(rows.map((row) => row.id));
    const derived = (row: Item) => {
      const changed = fields.filter(
        (field) =>
          mark(held(row.properties, field)) !== mark(held(values, field)),
      );
      const properties: Record<string, unknown> = {
        ...cleaned(row.properties),
      };
      for (const field of changed) {
        const value = held(values, field);
        if (value === undefined) Reflect.deleteProperty(properties, field);
        else properties[field] = value;
      }
      const agreement = this.store.get(row.id);
      return {
        row,
        changed,
        properties,
        agreement,
        next: agreement ?? { vendor: {}, marfa: {}, state: "active" as const },
      };
    };
    const owned = rows.filter(
      (row) =>
        forRow(this.kind, row).owned !== false && !ownersItem(this.kind, row),
    );
    if (owned.length < rows.length) this.hooks.omitted?.();
    const unkept = await this.keepWrites(owned.filter(holds).map(derived));
    for (const first of owned) {
      if (unkept.has(first.id)) continue;
      let row: Item | undefined = first;
      let landed = false;
      let written: { item: Item; unchanged: boolean } | undefined;
      let changed: string[] = [];
      // A guarded write lands only on the version it was checked against.
      // A row the run read earlier may have moved, so one that fails the
      // check or the write is read again and checked once more.
      for (let attempt = 0; row !== undefined && attempt < 2; attempt += 1) {
        if (row.state === "trashed") break;
        if (!holds(row)) {
          if (attempt > 0) break;
          row = await this.marfa.item(row.id);
          if (row !== undefined) this.index(row);
          continue;
        }
        const current: Item = row;
        const write = derived(current);
        ({ changed } = write);
        landed = changed.length === 0;
        if (landed) break;
        if (attempt > 0 && (await this.keepWrites([write])).has(current.id))
          break;
        this.checkStopped();
        try {
          written = await this.marfa.update(
            current.id,
            current.version,
            write.properties,
            undefined,
            undefined,
            this.kind.policy !== undefined || when !== undefined,
          );
          this.index(written.item);
          landed = true;
          break;
        } catch (error) {
          if (
            when !== undefined &&
            attempt === 0 &&
            error instanceof Refusal &&
            error.code === "version_conflict"
          ) {
            row = await this.marfa.item(current.id);
            if (row !== undefined) this.index(row);
            continue;
          }
          await this.absorb(error, current.source_id ?? current.id);
          break;
        }
      }
      if (!landed || (written === undefined && kept.length === 0)) continue;
      const agreement = this.store.get(first.id);
      if (agreement !== undefined) {
        this.sayReplaced(
          first.id,
          changed.filter((field) => agreement.byHand?.includes(field)),
        );
        this.store.set(first.id, {
          ...agreedOn(withoutWriting(agreement), marksOf(changed, values)),
          beside: this.besideWith(agreement, given),
        });
      }
      if (written !== undefined)
        this.count(first.id, written.unchanged ? "unchanged" : "updated");
    }
  }

  async archive(keys: readonly string[]): Promise<void> {
    this.batch = batch();
    const named = [...new Set(keys)];
    await this.know(
      this.kind.link === undefined ? { keys: named } : { links: named },
    );
    const rows = new Map<string, Item>();
    for (const key of named) {
      const id =
        this.kind.link === undefined
          ? this.byKey.get(key)
          : this.byLink.get(key);
      const row = id === undefined ? undefined : this.byId.get(id);
      if (row !== undefined) rows.set(key, row);
    }
    await this.store.fetch([...rows.values()].map((row) => row.id));
    for (const key of named) {
      if (this.archivable !== undefined && !this.archivable.has(key)) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `unhinted:${key}`,
          `${key} was named for archiving by a run for what deliveries named, which did not read it, so it was not archived`,
        );
        continue;
      }
      const row = rows.get(key);
      if (row === undefined) continue;
      if (row.type !== this.kind.type) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        continue;
      }
      if (
        forRow(this.kind, row, undefined, this.archiving(row)).owned === false
      ) {
        this.hooks.omitted?.();
        continue;
      }
      this.reached.add(row.id);
      if (row.state === "trashed") {
        this.counts.skipped += 1;
        continue;
      }
      const agreement = this.store.get(row.id);
      // A row restored since agreed isn't put away again on the
      // vendor's word: the restore carries and reinstates its copy. One out
      // of another row's trash can wait for the row above it first.
      if (
        row.state === "active" &&
        agreement !== undefined &&
        (agreement.state !== "active" ||
          (this.kind.twoWay &&
            agreement.stateBy === "cascade" &&
            agreement.waiting?.[stateKey] !== undefined))
      ) {
        this.counts.skipped += 1;
        continue;
      }
      if (row.state === "archived") {
        this.count(row.id, "unchanged");
        continue;
      }
      this.checkStopped();
      this.batch.tried += 1;
      try {
        const archived = await this.transition(row, "archived");
        if (archived === undefined) continue;
        this.index(archived);
        const side = sideOf(this.kind.fields, archived.properties);
        this.store.set(row.id, {
          vendor: side,
          marfa: side,
          ...agreement,
          state: "archived",
          stateBy: "vendor",
          stateAt: archived.updated_at,
        });
        this.count(row.id, "archived");
      } catch (error) {
        await this.absorb(error, key);
      }
    }
    this.judge();
  }

  async purge(keys: readonly string[]): Promise<void> {
    this.batch = batch();
    const named = [...new Set(keys)];
    await this.know(
      this.kind.link === undefined ? { keys: named } : { links: named },
    );
    const purging: [string, Item][] = [];
    for (const key of named) {
      if (this.archivable !== undefined && !this.archivable.has(key)) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        this.hooks.condition(
          `unhinted:${key}`,
          `${key} was named for purging by a run for what deliveries named, which did not read it, so it was not purged`,
        );
        continue;
      }
      const id =
        this.kind.link === undefined
          ? this.byKey.get(key)
          : this.byLink.get(key);
      const row = id === undefined ? undefined : this.byId.get(id);
      if (row === undefined) continue;
      if (
        row.type !== this.kind.type ||
        forRow(this.kind, row).owned === false
      ) {
        this.counts.skipped += 1;
        this.hooks.omitted?.();
        continue;
      }
      if (row.source !== this.kind.source) {
        this.counts.skipped += 1;
        this.hooks.condition(
          `purge-foreign:${row.id}`,
          `${row.id} is not purged, since another source wrote it`,
        );
        continue;
      }
      this.reached.add(row.id);
      const purgeable =
        row.state === "trashed" ? row : await this.unrestored(row);
      if (purgeable === undefined) {
        this.counts.skipped += 1;
        continue;
      }
      purging.push([key, purgeable]);
    }
    // Named before any trash, so a stop between the trash and the purge still
    // leaves the bin to the kit and the watch carries nothing.
    const rows = purging.map(([, row]) => row);
    const admitted = new Set((await this.hooks.withdrawn?.admit(rows)) ?? rows);
    this.counts.skipped += rows.length - admitted.size;
    await this.store.fetch([...admitted].map(({ id }) => id));
    const gone: Purged[] = [];
    try {
      for (const [key, row] of purging) {
        if (!admitted.has(row)) continue;
        this.checkStopped();
        this.batch.tried += 1;
        try {
          // Read before the trash: the purge takes the parts' edges with them.
          const parts = (await this.hooks.parts?.(row)) ?? [];
          if (await this.purgeRow(row)) gone.push({ row, parts });
        } catch (error) {
          await this.absorb(error, key);
        }
      }
    } finally {
      if (gone.length > 0) await this.hooks.purged?.(gone);
    }
    this.judge();
  }

  // The tombstone the kit's purge of each of these rows of the kind left, by
  // row id: under its link where it has one, else under its key.
  async tombstonesOf(
    rows: readonly Item[],
  ): Promise<Map<string, OwnTombstone>> {
    const links = new Map<string, string>();
    const keys = new Map<string, string>();
    for (const row of rows) {
      const value =
        this.kind.link === undefined ? undefined : this.linkOf(row.properties);
      if (value !== undefined) links.set(value, row.id);
      if (row.source === this.kind.source && row.source_id !== undefined)
        keys.set(row.source_id, row.id);
    }
    const left = new Map<string, OwnTombstone>();
    const learn = (
      prefix: string,
      tombstones: readonly Tombstone[],
      rowOf: Map<string, string>,
    ) => {
      for (const tombstone of tombstones) {
        const key = `${prefix}${tombstone.key}`;
        this.buried.set(key, tombstone);
        const id = rowOf.get(tombstone.key);
        if (id !== undefined && !left.has(id))
          left.set(id, {
            type: this.kind.type,
            key,
            purgedAt: tombstone.purged_at,
          });
      }
    };
    if (links.size > 0) {
      const found = await this.marfa.lookup(this.kind.type, {
        links: [...links.keys()],
      });
      learn("link:", found.tombstones, links);
    }
    if (keys.size > 0) {
      const found = await this.marfa.lookup(this.kind.type, {
        source: this.kind.source,
        source_ids: [...keys.keys()],
      });
      learn("key:", found.tombstones, keys);
    }
    return left;
  }

  // The keys a tombstone of the row would be found under.
  private keysOf(row: Pick<Item, "properties" | "source_id">): string[] {
    const value = this.linkOf(row.properties);
    return [
      ...(value === undefined ? [] : [`link:${value}`]),
      ...(row.source_id === undefined ? [] : [`key:${row.source_id}`]),
    ];
  }

  // The row to trash, or none where a person or another app restored it from
  // the kit's own trash. A row the kit never trashed goes to the bin whoever
  // moved it last, and Marfa then refuses its purge. One whose trash got no
  // answer did not take where the row's `updated_at` is unmoved: a trash and a
  // restore each move it and not the version.
  private async unrestored(row: Item): Promise<Item | undefined> {
    const kept = this.hooks.withdrawn?.of(row.id);
    if (kept === "trashed") return undefined;
    const item = await this.marfa.item(row.id, true);
    if (item === undefined) return undefined;
    this.index(item);
    if (
      kept !== undefined &&
      Date.parse(item.updated_at) === Date.parse(kept.before)
    )
      return item;
    if (kept === undefined) return item;
    const writer = item.state_writer;
    return writer === null || this.isOwn(writer) ? item : undefined;
  }

  private async purgeRow(given: Item): Promise<boolean> {
    let row = given;
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (row.state === "trashed") {
          this.hooks.withdrawn?.trashed(row.id);
        } else {
          await this.hooks.withdrawn?.sending(row);
          try {
            await this.marfa.trash(row.id, row.version);
          } catch (error) {
            // A 5xx, as from a proxy, can follow a trash that committed.
            if (
              error instanceof Refusal &&
              error.status !== undefined &&
              error.status < 500
            )
              this.hooks.withdrawn?.unsent(row.id);
            throw error;
          }
          this.hooks.withdrawn?.trashed(row.id);
          const agreement = this.store.get(row.id);
          if (agreement !== undefined) {
            this.store.set(row.id, {
              ...agreement,
              state: "trashed",
              stateBy: "vendor",
              stateAt: new Date().toISOString(),
            });
          }
          this.index({ ...row, state: "trashed" });
        }
        await this.marfa.purge(row.id, row.version);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        if (error.status === 403 && error.code === "forbidden") {
          this.counts.skipped += 1;
          this.hooks.condition(
            `purge-refused:${row.id}`,
            `${row.id} is in the bin and not purged, since someone else changed it in Marfa; purge or restore it there`,
          );
          return false;
        }
        // Restored, or changed, since it was read.
        if (error.code === "invalid_transition") {
          this.counts.skipped += 1;
          return false;
        }
        if (attempt > 0 || error.code !== "version_conflict") throw error;
        const fresh = await this.marfa.item(row.id, true);
        if (fresh === undefined) return false;
        this.index(fresh);
        row = fresh;
        continue;
      }
      this.store.forget(row.id);
      if (!this.kind.twoWay) this.hooks.withdrawn?.drop(row.id);
      this.count(row.id, "purged");
      return true;
    }
  }

  private archiving(row: Item): Archiving {
    return {
      agrees: (field) => {
        const agreement = this.store.get(row.id);
        return (
          agreement !== undefined &&
          (agreement.marfa[field] ?? "") === mark(held(row.properties, field))
        );
      },
    };
  }

  private async transition(
    given: Item,
    state: "active" | "archived",
    entry?: Entry,
  ): Promise<Item | undefined> {
    if (this.kind.policy === undefined)
      return this.marfa.transition(given.id, state);
    let row = given;
    for (let attempt = 0; ; attempt += 1) {
      if (
        row.type !== this.kind.type ||
        forRow(
          this.kind,
          row,
          entry,
          state === "archived" ? this.archiving(row) : undefined,
        ).owned === false
      ) {
        this.hooks.omitted?.();
        return undefined;
      }
      try {
        return await this.marfa.transition(row.id, state, row.version);
      } catch (error) {
        if (
          attempt > 0 ||
          !(error instanceof Refusal) ||
          error.code !== "version_conflict"
        )
          throw error;
        const found = await this.marfa.lookup(this.kind.type, {
          ids: [row.id],
        });
        const fresh = found.data[0];
        if (fresh === undefined) {
          this.hooks.omitted?.();
          return undefined;
        }
        this.index(fresh);
        row = fresh;
      }
    }
  }

  private isOwn(writer: Item["writer" | "state_writer"]): boolean {
    return (
      writer?.kind === "key" &&
      (writer.id === this.keyId || this.ownKeys.includes(writer.id))
    );
  }

  async putBack(
    id: string,
    fields: readonly string[],
    mirroredOnly = false,
    keeping?: CopyKept,
  ): Promise<string[]> {
    const agreement = this.store.get(id);
    if (agreement === undefined) return [];
    const versions = [...(await this.marfa.versions(id))].reverse();
    const checkVersion =
      this.kind.policy !== undefined ||
      keeping !== undefined ||
      fields.some((field) => field === this.kind.fieldMap?.statusField());
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row =
        attempt === 0 && this.kind.policy === undefined && keeping === undefined
          ? this.byId.get(id)
          : await this.marfa.item(id);
      if (row?.type !== this.kind.type || row.state === "trashed") return [];
      this.index(row);
      const kind = forRow(this.kind, row);
      if (kind.owned === false) return [];
      const properties: Record<string, unknown> = {
        ...cleaned(row.properties),
      };
      const found: string[] = [];
      // Fields whose vendor moved since the two sides agreed, where Marfa's
      // later change was kept: the vendor's value goes back where it is known,
      // and otherwise the next read of the entry writes it.
      const theirs: string[] = [];
      const unknown: string[] = [];
      for (const field of fields) {
        if (
          !kind.fields.includes(field) ||
          kind.observed?.has(field) ||
          (mirroredOnly && !mirrors(kind, field, row.properties))
        )
          continue;
        const paired = agreement.paired;
        if (
          field === kind.fieldMap?.statusField() &&
          paired?.type === (row.properties[statusTypeKey] ?? row.type)
        ) {
          if (
            paired.base === undefined ||
            literalOf(row.properties, field) === paired.base
          )
            continue;
          stampStatus(
            kind.fieldMap,
            properties,
            field,
            paired.base,
            paired.base,
          );
          found.push(field);
          continue;
        }
        const agreed = agreement.marfa[field] ?? "";
        const vendor = agreement.vendor[field] ?? "";
        const moved =
          !mirroredOnly &&
          vendor !== agreed &&
          // Nothing the vendor gave replaces what Marfa held before the first agreement.
          (vendor !== "" || agreement.byHand?.includes(field) !== true) &&
          field !== kind.fieldMap?.statusField() &&
          field !== kind.statusField &&
          field !== kind.link;
        const said = moved ? this.vendorValue(id, field, agreement) : undefined;
        if (moved && said === undefined) unknown.push(field);
        const wanted = said === undefined ? agreed : vendor;
        if (said !== undefined) theirs.push(field);
        if (mark(held(row.properties, field)) === wanted) continue;
        const holding =
          said !== undefined
            ? { properties: { [field]: said.value } }
            : versions.find(
                (version) => mark(held(version.properties, field)) === wanted,
              );
        if (holding === undefined) continue;
        const value = held(holding.properties, field);
        stampStatus(
          this.kind.fieldMap,
          properties,
          field,
          value,
          said === undefined ? holding.properties[statusLiteralKey] : undefined,
        );
        found.push(field);
      }
      if (found.length === 0) {
        this.settleVendor(id, theirs, unknown);
        return theirs.filter((field) => fields.includes(field));
      }
      this.checkStopped();
      if (keeping !== undefined && !(await this.keepCopy(row, found, keeping)))
        return [];
      const back = Object.fromEntries(
        theirs.map((field) => [field, held(properties, field)]),
      );
      const write = {
        row,
        agreement: this.store.get(id),
        properties: { ...row.properties, ...back },
        next: agreement,
      };
      if ((await this.keepWrites([write])).has(id)) return [];
      let written: { item: Item; unchanged: boolean };
      try {
        written = await this.marfa.update(
          row.id,
          row.version,
          properties,
          undefined,
          undefined,
          checkVersion,
        );
        this.index(written.item);
      } catch (error) {
        if (
          attempt === 0 &&
          checkVersion &&
          error instanceof Refusal &&
          error.code === "version_conflict"
        )
          continue;
        await this.absorb(error, row.source_id ?? row.id);
        return [];
      }
      this.count(row.id, written.unchanged ? "unchanged" : "updated");
      if (keeping !== undefined) this.dropCopying(row.id);
      this.settleVendor(id, theirs, unknown);
      return [...new Set([...found, ...theirs])];
    }
    return [];
  }

  private vendorValue(
    id: string,
    field: string,
    agreement: Agreement,
  ): { value: unknown } | undefined {
    const wanted = agreement.vendor[field] ?? "";
    const said = this.vendorSaid.get(id);
    if (said !== undefined) {
      const value = held(said.properties, field);
      if (mark(value) === wanted) return { value };
    }
    const kept = agreement.theirs?.[field];
    if (kept !== undefined && mark(kept) === wanted) return { value: kept };
    return undefined;
  }

  // Put back to the vendor's value, a field is agreed on it. Put back to the
  // agreed value, its vendor side goes back too, so the next read of the
  // entry finds the vendor's value changed and writes it.
  private settleVendor(
    id: string,
    theirs: readonly string[],
    unknown: readonly string[],
  ): void {
    const written = this.store.get(id);
    if (written === undefined) return;
    if (theirs.length === 0 && unknown.length === 0) return;
    const agreement = withoutWriting(written);
    const vendor = { ...agreement.vendor };
    const marfa = { ...agreement.marfa };
    const kept = { ...agreement.theirs };
    for (const field of theirs) {
      const value = vendor[field];
      if (value === undefined || value === "")
        Reflect.deleteProperty(marfa, field);
      else marfa[field] = value;
      Reflect.deleteProperty(kept, field);
    }
    for (const field of unknown) {
      const value = marfa[field];
      if (value === undefined || value === "")
        Reflect.deleteProperty(vendor, field);
      else vendor[field] = value;
      Reflect.deleteProperty(kept, field);
    }
    const next: Agreement = { ...agreement, vendor, marfa };
    Reflect.deleteProperty(next, "theirs");
    if (Object.keys(kept).length > 0) next.theirs = kept;
    this.store.set(id, next);
  }

  // A copy Marfa may take later: neither side is written, and the run's state
  // is held, so the vendor's entry is read again and the copy asked again.
  private awaitCopy(
    row: Item,
    agreement: Agreement,
    losing: readonly string[],
    keeping: CopyKept,
  ): void {
    this.awaitingCopy.add(row.id);
    this.counts.skipped += 1;
    this.counts.conflicts += 1;
    this.hooks.omitted?.();
    if (this.again === undefined) this.held += 1;
    const copying = this.store.get(row.id)?.copying;
    this.store.set(row.id, {
      ...agreement,
      ...(copying !== undefined && { copying }),
    });
    this.raiseLost(
      row.id,
      `the vendor's change to ${losing.map(namedField).join(", ")} on ${row.id} is to replace the change made in Marfa, which could not be kept as a conflicted copy (${keeping.refused ?? "the row's agreement is unknown"}), so neither side is written yet`,
    );
  }

  sayKept(id: string, fields: readonly string[]): void {
    const kept = this.store.settled(id, "kept", fields);
    this.hooks.condition(
      `conflict-kept:${id}`,
      `the change made in Marfa to ${kept.join(", ")} on ${id} is the later one, so the vendor's is not written and Marfa's is carried back`,
    );
  }

  sayDoubted(id: string, fields: readonly string[]): void {
    const doubted = this.store.settled(id, "doubted", fields);
    this.hooks.condition(
      `conflict-doubted:${id}`,
      `the create of ${id} got no answer, so the vendor may have made it with the ${doubted.map(namedField).join(", ")} that it holds, or changed that since; the change made in Marfa is carried over it`,
    );
  }

  sayLost(id: string, fields: readonly string[], more = ""): void {
    this.store.settled(id, "lost", fields);
    const unsent = Object.keys(this.store.get(id)?.unsent ?? {});
    const say = (lost: readonly string[], why: string): void => {
      if (lost.length > 0)
        this.raiseLost(
          id,
          `the vendor's change to ${lost.join(", ")} on ${id} ${why}${more}`,
        );
    };
    say(
      fields.filter((field) => !unsent.includes(field)),
      "is the later one, so the change made in Marfa is not carried back",
    );
    say(
      fields.filter((field) => unsent.includes(field)),
      "replaced the change made in Marfa, which is not known to have been sent",
    );
  }

  // A row the vendor sends twice in a run keeps every loss in its condition.
  private raiseLost(id: string, text: string): void {
    const said = this.lostSaid.get(id);
    const message =
      said === undefined
        ? text
        : said.includes(text)
          ? said
          : `${said}; also, ${text}`;
    this.lostSaid.set(id, message);
    this.hooks.condition(`conflict-lost:${id}`, message);
  }

  private dropCopying(id: string): void {
    const agreement = this.store.get(id);
    if (agreement?.copying === undefined) return;
    const next = { ...agreement };
    Reflect.deleteProperty(next, "copying");
    this.store.set(id, next);
  }

  // The id is flushed before the copy is asked for, so a run that stops after
  // either step asks again under the same id and Marfa answers the copy it made.
  // The mark covers only the person's values of the fields the original loses,
  // so a vendor change to another field meanwhile asks for no second copy.
  private async keepCopy(
    row: Item,
    fields: readonly string[],
    keeping: CopyKept,
  ): Promise<boolean> {
    const properties = cleaned(row.properties);
    return this.keepCopyAs(
      row,
      mark(
        Object.fromEntries(
          fields.map((field) => [field, held(properties, field) ?? null]),
        ),
      ),
      keeping,
    );
  }

  // `content` marks what the copy keeps that the original is about to lose.
  async keepCopyAs(
    row: Item,
    content: string,
    keeping: CopyKept,
  ): Promise<boolean> {
    const properties = cleaned(row.properties);
    const agreement = this.store.get(row.id);
    if (agreement === undefined) return false;
    let id =
      agreement.copying?.mark === content ? agreement.copying.id : undefined;
    let copy: Item | undefined;
    for (let attempt = 0; attempt < 2 && copy === undefined; attempt += 1) {
      if (id === undefined) {
        id = uuidV7();
        if (!(await this.saveCopying(row.id, { id, mark: content }, keeping)))
          return false;
      }
      this.checkStopped();
      let answered: Item;
      try {
        answered = await this.marfa.copyOf(row, id, properties);
      } catch (error) {
        if (error instanceof Refusal && causeOf(error) === "refused") {
          keeping.refused = error.message;
          if (unmendable.has(error.code)) keeping.lasting = error.code;
          return false;
        }
        throw error;
      }
      // A copy the person put in the bin before the value went back keeps
      // nothing they will look at, so the edit gets a copy of its own.
      if (answered.state === "trashed") id = undefined;
      else copy = answered;
    }
    if (copy === undefined) {
      keeping.refused = "the copy kept for it is in the bin";
      return false;
    }
    if (this.kind.copies?.create === false && this.kind.link !== undefined)
      await this.holdCopy(copy);
    keeping.copy = copy.id;
    return true;
  }

  private async saveCopying(
    id: string,
    copying: { id: string; mark: string },
    keeping: CopyKept,
  ): Promise<boolean> {
    const agreement = this.store.get(id);
    if (agreement === undefined) return false;
    this.store.set(id, { ...agreement, copying });
    const unkept = await this.store.flush([id], () => {
      this.checkStopped();
    });
    if (!unkept.has(id)) return true;
    keeping.refused = "the row's agreement could not be saved";
    this.store.set(id, agreement);
    return false;
  }

  // Saved before the vendor's value goes back, which drops the original's
  // `copying`: until then a run holds the copy by that. Marfa skips it only
  // for a copy the key can no longer read, which nothing can carry.
  private async holdCopy(copy: Item): Promise<void> {
    await this.store.fetch([copy.id]);
    const had = this.store.get(copy.id);
    if (had?.copy === true) return;
    this.store.set(
      copy.id,
      had === undefined
        ? {
            vendor: {},
            marfa: {},
            state: "active",
            waiting: { [createKey]: copy.updated_at },
            copy: true,
          }
        : { ...had, copy: true },
    );
    await this.store.flush([copy.id], () => {
      this.checkStopped();
    });
  }

  // A row made by hand with a link's value has not been told to the vendor.
  async told(items: readonly Item[]): Promise<Set<string>> {
    const own = items.filter((item) => item.type === this.kind.type);
    await this.store.fetch(own.map((item) => item.id));
    return new Set(
      own
        .filter(
          (item) =>
            isTold(this.kind, item, this.store.get(item.id)) &&
            this.kind.otherKind?.(item) === undefined,
        )
        .map((item) => item.id),
    );
  }

  async adoptAnswer(answer: Answer): Promise<void> {
    const { id } = answer;
    this.keepReadBack(answer);
    for (let attempt = 0; ; attempt += 1) {
      const adoption = this.adopting(
        answer,
        attempt === 0 ? this.known(id) : await this.marfa.item(id),
      );
      if (adoption === undefined || (await this.keepWrites([adoption])).has(id))
        return;
      const { row, properties, next, back } = adoption;
      this.checkStopped();
      try {
        const written = await this.marfa.update(
          id,
          row.version,
          properties,
          undefined,
          undefined,
          this.kind.policy !== undefined || this.statusField() !== undefined,
        );
        this.index(written.item);
        this.store.set(id, next);
        this.count(id, written.unchanged ? "unchanged" : "updated");
        if (back.length > 0)
          this.hooks.condition(`put-back:${id}`, putBackText(id, back));
        return;
      } catch (error) {
        if (
          attempt === 0 &&
          error instanceof Refusal &&
          error.code === "version_conflict"
        )
          continue;
        await this.absorb(error, row.source_id ?? id);
        return;
      }
    }
  }

  // An answer can repeat what the row holds, which a person may have changed.
  private keepReadBack({ id, answered, captured }: Answer): void {
    const agreement = this.store.get(id);
    const given = this.kind.readsBack.filter(
      (field) =>
        answered.keep?.includes(field) !== true &&
        Object.hasOwn(answered.properties, field) &&
        mark(held(answered.properties, field)) !==
          mark(held(captured.properties, field)),
    );
    if (agreement === undefined || given.length === 0) return;
    this.store.set(id, {
      ...agreement,
      beside: this.besideWith(
        agreement,
        Object.fromEntries(
          given.map((field) => [field, answered.properties[field]]),
        ),
      ),
    });
  }

  // Agrees on what the row holds already, and answers what is left to write.
  private adopting(
    answer: Answer,
    row: Item | undefined,
  ): Adoption | undefined {
    const { answered, sent, captured } = answer;
    const kept = row && this.store.get(row.id);
    if (row === undefined || row.state === "trashed" || kept === undefined)
      return undefined;
    // Without what an attempt that met a later version was to write.
    const known = withoutWriting(kept);
    const kind = forRow(this.kind, row);
    if (kind.owned === false) return undefined;
    // The next read settles one that the vendor has changed.
    const unsent = known.unsent ?? {};
    const map = this.kind.fieldMap;
    const status = map === undefined ? kind.statusField : map.statusField();
    const raw = status === undefined ? undefined : answered.properties[status];
    const unknown =
      map === undefined &&
      typeof raw === "string" &&
      this.kind.statusWords?.has(raw) === false;
    if (unknown)
      this.hooks.condition(
        `mapping-status:${this.kind.type}:${raw}`,
        `the status word ${raw} of ${row.id} is not written, since ${this.kind.type} does not declare it`,
      );
    const shaped =
      status !== undefined &&
      !sent.has(status) &&
      unsent[status] === undefined &&
      Object.hasOwn(answered.properties, status) &&
      !unknown
        ? (map?.entry(answered) ?? { entry: answered, faults: [] })
        : undefined;
    for (const [key, message] of shaped?.faults ?? [])
      this.hooks.condition(key, message);
    const said = cleaned(answered.properties);
    const finer = finerOf(this.kind, row, answered);
    // A read settles the next occurrence together with a completion of this one.
    const { occurrences } = this.kind;
    const left: readonly string[] =
      occurrences?.of(said) !== undefined &&
      !this.isAsAgreed(known, answered, said)
        ? occurrences.dates
        : [];
    const taken = kind.fields.filter(
      (field) =>
        !left.includes(field) &&
        known.byHand?.includes(field) !== true &&
        unsent[field] === undefined &&
        field !== this.kind.link &&
        field !== status &&
        !sent.has(field) &&
        finer?.has(field) !== true &&
        answered.keep?.includes(field) !== true &&
        Object.hasOwn(answered.properties, field),
    );
    const holds = (field: string): boolean =>
      mark(held(said, field)) === mark(held(row.properties, field));
    const agreement = agreedOn(
      this.afterSent(known, row, answered, (field) => taken.includes(field)),
      // A connector may answer an observed field, never sent, as the row holds it.
      marksOf(
        taken.filter(
          (field) => holds(field) && kind.observed?.has(field) !== true,
        ),
        said,
      ),
    );
    const { marfa, moved, vendor } = agreement;
    const differing = taken.filter(
      (field) =>
        !holds(field) &&
        // A change a person made since is theirs, still to carry, but a
        // read-only field mirrors the vendor whatever a person wrote.
        (mirrors(kind, field, row.properties) ||
          (mark(held(row.properties, field)) === at(marfa, field) &&
            mark(held(said, field)) !== (moved?.[field] ?? at(vendor, field)))),
    );
    const properties: Record<string, unknown> = { ...row.properties };
    let next = agreedOn(agreement, marksOf(differing, said));
    if (
      status !== undefined &&
      shaped !== undefined &&
      literalOf(captured.properties, status) ===
        literalOf(row.properties, status) &&
      // An edit of it the change did not carry is for the read to settle.
      changedInMarfa(
        statusAsSeen(map, agreement, row.properties),
        [status],
        row.properties,
      ).length === 0
    ) {
      const settled = this.merged(shaped.entry, row, agreement, [status]);
      if (settled.note !== undefined) this.hooks.note(settled.note);
      for (const key of [status, statusLiteralKey]) {
        if (Object.hasOwn(settled.properties, key))
          properties[key] = settled.properties[key];
        else Reflect.deleteProperty(properties, key);
      }
      const { paired } = settled.agreement;
      if (paired !== undefined) {
        next = {
          ...next,
          paired,
          marfa: { ...next.marfa },
          vendor: { ...next.vendor },
        };
        if (
          paired.choice === undefined &&
          paired.row === literalOf(properties, status)
        )
          next.marfa[status] = mark(held(properties, status));
        const word = settled.agreement.vendor[status];
        if (word === undefined) Reflect.deleteProperty(next.vendor, status);
        else next.vendor[status] = word;
      }
    }
    for (const field of differing) {
      const value = held(said, field);
      if (value === undefined) Reflect.deleteProperty(properties, field);
      else properties[field] = value;
    }
    if (
      differing.length === 0 &&
      (status === undefined ||
        literalOf(properties, status) === literalOf(row.properties, status))
    ) {
      this.store.set(row.id, next);
      return undefined;
    }
    return {
      row,
      agreement,
      properties,
      next,
      back: differing.filter(
        (field) => mark(held(row.properties, field)) !== at(marfa, field),
      ),
    };
  }

  async setLink(item: Item, value: string, foundBy: FoundBy): Promise<void> {
    const assertOwned = (row: Item): void => {
      if (forRow(this.kind, row).owned === false)
        throw new Error("row ownership changed before linking");
    };
    assertOwned(item);
    const link = this.kind.link;
    if (link === undefined) {
      throw new Error("the connector declares no link property to write");
    }
    this.checkStopped();
    // Kept before the write is sent: a process that dies after the link
    // lands, or a person who types another over it, leaves this to tell
    // the connector's own link from the typed one.
    await this.store.fetch([item.id]);
    const before = this.store.get(item.id);
    // A row the connector has not linked takes no link over one it holds,
    // whichever door the write came by: the held one is a person's, or of
    // unknown provenance, unless it is the one the connector recorded.
    const keepHeld = (row: Item): void => {
      const held = this.linkOf(row.properties);
      if (
        before?.link === undefined &&
        held !== undefined &&
        held !== value &&
        held !== before?.linking
      ) {
        throw new LinkTaken(
          `${item.id} already holds the link${quoted(held)}, which is not the one${quoted(value)} the connector was about to write, so it is left as it is`,
        );
      }
    };
    keepHeld(item);
    const alike = alikeBy(foundBy, value, before);
    if (before?.link !== value) {
      this.store.set(item.id, {
        vendor: {},
        marfa: {},
        state: "active",
        ...before,
        linking: value,
        ...alike,
      });
      await this.store.flush([item.id]);
      // Purged since, or on a type closed to the key: the link goes with the
      // answer in the journal, which is then all that names the vendor's item.
      if (this.store.skipped.has(item.id)) {
        const marks = { [link]: mark(value) };
        this.store.set(item.id, {
          vendor: marks,
          marfa: marks,
          state: "active",
          link: agreedLink(value),
          ...alike,
        });
        return;
      }
    }
    this.marfa.ownLink(item.id, value);
    let written: Item;
    const taken = (error: unknown): unknown => {
      if (!(error instanceof Refusal) || error.code !== "link_taken") {
        return error;
      }
      const refused = this.store.get(item.id);
      if (refused?.linking === value) {
        const next = { ...refused };
        Reflect.deleteProperty(next, "linking");
        this.store.set(item.id, next);
      }
      const holder = error.details["existing_id"];
      const named = typeof holder === "string";
      return new LinkTaken(
        `the link${quoted(value)} is already carried by ${named ? holder : "another row"}, so it is not written onto ${item.id}`,
        named ? undefined : value,
      );
    };
    try {
      written = await this.marfa.merge(
        item.id,
        item.version,
        {
          [link]: value,
        },
        this.kind.policy !== undefined,
      );
    } catch (error) {
      if (
        !(error instanceof Refusal) ||
        (error.code !== "version_conflict" &&
          error.code !== "ancestor_unavailable")
      ) {
        throw taken(error);
      }
      const current = await this.marfa.item(item.id);
      if (current === undefined) {
        throw new Refusal(404, "item_not_found", `${item.id} is gone`);
      }
      assertOwned(current);
      keepHeld(current);
      try {
        written = await this.marfa.merge(
          current.id,
          current.version,
          {
            [link]: value,
          },
          this.kind.policy !== undefined,
        );
      } catch (again) {
        throw taken(again);
      }
    }
    // Only the value sent: what the server merged in beside it is a
    // person's change, still to carry.
    const agreement = this.store.get(item.id);
    const marked = mark(value);
    const next: Agreement = {
      ...agreement,
      vendor: { ...agreement?.vendor, [link]: marked },
      marfa: { ...agreement?.marfa, [link]: marked },
      state: agreement?.state ?? "active",
      link: agreedLink(value),
    };
    // The agreed link put back answers no write that still waits for its own.
    if (before?.link !== value) {
      Reflect.deleteProperty(next, "attempted");
      Reflect.deleteProperty(next, "linking");
      Reflect.deleteProperty(next, "copy");
    }
    // A create's link says the vendor made the row, not that the fields it
    // took were agreed, which the carry settles once the connector returns.
    if (agreement?.attempted !== undefined && agreement.link === undefined) {
      next.made = agreement.attempted;
    }
    this.store.set(item.id, next);
    this.index(written);
    if (before?.link !== undefined && before.link !== value)
      this.noteRenamed(item, value);
  }

  private knowOf(entries: readonly Entry[]): Promise<void> {
    const linked = new Map(
      entries.map((entry) => [
        entry.source_id,
        this.linkOf(cleaned(entry.properties)),
      ]),
    );
    return this.know({
      linkOfKey: (key) => linked.get(key),
      links: entries.flatMap((entry) => [
        ...[this.linkOf(cleaned(entry.properties))].filter(
          (value): value is string => value !== undefined,
        ),
        ...earlier(entry),
      ]),
      keys: entries.flatMap((entry) => [
        entry.source_id,
        ...(this.kind.link === undefined ? earlier(entry) : []),
      ]),
    });
  }

  // A row a person purged comes back only once the vendor changes it after
  // that.
  private staysPurged(entry: Entry, value: string | undefined): boolean {
    const found = [
      ...(value === undefined ? [] : [`link:${value}`]),
      ...earlier(entry).map(
        (before) =>
          `${this.kind.link === undefined ? "key" : "link"}:${before}`,
      ),
      `key:${entry.source_id}`,
    ].flatMap((key) => {
      const tombstone = this.buried.get(key);
      return tombstone === undefined ? [] : [[key, tombstone] as const];
    });
    const own = new Set(
      found
        .filter(
          ([key, tombstone]) =>
            this.hooks.ownTombstones?.has(
              this.kind.type,
              key,
              tombstone.purged_at,
            ) === true,
        )
        .map(([, tombstone]) => Date.parse(tombstone.purged_at)),
    );
    const buried = found
      .map(([, tombstone]) => tombstone)
      .find((tombstone) => !own.has(Date.parse(tombstone.purged_at)));
    return (
      buried !== undefined && !laterThan(entry.changed_at, buried.settled_at)
    );
  }

  private noteRenamed({ source }: Item, link: string | undefined): void {
    if (link !== undefined && source === this.kind.source)
      this.hooks.renamed?.(this.kind.type, link);
  }

  private noteMoved(entry: Entry, link: string | undefined): void {
    const from = earlier(entry);
    if (this.kind.twoWay && link !== undefined && from.length > 0)
      this.hooks.movedOn?.(this.kind.type, from, link);
  }

  private keysOfEntry(entry: Entry, link: string | undefined): string[] {
    const key = this.kind.link === undefined ? entry.source_id : link;
    return [...(key === undefined ? [] : [key]), ...earlier(entry)];
  }

  private staysBuried(entry: Entry, keys: readonly string[]): boolean {
    const since = this.hooks.buriedSince?.(this.kind.type, keys);
    return since !== undefined && !laterThan(entry.changed_at, since);
  }

  private async know(named: {
    links?: readonly string[];
    keys?: readonly string[];
    linkOfKey?: (key: string) => string | undefined;
    // Asks though this run has asked before or a row already holds the link.
    fresh?: Fresh;
  }): Promise<void> {
    const fresh = (
      prefix: string,
      values: readonly string[] = [],
      holds: (value: string) => boolean,
    ) =>
      [...new Set(values)].filter(
        (value) =>
          named.fresh !== undefined ||
          (!this.asked.has(`${prefix}${value}`) && !holds(value)),
      );
    // An owner's item may hold a link a row of the connector also holds, and so
    // may a row that was not agreed under it.
    const settled = (link: string): boolean => {
      const id = this.byLink.get(link);
      return id !== undefined && !this.ownersHold(id) && this.goesBy(id, link);
    };
    const learn = async (
      prefix: string,
      values: readonly string[],
      found: { data: Item[]; tombstones: Tombstone[] },
    ): Promise<void> => {
      // Before the rows are indexed, since the row agreed under a link takes it.
      if (this.kind.ownerItems !== undefined)
        await this.store.fetch(found.data.map(({ id }) => id));
      // The target alone says nothing of the kind's own type.
      if (named.fresh !== "target")
        for (const value of values) this.asked.add(`${prefix}${value}`);
      for (const value of values) this.outlines.delete(`${prefix}${value}`);
      for (const item of found.data) this.adopt(item);
      for (const tombstone of found.tombstones) {
        this.buried.set(`${prefix}${tombstone.key}`, tombstone);
      }
    };
    const links =
      this.kind.link === undefined ? [] : fresh("link:", named.links, settled);
    if (links.length > 0) {
      await learn(
        "link:",
        links,
        await this.marfa.lookup(this.kind.type, {
          links,
          ...(named.fresh !== undefined && { fresh: named.fresh }),
        }),
      );
    }
    const keys = fresh("key:", named.keys, (key) => this.byKey.has(key));
    if (keys.length > 0) {
      const { source } = this.kind;
      await learn(
        "key:",
        keys,
        await this.marfa.lookup(this.kind.type, { source, source_ids: keys }),
      );
      const rowless = keys.filter(
        (key) =>
          !this.byKey.has(key) &&
          !this.byLink.has(named.linkOfKey?.(key) ?? ""),
      );
      for (const tombstone of await this.marfa.tombstonesLeft(this.kind.type, {
        source,
        source_ids: rowless,
      })) {
        const { key, purged_at: at, settled_at: since } = tombstone;
        if (
          this.hooks.ownTombstones?.has(this.kind.type, `key:${key}`, at) !==
          true
        )
          this.hooks.buried?.(
            this.kind.type,
            this.kind.link === undefined
              ? key
              : (named.linkOfKey?.(key) ?? key),
            since,
          );
      }
    }
  }

  private index(item: Item): void {
    const was = this.byId.get(item.id)?.source_id;
    if (was !== undefined && was !== item.source_id) this.byKey.delete(was);
    this.byId.set(item.id, item);
    if (item.source === this.kind.source && item.source_id !== undefined) {
      this.byKey.set(item.source_id, item.id);
    }
    const shared = this.kind.ownerItems;
    const isOwners = ownersItem(this.kind, item);
    const elsewhere = this.kind.otherKind?.(item);
    if (elsewhere !== undefined && (!isOwners || shared?.sync === true))
      this.hooks.ofOtherKind?.(item, elsewhere);
    const value =
      elsewhere === undefined ? this.linkOf(item.properties) : undefined;
    // A row relinked gives up the value it carried, or an entry under the
    // old value would still find it.
    const before = this.linkByRow.get(item.id);
    if (before !== undefined && before !== value) {
      if (this.byLink.get(before) === item.id) this.byLink.delete(before);
      this.kind.ownerItems?.linkHeld.delete(item.id);
    }
    if (value === undefined) {
      this.linkByRow.delete(item.id);
      return;
    }
    this.linkByRow.set(item.id, value);
    const holder = this.byLink.get(value);
    const other =
      holder === undefined || holder === item.id ? undefined : holder;
    if (isOwners) {
      if (other === undefined) {
        if (shared?.sync === true) this.ownerLinks?.add(this.kind.type, value);
        this.byLink.set(value, item.id);
        return;
      }
      // Neither of two owner's items naming one link is the vendor's copy's.
      this.heldBoth(item.id, value, other);
      if (this.ownersHold(other)) this.heldBoth(other, value, item.id);
      else this.ownerLinks?.delete(this.kind.type, value);
      return;
    }
    if (other !== undefined && this.ownersHold(other)) {
      this.heldBoth(other, value, item.id);
      this.ownerLinks?.delete(this.kind.type, value);
    }
    if (
      !this.goesBy(item.id, value) &&
      (this.store.get(item.id)?.link !== undefined ||
        (other !== undefined && this.goesBy(other, value)))
    )
      return;
    this.byLink.set(value, item.id);
  }

  // Whether the vendor's entry under the link is the row's. A plain property
  // lets two rows hold one link, and the entry is of the row agreed under it.
  private goesBy(id: string, link: string): boolean {
    return (
      this.kind.ownerItems === undefined || this.store.get(id)?.link === link
    );
  }

  private ownersHold(id: string | undefined): boolean {
    const row = id === undefined ? undefined : this.byId.get(id);
    return row !== undefined && ownersItem(this.kind, row);
  }

  private heldBoth(id: string, link: string, other: string): void {
    const held = this.kind.ownerItems?.linkHeld;
    if (held === undefined || held.get(id) === other) return;
    held.set(id, other);
    this.hooks.condition(
      `owner-item-link-held:${id}`,
      `${id}, one of the owner's items, names the link${quoted(link)}, which ${other} also holds, so the kit leaves ${id} alone until one of them names another. If ${other} is purged, the vendor's item is kept and ${id} syncs with it`,
    );
  }

  // The other row that holds the link, or that shares the one this row holds.
  async holderBeside(id: string, link: string): Promise<string | undefined> {
    await this.know({ links: [link] });
    const holder = this.byLink.get(link);
    return (
      this.kind.ownerItems?.linkHeld.get(id) ??
      (holder === id ? undefined : holder)
    );
  }

  // The other row that holds the link, where Marfa itself wouldn't refuse it. It
  // is always asked, since one that this run read can be purged by now.
  async sharerOf(id: string, link: string): Promise<string | undefined> {
    const found = await this.marfa.sharersOf(this.kind.type, link);
    return found.find(
      (row) => row.id !== id && this.kind.otherKind?.(row) === undefined,
    )?.id;
  }

  // Which other row names each row's link in Marfa now, by row. For a row of
  // the connector only an owner's item counts.
  async linkSharers(
    named: readonly { readonly item: Item; readonly link: string }[],
  ): Promise<Map<string, string>> {
    const shared = this.kind.ownerItems;
    const asked = named.filter(
      ({ item }) => shared?.sync === true || ownersItem(this.kind, item),
    );
    if (asked.length === 0) return new Map();
    await this.know({
      links: asked.map(({ link }) => link),
      fresh: asked.some(({ item }) => ownersItem(this.kind, item))
        ? "all"
        : "target",
    });
    const sharers = new Map<string, string>();
    for (const { item, link } of asked) {
      const holder = this.byLink.get(link);
      const other = holder === item.id ? undefined : holder;
      const sharer = ownersItem(this.kind, item)
        ? (shared?.linkHeld.get(item.id) ?? other)
        : this.ownersHold(other)
          ? other
          : [...(shared?.linkHeld.keys() ?? [])].find(
              (owner) =>
                owner !== item.id && this.linkByRow.get(owner) === link,
            );
      if (sharer !== undefined) sharers.set(item.id, sharer);
    }
    return sharers;
  }

  async vetOwners(items: readonly Item[]): Promise<void> {
    const links = items.flatMap((item) => {
      const link = this.linkOf(item.properties);
      return link !== undefined && ownersItem(this.kind, item) ? [link] : [];
    });
    if (links.length > 0) await this.know({ links });
  }

  private async settle(
    result: BulkResult,
    created: NewRow,
    entry: Entry,
  ): Promise<void> {
    this.batch.tried += 1;
    if (result.outcome === "created" && result.id !== undefined) {
      this.hooks.ownTombstones?.cleared(this.kind.type, this.keysOf(created));
      const made = this.asMade(result.id, created);
      this.index(made);
      const merged = this.withStatus(
        entry,
        {
          ...created.properties,
          ...(this.kind.fieldMap !== undefined && {
            [statusTypeKey]: this.kind.fieldMap.target,
          }),
        },
        undefined,
        merge({
          fields: this.kind.fields,
          readOnly: () => true,
          agreement: undefined,
          row: {
            properties: created.properties,
            occurred_at: created.occurred_at,
            updated_at: made.updated_at,
          },
          entry,
        }),
      );
      this.agreeMade(result.id, merged.agreement, created, entry);
      this.agree(result.id, merged.agreement, entry);
      this.count(result.id, "created");
      return;
    }
    if (result.outcome === "skipped") {
      this.hooks.omitted?.();
      this.counts.skipped += 1;
      return;
    }
    await this.absorb(
      new Refusal(
        undefined,
        result.error?.code ?? "unknown",
        result.error?.message ?? result.outcome,
        result.error?.details ?? {},
      ),
      created.source_id,
      true,
      entry,
    );
  }

  private waitsOnFormer(entry: Entry): void {
    this.counts.skipped += 1;
    this.hooks.dealtWith?.(this.kind.type, entry);
  }

  // The entry as the vendor gave it, with its file as Marfa stored it.
  private givenAs(entry: Entry): Entry | undefined {
    const given = this.given.get(entry.source_id);
    const stored = this.files.get(entry);
    if (given === undefined || stored === undefined) return given;
    const { file, ...rest } = given;
    return file === undefined
      ? given
      : {
          ...rest,
          properties: {
            ...rest.properties,
            blob_ref: stored.ref,
            mime_type: stored.mime,
          },
        };
  }

  // Holds a row Marfa refused, whatever the code, unless every later write
  // meets the refusal too: Marfa failing, the key refused or no longer reaching
  // the connector's types, or the connector's source refused a create of its
  // type.
  private async absorb(
    error: unknown,
    sourceId: string,
    creating = false,
    entry?: Entry,
    singleton = false,
  ): Promise<void> {
    if (!(error instanceof Refusal) || causeOf(error) !== "refused") {
      throw error;
    }
    if (error.code === "type_not_permitted" || error.code === "forbidden") {
      const narrower = await this.hooks.narrowed();
      if (narrower.length > 0) {
        throw new KeyNarrowed(
          `the key may no longer write ${narrower.join(", ")}, which the connector writes, so the run stops: ${error.message}`,
        );
      }
      if (creating && error.code === "forbidden") throw error;
    }
    // The mapping lets the key write the target, so the refusal is of the row
    // that holds the entry's natural key on another type.
    if (
      creating &&
      entry !== undefined &&
      (error.code === "type_not_permitted"
        ? this.kind.formerTypes !== undefined
        : error.code === "type_mismatch" &&
          this.kind.formerTypes?.has(String(error.details["actual_type"])))
    ) {
      this.batch.tried -= 1;
      this.waitsOnFormer(entry);
      return;
    }
    const given = entry === undefined ? undefined : this.givenAs(entry);
    this.counts.skipped += 1;
    if (
      given !== undefined &&
      given.file === undefined &&
      (error.code === "invalid_properties" ||
        (singleton && error.code === "request_too_large")) &&
      this.hooks.setAside?.(this.kind.type, given, error) === true
    ) {
      this.batch.tried -= 1;
      this.batch.setAside += 1;
      return;
    }
    // It waits on as it was: the position it came from is long past.
    if (this.again) return;
    this.hooks.inboundRefused?.();
    if (raced.has(error.code)) {
      this.held += 1;
      return;
    }
    this.hooks.refused(sourceId, `${error.code}, ${error.detail}`);
    if (unmendable.has(error.code)) {
      if (given !== undefined) this.hooks.dealtWith?.(this.kind.type, given);
      // Holds nothing back, but a batch refused whole for it is still one
      // no row of which landed.
      this.batch.refused += 1;
      this.batch.codes.set(error.code, error);
      return;
    }
    this.held += 1;
    this.batch.refused += 1;
    this.batch.codes.set(error.code, error);
  }

  // The rows set aside are contained by the room there is for them. If every
  // other write fails with one code, fail the run as systemic.
  private judge(refusedAlike?: (refusal: Refusal) => void): void {
    const { tried, refused, setAside, codes } = this.batch;
    const [only] = codes.values();
    if (
      tried < 2 ||
      refused !== tried ||
      codes.size !== 1 ||
      only === undefined
    ) {
      return;
    }
    const refusal = new Refusal(
      only.status,
      only.code,
      `every one of the ${String(tried + setAside)} rows written was refused: ${only.detail}`,
      only.details,
    );
    if (refusedAlike === undefined) throw refusal;
    refusedAlike(refusal);
  }

  private checkStopped(): void {
    if (this.hooks.fenced() || this.signal.aborted) throw new Stopped();
  }
}
