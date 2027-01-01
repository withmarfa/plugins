import { isDeepStrictEqual } from "node:util";
import type { Entry, FoundBy, JsonValue, Kind } from "./define.js";
import { cleaned, fingerprint, instant, isOtherForm } from "./values.js";

export const stateKey = "@state";

// A row made in Marfa that the vendor has not been told of yet.
export const createKey = "@create";

// A row's own time, beside its properties; no property starts with `@`.
export const occurredKey = "@occurred_at";

// Where an entry names the fields it could not give a value for, such as a
// template that failed: the row keeps what it holds there.
export const unwrittenKey = "@unwritten";

// Where the connector's view names the fields it could not read back, such as a
// status word whose group the kind lacks: they count as unchanged in Marfa.
export const unreadKey = "@unread";

// Where an entry carries the values of the fields of `readsBack`.
export const besideKey = "@beside";

// Where an entry carries what it stated before the mapping left any of it out.
export const statedKey = "@stated";

// In place of the time an agreement was settled for: it was last saved before its
// kind began, or before the restore that brought it, and no run has settled it.
export const unsettled = "unsettled";
// Settled for the beginning at `since`, but for what no run could read of it: the
// edit and the tags of a row in the bin, or the fields of one whose mapping no run
// kept.
const partly = "fields:";
export const settledPartly = (since: string): string => `${partly}${since}`;
export const isSettledPartly = ({ settled }: Agreement): boolean =>
  settled?.startsWith(partly) === true;

function named(
  properties: Readonly<Record<string, unknown>>,
  key: string,
): ReadonlySet<string> {
  const value = Object.hasOwn(properties, key) ? properties[key] : undefined;
  return new Set(
    Array.isArray(value)
      ? value.filter((one): one is string => typeof one === "string")
      : [],
  );
}

export interface Occurrence {
  // The values of `occurrences.dates`, as the vendor stated them or was sent them.
  readonly dates: Readonly<Record<string, JsonValue>>;
  // Absent where the item isn't known to repeat, so this is only its date.
  readonly repeats?: true;
}

export const nextOccurrence = "next";

export const isRepeating = (occurrence: Agreement["occurrence"]): boolean =>
  occurrence === nextOccurrence || occurrence?.repeats === true;

// None where the item shows no date, as a cleared one leaves an item that
// repeats where it is.
export function occurrenceOf(
  { dates, of }: NonNullable<Kind["occurrences"]>,
  properties: Readonly<Record<string, unknown>>,
): Occurrence | undefined {
  const shown = cleaned(
    Object.fromEntries(dates.map((field) => [field, held(properties, field)])),
  ) as Occurrence["dates"];
  if (mark(held(shown, dates[0])) === "") return undefined;
  const repeats = of(cleaned(properties)) !== undefined;
  return { dates: shown, ...(repeats && { repeats }) };
}

export type AgreedState = "active" | "archived" | "trashed";

// When it was sent and when it ended.
interface Try {
  readonly from: string;
  readonly to: string;
  // It ended with no answer, so somebody can have changed the item before then.
  readonly lost?: true;
}

export interface PairedStatus {
  // Omitted until the original vendor word is known; null is an observed clear.
  vendor?: string | null;
  sent?: string | null;
  row: string | null;
  type: string;
  base?: string | null;
  choice?: string | null;
}

declare const agreed: unique symbol;

export type AgreedLink = string & { readonly [agreed]: true };

// Only for a link that the vendor sent, or that the connector wrote once the
// vendor had made the item: never for the one a row is found to hold.
export const agreedLink = (link: string): AgreedLink => link as AgreedLink;

// The vendor gave the item this link where the key can't write it on the row.
export const agreedUnder = (
  agreement: Agreement,
  field: string,
  link: string,
): Agreement => ({
  ...agreement,
  link: agreedLink(link),
  vendor: { ...agreement.vendor, [field]: mark(link) },
  marfa: { ...agreement.marfa, [field]: mark(link) },
});

// Whether the vendor's item can be one that a person made there.
export const isAlike = ({ alike, link, linking }: Agreement): boolean =>
  alike !== undefined && alike === (linking ?? link);

// The vendor's answer can have named the item before a run stopped, and the next one
// finds the same one by likeness.
export const alikeBy = (
  foundBy: FoundBy,
  value: string,
  was: Agreement | undefined,
): Pick<Agreement, "alike"> => {
  const isNamed =
    was?.alike !== value && [was?.link, was?.linking].includes(value);
  return foundBy === "likeness" && !isNamed ? { alike: value } : {};
};

// The vendor can give its item another ID, which says nothing of who made it. A
// link that the connector wrote over it is another item's.
export function alikeAfter(
  was: Agreement | undefined,
  next: Agreement,
): string | undefined {
  const alike = next.alike ?? was?.alike;
  if (alike === undefined || [next.link, next.linking].includes(alike))
    return alike;
  return alike === was?.link && next.link !== was.linking
    ? next.link
    : undefined;
}

// The kind that the vendor holds the item as, by its own type.
export const agreedAs = ({
  of,
  link,
  attempted,
}: Agreement): string | undefined =>
  link === undefined && attempted === undefined ? undefined : of;

// Fields kept as Marfa has them over the vendor's change, and the reverse.
export interface Conflicts {
  readonly kept?: readonly string[];
  readonly doubted?: readonly string[];
  readonly lost?: readonly string[];
  readonly replaced?: readonly string[];
  // Where an item that both sides moved doesn't go: the vendor's place where
  // Marfa's stands, and the reverse.
  readonly moveKept?: readonly string[];
  readonly moveLost?: readonly string[];
}

