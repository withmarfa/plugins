import {
  at,
  held,
  mark,
  without,
  type Agreement,
  type PairedStatus,
  type Unsent,
} from "./agreement.js";
import type { Item } from "./define.js";
import { targetPrefix } from "./mapping.js";
import { mirrors, watchedFields, type Spec } from "./rows.js";
import { lastVendorWord, literalOf, pairedOn } from "./status.js";

export const statusOf = (kind: Spec): string | undefined =>
  kind.fieldMap?.statusField() ?? kind.statusField;

export const unsentMark = (
  kind: Spec,
  { properties }: Pick<Item, "properties">,
  field: string,
): string =>
  mark(
    field === statusOf(kind)
      ? literalOf(properties, field)
      : held(properties, field),
  );

// Whether the item still holds the edit, and the vendor another value.
export function holdsUnsent(
  kind: Spec,
  item: Pick<Item, "properties">,
  agreement: Agreement,
  field: string,
): boolean {
  const edit = agreement.unsent?.[field];
  if (edit === undefined) return false;
  const { properties } = item;
  const vendor = at(agreement.vendor, field);
  const { place } = edit;
  if (place !== undefined)
    return (
      edit.mark !== vendor &&
      [
        place,
        `${targetPrefix}${place}`,
        ...kind.fields.filter((one) => kind.fieldMap?.placeOf(one) === place),
      ].some((one) => mark(held(properties, one)) === edit.mark)
    );
  if (edit.mark !== unsentMark(kind, item, field)) return false;
  const { paired } = agreement;
  const word =
    field === statusOf(kind) && paired ? lastVendorWord(paired) : undefined;
  if (word !== undefined && mark(word) === edit.mark) return false;
  // A status that the kind has no word for reads as none.
  const read = mark(held(properties, field));
  return read !== vendor || (read === "" && edit.mark !== "");
}

// Those that no run sent, one a person has since changed among them for as long
// as what they agreed stands. A status with no exact pair is agreed as the item
// holds it, so what the two sides last agreed is only in `paired`.
export function unsentEdits(
  kind: Spec,
  item: Pick<Item, "properties" | "state" | "updated_at">,
  agreement: Agreement,
): Record<string, Unsent> {
  const { marfa, paired, vendor } = agreement;
  const holds = (field: string, edit: Unsent): boolean =>
    holdsUnsent(kind, item, { ...agreement, unsent: { [field]: edit } }, field);
  const unsent = Object.fromEntries(
    Object.entries(agreement.unsent ?? {}).filter(
      ([field, edit]) =>
        holds(field, edit) ||
        (edit.place === undefined &&
          edit.mark === at(marfa, field) &&
          edit.mark !== at(vendor, field)),
    ),
  );
  const status = statusOf(kind);
  const known = status === undefined ? undefined : unsent[status];
  if (
    status === undefined ||
    paired?.base === undefined ||
    (known !== undefined && holds(status, known)) ||
    agreement.waiting?.[status] !== undefined ||
    item.state === "trashed" ||
    !watchedFields(kind).includes(status) ||
    mirrors(kind, status, item.properties)
  )
    return unsent;
  const word = literalOf(item.properties, status);
  const read = held(item.properties, status);
  // One that the kind has no word for never counts as changed.
  const unread = word !== null && read === undefined;
  const edit: Unsent = {
    mark: mark(word),
    // One that the mapping reads as another word may not mean the same under the
    // next mapping.
    ...(read === word && { at: item.updated_at }),
  };
  return word === paired.base ||
    !(unread || paired.choice === word) ||
    !holds(status, edit)
    ? unsent
    : { ...unsent, [status]: edit };
}

// The word that the vendor's is in the item's type.
const vendorBase = (
  kind: Spec,
  paired: PairedStatus,
): string | null | undefined => {
  const word = lastVendorWord(paired);
  return word === undefined
    ? undefined
    : pairedOn(kind.fieldMap, paired, word).base;
};

// A status that was never sent is agreed by neither side once another stands in
// its place, so it is an edit where a person sets it again.
export function unagreedStatus(
  kind: Spec,
  agreement: Agreement,
  unsent: Readonly<Record<string, Unsent>>,
): Agreement {
  const status = statusOf(kind);
  const { paired } = agreement;
  const base = paired && vendorBase(kind, paired);
  if (
    status === undefined ||
    base === undefined ||
    paired?.base === undefined ||
    unsent[status]?.mark === mark(paired.base) ||
    agreement.unsent?.[status]?.mark !== mark(paired.base)
  )
    return agreement;
  return { ...agreement, paired: { ...paired, base } };
}

// The edit of a status that its type now has a word for, as one yet to be sent.
export function statusAgain(
  kind: Spec,
  item: Item,
  agreement: Agreement,
): Agreement {
  const status = statusOf(kind);
  const { paired, unsent } = agreement;
  const edit = status === undefined ? undefined : unsent?.[status];
  if (
    status === undefined ||
    paired === undefined ||
    edit?.at === undefined ||
    !holdsUnsent(kind, item, agreement, status)
  )
    return agreement;
  const row = literalOf(item.properties, status);
  const base = paired.base === row ? vendorBase(kind, paired) : paired.base;
  return {
    ...agreement,
    marfa: { ...agreement.marfa, [status]: mark(base) },
    waiting: { ...agreement.waiting, [status]: edit.at },
    edited: {
      ...agreement.edited,
      [status]: mark(held(item.properties, status)),
    },
    paired: {
      ...paired,
      row,
      ...(base !== undefined && { base }),
      choice: row,
    },
    unsent: without(unsent, new Set([status])) ?? {},
  };
}

export function unsentText(
  kind: Spec,
  { id, properties }: Item,
  unsent: Readonly<Record<string, Unsent>>,
): string {
  const edits = Object.entries(unsent);
  const said = (fields: readonly string[], what: string): string[] =>
    fields.length === 0
      ? []
      : [`the change made in Marfa to ${fields.join(", ")} on ${id} ${what}`];
  const moved = edits.flatMap(([field, { place }]) =>
    place === undefined ? [] : [{ field, place }],
  );
  const status = statusOf(kind);
  const word = status === undefined ? null : literalOf(properties, status);
  const inexact = edits.flatMap(([field, { place }]) =>
    place === undefined &&
    field === status &&
    word !== null &&
    (kind.fieldMap?.exactLiteral(word) ?? kind.statusWords?.has(word)) === false
      ? [field]
      : [],
  );
  const others = edits.flatMap(([field, { place }]) =>
    place === undefined && !inexact.includes(field) ? [field] : [],
  );
  return [
    ...said(
      moved.map(({ field }) => field),
      `is not known to have been sent before the mapping moved it, so it is not sent now; it is still in ${moved.map(({ place }) => place).join(", ")}`,
    ),
    ...said(
      inexact,
      `is not sent while the kind's mapping has no exact pair for the word ${String(word)}`,
    ),
    ...said(
      others,
      "is from before the kind was last turned on or mapped, so it is not sent unless it is changed again",
    ),
  ].join("; ");
}
