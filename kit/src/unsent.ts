import { at, held, mark, type Agreement, type Unsent } from "./agreement.js";
import type { Item } from "./define.js";
import { targetPrefix } from "./mapping.js";
import { finerOf, mirrors, watchedFields, type Spec } from "./rows.js";
import { lastVendorWord, literalOf, pairedOn } from "./status.js";

type Held = Pick<Item, "id" | "properties">;

export const backup = "the backup that this Marfa was restored from";

// Whether the row still holds the word, which is not to be sent.
export const leftUnsent = (
  agreement: Agreement | undefined,
  field: string,
  word: string | null | undefined,
): boolean => {
  const edit = agreement?.unsent?.[field];
  return (
    word !== undefined && edit?.before !== undefined && edit.mark === mark(word)
  );
};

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
  return word === null ? map.sendsClear() : map.exactLiteral(word);
}

export const permitsStatus = (kind: Spec, item: Held, field: string): boolean =>
  carries(kind, item, field) &&
  hasPair(kind, literalOf(item.properties, field));

// What the vendor's word is in the item's type, or null where it has no place.
export function vendorBase(
  kind: Spec,
  { paired }: Agreement,
): string | null | undefined {
  const last = paired && lastVendorWord(paired);
  return paired === undefined || last === undefined
    ? undefined
    : pairedOn(kind.fieldMap, paired, last).base;
}

// A word that the mapping doesn't read stands for itself.
const holdsAlready = (
  kind: Spec,
  { properties }: Held,
  agreement: Agreement,
  field: string,
  word: string | null,
): boolean =>
  mark(held(properties, field) ?? word) === at(agreement.vendor, field) ||
  word === vendorBase(kind, agreement);

// A word that the mapping has no exact pair for, where the vendor holds another:
// a detail of the item's own type, which is neither sent nor in conflict.
export function ownWord(
  kind: Spec,
  item: Held,
  agreement: Agreement,
): string | null | undefined {
  const status = kind.fieldMap?.statusField();
  // The vendor doesn't have an item that nothing was agreed of.
  if (
    status === undefined ||
    Object.keys(agreement.vendor).length === 0 ||
    !carries(kind, item, status)
  )
    return undefined;
  const word = literalOf(item.properties, status);
  // The vendor's last, kept as its next has no place in the item's type.
  const kept =
    word === agreement.paired?.base && vendorBase(kind, agreement) === null;
  return kept ||
    hasPair(kind, word) ||
    holdsAlready(kind, item, agreement, status, word)
    ? undefined
    : word;
}

// Whether the vendor can hold the word only as another of the kind's, which says
// less.
export function holdsDetail(
  kind: Spec,
  word: string,
  words: readonly { readonly value: string }[],
): boolean {
  const status = statusOf(kind);
  if (status === undefined) return false;
  const properties = { [status]: word };
  return words.some(
    ({ value }) =>
      value !== word &&
      finerOf(
        kind,
        { properties },
        { source_id: "", properties: { [status]: value } },
      )?.has(status) === true,
  );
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
  if (holdsAlready(kind, item, agreement, field, word)) return false;
  // The vendor can hold it more coarsely.
  const last = agreement.paired && lastVendorWord(agreement.paired);
  const finer = finerOf(kind, item, {
    source_id: item.id,
    properties: { [field]: last },
  });
  return finer?.has(field) !== true;
}

// Those that no run sent, as the item now stands. One that a person has since
// changed stays among them for as long as what they agreed stands.
export function unsentEdits(
  kind: Spec,
  item: Pick<Item, "id" | "properties" | "updated_at">,
  agreement: Agreement,
): Record<string, Unsent> {
  const unsent = Object.fromEntries(
    Object.entries(agreement.unsent ?? {}).filter(
      ([field, edit]) =>
        isUnsent(kind, item, agreement, field, edit) ||
        (edit.mark !== unsentMark(kind, item, field) &&
          edit.mark === at(agreement.marfa, field) &&
          edit.mark !== at(agreement.vendor, field)),
    ),
  );
  const status = statusOf(kind);
  const word = ownWord(kind, item, agreement);
  if (
    status !== undefined &&
    word !== undefined &&
    unsent[status]?.mark !== mark(word)
  )
    unsent[status] = {
      mark: mark(word),
      // One that reads as another word may not mean the same to the next mapping.
      ...(held(item.properties, status) === word && { at: item.updated_at }),
    };
  return unsent;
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
    edit.mark !== unsentMark(kind, item, status) ||
    !permitsStatus(kind, item, status)
  )
    return agreement;
  return {
    ...agreement,
    marfa: { ...agreement.marfa, [status]: mark(base) },
    waiting: { ...agreement.waiting, [status]: edit.at },
    paired: { ...paired, base },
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
    (field) =>
      edits[field]?.place === undefined && edits[field]?.before !== "backup",
  );
  const waited = Object.keys(edits).filter(
    (field) =>
      edits[field]?.place === undefined && edits[field]?.before === "backup",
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
    ...said(
      waited,
      `waited in ${backup}, so it is not sent unless it is changed to another value`,
    ),
  ].join("; ");
}

// `rows` holds the word of each. They come last, since a list of conditions can
// cut each short.
export function ownWordsText(
  { fieldMap, statusWords, type }: Spec,
  rows: ReadonlyMap<string, string | null>,
): string {
  const holding =
    rows.size === 1 ? "1 row holds" : `${String(rows.size)} rows hold`;
  const words = new Set([...rows.values()].map((word) => word ?? "none"));
  const list = (type: "conjunction" | "disjunction", all: Iterable<string>) =>
    new Intl.ListFormat("en", { type }).format(all);
  const named = [...rows.keys()].slice(0, 3);
  const more = rows.size - named.length;
  const there = fieldMap?.statusThere()?.words.map(({ value }) => value) ?? [];
  const by = `Held by ${named.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
  // Not quoted: a person can write anything there.
  if (fieldMap?.plainStatus === true)
    return `the vendor is not told what ${holding} in the field ${fieldMap.targetStatusField() ?? ""}, since it is not a status that ${type} has. To have one sent, write it as it is there: ${list("disjunction", there)}. ${by}`;
  return `the vendor is not told of the status ${list("disjunction", words)}, since the mapping has no exact pair for it: ${holding} one. To have a status sent, use the words of ${type} in ${fieldMap?.target ?? type}, in the same groups: ${list("conjunction", statusWords ?? [])}. ${by}`;
}