export interface Agreement {
  vendor: Record<string, string>;
  marfa: Record<string, string>;
  state: AgreedState;
  stateBy?: "vendor" | "cascade";
  // When that happened, so a replayed frame from before it cannot undo it.
  stateAt?: string;
  // Another row's restore brought it back, kept until `remake` is asked. `Store.set`
  // drops it with the cascade.
  restoredWith?: true;
  // The `trashed_at` of the trash that the vendor took, or may have where its answer
  // was lost, for a kind that revives only from that one.
  delivered?: string;
  // The vendor may not stand where `state` says, as a trash or restore may have
  // landed unanswered, or it changed the row while the row was in the bin. Whichever
  // way the row then moves is carried. Gone once no state change waits.
  doubted?: true;
  link?: AgreedLink;
  // When it was last saved, where the save since only gave Marfa its link.
  savedAt?: string;
  changedAt?: string;
  // The one that the two sides last agreed on, or the one after it, where a person
  // completed that and then another.
  occurrence?: Occurrence | typeof nextOccurrence;
  // When the value each of these holds in Marfa was last changed.
  waiting?: Record<string, string>;
  // The mark of that value, by which a later run tells an edit made since from
  // an edit to another field. Without one, the time stands until the value is
  // seen to change.
  edited?: Record<string, string>;
  attempted?: string;
  // The link `setLink` is about to write, kept before the write is sent, so a
  // later run can tell it from one a person typed.
  linking?: string;
  // The link, or the one about to be written, where only likeness found the
  // vendor's item. `Store.set` carries it for as long as that item stays linked.
  alike?: string;
  // When the create that made and linked the row was first sent, until a change
  // is carried: its fields were never agreed.
  made?: string;
  // The last tries of a create whose answer didn't say what it made, until the next
  // agreement: an item last changed within one of them is as the vendor made it.
  begun?: Try[];
  // The conflicted copy a declined edit, or one the vendor's later change
  // replaces, is kept in, saved before it is asked for so a retry after a
  // crash asks for the same one: the copy's id and a mark of the person's
  // values of the fields concerned. Dropped once the vendor's value is
  // written, or once nothing waits.
  copying?: { id: string; mark: string };
  // The vendor's values of fields Marfa's later change kept from it, which the
  // row does not hold, so a decline can put them back. Kept only within
  // `theirsBytes`; a decline then leaves the next read to write the rest.
  theirs?: Record<string, JsonValue>;
  // The vendor's mark of a field from before it first moved while an edit of
  // the field waited, `""` for none. Only this says the vendor changed a field:
  // the two sides also differ where a row was settled as it stood, or the
  // vendor reshaped what it took. Beside a value that the vendor started the
  // item with, `""` says that the row has yet to take it.
  moved?: Record<string, string>;
  // What a run was about to write onto the row at this version, by field, kept
  // before the write: a later version that holds it is no edit of a person's.
  // `lost` names those that replace one, which that run was yet to say.
  writing?: {
    version: number;
    marks: Record<string, string>;
    lost?: readonly string[];
  };
  // What a run was about to send of each field, kept before it is sent and
  // until a read could show it: a vendor that then states it took it, though
  // its answer was lost, and one that says nothing of the row did not.
  sent?: Record<string, SentValue[]>;
  // What the row held at a later try of a create that sent again what its journal
  // kept, where that is something else.
  tried?: Record<string, string[]>;
  // The conflicts that a run had settled and was yet to say.
  unsaid?: Conflicts;
  // The vendor's marks from before the trash it took, `""` for none, of the
  // fields its answer to that trash moved. The row never took those.
  beforeBin?: Record<string, string>;
  // The own type of the kind that it is agreed as, where the connector has more
  // than one: the item can be on a type of another since.
  of?: string;
  // A conflicted copy a kind never creates at the vendor, kept so removing its
  // tag does not have it created.
  copy?: true;
  connections?: Record<string, string[]>;
  // Where the vendor's connections of a type are agreed to differ: each target
  // it alone names, and the place in `connections` of each it does not name.
  // Naming a target on both sides would pass the cap at half the connections.
  apart?: Record<string, (string | number)[]>;
  pending?: Record<string, string[]>;
  // The targets of a type that wait beside `pending` since Marfa refused to
  // draw their connections.
  refusals?: Record<string, Refusals>;
  // The `position` agreed for each connection that holds one, by type and
  // target: one number both sides hold, or Marfa's and the vendor's where they
  // were settled apart.
  positions?: Record<string, Record<string, Placement>>;
  // The vendor's position not yet written, by type and target key: a pending
  // target's, or one held back while a change from Marfa to it is carried.
  pendingAt?: Record<string, Record<string, number>>;
  edges?: EdgeMarks;
  file?: { key: string; ref: string; mime: string };
  refused?: { change: string; reason?: string };
  // A change nothing of which was agreed, which the vendor declined: it is
  // kept waiting, so its condition stands, and not sent again until it differs.
  declined?: { change: string; reason?: string };
  // An agreement without one holds only projected marks and is not a status
  // baseline.
  paired?: PairedStatus;
  // The status part of an inbound update sent against an exact row version.
  // Apply it only if that connector key wrote the successor.
  statusWrite?: {
    version: number;
    key: string;
    field: string;
    physical: string;
    paired: PairedStatus;
    vendorMark: string;
    localMark: string;
    // The one that the vendor was at, which the row's word is of from then on.
    occurrence?: Occurrence;
  };
  tags?: AgreedTags;
  // What the vendor held of a row in the bin, as `keepBeforeTrash` kept it.
  // `Store.set` carries it until the row is agreed out of the bin.
  beforeTrash?: JsonValue;
  // What the vendor changed of a row in the bin since the two sides agreed, which
  // the row takes once it is out of the bin. `Store.set` carries it until then.
  newer?: Newer;
  // The mark of the vendor's status word in its answer to the trash, as `paired`
  // keeps the one from before. `Store.set` carries it until the row is agreed out
  // of the bin.
  trashWord?: string;
  // The vendor changed its item while the row was in the bin, or can have where the
  // trash was never sent, and nothing of that is kept: the `rejoined` of the kind
  // from which on a full read has brought it.
  // `0` where the vendor declined the row's trash and has changed nothing since.
  missed?: number;
  // The `since` of the beginning of its kind the row was settled for, `unsettled`
  // or as `settledPartly` answers.
  settled?: string;
  // The `Carrying` the row was last settled for, the fields that settled,
  // whether an entry was written since, and the fields that no entry has given
  // since they settled. One settled before the kit noted either doesn't say.
  carriedAs?: {
    id: string;
    fields: string[];
    entered?: boolean;
    unheard?: string[];
  };
  // The carried fields whose agreed value a person wrote before the mapping
  // carried them, until one side changes it.
  byHand?: string[];
  // By field, each edit that Marfa's side was agreed over though it was never
  // sent, until one side changes the field.
  unsent?: Record<string, Unsent>;
  // The marks of what the connector last wrote where the mapping has since
  // stopped writing and the row still holds a value, by the row's own fields.
  wrote?: Record<string, string>;
  // What the connector last wrote of the fields of `readsBack`, `null` for a
  // cleared one. One with no room is not named.
  beside?: Record<string, JsonValue>;
}

export interface Newer {
  // By the kind's own fields, `null` for one the vendor cleared.
  readonly properties: Readonly<Record<string, JsonValue>>;
  readonly changed_at?: string;
  // Where it has moved on to another occurrence, what tells that one at a restore,
  // the fields that the mapping leaves out among it.
  readonly movedOn?: Readonly<Record<string, JsonValue>>;
  // All that it is connected to, by each type that changed.
  readonly connections?: Readonly<Record<string, readonly NewerTarget[]>>;
  // A restore has waited for one of those that Marfa didn't hold.
  readonly sought?: true;
}

// A row's ID, since its link can change before the restore, or the key of a target
// that Marfa doesn't hold.
export type NewerTarget = string | readonly [string, number];

export interface EdgeWrite {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  // The position of each added that has one, and of each moved.
  readonly at?: Readonly<Record<string, number | null>>;
}

type EdgeWrites = Readonly<Record<string, EdgeWrite>>;

// The mark of a value that was sent, with the value itself where the vendor may
// state it more coarsely.
export type SentValue = string | readonly [mark: string, value: JsonValue];

export interface EdgeMarks {
  // As the fields' `writing`, after this position of the log. `seeds` names the
  // types that had nothing agreed, where the write removes what a person drew.
  readonly writing?: {
    readonly after?: string;
    readonly types: EdgeWrites;
    readonly seeds?: readonly string[];
  };
  // As the fields' `sent`.
  readonly sent?: Readonly<Record<string, SentEdges>>;
}

export interface SentEdges extends Omit<EdgeWrite, "at"> {
  // Each position that a target was sent with.
  readonly at?: Readonly<Record<string, readonly (number | null)[]>>;
  // One change took out what the row held and put in none, beside those that
  // put in one of `added`.
  readonly emptied?: true;
}

export interface Unsent {
  // Of a status, its literal's.
  mark: string;
  // The item's field that still holds it, where the mapping moved this one on.
  place?: string;
  // When a status was set that the mapping had no exact pair for, where it is
  // sent once the mapping has one.
  at?: string;
  // What it is from before, so it is not to be sent as it stands: the backup that
  // this instance was restored from, or the beginning of its kind.
  before?: "backup" | "kind";
}

export type StoredAgreement = Omit<Agreement, "link"> & {
  readonly link?: string;
};

const emptyTextMark = fingerprint("").slice(0, 16);

// One saved while an empty text had a mark of its own holds it as no value.
function withoutEmptyText<T>(marks: T): T {
  if (marks === emptyTextMark) return "" as T;
  if (typeof marks !== "object" || marks === null) return marks;
  const read = Object.entries(marks).map(
    ([key, one]) => [key, withoutEmptyText(one as unknown)] as const,
  );
  if (read.every(([key, one]) => one === Reflect.get(marks, key))) return marks;
  return (
    Array.isArray(marks) ? read.map(([, one]) => one) : Object.fromEntries(read)
  ) as T;
}

