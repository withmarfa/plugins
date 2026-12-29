import {
  at,
  held,
  mark,
  sideOf,
  startedWith,
  type Agreement,
  type Merged,
  type PairedStatus,
} from "./agreement.js";
import type { Entry, Item } from "./define.js";

export const statusLiteralKey = "@status";

export const statusTypeKey = "@status-type";

export const statusVendorKey = "@status-vendor";

export interface StatusMap {
  readonly label: string;
  readonly target: string;
  readonly own: string;
  statusField(): string | undefined;
  targetStatusField(): string | undefined;
  word(value: string): string | undefined;
  wordBack(value: string): string | undefined;
  exactPair(kindWord: string, targetWord: string): boolean;
  exactLiteral(literal: string): boolean;
  statusIdentity(): boolean;
  sendsClear(): boolean;
  readonly plainStatus: boolean;
  // Those that mean the same on both types.
  readonly exactWords: ReadonlySet<string>;
  declaresOwn(word: string): boolean;
  declaresTarget(word: string): boolean;
}

export interface StatusSettlement {
  readonly properties: Record<string, unknown>;
  readonly agreement: Agreement;
  readonly write: boolean;
  readonly faults: ReadonlyMap<string, string>;
}

export function literalOf(
  properties: Readonly<Record<string, unknown>>,
  field: string,
): string | null {
  const stashed = Object.hasOwn(properties, statusLiteralKey)
    ? properties[statusLiteralKey]
    : undefined;
  const value = stashed === undefined ? held(properties, field) : stashed;
  return typeof value === "string" && value !== "" ? value : null;
}

// A bookkeeping key, not a value the row is written from. `@target.*` is a
// field the mapping fills, so a change to one is a real write.
function bookkeeping(key: string): boolean {
  return key.startsWith("@") && !key.startsWith("@target.");
}

function materiallyChanged(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  statusField: string,
): boolean {
  const keys = new Set(
    [...Object.keys(before), ...Object.keys(after)].filter(
      (key) => key !== statusField && !bookkeeping(key),
    ),
  );
  for (const key of keys) {
    if (mark(held(before, key)) !== mark(held(after, key))) return true;
  }
  return false;
}

function dropWaiting(agreement: Agreement, field: string): Agreement {
  const next: Agreement = { ...agreement };
  for (const key of ["waiting", "moved"] as const) {
    const left = { ...next[key] };
    Reflect.deleteProperty(left, field);
    if (Object.keys(left).length === 0) Reflect.deleteProperty(next, key);
    else next[key] = left;
  }
  return next;
}

function pairedOf(
  vendor: string | null | undefined,
  row: string | null,
  type: string,
  base: string | null | undefined,
  choice?: string | null,
): PairedStatus {
  return {
    ...(vendor !== undefined && { vendor }),
    row,
    type,
    ...(base !== undefined && { base }),
    ...(choice !== undefined ? { choice } : {}),
  };
}

const typeOf = (
  map: StatusMap | undefined,
  properties: Readonly<Record<string, unknown>>,
  own: string,
): string => {
  const on = properties[statusTypeKey];
  return typeof on === "string" ? on : (map?.target ?? own);
};

// What a create agrees at first: the word that the row it was sent for held.
export function pairedAsMade(
  map: StatusMap | undefined,
  field: string,
  { type, properties }: Pick<Item, "type" | "properties">,
): PairedStatus {
  const row = literalOf(properties, field);
  return pairedOf(undefined, row, typeOf(map, properties, type), row);
}

// The pair of an agreement saved without one, only where its marks name the word
// of each side, or it says that a person's word waits and none was agreed. A mark
// can stand for several words that aren't exact.
function pairedByMarks(
  map: StatusMap,
  field: string,
  { marfa, vendor, waiting }: Agreement,
  properties: Readonly<Record<string, unknown>>,
): PairedStatus | undefined {
  const type = typeOf(map, properties, map.own);
  if (marfa[field] === undefined && vendor[field] === undefined)
    return waiting?.[field] === undefined
      ? undefined
      : pairedOf(undefined, null, type, null);
  const words = new Map([...map.exactWords].map((word) => [mark(word), word]));
  const wordOf = (side: Record<string, string>): string | null | undefined =>
    at(side, field) === "" && map.statusIdentity()
      ? null
      : words.get(at(side, field));
  const [row, theirs] = [wordOf(marfa), wordOf(vendor)];
  if (theirs === undefined) return undefined;
  if (row !== undefined) return pairedOf(theirs, row, type, row);
  // Text that isn't a status, which its mark still tells from any other.
  const live = literalOf(properties, field);
  return !map.plainStatus
    ? undefined
    : mark(live) === at(marfa, field)
      ? pairedOf(theirs, live, type, live)
      : pairedOf(theirs, null, type, undefined);
}

