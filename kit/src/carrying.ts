import { isDeepStrictEqual } from "node:util";
import {
  at,
  held,
  mark,
  sideOf,
  unreadKey,
  type AgreedTags,
  type Agreement,
} from "./agreement.js";
import type { Item } from "./define.js";
import { carriable, type Spec } from "./rows.js";
import { literalOf, statusTypeKey } from "./status.js";
import { fits } from "./store.js";
import { apartTags, epochOf, fieldOf, fitTags } from "./tags.js";

export const markOf = (
  properties: Readonly<Record<string, unknown>>,
  field: string,
): string => mark(held(properties, field));

export const tagsKey = "@tags";

// Where the target keeps each field a kind carries, by the kind's own name.
export interface Carrying {
  // Never used again for the kind, so an agreement names the one it was
  // settled for whatever the mapping goes back to.
  readonly id: number;
  readonly target: string;
  readonly fields: Places;
}

// Where a row holds each field, by the kind's own name.
export type Places = Readonly<Record<string, string>>;

// Rows a rewrite is moving, kept before the first one moves: a row that has
// moved does not say what its former type held.
export interface Moving {
  readonly type: string;
  readonly from: string;
  readonly to: string;
  readonly places: Places;
  readonly ids: readonly string[];
  // The marks of what each row held and does not carry along, by place.
  readonly was: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export function placesOf(
  { fields, link, fieldMap }: Pick<Spec, "fields" | "link" | "fieldMap">,
  tagsField: string | undefined,
): Places {
  return Object.fromEntries([
    ...fields
      .filter((field) => field !== link)
      .map((field) => [field, fieldMap?.placeOf(field) ?? field] as const),
    ...(tagsField === undefined ? [] : [[tagsKey, tagsField] as const]),
  ]);
}

// The settled one first, then each a run began to settle rows for, the last of
// them the one in force.
export function carryingNow(
  kept: readonly Carrying[] | undefined,
  spec: Spec,
  target: string,
): Carrying[] {
  const now = {
    target,
    fields: placesOf(
      spec,
      spec.tags === undefined ? undefined : fieldOf(spec.tags),
    ),
  };
  const last = kept?.at(-1);
  if (kept === undefined || last === undefined) return [{ id: 0, ...now }];
  return isDeepStrictEqual({ id: last.id, ...now }, last)
    ? [...kept]
    : [...kept, { id: last.id + 1, ...now }];
}

// A row that waits on another type for its move goes by the kind's own names.
export function placesOn({ target, fields }: Carrying, type: string): Places {
  return type === target
    ? fields
    : Object.fromEntries(
        Object.entries(fields)
          .filter(([field]) => field === tagsKey || !field.startsWith("@"))
          .map(([field, place]) => [field, field === tagsKey ? place : field]),
      );
}

function settledFor(
  agreement: Agreement | undefined,
  carrying: readonly Carrying[],
): Carrying | undefined {
  const id = agreement?.carriedAs?.id;
  return carrying.find((one) => one.id === id);
}

// Whether the row waited on its own type under a kit that kept no note of it,
// so its agreement does not say what the mapping before wrote there.
export function unnoted(
  agreement: Agreement | undefined,
  carrying: readonly Carrying[],
  own: string,
): boolean {
  return (
    settledFor(agreement, carrying) === undefined && carrying[0]?.target !== own
  );
}

// Where the row held each field under the mapping its agreement was settled for,
// or `unsettled` where the agreement names none of these.
export function placesBefore(
  agreement: Agreement | undefined,
  carrying: readonly Carrying[],
  type: string,
  own: string,
  unsettled?: Places,
): Places {
  const former =
    settledFor(agreement, carrying) ??
    (unsettled === undefined ? carrying[0] : undefined);
  if (former !== undefined && (type === former.target || type === own))
    return placesOn(former, type);
  if (former === undefined || unsettled !== undefined) return unsettled ?? {};
  // A rewrite that moved the row took each value to its new place.
  return Object.fromEntries(
    Object.entries(carrying.at(-1)?.fields ?? {}).filter(([field]) =>
      Object.hasOwn(former.fields, field),
    ),
  );
}

const statusOf = (kind: Spec): string | undefined =>
  kind.fieldMap?.statusField() ?? kind.statusField;

function tagsAgreed(tags: AgreedTags | undefined, value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return (
    isDeepStrictEqual([...(value as unknown[])].sort(), tags?.held) ||
    isDeepStrictEqual(value.map((tag) => mark(tag)).sort(), tags?.marks)
  );
}

// The mark of what the connector last wrote in a place, `""` for nothing. Any
// other value that stands there is a person's or another app's.
export function writtenIn(
  kind: Spec,
  agreement: Agreement,
  places: Places,
): (place: string, value?: unknown) => string {
  const fields = new Map(
    Object.entries(places).map(([field, place]) => [place, field]),
  );
  return (place, value) => {
    const field = fields.get(place);
    if (field === undefined) return at(agreement.wrote ?? {}, place);
    if (agreement.byHand?.includes(field) === true) return "";
    if (field === tagsKey)
      return tagsAgreed(agreement.tags, value) ? mark(value) : "";
    const base = field === statusOf(kind) ? agreement.paired?.base : undefined;
    return base === undefined ? at(agreement.marfa, field) : mark(base);
  };
}

export interface Fresh {
  // Carried anew, where the row holds nothing or a value of the connector's.
  readonly quiet: readonly string[];
  // Carried anew over a person's value.
  readonly byHand: readonly string[];
  // Carried before in another field of the row, and whether the new one is
  // free to take the value.
  readonly replaced: ReadonlyMap<string, { from: string; free: boolean }>;
  // As the agreement keeps it.
  readonly wrote: Readonly<Record<string, string>>;
}

export function freshOn(
  kind: Spec,
  properties: Readonly<Record<string, unknown>>,
  agreement: Agreement,
  before: Places,
  after: Places,
): Fresh {
  const written = writtenIn(kind, agreement, before);
  const filled = new Set(Object.values(after));
  const wrote: Record<string, string> = {};
  for (const [place, value] of Object.entries(properties)) {
    const last = written(place, value);
    if (!filled.has(place) && last !== "" && mark(value) !== "")
      wrote[place] = last;
  }
  const quiet: string[] = [];
  const byHand: string[] = [];
  const replaced = new Map<string, { from: string; free: boolean }>();
  for (const [field, place] of Object.entries(after)) {
    if (field !== tagsKey && !kind.fields.includes(field)) continue;
    const from = Object.hasOwn(before, field) ? before[field] : undefined;
    if (from === place) continue;
    const value = held(properties, place);
    const free = ["", written(place, value)].includes(mark(value));
    if (from !== undefined && field !== tagsKey)
      replaced.set(field, { from, free });
    else (free ? quiet : byHand).push(field);
  }
  return { quiet, byHand, replaced, wrote };
}

function without<T>(
  values: Readonly<Record<string, T>> | undefined,
  fields: ReadonlySet<string>,
): Record<string, T> | undefined {
  const left = Object.entries(values ?? {}).filter(([key]) => !fields.has(key));
  return left.length === 0 ? undefined : Object.fromEntries(left);
}

// Agrees what the row holds of these fields, so nothing of it is sent, a value
// of the vendor's that differs is the vendor's change, and an edit made from now
// on is a person's. Only Marfa's side is agreed of a value of a person's.
export function settleFields(
  kind: Spec,
  item: Item,
  raw: Readonly<Record<string, unknown>>,
  agreement: Agreement,
  { quiet, byHand, wrote }: Omit<Fresh, "replaced">,
  id: number,
  condition: (key: string, message: string) => void,
): Agreement {
  const settled = new Set([...quiet, ...byHand]);
  const unread = item.properties[unreadKey];
  const read = (field: string): boolean =>
    field !== tagsKey && !(Array.isArray(unread) && unread.includes(field));
  const quietly = sideOf(quiet.filter(read), item.properties);
  const next: Agreement = {
    ...agreement,
    vendor: { ...without(agreement.vendor, settled), ...quietly },
    marfa: {
      ...without(agreement.marfa, settled),
      ...quietly,
      ...sideOf(byHand.filter(read), item.properties),
    },
    carriedAs: { id, fields: [...settled] },
    byHand: [
      ...(agreement.byHand ?? []).filter(
        (field) => !settled.has(field) && kind.fields.includes(field),
      ),
      ...byHand.filter((field) => field !== tagsKey),
    ],
    wrote: { ...wrote },
  };
  for (const key of ["waiting", "moved", "theirs"] as const) {
    Reflect.deleteProperty(next, key);
    const left = without<unknown>(agreement[key], settled);
    if (left !== undefined) Object.assign(next, { [key]: left });
  }
  const status = statusOf(kind);
  if (status !== undefined && settled.has(status)) {
    const word = literalOf(item.properties, status);
    const type = item.properties[statusTypeKey];
    next.paired = {
      ...(byHand.includes(status) && { vendor: null }),
      type: typeof type === "string" ? type : item.type,
      row: word,
      base: word,
    };
    Reflect.deleteProperty(next, "statusWrite");
  }
  const place = kind.tags === undefined ? undefined : fieldOf(kind.tags);
  if (kind.tags !== undefined && place !== undefined && settled.has(tagsKey)) {
    const value = held(raw, place);
    const tags = Array.isArray(value)
      ? value.filter((tag): tag is string => typeof tag === "string").sort()
      : [];
    next.tags = byHand.includes(tagsKey)
      ? apartTags(
          kind.tags,
          undefined,
          { tags: new Set(tags), favorite: false },
          ["tags"],
        )
      : { epoch: epochOf(kind.tags), held: tags };
  }
  if (!carriable(next.waiting)) {
    for (const key of ["refused", "declined", "made"] as const)
      Reflect.deleteProperty(next, key);
    if (next.tags?.due !== true) Reflect.deleteProperty(next, "copying");
  }
  const fitted =
    next.tags === undefined
      ? next
      : (fitTags(item.id, next, next.tags, condition) ?? next);
  // An agreement too large to save stops every run.
  return (
    [fitted, { ...fitted, wrote: {} }].find((one) => fits(one)) ?? agreement
  );
}
