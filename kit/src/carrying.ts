import { isDeepStrictEqual } from "node:util";
import {
  at,
  held,
  mark,
  outOfBin,
  sideOf,
  unreadKey,
  without,
  type AgreedTags,
  type Agreement,
} from "./agreement.js";
import type { Item } from "./define.js";
import type { Plan } from "./mapping.js";
import { carriable, sayRows, type RowTally, type Spec } from "./rows.js";
import { literalOf, statusTypeKey } from "./status.js";
import { fits } from "./store.js";
import { apartTags, epochOf, fieldOf, fitTags } from "./tags.js";
import { statusOf } from "./unsent.js";

export const markOf = (
  properties: Readonly<Record<string, unknown>>,
  field: string,
): string => mark(held(properties, field));

export const tagsKey = "@tags";

// Where the target keeps each field a kind carries, by the kind's own name.
export interface Carrying {
  // The mapping's version, then a count within it. Never used again for the
  // kind, so an agreement names the one it was settled for whatever the mapping
  // goes back to, and whether or not the state kept the last.
  readonly id: string;
  readonly target: string;
  readonly fields: Places;
}

// Where a row holds each field, by the kind's own name: the place it is read
// from, then any other the mapping fills from it.
export type Places = Readonly<Record<string, readonly string[]>>;

export const placeIn = (places: Places, field: string): string | undefined =>
  Object.hasOwn(places, field) ? places[field]?.[0] : undefined;

// Rows a rewrite is moving, kept before the first one moves: a row that has
// moved does not say what its former type held.
export interface Moving {
  readonly type: string;
  readonly from: string;
  readonly to: string;
  readonly places: Places;
  readonly ids: readonly string[];
  // The marks of what each row held and does not carry along, by place, but for
  // what its agreement said the connector wrote.
  readonly was: Readonly<Record<string, Readonly<Record<string, string>>>>;
  // What each move leaves, so an edit made to the row since stands out.
  readonly landed: Record<string, Landed>;
  // The rows that hold a status which is not to be sent.
  readonly unsent?: readonly string[];
}

// What a row holds of the kind's fields, by the kind's own names.
export interface Landed {
  readonly marks: Readonly<Record<string, string>>;
  readonly status?: string | null;
  // The mark of each, where the row keeps them in a field.
  readonly tags?: readonly string[];
}

const textsIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((one): one is string => typeof one === "string").sort()
    : [];

export function landedIn(
  kind: Spec,
  properties: Readonly<Record<string, unknown>>,
  raw: Readonly<Record<string, unknown>>,
): Landed {
  const unread = textsIn(properties[unreadKey]);
  const status = statusOf(kind);
  const place = kind.tags === undefined ? undefined : fieldOf(kind.tags);
  const tags = place === undefined ? undefined : held(raw, place);
  return {
    marks: {
      ...sideOf(
        kind.fields.filter((field) => !unread.includes(field)),
        properties,
      ),
      ...(mark(tags) !== "" && { [tagsKey]: mark(tags) }),
    },
    ...(status !== undefined && { status: literalOf(properties, status) }),
    ...(place !== undefined && { tags: textsIn(tags).map((tag) => mark(tag)) }),
  };
}

export interface LeftOut extends RowTally {
  readonly place: string;
}

export const leftOutSaid = (
  leftOut: Readonly<Record<string, LeftOut>> | undefined,
): [string, string][] =>
  Object.entries(leftOut ?? {}).map(([key, left]) => [
    key,
    `the rewrite left out what was in ${left.place} on ${sayRows(left)}, since the new type does not take it or the mapping fills ${left.place}; the earlier versions of each item still hold it`,
  ]);

export function placesOf(
  { fields, fieldMap }: Pick<Spec, "fields" | "fieldMap">,
  tagsField: string | undefined,
): Places {
  return Object.fromEntries<readonly string[]>([
    ...fields.map(
      (field) => [field, fieldMap?.placesOf(field) ?? [field]] as const,
    ),
    ...(tagsField === undefined ? [] : [[tagsKey, [tagsField]] as const]),
  ]);
}