function keeping(
  agreement: Agreement,
  paired: PairedStatus | undefined,
): Agreement {
  return paired === undefined ? agreement : { ...agreement, paired };
}

// A send the vendor took and answered with no status left it at the word sent.
export function lastVendorWord(
  paired: PairedStatus,
): string | null | undefined {
  return paired.sent !== undefined ? paired.sent : paired.vendor;
}

// The vendor has yet to say the status of an item that a create made without one.
export const isUnheard = (
  { byHand, paired, vendor }: Agreement,
  field: string,
): boolean =>
  paired !== undefined &&
  lastVendorWord(paired) === undefined &&
  at(vendor, field) === "" &&
  byHand?.includes(field) !== true;

// The vendor started the item at this word, which the row takes only where it held
// none: any other is one that the create couldn't carry.
export function startedOn(
  agreement: Agreement & { readonly paired: PairedStatus },
  field: string,
  word: string,
  properties: Readonly<Record<string, unknown>>,
): Agreement {
  const { paired, vendor } = agreement;
  const start = sideOf([field], properties);
  return {
    ...(paired.base === null
      ? startedWith(agreement, start)
      : { ...agreement, vendor: { ...vendor, ...start } }),
    paired: { ...paired, vendor: word },
  };
}

// The vendor made the item again without the word that a person set, so what it
// says first is where it started it, or the word that it last had.
export function madeWithout(
  map: StatusMap | undefined,
  agreement: Agreement,
  field: string,
  properties: Readonly<Record<string, unknown>>,
): Agreement {
  const { paired } = agreement;
  if (paired === undefined || literalOf(properties, field) === paired.base)
    return agreement;
  const vendor = { ...agreement.vendor };
  const last = lastVendorWord(paired);
  const unheard = {
    ...paired,
    ...(last !== undefined && { base: pairedOn(map, paired, last).base }),
  };
  Reflect.deleteProperty(vendor, field);
  for (const key of ["vendor", "sent"] as const)
    Reflect.deleteProperty(unheard, key);
  const next: Agreement = { ...agreement, vendor, paired: unheard };
  // Else settling puts the word from before the trash back as the vendor's.
  if (agreement.beforeBin !== undefined) {
    next.beforeBin = { ...agreement.beforeBin };
    Reflect.deleteProperty(next.beforeBin, field);
  }
  return next;
}

// The pair as it stood once the vendor took this word from the row, or states
// `word` for the finer one that it was sent.
export function pairedOn(
  map: StatusMap | undefined,
  { type }: PairedStatus,
  word: string | null,
  sent = word,
): PairedStatus {
  const row =
    sent === null || map === undefined || type === map.own
      ? sent
      : (map.word(sent) ?? null);
  return pairedOf(word, row, type, row);
}

// The vendor's word as the row's view has it, which can be another of the kind's.
export function asViewed(
  map: StatusMap | undefined,
  word: string | null,
): string | null {
  const landing = word === null ? undefined : map?.word(word);
  return (landing === undefined ? undefined : map?.wordBack(landing)) ?? word;
}

// The pair as the vendor stands at this word and the row was agreed with it, by a
// finer one of the row's own where that reads as it.
export function pairedAt(
  map: StatusMap | undefined,
  field: string,
  item: Pick<Item, "type" | "properties">,
  word: string | null,
): PairedStatus {
  const made = pairedAsMade(map, field, item);
  return mark(held(item.properties, field)) === mark(asViewed(map, word))
    ? { ...made, vendor: word }
    : pairedOn(map, made, word);
}

function atWord(paired: PairedStatus, row: string | null): PairedStatus {
  const next = { ...paired, row, choice: row };
  if (row === paired.base) Reflect.deleteProperty(next, "choice");
  return next;
}