// One that holds nothing of the vendor's names no link the vendor agreed.
export function agreementIn(stored: StoredAgreement): Agreement {
  const agreement = { ...stored } as Agreement;
  for (const key of [
    "vendor",
    "marfa",
    "edited",
    "moved",
    "writing",
    "sent",
    "beforeBin",
    "unsent",
    "wrote",
  ] as const)
    if (agreement[key] !== undefined)
      Object.assign(agreement, { [key]: withoutEmptyText(agreement[key]) });
  agreement.vendor = sideWith(agreement.vendor, {});
  agreement.marfa = sideWith(agreement.marfa, {});
  if (Object.keys(agreement.vendor).length === 0)
    Reflect.deleteProperty(agreement, "link");
  return agreement;
}

export interface Refusals {
  targets: string[];
  why: string;
  // How many more it refused that had no room to wait.
  more?: number;
  // When a run that left others untried last tried these.
  tried?: string;
}

export function vendorConnections(
  agreement: Agreement,
  type: string,
): string[] | undefined {
  const apart = agreement.apart?.[type] ?? [];
  return agreement.connections?.[type]
    ?.filter((_, at) => !apart.includes(at))
    .concat(apart.filter((one) => typeof one === "string"));
}

export function withConnections(
  agreement: Agreement,
  type: string,
  targets: Iterable<string>,
  vendor: Iterable<string>,
): Agreement {
  const own = [...targets].sort();
  const named = new Set(vendor);
  const differ = [
    ...own.flatMap((target, at) => (named.has(target) ? [] : [at])),
    ...[...named].filter((target) => !own.includes(target)).sort(),
  ];
  const apart = { ...agreement.apart };
  if (differ.length > 0) apart[type] = differ;
  else Reflect.deleteProperty(apart, type);
  const next: Agreement = {
    ...agreement,
    connections: { ...agreement.connections, [type]: own },
    apart,
  };
  if (Object.keys(apart).length === 0) Reflect.deleteProperty(next, "apart");
  return next;
}

export type Placement = number | [number | null, number | null];

export function agreedPosition(
  agreement: Agreement,
  type: string,
  target: string,
): { marfa: number | null; vendor: number | null } | undefined {
  const held = agreement.positions?.[type]?.[target];
  if (held === undefined) return undefined;
  return typeof held === "number"
    ? { marfa: held, vendor: held }
    : { marfa: held[0], vendor: held[1] };
}

export function withPosition(
  agreement: Agreement,
  type: string,
  target: string,
  marfa: number | null,
  vendor: number | null,
): Agreement {
  const of = { ...agreement.positions?.[type] };
  if (marfa === null && vendor === null) Reflect.deleteProperty(of, target);
  else if (marfa !== null && marfa === vendor) of[target] = marfa;
  else of[target] = [marfa, vendor];
  const positions = { ...agreement.positions, [type]: of };
  if (Object.keys(of).length === 0) Reflect.deleteProperty(positions, type);
  const next: Agreement = { ...agreement, positions };
  if (Object.keys(positions).length === 0)
    Reflect.deleteProperty(next, "positions");
  return next;
}

const connectionParts = [
  "connections",
  "apart",
  "pending",
  "refusals",
  "positions",
  "pendingAt",
  "edges",
] as const;

export const connectionsIn = (
  agreement: Agreement | undefined,
): Pick<Agreement, (typeof connectionParts)[number]> =>
  Object.fromEntries(
    connectionParts.flatMap((key) =>
      agreement?.[key] === undefined ? [] : [[key, agreement[key]]],
    ),
  );

// Both sides held a type's connections so, whatever became of them since.
export function agreedOnEdges(
  agreement: Agreement,
  type: string,
  { added, removed, at = {} }: EdgeWrite,
): Agreement {
  const settled = (side: readonly string[] = []): string[] =>
    [...new Set([...side, ...added])].filter(
      (target) => !removed.includes(target),
    );
  let next = agreement;
  if (added.length + removed.length > 0)
    next = withConnections(
      agreement,
      type,
      settled(agreement.connections?.[type]),
      settled(vendorConnections(agreement, type)),
    );
  for (const target of removed)
    next = withPosition(next, type, target, null, null);
  for (const [target, position] of Object.entries(at))
    next = withPosition(next, type, target, position, position);
  return next;
}

export function withEdgeMarks(
  agreement: Agreement,
  { writing, sent }: EdgeMarks,
): Agreement {
  const edges: EdgeMarks = {
    ...(Object.keys(writing?.types ?? {}).length > 0 && { writing }),
    ...(Object.keys(sent ?? {}).length > 0 && { sent }),
  };
  const next: Agreement = { ...agreement, edges };
  if (Object.keys(edges).length === 0) Reflect.deleteProperty(next, "edges");
  return next;
}

const sentEdges = (
  added: Iterable<string>,
  removed: Iterable<string>,
  at: NonNullable<SentEdges["at"]>,
  emptied: boolean,
): SentEdges | undefined => {
  const write = {
    added: [...added],
    removed: [...removed],
    ...(Object.keys(at).length > 0 && { at }),
    ...(emptied && { emptied: true as const }),
  };
  return write.added.length + write.removed.length + Object.keys(at).length ===
    0
    ? undefined
    : write;
};

// Answers the same agreement where it holds them already.
export function withSentEdges(
  agreement: Agreement,
  writes: EdgeWrites,
): Agreement {
  const sent = { ...agreement.edges?.sent };
  for (const [type, { added, removed, at = {} }] of Object.entries(writes)) {
    const before = sent[type];
    const places = { ...without(before?.at, new Set(removed)) };
    for (const [target, position] of Object.entries(at))
      places[target] = [
        ...(places[target] ?? []).filter((one) => one !== position),
        position,
      ];
    const adding = new Set([
      ...(before?.added ?? []).filter((target) => !removed.includes(target)),
      ...added,
    ]);
    const empties = (write: SentEdges | EdgeWrite | undefined): boolean =>
      write?.added.length === 0 && write.removed.length > 0;
    const one = sentEdges(
      adding,
      new Set([
        ...(before?.removed ?? []).filter((target) => !added.includes(target)),
        ...removed,
      ]),
      places,
      adding.size > 0 &&
        (before?.emptied === true ||
          empties(before) ||
          empties({ added, removed })),
    );
    if (one !== undefined) sent[type] = one;
  }
  return isDeepStrictEqual(sent, agreement.edges?.sent ?? {})
    ? agreement
    : withEdgeMarks(agreement, { ...agreement.edges, sent });
}

export function withoutSentEdges(
  agreement: Agreement,
  type: string,
  targets?: ReadonlySet<string>,
): Agreement {
  const sent = { ...agreement.edges?.sent };
  const write = sent[type];
  if (write === undefined) return agreement;
  Reflect.deleteProperty(sent, type);
  if (targets !== undefined) {
    const stays = (target: string): boolean => !targets.has(target);
    const left = sentEdges(
      write.added.filter(stays),
      write.removed.filter(stays),
      without(write.at, targets) ?? {},
      write.emptied === true,
    );
    if (left !== undefined) sent[type] = left;
  }
  return withEdgeMarks(agreement, { ...agreement.edges, sent });
}

