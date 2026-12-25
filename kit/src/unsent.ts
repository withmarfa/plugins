import { at, held, mark, type Agreement, type Unsent } from "./agreement.js";
import type { Item } from "./define.js";
import { targetPrefix } from "./mapping.js";
import { finerOf, mirrors, sayRows, watchedFields, type Spec } from "./rows.js";
import { lastVendorWord, literalOf, pairedOn } from "./status.js";

type Held = Pick<Item, "id" | "properties">;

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

const carries = (kind: Spec, item: Held, field: string): boolean =>
  kind.twoWay &&
  watchedFields(kind).includes(field) &&
  !mirrors(kind, field, item.properties);

function hasPair(kind: Spec, word: string | null): boolean {
  const { fieldMap: map, statusWords } = kind;
  if (map === undefined)
    return word === null || (statusWords?.has(word) ?? true);
  return word === null ? map.statusIdentity() : map.exactLiteral(word);
}

export const permitsStatus = (kind: Spec, item: Held, field: string): boolean =>
  carries(kind, item, field) &&
  (kind.fieldMap === undefined || kind.fieldMap.statusField() === field) &&
  hasPair(kind, literalOf(item.properties, field));

// A word that the mapping doesn't read stands for itself.
const holdsAlready = (
  { properties }: Held,
  { vendor }: Agreement,
  field: string,
  word: string | null,
): boolean => mark(held(properties, field) ?? word) === at(vendor, field);

// What the vendor's word is in the item's type, or null where it has no place.
function vendorBase(
  kind: Spec,
  { paired }: Agreement,
): string | null | undefined {
  const last = paired && lastVendorWord(paired);
  return paired === undefined || last === undefined
    ? undefined
    : pairedOn(kind.fieldMap, paired, last).base;
}

// A word that the mapping has no exact pair for, where the vendor holds another:
// a detail of the item's own type, which is neither sent nor in conflict.
export function ownWord(
  kind: Spec,
  item: Held,
  agreement: Agreement,
): string | null | undefined {
  const status = kind.fieldMap?.statusField();
  if (status === undefined || !carries(kind, item, status)) return undefined;
  const word = literalOf(item.properties, status);
  // The vendor's last, kept as its next has no place in the item's type.
  const kept =
    word === agreement.paired?.base &&
    vendorBase(kind, agreement) === null &&
    agreement.unsent?.[status]?.mark !== mark(word);
  return kept ||
    hasPair(kind, word) ||
    holdsAlready(item, agreement, status, word)
    ? undefined
    : word;
}

// Whether the item still holds the edit, and the vendor another value.
export function isUnsent(
  kind: Spec,
  item: Held,
  agreement: Agreement,
  field: string,
  { mark: edit, place }: Unsent,
): boolean {
  const { properties } = item;
  if (place !== undefined)
    return (
      edit !== at(agreement.vendor, field) &&
      [place, `${targetPrefix}${place}`].some(
        (one) => mark(held(properties, one)) === edit,
      )
    );
  if (edit !== unsentMark(kind, item, field)) return false;
  if (field !== statusOf(kind)) return edit !== at(agreement.vendor, field);
  const word = literalOf(properties, field);
  if (holdsAlready(item, agreement, field, word)) return false;
  // The vendor can hold an exact word more coarsely.
  const last = agreement.paired && lastVendorWord(agreement.paired);
  return !(
    hasPair(kind, word) &&
    finerOf(kind, item, {
      source_id: item.id,
      properties: { [field]: last },
    })?.has(field)
  );
}

// The agreement with the marks of the edits that no run sent, as the item now
// stands. One that a person has since changed keeps its mark for as long as
// what they agreed stands.
export function markUnsent(
  kind: Spec,
  item: Pick<Item, "id" | "properties" | "updated_at">,
  agreement: Agreement,
): Agreement {
  const unsent = Object.fromEntries(
    Object.entries(agreement.unsent ?? {}).filter(
      ([field, edit]) =>
        isUnsent(kind, item, agreement, field, edit) ||
        (edit.place === undefined &&
          edit.mark === at(agreement.marfa, field) &&
          edit.mark !== at(agreement.vendor, field)),
    ),
  );
  const status = statusOf(kind);
  const { paired } = agreement;
  if (status === undefined) return { ...agreement, unsent };
  const word = ownWord(kind, item, agreement);
  if (word !== undefined && unsent[status]?.mark !== mark(word))
    unsent[status] = {
      mark: mark(word),
      // One that reads as another word may not mean the same to the next mapping.
      ...(held(item.properties, status) === word && { at: item.updated_at }),
    };
  const base = vendorBase(kind, agreement);
  // Agreed by neither side once another stands in its place, so that a person
  // who sets it again makes an edit.
  return paired?.base !== undefined &&
    base !== undefined &&
    paired.base !== literalOf(item.properties, status) &&
    agreement.unsent?.[status]?.mark === mark(paired.base)
    ? { ...agreement, unsent, paired: { ...paired, base } }
    : { ...agreement, unsent };
}

// A word set when the mapping had no exact pair for it is sent once it has one.
export function statusAgain(
  kind: Spec,
  item: Item,
  agreement: Agreement,
): Agreement {
  const status = statusOf(kind);
  const { paired, unsent } = agreement;
  const edit = status === undefined ? undefined : unsent?.[status];
  const base = vendorBase(kind, agreement);
  if (
    status === undefined ||
    paired === undefined ||
    base === undefined ||
    edit?.at === undefined ||
    item.state === "trashed" ||
    edit.mark !== unsentMark(kind, item, status) ||
    !permitsStatus(kind, item, status)
  )
    return agreement;
  const row = literalOf(item.properties, status);
  return {
    ...agreement,
    marfa: { ...agreement.marfa, [status]: mark(base) },
    waiting: { ...agreement.waiting, [status]: edit.at },
    paired: { ...paired, row, base, choice: row },
  };
}

export function unsentText(
  id: string,
  edits: Readonly<Record<string, Unsent>>,
): string {
  const moved = Object.entries(edits).filter(
    ([, { place }]) => place !== undefined,
  );
  const others = Object.keys(edits).filter(
    (field) => edits[field]?.place === undefined,
  );
  const said = (fields: readonly string[], what: string): string[] =>
    fields.length === 0
      ? []
      : [`the change made in Marfa to ${fields.join(", ")} on ${id} ${what}`];
  return [
    ...said(
      moved.map(([field]) => field),
      `is not known to have been sent before the mapping moved it, so it is not sent now; it is still in ${moved.map(([, { place }]) => place).join(", ")}`,
    ),
    ...said(
      others,
      "is from before the kind was last turned on or mapped, so it is not sent unless it is changed to another value",
    ),
  ].join("; ");
}

// `rows` holds the word of each.
export function ownWordsText(
  { fieldMap, statusWords, type }: Spec,
  rows: ReadonlyMap<string, string | null>,
): string {
  const words = new Set([...rows.values()].map((word) => word ?? "none"));
  const list = (type: "conjunction" | "disjunction", all: Iterable<string>) =>
    new Intl.ListFormat("en", { type }).format(all);
  const said = sayRows({
    rows: rows.size,
    first: [...rows.keys()].slice(0, 3),
  });
  return `the vendor is not told of the status ${list("disjunction", words)} on ${said}, since the mapping has no exact pair for it; to have a status sent, use the words of ${type} in ${fieldMap?.target ?? type}, in the same groups: ${list("conjunction", statusWords ?? [])}`;
}