// The view keeps the lossy reading so marks stay still; `@status` keeps the
// literal a later replace must write back.
export function settleInbound(input: {
  readonly map: StatusMap;
  readonly entry: Entry;
  readonly rowProperties: Readonly<Record<string, unknown>>;
  readonly agreement: Agreement | undefined;
  readonly merged: Merged;
  readonly ownType: string;
  readonly targetType: string;
  readonly preserveLocal?: boolean;
  // The row keeps its literal, whatever the vendor's word.
  readonly adopted?: boolean;
  // The merge kept the row's finer literal over the vendor's word.
  readonly finer?: boolean;
  // The vendor reads its last word back as the entry's.
  readonly coarser?: boolean;
  // The row's word completed an occurrence that the vendor isn't at.
  readonly passed?: boolean;
  // The word is the one the trash gave, so `paired` keeps the word from before
  // it, which the restore's answer is compared with.
  readonly fromTrash?: boolean;
}): StatusSettlement {
  const field = input.map.statusField();
  const untouched = {
    properties: input.merged.properties,
    agreement: keeping(input.merged.agreement, input.agreement?.paired),
    write: input.merged.write,
    faults: new Map<string, string>(),
  };
  if (field === undefined) return untouched;
  // A partial entry that omits the vendor word is not an observation.
  if (!Object.hasOwn(input.entry.properties, statusVendorKey)) return untouched;
  const raw = input.entry.properties[statusVendorKey];
  if (raw !== null && typeof raw !== "string") return untouched;
  const vendorWord: string | null = raw;

  const properties: Record<string, unknown> = { ...input.merged.properties };
  const faults = new Map<string, string>();
  const physicalType = typeOf(input.map, input.rowProperties, input.ownType);
  const physical = literalOf(input.rowProperties, field);
  const onOwn =
    physicalType === input.ownType && input.targetType !== input.ownType;
  const map = input.map;
  const landing =
    vendorWord === null
      ? map.statusIdentity()
        ? null
        : undefined
      : onOwn
        ? map.declaresOwn(vendorWord)
          ? vendorWord
          : undefined
        : map.word(vendorWord);
  const previous = input.agreement?.paired;
  const exact =
    physical === null ? map.statusIdentity() : map.exactLiteral(physical);
  const pending = input.merged.agreement.waiting?.[field] !== undefined;
  const keepFirst =
    physical !== null &&
    physical !== landing &&
    (!exact ||
      input.agreement !== undefined ||
      !input.merged.seeded.includes(field));
  const isFirst =
    input.agreement !== undefined && isUnheard(input.agreement, field);
  const localEdit = previous !== undefined && physical !== previous.base;
  const repeat =
    previous !== undefined &&
    (lastVendorWord(previous) === vendorWord ||
      input.coarser === true ||
      input.fromTrash === true);
  // The vendor's word moved while an edit, since undone, waited.
  const undone = !localEdit && input.agreement?.moved?.[field] !== undefined;
  const keepEdit =
    // One set back to the agreed word is no `localEdit`, though the merge kept it.
    (pending && exact && input.merged.kept.includes(field)) ||
    (localEdit &&
      (input.preserveLocal === true ||
        input.adopted === true ||
        input.finer === true ||
        (exact &&
          (input.merged.kept.includes(field) ||
            input.merged.merging.includes(field)))));
  const adopted = input.finer === true || (input.adopted === true && !pending);
  const take =
    !adopted &&
    landing !== undefined &&
    (previous === undefined ||
    (isFirst && !localEdit && !(exact && input.merged.lost.includes(field)))
      ? !keepFirst
      : undone
        ? input.merged.taken.includes(field)
        : input.passed === true ||
          input.merged.putBack.includes(field) ||
          (exact && input.merged.lost.includes(field)) ||
          (!repeat && !keepEdit));

  const literal = take ? landing : physical;
  // Set back to the word from before the vendor's moved, it waits against that one.
  const isBack = pending && previous !== undefined && !localEdit && exact;
  const baseline = take
    ? literal
    : previous !== undefined && !adopted
      ? isBack && landing !== undefined
        ? landing
        : previous.base
      : exact &&
          pending &&
          input.agreement === undefined &&
          landing !== undefined
        ? landing
        : physical;
  const choice = literal === baseline ? undefined : literal;
  const next = pairedOf(
    input.fromTrash === true && !take
      ? previous && lastVendorWord(previous)
      : vendorWord,
    literal,
    physicalType,
    baseline,
    choice,
  );
  const quiet = choice === undefined || !exact || input.preserveLocal === true;
  properties[statusLiteralKey] = literal;
  const view =
    literal === null ? undefined : onOwn ? literal : map.wordBack(literal);
  if (view === undefined) Reflect.deleteProperty(properties, field);
  else properties[field] = view;
  if (landing === undefined && vendorWord === null && literal !== null)
    faults.set(
      `mapping-status:${map.label}:`,
      `the status word of ${input.entry.source_id} is not written, since ${map.target} holds no word in its group`,
    );

  let agreement: Agreement = { ...input.merged.agreement, paired: next };
  if (quiet) {
    agreement = dropWaiting(agreement, field);
    // The kept literal is the baseline, so the next watch does not send it.
    const marked = mark(held(properties, field));
    const marfa = { ...agreement.marfa };
    if (marked === "") Reflect.deleteProperty(marfa, field);
    else marfa[field] = marked;
    agreement = { ...agreement, marfa };
  }
  // A kept status is not itself a write: its literal is unchanged. Another
  // field, including one the mapping fills, still is. A new landing writes
  // even when its view word is the one the row already shows, and even when
  // that landing is not sent back.
  const write =
    input.merged.occurredAt !== undefined ||
    materiallyChanged(input.rowProperties, properties, field) ||
    literalOf(properties, field) !== physical;
  return { properties, agreement, write, faults };
}