// Agrees on what was sent of a type's connections as far as the vendor, which
// names these with their positions, is seen to have taken it. A row's one
// connection of a type moved whole or not at all, and so did several that
// something named rules out. The vendor may name any that is `unread` without
// Marfa being able to tell, so that one stays as sent.
export function agreeSentEdges(
  agreement: Agreement,
  type: string,
  named: ReadonlyMap<string, number | undefined>,
  {
    holdsOne,
    ruledOut,
    unread,
  }: {
    readonly holdsOne: boolean;
    readonly ruledOut: boolean;
    readonly unread: ReadonlySet<string>;
  },
): Agreement {
  const write = agreement.edges?.sent?.[type];
  if (write === undefined) return agreement;
  const { added, removed, at = {}, emptied = added.length === 0 } = write;
  const taken = added.filter((target) => named.has(target));
  const tookOne = holdsOne && taken.length > 0;
  const tookNone = taken.length === 0 && (ruledOut || (holdsOne && !emptied));
  const all = [...added, ...removed, ...Object.keys(at)];
  const told = all.filter((target) => !unread.has(target));
  const isWhole = tookOne || told.length === all.length;
  const settled = new Set(isWhole ? all : holdsOne ? [] : told);
  const placed: Record<string, number | null> = {};
  for (const [target, places] of Object.entries(at)) {
    const place = named.get(target) ?? null;
    if (!named.has(target)) continue;
    if (places.includes(place)) placed[target] = place;
    else if (added.includes(target)) placed[target] = places.at(-1) ?? null;
  }
  return withoutSentEdges(
    agreedOnEdges(agreement, type, {
      added: taken,
      removed: removed.filter(
        (target) =>
          tookOne || (!tookNone && settled.has(target) && !named.has(target)),
      ),
      at: placed,
    }),
    type,
    settled,
  );
}

export type TagPart = "tags" | "favorite";

export interface TagWrite {
  added: readonly string[];
  removed: readonly string[];
  favorite?: boolean;
}

export interface AgreedTags {
  epoch: string;
  held?: string[];
  marks?: string[];
  favorite?: boolean;
  untaken?: string[];
  // The untaken marks the vendor refused, and why: the row stays due, so its
  // condition stands each run until the two sides agree.
  refused?: { marks: string[]; reason: string };
  // A mark of the tags `original_values` holds as the row was last settled;
  // absent for none.
  left?: string;
  // A mark of the vendor's tags that a full row had no room for as it was last
  // settled.
  over?: string;
  seen?: { tags?: string[]; favorite?: boolean };
  due?: true;
  // As the fields' `writing`: onto a row last changed at `since`.
  writing?: TagWrite & { since: string };
  // As the fields' `sent`.
  sent?: TagWrite;
  // Marfa's side of these stands against what the vendor last stated: all of
  // it, or only what changed since it was agreed.
  adopt?: { parts: TagPart[]; changed?: true };
}

// An emptied text is no value: Marfa stores what a client wrote, and a vendor
// answers either.
export function mark(value: unknown): string {
  return value === undefined || value === null || value === ""
    ? ""
    : fingerprint(value).slice(0, 16);
}

export function tagsAsMarks(tags: AgreedTags): AgreedTags {
  if (tags.held === undefined) return tags;
  const { held: texts, ...rest } = tags;
  return { ...rest, marks: texts.map((tag) => mark(tag)).sort() };
}

export function at(
  side: Readonly<Record<string, string>>,
  key: string,
): string {
  return Object.hasOwn(side, key) ? (side[key] ?? "") : "";
}

export function held(
  properties: Readonly<Record<string, unknown>>,
  field: string,
): unknown {
  return Object.hasOwn(properties, field) ? properties[field] : undefined;
}

// `""` for a field with no value.
export function marksOf(
  fields: Iterable<string>,
  properties: Readonly<Record<string, unknown>>,
): Record<string, string> {
  return Object.fromEntries(
    [...fields].map((field) => [field, mark(held(properties, field))]),
  );
}

export function sideOf(
  fields: readonly string[],
  properties: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const side: Record<string, string> = {};
  for (const field of fields) {
    const value = mark(held(properties, field));
    if (value !== "") side[field] = value;
  }
  return side;
}

// Not naming a time loses, and a tie counts as not later.
export function laterThan(
  candidate: string | undefined,
  other: string | undefined,
): boolean {
  if (candidate === undefined) return false;
  if (other === undefined) return true;
  const a = Date.parse(candidate);
  const b = Date.parse(other);
  return !Number.isNaN(a) && (Number.isNaN(b) || a > b);
}

// A vendor can state its times to the second.
export const isSince = (time: string, from: string): boolean =>
  Date.parse(time) >= Math.floor(Date.parse(from) / 1000) * 1000;

// The try that the item was last changed within.
export const madeIn = (
  { begun }: Agreement,
  time: string | undefined,
): Try | undefined =>
  time === undefined
    ? undefined
    : begun?.find(
        ({ from, to }) =>
          isSince(time, from) && Date.parse(time) <= Date.parse(to),
      );

const triesKept = 4;

export const withTry = (agreement: Agreement, last: Try): Agreement => ({
  ...agreement,
  begun: [...(agreement.begun ?? []), last].slice(-triesKept),
});

// The fields the entry says nothing of, which the row keeps as it holds them.
export function leftAsHeld(
  entry: Pick<Entry, "keep" | "properties">,
): ReadonlySet<string> {
  return new Set([
    ...named(entry.properties, unwrittenKey),
    ...(entry.keep ?? []),
  ]);
}

export function earlier({ movedFrom }: Pick<Entry, "movedFrom">): string[] {
  return [movedFrom ?? []].flat().filter((before) => before !== "");
}

export function unchangedAtVendor(
  agreement: Agreement,
  fields: readonly string[],
  entry: Pick<Entry, "keep" | "properties">,
): boolean {
  const theirs = cleaned(entry.properties);
  const unknown = leftAsHeld(entry);
  return fields.every(
    (field) =>
      unknown.has(field) ||
      mark(held(theirs, field)) === at(agreement.vendor, field),
  );
}

// After a create that never finished, a value the vendor reshaped was never agreed, so a clear of it would otherwise go unnamed.
function clearedInMarfa(
  agreement: Agreement,
  field: string,
  properties: Readonly<Record<string, unknown>>,
): boolean {
  return (
    mark(held(properties, field)) === "" &&
    at(agreement.marfa, field) === "" &&
    at(agreement.vendor, field) !== "" &&
    agreement.waiting?.[field] !== undefined &&
    agreement.made !== undefined
  );
}

export function changedInMarfa(
  agreement: Agreement,
  fields: readonly string[],
  properties: Readonly<Record<string, unknown>>,
): string[] {
  const unread = named(properties, unreadKey);
  return fields.filter(
    (field) =>
      !unread.has(field) &&
      (mark(held(properties, field)) !== at(agreement.marfa, field) ||
        clearedInMarfa(agreement, field, properties)),
  );
}

type Noted = Required<Pick<Agreement, "waiting" | "edited">>;

// `last` is the mark of the value `since` is the time of.
export function lastEdited(
  since: string | undefined,
  last: string | undefined,
  now: string,
  seenAt: string,
): string {
  if (since === undefined || (last !== undefined && last !== now))
    return seenAt;
  // A frame read after the row can show that the value is older.
  return laterThan(since, seenAt) ? seenAt : since;
}

export function noteEdited(
  agreement: Pick<Agreement, "waiting" | "edited">,
  fields: readonly string[],
  properties: Readonly<Record<string, unknown>>,
  seenAt: string,
): Noted {
  const noted: Noted = { waiting: {}, edited: {} };
  for (const field of fields) {
    const now = mark(held(properties, field));
    noted.waiting[field] = lastEdited(
      agreement.waiting?.[field],
      agreement.edited?.[field],
      now,
      seenAt,
    );
    noted.edited[field] = now;
  }
  return noted;
}

