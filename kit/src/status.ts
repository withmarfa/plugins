import {
  held,
  mark,
  type Agreement,
  type Merged,
  type PairedStatus,
} from "./agreement.js";
import type { Entry } from "./define.js";

/** The physical status literal, stashed on the connector's view. */
export const statusLiteralKey = "@status";

/** The type that literal was read from. */
export const statusTypeKey = "@status-type";

/** The original vendor word, or null for an explicit clear, on an entry. */
export const statusVendorKey = "@status-vendor";

/** What a field map can say about one paired status field. */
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
  declaresOwn(word: string): boolean;
  declaresTarget(word: string): boolean;
}

export interface StatusSettlement {
  readonly properties: Record<string, unknown>;
  readonly agreement: Agreement;
  readonly write: boolean;
  readonly faults: ReadonlyMap<string, string>;
}

function literalOf(
  properties: Readonly<Record<string, unknown>>,
  field: string,
): string | null {
  const stashed = Object.hasOwn(properties, statusLiteralKey)
    ? properties[statusLiteralKey]
    : undefined;
  if (typeof stashed === "string") return stashed;
  if (stashed === null) return null;
  const value = held(properties, field);
  return typeof value === "string" ? value : null;
}

/** A bookkeeping key, not a value the row is written from. `@target.*` is
 *  a field the mapping fills, so a change to one is a real write. */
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
  if (agreement.waiting?.[field] === undefined) return agreement;
  const waiting = { ...agreement.waiting };
  Reflect.deleteProperty(waiting, field);
  const next: Agreement = { ...agreement };
  if (Object.keys(waiting).length === 0) Reflect.deleteProperty(next, "waiting");
  else next.waiting = waiting;
  return next;
}

function pairedOf(
  vendor: string | null,
  row: string | null,
  type: string,
  base: string | null,
  choice?: string | null,
): PairedStatus {
  return {
    vendor,
    row,
    type,
    base,
    ...(choice != null && choice !== "" ? { choice } : {}),
  };
}

/**
 * Applies one inbound observation of the paired status field on top of
 * `merge`. The view keeps the lossy reading so marks stay still. `@status`
 * keeps the literal a later replace must write back.
 */