// The settled one first, then each a run began to settle rows for, the last of
// them the one in force.
export function carryingNow(
  kept: readonly Carrying[] | undefined,
  spec: Spec,
  target: string,
  version: number,
): Carrying[] {
  const now = {
    target,
    fields: placesOf(
      spec,
      spec.tags === undefined ? undefined : fieldOf(spec.tags),
    ),
  };
  const last = kept?.at(-1);
  if (kept === undefined || last === undefined)
    return [{ id: `${String(version)}.0`, ...now }];
  if (isDeepStrictEqual({ id: last.id, ...now }, last)) return [...kept];
  const [at, count] = last.id.split(".").map(Number);
  const next = at === version ? (count ?? 0) + 1 : 0;
  return [...kept, { id: `${String(version)}.${String(next)}`, ...now }];
}

// What the state keeps: nothing of a kind that lands on its own type with every
// field in its place, once its rows are settled, since the mapping says it.
export function carryingKept(
  by: Readonly<Record<string, readonly Carrying[]>>,
  plan: Plan,
): Record<string, Carrying[]> | undefined {
  const kept = Object.entries(by).filter(([type, of]) => {
    const planned = plan.kinds.get(type);
    return (
      of.length > 1 ||
      planned?.off !== undefined ||
      planned?.target !== type ||
      planned.fields !== undefined ||
      planned.omitted.length > 0 ||
      of[0]?.fields[tagsKey] !== undefined
    );
  });
  return kept.length === 0
    ? undefined
    : Object.fromEntries(kept.map(([type, of]) => [type, [...of]]));
}

// A row that waits on another type for its move goes by the kind's own names.
export function placesOn({ target, fields }: Carrying, type: string): Places {
  return type === target
    ? fields
    : Object.fromEntries(
        Object.entries(fields)
          .filter(([field]) => field === tagsKey || !field.startsWith("@"))
          .map(([field, held]) => [field, field === tagsKey ? held : [field]]),
      );
}

function settledFor(
  agreement: Agreement | undefined,
  carrying: readonly Carrying[],
): Carrying | undefined {
  const id = agreement?.carriedAs?.id;
  return carrying.find((one) => one.id === id);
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
    (unsettled === undefined
      ? (carrying.slice(0, -1).find(({ target }) => target === type) ??
        carrying[0])
      : undefined);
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
    Object.entries(places).flatMap(([field, held]) =>
      held.map((place) => [place, field] as const),
    ),
  );
  return (place, value) => {
    const field = fields.get(place);
    if (field === undefined) return at(agreement.wrote ?? {}, place);
    if (field === kind.link) return mark(agreement.link);
    const unsent = agreement.unsent?.[field];
    if (
      agreement.byHand?.includes(field) === true ||
      (unsent !== undefined && unsent.place === undefined)
    )
      return "";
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
  const filled = new Set(Object.values(after).flat());
  const wrote: Record<string, string> = {};
  for (const [place, value] of Object.entries(properties)) {
    const last = written(place, value);
    if (!filled.has(place) && last !== "" && mark(value) !== "")
      wrote[place] = last;
  }
  const quiet: string[] = [];
  const byHand: string[] = [];
  for (const field of Object.keys(after)) {
    if (
      field === kind.link ||
      (field !== tagsKey && !kind.fields.includes(field))
    )
      continue;
    const place = placeIn(after, field);
    if (place === undefined || placeIn(before, field) === place) continue;
    const value = held(properties, place);
    const free = ["", written(place, value)].includes(mark(value));
    (free ? quiet : byHand).push(field);
  }
  return { quiet, byHand, wrote };
}