export function noteWaiting(
  agreement: Agreement,
  fields: readonly string[],
  properties: Readonly<Record<string, unknown>>,
  seenAt: string,
): Noted {
  const changed = changedInMarfa(agreement, fields, properties);
  // Of a create with no answer, only its tries tell that a person emptied one.
  const isEmptied = (field: string): boolean =>
    agreement.attempted !== undefined &&
    mark(held(properties, field)) === "" &&
    lastTriedBut(agreement, field, "") !== undefined;
  return noteEdited(
    agreement,
    fields.filter((field) => changed.includes(field) || isEmptied(field)),
    properties,
    seenAt,
  );
}

export function without<T>(
  values: Readonly<Record<string, T>> | undefined,
  fields: ReadonlySet<string>,
): Record<string, T> | undefined {
  const left = Object.entries(values ?? {}).filter(([key]) => !fields.has(key));
  return left.length === 0 ? undefined : Object.fromEntries(left);
}

// `""` marks a field with no value.
function sideWith(
  side: Readonly<Record<string, string>>,
  marks: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...side, ...marks }).filter(([, value]) => value !== ""),
  );
}

// Both sides held these values, whatever became of them since, or Marfa's side
// the finer ones that the vendor stated as `marks`.
export function agreedOn(
  agreement: Agreement,
  marks: Readonly<Record<string, string>>,
  finer: Readonly<Record<string, string>> = marks,
): Agreement {
  return {
    ...agreement,
    vendor: sideWith(agreement.vendor, marks),
    marfa: sideWith(agreement.marfa, finer),
    byHand: (agreement.byHand ?? []).filter(
      (field) => !Object.hasOwn(marks, field),
    ),
  };
}

// The vendor started the item with these, no change of the vendor's: an edit of one
// is carried over it, and the row takes one where it was agreed to hold none.
export function startedWith(
  agreement: Agreement,
  marks: Readonly<Record<string, string>>,
): Agreement {
  const fields = Object.keys(marks);
  if (fields.length === 0) return agreement;
  const untaken = fields.filter((field) => at(agreement.marfa, field) === "");
  return {
    ...agreement,
    vendor: { ...agreement.vendor, ...marks },
    moved: {
      ...agreement.moved,
      ...Object.fromEntries(untaken.map((field) => [field, ""])),
    },
  };
}

// Agrees on what a run cut off before it saved that had written, as far as the
// row is seen to have held it since.
export function agreeWritten(
  agreement: Agreement,
  rows: readonly {
    readonly version: number;
    readonly properties: Readonly<Record<string, unknown>>;
  }[],
): Agreement {
  const { writing } = agreement;
  if (writing === undefined) return agreement;
  const since = rows.filter(({ version }) => version > writing.version);
  const landed = Object.entries(writing.marks).filter(([field, value]) =>
    since.some(({ properties }) => mark(held(properties, field)) === value),
  );
  const next = { ...agreedOn(agreement, Object.fromEntries(landed)) };
  Reflect.deleteProperty(next, "writing");
  const left = without(writing.marks, new Set(landed.map(([field]) => field)));
  if (left !== undefined) next.writing = { ...writing, marks: left };
  return next;
}

const markOfSent = (sent: SentValue): string =>
  typeof sent === "string" ? sent : sent[0];

// Answers the same agreement where it holds them already.
export function withSent(
  agreement: Agreement,
  values: Readonly<Record<string, SentValue>>,
): Agreement {
  const sent = new Map(Object.entries(agreement.sent ?? {}));
  const unkept = Object.entries(values).filter(
    ([field, value]) =>
      sent.get(field)?.some((one) => markOfSent(one) === markOfSent(value)) !==
      true,
  );
  if (unkept.length === 0) return agreement;
  for (const [field, value] of unkept)
    sent.set(field, [...(sent.get(field) ?? []), value]);
  return { ...agreement, sent: Object.fromEntries(sent) };
}

const marksAt = (
  values: Agreement["sent"] = {},
  field: string,
): readonly string[] =>
  (Object.hasOwn(values, field) ? values[field] : undefined)?.map(markOfSent) ??
  [];

const triedMarks = (
  { sent, tried }: Pick<Agreement, "sent" | "tried">,
  field: string,
): readonly string[] => [...marksAt(sent, field), ...marksAt(tried, field)];

export const wasSentAs = (
  { sent }: Agreement,
  field: string,
  marked: string,
): boolean => marksAt(sent, field).includes(marked);

const wasTried = (
  agreement: Agreement,
  field: string,
  marked: string,
): boolean => triedMarks(agreement, field).includes(marked);

// As `withSent`, of what the row holds at a try that sends what its journal kept.
export function withTried(
  agreement: Agreement,
  values: Readonly<Record<string, SentValue>>,
): Agreement {
  const tried = { ...agreement.tried };
  for (const [field, value] of Object.entries(values))
    if (!wasTried(agreement, field, markOfSent(value)))
      tried[field] = [...marksAt(tried, field), markOfSent(value)];
  return Object.keys(tried).length === 0 ? agreement : { ...agreement, tried };
}

// The last mark that the row held at a try of the field other than this one.
export const lastTriedBut = (
  agreement: Pick<Agreement, "sent" | "tried">,
  field: string,
  marked: string,
): string | undefined =>
  triedMarks(agreement, field).findLast((one) => one !== marked);

// Whether an earlier try may have sent the field and nothing says what: it was kept
// by an earlier release, or with no room for that. It is `{}` where none was taken.
export const isUntold = (
  { attempted, sent }: Agreement,
  field: string,
): boolean =>
  attempted !== undefined &&
  (sent === undefined ||
    (Object.keys(sent).length > 0 && !Object.hasOwn(sent, field)));

// The vendor may hold what a create made that no row is linked to yet.
export const awaitsLink = ({ link, attempted }: Agreement): boolean =>
  link === undefined && attempted !== undefined;

// Empty as the mapping left it where it moved the field, so nobody emptied it.
export const isUnfilled = (
  { carriedAs }: Agreement,
  field: string,
  marked: string,
): boolean => marked === "" && carriedAs?.unheard?.includes(field) === true;

export const wasSent = (
  { sent }: Agreement,
  field: string,
  properties: Readonly<Record<string, unknown>>,
): boolean =>
  sent?.[field]?.some(
    (one) => markOfSent(one) === mark(held(properties, field)),
  ) === true;

export const holdsSent = (agreement: Agreement | undefined): boolean =>
  Object.keys(agreement?.sent ?? {}).length > 0 ||
  agreement?.tags?.sent !== undefined ||
  agreement?.edges?.sent !== undefined;

export function withoutSent(
  agreement: Agreement,
  fields: ReadonlySet<string>,
): Agreement {
  const sent = without(agreement.sent, fields);
  const next = { ...agreement, ...(sent !== undefined && { sent }) };
  if (sent === undefined) Reflect.deleteProperty(next, "sent");
  return next;
}

// Without what each try of a create sent and the row held.
export function withoutTries(agreement: Agreement): Agreement {
  const next = { ...agreement };
  Reflect.deleteProperty(next, "sent");
  Reflect.deleteProperty(next, "tried");
  return next;
}

// With what `before` holds as sent in place of its own, none where it is left out.
export function withSentAs(
  agreement: Agreement,
  before?: Agreement,
): Agreement {
  const next = withoutTries(agreement);
  if (before?.sent !== undefined) next.sent = before.sent;
  if (before?.tried !== undefined) next.tried = before.tried;
  if (next.tags !== undefined) {
    next.tags = { ...next.tags };
    Reflect.deleteProperty(next.tags, "sent");
    if (before?.tags?.sent !== undefined) next.tags.sent = before.tags.sent;
  }
  const { writing } = next.edges ?? {};
  const sent = before?.edges?.sent;
  return withEdgeMarks(next, {
    ...(writing !== undefined && { writing }),
    ...(sent !== undefined && { sent }),
  });
}