// Sets Marfa's side of the status so that it differs from the row's just where a
// person changed the word. The marks alone can't say: `backlog` and
// `not_started` can read as one word, and a new mapping can read a word that
// nobody changed as another.
export function statusAsSeen(
  map: StatusMap | undefined,
  given: Agreement,
  properties: Readonly<Record<string, unknown>>,
): Agreement {
  const field = map?.statusField();
  if (map === undefined || field === undefined) return given;
  const paired = given.paired ?? pairedByMarks(map, field, given, properties);
  if (paired === undefined) return given;
  const agreement = paired === given.paired ? given : { ...given, paired };
  const literal = literalOf(properties, field);
  const now = mark(held(properties, field));
  const was = at(agreement.marfa, field);
  let seen = was;
  if (literal === paired.row) {
    // One that waited as its row went to the bin is sent with the restore.
    const waits =
      agreement.waiting?.[field] !== undefined ||
      (agreement.state === "trashed" &&
        agreement.unsent?.[field]?.mark !== mark(literal) &&
        literal !== null &&
        literal === paired.choice &&
        map.exactLiteral(literal));
    if (!waits) seen = now;
  } else if (
    now === was &&
    literal !== null &&
    literal !== paired.base &&
    map.exactLiteral(literal)
  )
    seen = mark(paired.base);
  if (seen === was) return agreement;
  const marfa = { ...agreement.marfa };
  if (seen === "") Reflect.deleteProperty(marfa, field);
  else marfa[field] = seen;
  return { ...agreement, marfa };
}

// An agreement can hold the row's finer word as the vendor's, which the vendor
// never says.
export function statusAsRead(
  readBack: Readonly<Record<string, string>> | undefined,
  field: string | undefined,
  agreement: Agreement,
): Agreement {
  if (readBack === undefined || field === undefined) return agreement;
  const said = new Map(
    Object.entries(readBack).map(([word, one]) => [mark(word), mark(one)]),
  );
  const { moved, vendor } = agreement;
  const asSaid = (side: Record<string, string>): Record<string, string> => {
    const one = said.get(at(side, field));
    return one === undefined ? side : { ...side, [field]: one };
  };
  return {
    ...agreement,
    vendor: asSaid(vendor),
    ...(moved !== undefined && { moved: asSaid(moved) }),
  };
}

// `narrowStatus` puts an edit in `paired.row` before it is sent. One undone or
// put back unsent must leave it, or `statusAsSeen` takes the same edit made
// again for no change.
export function statusUnsent(
  map: StatusMap | undefined,
  before: Agreement,
  after: Agreement,
  properties: Readonly<Record<string, unknown>>,
): Agreement {
  const field = map?.statusField();
  if (
    field === undefined ||
    after.paired === undefined ||
    before.waiting?.[field] === undefined ||
    after.waiting?.[field] !== undefined
  )
    return after;
  return {
    ...after,
    paired: atWord(after.paired, literalOf(properties, field)),
  };
}