export function settleInbound(input: {
  readonly map: StatusMap;
  readonly entry: Entry;
  readonly rowProperties: Readonly<Record<string, unknown>>;
  readonly agreement: Agreement | undefined;
  readonly merged: Merged;
  readonly ownType: string;
  readonly targetType: string;
  /** The field is observed: a local edit is kept and not sent, and a vendor
   *  word still lands when nobody has edited. */
  readonly preserveLocal?: boolean;
}): StatusSettlement {
  const field = input.map.statusField();
  const untouched = {
    properties: input.merged.properties,
    agreement: input.merged.agreement,
    write: input.merged.write,
    faults: new Map<string, string>(),
  };
  if (field === undefined) return untouched;
  if (!Object.hasOwn(input.entry.properties, statusVendorKey)) return untouched;
  const raw = input.entry.properties[statusVendorKey];
  if (raw !== null && typeof raw !== "string") return untouched;
  const vendorWord: string | null = raw;

  const properties: Record<string, unknown> = { ...input.merged.properties };
  const faults = new Map<string, string>();
  const physicalType =
    typeof input.rowProperties[statusTypeKey] === "string"
      ? input.rowProperties[statusTypeKey]
      : input.targetType;
  const physical = literalOf(input.rowProperties, field);
  const onOwn =
    physicalType === input.ownType && input.targetType !== input.ownType;
  const landing =
    typeof vendorWord === "string" ? input.map.word(vendorWord) : undefined;
  const paired = input.agreement?.paired;
  let next = pairedOf(
    vendorWord,
    physical,
    physicalType,
    paired?.base ?? physical,
    paired?.choice,
  );
  let quiet = false;

  const keep = (literal: string | null): void => {
    properties[statusLiteralKey] = literal;
    if (literal === null) Reflect.deleteProperty(properties, field);
    else if (onOwn || input.map.declaresOwn(literal)) properties[field] = literal;
    else {
      const reading = input.map.wordBack(literal);
      if (reading !== undefined) properties[field] = reading;
    }
  };

  if (onOwn) {
    const declared = vendorWord !== null && input.map.declaresOwn(vendorWord);
    const same = paired !== undefined && paired.vendor === vendorWord;
    if (declared && !same && physical !== vendorWord) {
      properties[field] = vendorWord;
      properties[statusLiteralKey] = vendorWord;
      next = pairedOf(vendorWord, vendorWord, physicalType, vendorWord);
    } else {
      keep(physical);
      next = pairedOf(
        vendorWord,
        physical,
        physicalType,
        paired?.base ?? physical,
        paired?.choice,
      );
      quiet = true;
    }
  } else if (vendorWord === null) {
    const choice = paired?.choice;
    if (
      !input.map.statusIdentity() &&
      paired !== undefined &&
      choice != null &&
      choice !== ""
    ) {
      // A mixed mapping does not invent a clear, and it does not wipe a choice.
      // The clear still cannot land, so the run raises the same condition.
      keep(physical);
      next = paired;
      faults.set(
        `mapping-status:${input.map.label}:`,
        `the status word of ${input.entry.source_id} is not written, since ${input.map.target} holds no word in its group`,
      );
    } else if (input.map.statusIdentity()) {
      Reflect.deleteProperty(properties, field);
      properties[statusLiteralKey] = null;
      next = pairedOf(null, null, physicalType, null);
    } else {
      keep(physical);
      faults.set(
        `mapping-status:${input.map.label}:`,
        `the status word of ${input.entry.source_id} is not written, since ${input.map.target} holds no word in its group`,
      );
      next = pairedOf(null, physical, physicalType, paired?.base ?? physical);
      quiet = true;
    }
  } else if (landing === undefined) {
    keep(physical);
    quiet = true;
  } else if (
    input.agreement !== undefined &&
    paired === undefined &&
    physical !== null
  ) {
    // An old projection is not a baseline: keep the literal and re-observe.
    keep(physical);
    next = pairedOf(vendorWord, physical, physicalType, physical);
    quiet = true;
  } else if (
    paired === undefined &&
    physical !== null &&
    physical !== landing &&
    !input.map.exactPair(vendorWord, landing)
  ) {
    keep(physical);
    next = pairedOf(vendorWord, physical, physicalType, physical);
    quiet = true;
  } else if (
    paired !== undefined &&
    paired.vendor === vendorWord &&
    physical !== null &&
    physical !== landing
  ) {
    keep(physical);
    // The person moved the literal off the baseline. An exact word is still
    // sent. A one-way word is remembered and not sent.
    const chosen = physical !== paired.base ? physical : paired.choice;
    next = pairedOf(vendorWord, physical, physicalType, paired.base, chosen);
    if (typeof physical !== "string" || !input.map.exactLiteral(physical)) {
      quiet = true;
    }
  } else if (
    input.preserveLocal === true &&
    paired !== undefined &&
    physical !== null &&
    physical !== paired.base &&
    physical !== landing
  ) {
    // Observe keeps a local edit and does not carry it. The vendor word is
    // recorded so a later, unedited observation can still land.
    keep(physical);
    next = pairedOf(
      vendorWord,
      physical,
      physicalType,
      paired.base,
      paired.choice,
    );
  } else if (paired !== undefined && paired.vendor !== vendorWord) {
    properties[statusLiteralKey] = landing;
    const reading = input.map.wordBack(landing);
    if (reading !== undefined) properties[field] = reading;
    next = pairedOf(vendorWord, landing, input.targetType, landing);
    quiet = true;
  } else if (paired === undefined && physical !== landing) {
    // An exact word on the first agreement follows merge, including preserve.
    const pending = input.merged.agreement.waiting?.[field] !== undefined;
    if (pending && physical !== null) {
      properties[statusLiteralKey] = physical;
      next = pairedOf(vendorWord, physical, physicalType, landing, physical);
    } else {
      properties[statusLiteralKey] = landing;
      const reading = input.map.wordBack(landing);
      if (reading !== undefined) properties[field] = reading;
      next = pairedOf(vendorWord, landing, input.targetType, landing);
    }
  } else {
    properties[statusLiteralKey] = landing;
    next = pairedOf(
      vendorWord,
      landing,
      input.targetType,
      paired?.base ?? landing,
      paired?.choice,
    );
  }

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

/**
 * Drops a status the vendor must not be sent. Exactness only narrows: a
 * field that was not already in `changed`, or that the kind may not send,
 * stays out. A one-way choice is remembered and taken out of `waiting`.
 */
export function narrowStatus(input: {
  readonly map: StatusMap | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly agreement: Agreement;
  readonly changed: readonly string[];
  readonly carriable: (field: string) => boolean;
}): { changed: string[]; agreement: Agreement } {
  const field = input.map?.statusField();
  if (field === undefined || input.map === undefined) {
    return { changed: [...input.changed], agreement: input.agreement };
  }
  // An identity keeps today's clear, and every declared word, both ways.
  if (input.map.statusIdentity()) {
    return { changed: [...input.changed], agreement: input.agreement };
  }
  const literal = literalOf(input.properties, field);
  let agreement = input.agreement;
  let paired = agreement.paired;
  if (
    paired !== undefined &&
    typeof literal === "string" &&
    literal !== paired.base &&
    literal !== paired.choice
  ) {
    paired = pairedOf(paired.vendor, literal, paired.type, paired.base, literal);
    agreement = { ...agreement, paired };
  }
  const choice = paired?.choice;
  const allowed =
    input.changed.includes(field) &&
    typeof choice === "string" &&
    choice === literal &&
    input.map.exactLiteral(choice) &&
    input.carriable(field);
  if (!input.changed.includes(field) || allowed) {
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

/** Whether a move would erase a proven choice the destination cannot hold. */
export function statusMove(input: {
  readonly choice: string | null | undefined;
  readonly declares: (word: string) => boolean;
  readonly hasStatus: boolean;
}): "pending" | "choice" | "fallback" {
  if (input.choice == null || input.choice === "") return "fallback";
  if (!input.hasStatus || !input.declares(input.choice)) return "pending";
  return "choice";
}

/** The status baseline after a move that landed. A fallback sets no choice. */
export function rememberMove(
  agreement: Agreement,
  field: string,
  written: string | null,
  view: unknown,
  type: string,
  keepChoice: boolean,
  /** The written literal is an edit made while the move was open. It stays
   *  a choice against the old baseline, so a later watch can still send it. */
  edited = false,
): Agreement {
  const previous = agreement.paired;
  if (edited && written !== null && !keepChoice) {
    return {
      ...agreement,
      paired: pairedOf(
        previous?.vendor ?? null,
        written,
        type,
        previous?.base ?? null,
        written,
      ),
    };
  }
  const paired = pairedOf(
    previous?.vendor ?? null,
    written,
    type,
    keepChoice ? (previous?.base ?? written) : written,
    keepChoice ? previous?.choice : undefined,
  );
  if (keepChoice) return { ...agreement, paired };
  const marfa = { ...agreement.marfa };
  const marked = mark(view);
  if (marked === "") Reflect.deleteProperty(marfa, field);
  else marfa[field] = marked;
  return dropWaiting({ ...agreement, paired, marfa }, field);
}