export function withoutWriting(agreement: Agreement): Agreement {
  if (agreement.writing === undefined && agreement.statusWrite === undefined)
    return agreement;
  const next = { ...agreement };
  Reflect.deleteProperty(next, "writing");
  Reflect.deleteProperty(next, "statusWrite");
  return next;
}

// The fields for which the vendor may state these properties of a row more
// coarsely, as it now does.
type StatedCoarsely = (
  properties: Readonly<Record<string, unknown>>,
) => ReadonlySet<string> | undefined;

interface Statement {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly coarsely?: StatedCoarsely;
  // Words that a mark kept without its value may be of.
  readonly words?: Iterable<string> | undefined;
}

// Those of the fields that the vendor states as they were sent it, or more
// coarsely, each with the last such value. A coarser value that it held before
// the send as well doesn't say that it took the finer one.
export function sentIn(
  { sent = {}, vendor }: Agreement,
  fields: readonly string[],
  row: Readonly<Record<string, unknown>>,
  { properties: stated, coarsely, words = [] }: Statement,
): Map<string, { readonly mark: string; readonly value: unknown }> {
  const valueOf = (field: string, one: SentValue): unknown =>
    typeof one === "string"
      ? [held(row, field), ...words].find((value) => mark(value) === one)
      : one[1];
  const values = Object.fromEntries(
    Object.entries(sent).flatMap(([field, all]) => {
      const last = all.at(-1);
      const value = last === undefined ? undefined : valueOf(field, last);
      return value === undefined ? [] : [[field, value]];
    }),
  );
  return new Map(
    Object.entries(sent).flatMap(([field, all]) => {
      if (!fields.includes(field)) return [];
      const taken = all.findLast((one) => {
        const now = mark(held(stated, field));
        if (markOfSent(one) === now) return true;
        const value = valueOf(field, one);
        return (
          now !== at(vendor, field) &&
          value !== undefined &&
          coarsely?.({ ...row, ...values, [field]: value })?.has(field) === true
        );
      });
      return taken === undefined
        ? []
        : [[field, { mark: markOfSent(taken), value: valueOf(field, taken) }]];
    }),
  );
}

const marksIn = (
  taken: ReturnType<typeof sentIn>,
): Readonly<Record<string, string>> =>
  Object.fromEntries([...taken].map(([field, one]) => [field, one.mark]));

// A value the vendor states that was sent it is the answer that was lost, not a
// change of the vendor's: both sides held it, and what the row holds otherwise
// is an edit made since.
export function agreeAnswered(
  agreement: Agreement,
  taken: ReturnType<typeof sentIn>,
  row: Row,
  stated: Readonly<Record<string, unknown>>,
): Agreement {
  if (taken.size === 0) return agreement;
  const { waiting, edited } = noteEdited(
    agreement,
    [...taken.keys()],
    row.properties,
    row.updated_at,
  );
  return {
    ...agreedOn(agreement, marksOf(taken.keys(), stated), marksIn(taken)),
    waiting: { ...agreement.waiting, ...waiting },
    edited: { ...agreement.edited, ...edited },
  };
}

export interface Row {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly occurred_at: string | undefined;
  readonly updated_at: string;
  readonly state?: string | undefined;
}

// The row was moved to its state in Marfa, and the vendor has not been told.
export function stateEdited(
  agreement: Agreement,
  row: { readonly state: string; readonly updated_at: string },
): Agreement {
  return {
    ...agreement,
    waiting: { ...agreement.waiting, [stateKey]: row.updated_at },
    edited: { ...agreement.edited, [stateKey]: row.state },
  };
}

// Revoked counts as trashed.
export function agreedState(state: string): AgreedState {
  return state === "active" || state === "archived" ? state : "trashed";
}

// What an entry's policy has the row keep: whole, or by name.
export type Adopt = true | ReadonlySet<string>;

export interface MergeInput {
  readonly fields: readonly string[];
  readonly readOnly: (field: string) => boolean;
  readonly unreadable?: (field: string) => boolean;
  readonly observe?: (field: string) => boolean;
  readonly retired?: readonly string[];
  readonly preserveFirst?: boolean;
  readonly firstHold?: boolean;
  readonly adopt?: Adopt | undefined;
  readonly finer?: ReadonlySet<string> | undefined;
  // The status field, where the entry is what the vendor reads back for the
  // row's present word.
  readonly readBack?: string | undefined;
  readonly merges?: readonly string[] | undefined;
  // The fields by which the row completes an occurrence that the vendor isn't at.
  readonly passes?: ReadonlySet<string> | undefined;
  // Of an entry from an earlier read, the fields for which it says what was last
  // agreed.
  readonly asAgreed?: ReadonlySet<string> | undefined;
  readonly agreement: Agreement | undefined;
  readonly row: Row;
  readonly entry: Entry;
}

export interface Merged {
  readonly properties: Record<string, unknown>;
  readonly occurredAt: string | undefined;
  readonly write: boolean;
  readonly agreement: Agreement;
  readonly lost: readonly string[];
  readonly kept: readonly string[];
  // Kept over a value that the vendor started the item with, or was changed to
  // while its create got no answer.
  readonly doubted?: readonly string[];
  // Changed by both sides and carried for `onChange` to merge.
  readonly merging: readonly string[];
  readonly putBack: readonly string[];
  readonly seeded: readonly string[];
  readonly finerKept: readonly string[];
  // Written from the entry.
  readonly taken: readonly string[];
  // Those of them that completed an occurrence that the vendor isn't at.
  readonly passed: readonly string[];
  // What the run's report says of that.
  readonly notCompleted?: string;
  // Taken over a value of a person's that was never the vendor's.
  readonly replaced: readonly string[];
}