// Exactness only narrows: a field that was not already in `changed`, or that
// the kind may not send, stays out. A one-way choice is remembered and taken
// out of `waiting`.
export function narrowStatus(input: {
  readonly map: StatusMap | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly agreement: Agreement;
  readonly changed: readonly string[];
  readonly editedAt: string;
  readonly carriable: (field: string) => boolean;
}): { changed: string[]; agreement: Agreement } {
  const field = input.map?.statusField();
  if (field === undefined || input.map === undefined) {
    return { changed: [...input.changed], agreement: input.agreement };
  }
  const literal = literalOf(input.properties, field);
  let agreement = input.agreement;
  let paired = agreement.paired;
  if (
    paired !== undefined &&
    paired.choice !== (literal === paired.base ? undefined : literal)
  ) {
    paired = atWord(paired, literal);
    agreement = { ...agreement, paired };
  }
  // A title-only edit never asks whether the vocabulary is exact.
  if (!input.changed.includes(field)) {
    return { changed: [...input.changed], agreement };
  }
  const exact =
    literal === null ? input.map.sendsClear() : input.map.exactLiteral(literal);
  const last = paired && lastVendorWord(paired);
  // The word that was agreed before the vendor's moved is a choice too.
  const isChosen =
    paired !== undefined &&
    (paired.choice === literal ||
      (last !== undefined &&
        pairedOn(input.map, paired, last).base !== literal));
  if (
    exact &&
    input.carriable(field) &&
    (isChosen ||
      (paired === undefined &&
        input.agreement.marfa[field] === undefined &&
        input.agreement.vendor[field] === undefined))
  ) {
    // An edit made after the log was read isn't among those waiting yet.
    if (paired !== undefined && agreement.waiting?.[field] === undefined)
      agreement = {
        ...agreement,
        waiting: { ...agreement.waiting, [field]: input.editedAt },
        edited: {
          ...agreement.edited,
          [field]: mark(held(input.properties, field)),
        },
      };
    return { changed: [...input.changed], agreement };
  }
  const changed = input.changed.filter((one) => one !== field);
  const marfa = { ...agreement.marfa };
  const marked = mark(held(input.properties, field));
  if (marked === "") Reflect.deleteProperty(marfa, field);
  else marfa[field] = marked;
  const kept: Agreement =
    paired === undefined
      ? { ...agreement, marfa }
      : { ...agreement, marfa, paired };
  agreement = dropWaiting(kept, field);
  return { changed, agreement };
}

export function statusBeforeMove(
  agreement: Agreement,
  field: string,
  type: string,
  live: string | null,
  words: ReadonlyMap<string, string>,
  map: StatusMap | undefined,
  historical: string | null | undefined,
): PairedStatus {
  const local = agreement.marfa[field];
  const vendor = agreement.vendor[field];
  const word = (hash: string | undefined) => {
    if (hash === undefined) return undefined;
    if (hash === "")
      return map === undefined || map.statusIdentity() ? null : undefined;
    const value = hash === mark(live) ? live : words.get(hash);
    if (value == null) return undefined;
    return map === undefined || map.exactLiteral(value) ? value : undefined;
  };
  const projection = (literal: string | null) => {
    if (literal === null) return "";
    const value = map === undefined ? literal : map.wordBack(literal);
    return value === undefined ? undefined : mark(value);
  };
  const baseline =
    historical !== undefined && projection(historical) === (local ?? "")
      ? historical
      : word(local);
  const changed =
    baseline !== undefined
      ? live !== baseline
      : local !== undefined && projection(live) !== local;
  return pairedOf(word(vendor), live, type, changed ? baseline : live);
}

// A person's word that a rewrite took back from another type, as an edit of what
// the row last held there, or else of what the vendor's word is. `former` reads
// the words of the type it left.
export function editedOn(
  agreement: Agreement,
  field: string,
  map: StatusMap | undefined,
  former: StatusMap | undefined,
  since: string,
): Agreement {
  const { paired } = agreement;
  if (paired?.choice === undefined) return agreement;
  const held =
    typeof paired.base === "string"
      ? former?.wordBack(paired.base)
      : paired.base;
  const last =
    held !== undefined && (held === null || former?.exactLiteral(held) === true)
      ? held
      : (lastVendorWord(paired) ?? held);
  const base =
    last === undefined ? paired.base : pairedOn(map, paired, last).base;
  const view = typeof base === "string" ? (map?.wordBack(base) ?? base) : base;
  const next: Agreement = {
    ...agreement,
    marfa: { ...agreement.marfa, [field]: mark(view) },
    paired: { ...paired, ...(base !== undefined && { base }) },
    waiting: { [field]: since, ...agreement.waiting },
  };
  if (mark(view) === "") Reflect.deleteProperty(next.marfa, field);
  return next;
}

export function rememberMove(
  agreement: Agreement,
  field: string,
  written: string | null,
  view: unknown,
  type: string,
  keepChoice: boolean,
  // The written literal is an edit made while the move was open. It stays a
  // choice against the old baseline, so a later watch can still send it.
  edited = false,
): Agreement {
  const previous = agreement.paired;
  const pending = edited || keepChoice;
  const paired = pairedOf(
    previous?.vendor,
    written,
    type,
    pending ? previous?.base : written,
    pending ? written : undefined,
  );
  if (previous?.sent !== undefined) paired.sent = previous.sent;
  if (pending) return { ...agreement, paired };
  const marfa = { ...agreement.marfa };
  const marked = mark(view);
  if (marked === "") Reflect.deleteProperty(marfa, field);
  else marfa[field] = marked;
  return dropWaiting({ ...agreement, paired, marfa }, field);
}