// Agrees what `landed` says the row holds of these fields, so nothing of it is
// sent, a value of the vendor's that differs is the vendor's change, and any
// other value the row holds is a person's edit. Only Marfa's side is agreed of a
// value of a person's.
export function settleFields(
  kind: Spec,
  item: Item,
  raw: Readonly<Record<string, unknown>>,
  agreement: Agreement,
  { quiet, byHand, wrote }: Fresh,
  id: string,
  condition: (key: string, message: string) => void,
  landed = landedIn(kind, item.properties, raw),
): Agreement {
  const settled = new Set([...quiet, ...byHand]);
  const marksOf = (fields: readonly string[]): Record<string, string> =>
    Object.fromEntries(
      Object.entries(landed.marks).filter(
        ([field]) => field !== tagsKey && fields.includes(field),
      ),
    );
  const quietly = marksOf(quiet);
  // Those of an earlier mapping wait too, until an entry gives their values.
  const before =
    agreement.carriedAs?.entered === false ? agreement.carriedAs.fields : [];
  const next: Agreement = {
    ...agreement,
    vendor: { ...without(agreement.vendor, settled), ...quietly },
    marfa: {
      ...without(agreement.marfa, settled),
      ...quietly,
      ...marksOf(byHand),
    },
    carriedAs: {
      id,
      fields: [...new Set([...before, ...settled])],
      entered: false,
    },
    byHand: [
      ...(agreement.byHand ?? []).filter(
        (field) => !settled.has(field) && kind.fields.includes(field),
      ),
      ...byHand.filter((field) => field !== tagsKey),
    ],
    wrote: { ...wrote },
  };
  for (const key of [
    "waiting",
    "moved",
    "theirs",
    "sent",
    "beforeBin",
  ] as const) {
    Reflect.deleteProperty(next, key);
    const left = without<unknown>(agreement[key], settled);
    if (left !== undefined) Object.assign(next, { [key]: left });
  }
  // What the vendor holds of them is news to the row only once it is out of the bin,
  // so none of it brings the row back.
  if ([agreement.state, item.state].includes("trashed")) {
    const { vendor } = next;
    for (const field of settled) {
      const last = at(agreement.vendor, field);
      const before = at(vendor, field);
      if (last === before) continue;
      if (last === "") Reflect.deleteProperty(vendor, field);
      else vendor[field] = last;
      next.beforeBin = { ...next.beforeBin, [field]: before };
    }
  }
  const status = statusOf(kind);
  if (status !== undefined && settled.has(status)) {
    const word = landed.status ?? null;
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
    const marks = [...(landed.tags ?? [])].sort();
    const tags = textsIn(held(raw, place)).filter((tag) =>
      marks.includes(mark(tag)),
    );
    next.tags = byHand.includes(tagsKey)
      ? apartTags(
          kind.tags,
          undefined,
          { tags: new Set(tags), favorite: false },
          ["tags"],
        )
      : {
          epoch: epochOf(kind.tags),
          ...(tags.length === marks.length ? { held: tags } : { marks }),
        };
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
  // An item whose agreement is too large to save doesn't sync.
  return (
    [fitted, { ...fitted, wrote: {} }].find((one) => fits(one)) ?? agreement
  );
}

// Both sides of a field settled since a write was sent stay as they were
// settled: what the write carried of it is in the place the mapping left.
export function keepCarrying(
  before: Agreement | undefined,
  answered: Agreement,
  status: string | undefined,
): Agreement {
  if (before?.carriedAs === undefined) return answered;
  const settled = before.carriedAs.fields;
  const now = answered.state === "trashed" ? before : outOfBin(before);
  const side = <T>(of: {
    readonly answered: Readonly<Record<string, T>> | undefined;
    readonly now: Readonly<Record<string, T>> | undefined;
  }): Record<string, T> => ({
    ...without(of.answered, new Set(settled)),
    ...Object.fromEntries(
      Object.entries(of.now ?? {}).filter(([field]) => settled.includes(field)),
    ),
  });
  const next: Agreement = {
    ...answered,
    marfa: side({ answered: answered.marfa, now: now.marfa }),
    vendor: side({ answered: answered.vendor, now: now.vendor }),
    sent: side({ answered: answered.sent, now: now.sent }),
    byHand: before.byHand ?? [],
  };
  if (Object.keys(next.sent ?? {}).length === 0)
    Reflect.deleteProperty(next, "sent");
  if (status === undefined || !settled.includes(status)) return next;
  Reflect.deleteProperty(next, "paired");
  if (before.paired !== undefined) next.paired = before.paired;
  return next;
}