export function merge(input: MergeInput): Merged {
  const { fields, readOnly, agreement, row, entry } = input;
  const theirs = cleaned(entry.properties);
  const properties: Record<string, unknown> = { ...cleaned(row.properties) };
  const marfa: Record<string, string> = {};
  const waiting: Record<string, string> = {};
  const edited: Record<string, string> = {};
  const moved: Record<string, string> = {};
  const lost: string[] = [];
  const kept: string[] = [];
  const merging: string[] = [];
  const putBack: string[] = [];
  const seeded: string[] = [];
  const finerKept: string[] = [];
  const taken: string[] = [];
  const passed: string[] = [];
  const take = (field: string): void => {
    taken.push(field);
    const value = held(theirs, field);
    if (value === undefined) Reflect.deleteProperty(properties, field);
    else properties[field] = value;
  };
  const editedAt = (field: string): string =>
    lastEdited(
      agreement?.waiting?.[field],
      agreement?.edited?.[field],
      mark(held(row.properties, field)),
      row.updated_at,
    );
  // Where nothing is agreed, the value is a person's by the kind's own rule.
  const personsFirst = (field: string): boolean =>
    input.observe?.(field) === true ||
    (input.preserveFirst === true && !readOnly(field));
  const vendorMark = (field: string): string =>
    agreement !== undefined && input.asAgreed?.has(field) === true
      ? at(agreement.vendor, field)
      : mark(held(theirs, field));
  const keep = (field: string, since: string | undefined): void => {
    if (agreement === undefined) return;
    const now = mark(held(properties, field));
    const agreed = at(agreement.marfa, field);
    if (agreed !== "") marfa[field] = agreed;
    const from = agreement.moved?.[field];
    if (from !== undefined) moved[field] = from;
    if (
      since !== undefined &&
      (now !== agreed || clearedInMarfa(agreement, field, properties))
    ) {
      waiting[field] = since;
      edited[field] = now;
      const last = at(agreement.vendor, field);
      // Nothing was agreed for the fields of a create whose answer was lost.
      const agreedNone = last === "" && agreement.made !== undefined;
      if (vendorMark(field) !== last && !agreedNone) moved[field] ??= last;
    }
  };

  const unwritten = leftAsHeld(entry);
  const unread = named(row.properties, unreadKey);
  const byHand = [...(agreement?.byHand ?? [])];
  for (const field of fields) {
    if (unwritten.has(field)) {
      const now = mark(held(row.properties, field));
      if (agreement !== undefined) keep(field, undefined);
      // Whose value the row holds can't be told, so it is never sent, and is
      // named once the vendor's replaces it.
      else if (now !== "" && !personsFirst(field)) {
        marfa[field] = now;
        if (!readOnly(field)) byHand.push(field);
      }
      continue;
    }
    const vendorNow = vendorMark(field);
    const marfaNow =
      unread.has(field) && agreement !== undefined
        ? at(agreement.marfa, field)
        : mark(held(properties, field));
    // What the vendor last held before it changed the field, if it has.
    const before =
      (unread.has(field) ? undefined : agreement?.moved?.[field]) ??
      at(agreement?.vendor ?? {}, field);
    const observing = input.observe?.(field) === true;
    const marfaChanged =
      agreement !== undefined &&
      (marfaNow !== at(agreement.marfa, field) ||
        (!unread.has(field) && clearedInMarfa(agreement, field, properties)));
    // An emptied text is what a person chose to hold, where the row comes under
    // a rule for the first time.
    const isEmptied = held(properties, field) === "";
    if (
      input.adopt === true &&
      agreement !== undefined &&
      (observing || !readOnly(field)) &&
      (marfaChanged || isEmptied)
    ) {
      if (marfaNow !== "") marfa[field] = marfaNow;
      continue;
    }
    // Where the vendor says what was agreed, the merge carries the person's
    // edit, so a policy that names the field every run swallows none.
    if (
      input.adopt instanceof Set &&
      input.adopt.has(field) &&
      (agreement === undefined || readOnly(field) || vendorNow !== before)
    ) {
      if (
        agreement !== undefined &&
        !observing &&
        !readOnly(field) &&
        marfaChanged
      )
        keep(field, editedAt(field));
      else if (marfaNow !== "") marfa[field] = marfaNow;
      continue;
    }
    if (
      input.passes?.has(field) === true &&
      marfaChanged &&
      !observing &&
      !readOnly(field)
    ) {
      passed.push(field);
      take(field);
      if (vendorNow !== "") marfa[field] = vendorNow;
      continue;
    }
    // Not a change of its own: the vendor reading back a coarser word of what it
    // was sent, or of what its answer left out.
    if (
      input.finer?.has(field) === true &&
      (agreement === undefined ||
        (vendorNow !== before &&
          (marfaChanged
            ? input.readBack === field && !readOnly(field)
            : ["", marfaNow].includes(before))))
    ) {
      finerKept.push(field);
      if (marfaNow !== "") marfa[field] = marfaNow;
      continue;
    }
    if (agreement === undefined) {
      if (
        input.firstHold === true &&
        marfaNow === "" &&
        !isEmptied &&
        vendorNow !== ""
      ) {
        seeded.push(field);
        take(field);
        marfa[field] = vendorNow;
        continue;
      }
      if (
        (input.firstHold === true && !readOnly(field)) ||
        (input.firstHold === true && observing)
      ) {
        if (marfaNow !== "") marfa[field] = marfaNow;
        continue;
      }
      if (
        vendorNow !== marfaNow &&
        (observing || (input.preserveFirst === true && !readOnly(field)))
      ) {
        if (vendorNow !== "") marfa[field] = vendorNow;
        if (!observing) {
          waiting[field] = row.updated_at;
          edited[field] = marfaNow;
        }
        continue;
      }
      if (vendorNow !== marfaNow) {
        seeded.push(field);
        take(field);
      }
      if (vendorNow !== "") marfa[field] = vendorNow;
      continue;
    }
    if (
      vendorNow === marfaNow ||
      isOtherForm(held(properties, field), held(theirs, field))
    ) {
      if (marfaNow !== "") marfa[field] = marfaNow;
      continue;
    }
    const vendorChanged = vendorNow !== at(agreement.vendor, field);
    const since = editedAt(field);
    if (!marfaChanged) {
      if (vendorNow === before && input.unreadable?.(field) !== true) {
        keep(field, undefined);
        continue;
      }
      take(field);
      if (vendorNow !== "") marfa[field] = vendorNow;
      continue;
    }
    if (observing) {
      keep(field, undefined);
      continue;
    }
    if (readOnly(field)) {
      putBack.push(field);
      take(field);
      if (vendorNow !== "") marfa[field] = vendorNow;
      continue;
    }
    if (!vendorChanged) {
      keep(field, since);
      continue;
    }
    if (input.merges?.includes(field) === true) {
      merging.push(field);
      keep(field, since);
      continue;
    }
    if (laterThan(entry.changed_at, since)) {
      lost.push(field);
      take(field);
      if (vendorNow !== "") marfa[field] = vendorNow;
      continue;
    }
    kept.push(field);
    keep(field, since);
  }
  const adopting = input.adopt === true && agreement !== undefined;
  for (const [key, since] of Object.entries(agreement?.waiting ?? {})) {
    if (
      (fields.includes(key) && !unwritten.has(key)) ||
      (adopting && key === stateKey)
    )
      continue;
    waiting[key] = since;
    const last = agreement?.edited?.[key];
    if (last !== undefined) edited[key] = last;
  }
  for (const field of input.retired ?? []) {
    Reflect.deleteProperty(properties, field);
  }

  const occurredNow = instant(entry.occurred_at);
  const occurredMark = mark(occurredNow);
  const occurredMoved =
    occurredNow !== undefined &&
    occurredMark !==
      (agreement === undefined
        ? mark(instant(row.occurred_at))
        : at(agreement.vendor, occurredKey));
  const occurredAt =
    occurredMoved && mark(instant(row.occurred_at)) !== occurredMark
      ? occurredNow
      : undefined;

  const vendor = sideOf(
    fields.filter((field) => !unwritten.has(field)),
    theirs,
  );
  for (const field of unwritten) {
    const agreed = agreement === undefined ? "" : at(agreement.vendor, field);
    if (agreed !== "") vendor[field] = agreed;
  }
  for (const field of input.asAgreed ?? []) {
    if (agreement === undefined || !fields.includes(field)) continue;
    const agreed = vendorMark(field);
    if (agreed === "") Reflect.deleteProperty(vendor, field);
    else vendor[field] = agreed;
  }
  if (occurredMark !== "") vendor[occurredKey] = occurredMark;
  else if (agreement?.vendor[occurredKey] !== undefined) {
    vendor[occurredKey] = agreement.vendor[occurredKey];
  }
  const sent = Object.entries(agreement?.sent ?? {}).filter(
    ([field]) => input.asAgreed !== undefined || unwritten.has(field),
  );
  // What the vendor changed since the trash it took is agreed as read.
  const beforeBin = Object.entries(agreement?.beforeBin ?? {}).filter(
    ([field]) => at(vendor, field) === at(agreement?.vendor ?? {}, field),
  );
  const changedAt = entry.changed_at ?? agreement?.changedAt;
  const next: Agreement = {
    vendor,
    marfa,
    state:
      agreement !== undefined && !adopting
        ? agreement.state
        : agreedState(row.state ?? "active"),
    ...(!adopting &&
      agreement?.stateBy !== undefined && { stateBy: agreement.stateBy }),
    ...(!adopting &&
      agreement?.stateAt !== undefined && { stateAt: agreement.stateAt }),
    ...(agreement?.link !== undefined && { link: agreement.link }),
    ...(changedAt !== undefined && { changedAt }),
    ...(agreement?.occurrence !== undefined && {
      occurrence: agreement.occurrence,
    }),
    ...(Object.keys(waiting).length > 0 && { waiting, edited }),
    ...(Object.keys(moved).length > 0 && { moved }),
    ...(sent.length > 0 && { sent: Object.fromEntries(sent) }),
    ...(beforeBin.length > 0 && { beforeBin: Object.fromEntries(beforeBin) }),
    byHand: byHand.filter(
      (field) =>
        !taken.includes(field) && at(vendor, field) !== at(marfa, field),
    ),
  };
  const write =
    occurredAt !== undefined ||
    (input.retired ?? []).some((field) =>
      Object.hasOwn(row.properties, field),
    ) ||
    fields.some(
      (field) =>
        mark(held(properties, field)) !== mark(held(row.properties, field)),
    );
  return {
    properties,
    occurredAt,
    write,
    agreement: next,
    lost,
    kept,
    merging,
    putBack,
    seeded,
    finerKept,
    taken,
    passed,
    replaced: (agreement?.byHand ?? []).filter(
      (field) =>
        taken.includes(field) &&
        !lost.includes(field) &&
        !putBack.includes(field),
    ),
  };
}

// What was agreed when a write was journaled, with what has been agreed since of
// all that the write does not carry.
export function asAgreedSince(
  journaled: Agreement,
  now: Agreement | undefined,
  sent: ReadonlySet<string>,
  carries: { readonly status: boolean; readonly connections: boolean },
): Agreement {
  if (now === undefined) return journaled;
  const next = { ...journaled };
  for (const key of [
    "file",
    "unsaid",
    "changedAt",
    "occurrence",
    ...(carries.status ? [] : (["paired"] as const)),
    ...(carries.connections ? [] : connectionParts),
  ] as const) {
    Reflect.deleteProperty(next, key);
    if (now[key] !== undefined) Object.assign(next, { [key]: now[key] });
  }
  for (const key of [
    "vendor",
    "marfa",
    "waiting",
    "edited",
    "moved",
    "theirs",
    "sent",
    "beforeBin",
  ] as const) {
    const side = Object.fromEntries<unknown>([
      ...Object.entries(journaled[key] ?? {}).filter(([one]) => sent.has(one)),
      ...Object.entries(now[key] ?? {}).filter(([one]) => !sent.has(one)),
    ]);
    if (key === "vendor" || key === "marfa" || Object.keys(side).length > 0)
      Object.assign(next, { [key]: side });
    else Reflect.deleteProperty(next, key);
  }
  return next;
}

// The vendor's side of the fields as it was before the trash it took, so what it
// changed as it took it, its own close among it, is still to be brought in.
export function outOfBin<A extends Agreement | undefined>(
  agreement: A,
  fields = Object.keys(agreement?.beforeBin ?? {}),
): A {
  const { beforeBin } = agreement ?? {};
  if (agreement === undefined || beforeBin === undefined) return agreement;
  const left = without(beforeBin, new Set(fields));
  const back = without(beforeBin, new Set(Object.keys(left ?? {})));
  const next = {
    ...agreement,
    vendor: sideWith(agreement.vendor, back ?? {}),
    beforeBin: left ?? {},
  };
  if (left === undefined) Reflect.deleteProperty(next, "beforeBin");
  return next;
}

// The first word of the vendor's on a field after a trash that got no answer may
// be what the trash made of it, so it waits for the restore, as an answer's would.
export function saidSinceBin(
  agreement: Agreement,
  field: string,
  value: string,
): Agreement {
  const before = at(agreement.vendor, field);
  return value === before || agreement.beforeBin?.[field] !== undefined
    ? agreement
    : {
        ...agreement,
        vendor: sideWith(agreement.vendor, { [field]: value }),
        beforeBin: { ...agreement.beforeBin, [field]: before },
      };
}

export interface CarriedInput {
  readonly fields: readonly string[];
  readonly observe?: (field: string) => boolean;
  readonly agreement: Agreement | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly state: AgreedState;
  readonly changed: readonly string[];
  readonly answered: Entry | undefined;
  // The fields that a create made the item without.
  readonly unfilled?: readonly string[];
  readonly coarsely?: StatedCoarsely;
  readonly occurrences?: Kind["occurrences"];
}

export function carried(input: CarriedInput): Agreement {
  const { fields, properties, state, changed, answered } = input;
  // A field the answer keeps says nothing of what the vendor holds.
  const unknown = answered === undefined ? new Set() : leftAsHeld(answered);
  const stated = cleaned(answered?.properties ?? {});
  let agreement = input.agreement;
  if (state !== "trashed") agreement = outOfBin(agreement);
  else if (agreement !== undefined && answered !== undefined) {
    const taken = sentIn(
      agreement,
      fields.filter((field) => !unknown.has(field)),
      properties,
      {
        properties: stated,
        ...(input.coarsely !== undefined && { coarsely: input.coarsely }),
      },
    );
    agreement = agreedOn(
      agreement,
      marksOf(taken.keys(), stated),
      marksIn(taken),
    );
  }
  let beforeBin = agreement?.beforeBin;
  const marfa = sideWith(agreement?.marfa ?? {}, marksOf(changed, properties));
  let vendor = sideWith(
    agreement?.vendor ?? {},
    marksOf(
      changed.filter((field) => answered === undefined || unknown.has(field)),
      properties,
    ),
  );
  if (answered !== undefined) {
    // An answer states the whole item, so a field the change did not carry can
    // be one the vendor changed. It stays as last agreed until the row takes it,
    // which a row in the bin never does. A field that is only observed is never
    // sent, so where the answer leaves it out the vendor holds none.
    const said = marksOf(
      fields.filter(
        (field) =>
          !unknown.has(field) &&
          (state === "trashed" ||
            changed.includes(field) ||
            (input.observe?.(field) === true &&
              !Object.hasOwn(answered.properties, field))),
      ),
      stated,
    );
    if (state === "trashed")
      for (const [field, value] of Object.entries(said))
        if (value !== at(vendor, field))
          beforeBin = { [field]: at(vendor, field), ...beforeBin };
    vendor = sideWith(vendor, said);
  }
  const byHand = (agreement?.byHand ?? []).filter(
    (field) =>
      !changed.includes(field) && at(vendor, field) !== at(marfa, field),
  );
  const changedAt = answered?.changed_at ?? agreement?.changedAt;
  const moved = Object.fromEntries(
    Object.entries(agreement?.moved ?? {}).filter(
      ([field]) => !changed.includes(field),
    ),
  );
  // Where the answer says nothing of a field, the next read may state a coarser
  // value than the one sent.
  const mayBeCoarser = (field: string): boolean =>
    (answered === undefined || unknown.has(field)) &&
    Array.isArray(agreement?.sent?.[field]?.at(-1));
  const sent = without(
    agreement?.sent,
    new Set(changed.filter((field) => !mayBeCoarser(field))),
  );
  const { occurrences } = input;
  const occurrence =
    occurrences?.dates.some((field) => changed.includes(field)) === true
      ? occurrenceOf(
          occurrences,
          Object.fromEntries(
            fields.map((field) => [field, held(properties, field)]),
          ),
        )
      : undefined;
  const next: Agreement = {
    vendor,
    marfa,
    state,
    ...(occurrence !== undefined && {
      occurrence: {
        ...occurrence,
        ...(isRepeating(agreement?.occurrence) && { repeats: true }),
      },
    }),
    ...(Object.keys(moved).length > 0 && { moved }),
    ...(sent !== undefined && { sent }),
    ...(beforeBin !== undefined && { beforeBin }),
    ...(agreement?.link !== undefined && { link: agreement.link }),
    ...(changedAt !== undefined && { changedAt }),
    byHand,
  };
  return startedWith(
    next,
    sideOf(
      (input.unfilled ?? []).filter((field) => !unknown.has(field)),
      stated,
    ),
  );
}
