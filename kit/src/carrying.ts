import { isDeepStrictEqual } from "node:util";
import {
  held,
  mark,
  unreadKey,
  type AgreedTags,
  type Agreement,
} from "./agreement.js";
import type { Item } from "./define.js";
import { carriable, type Spec } from "./rows.js";
import { literalOf, statusTypeKey } from "./status.js";
import { epochOf, fieldOf, fitTags } from "./tags.js";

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
  readonly fields: Readonly<Record<string, string>>;
}

// Rows a rewrite is moving, kept before the first one moves: a row that has
// moved does not say what its former type carried.
export interface Moving {
  readonly type: string;
  readonly to: string;
  readonly carried: readonly string[];
  readonly ids: readonly string[];
  // The fields the owner or another app filled in that the move leaves out.
  readonly left?: Readonly<Record<string, readonly string[]>>;
}

function carryingOf(spec: Spec, target: string): Omit<Carrying, "id"> {
  const tags = spec.tags === undefined ? undefined : fieldOf(spec.tags);
  return {
    target,
    fields: Object.fromEntries([
      ...spec.fields
        .filter((field) => field !== spec.link)
        .map((field) => [field, spec.fieldMap?.placeOf(field) ?? field]),
      ...(tags === undefined ? [] : [[tagsKey, tags]]),
    ]) as Record<string, string>,
  };
}

const placed = (carrying: Carrying, field: string): string | undefined =>
  Object.hasOwn(carrying.fields, field) ? carrying.fields[field] : undefined;

// The settled one first, then each a run began to settle rows for, the last of
// them the one in force.
export function carryingNow(
  kept: readonly Carrying[] | undefined,
  spec: Spec,
  target: string,
): Carrying[] {
  const now = carryingOf(spec, target);
  const last = kept?.at(-1);
  if (kept === undefined || last === undefined) return [{ id: 0, ...now }];
  if (isDeepStrictEqual({ id: last.id, ...now }, last)) return [...kept];
  const next = { id: last.id + 1, ...now };
  const settled = [...kept, next].every((former) =>
    Object.entries(next.fields).every(
      ([field, place]) => placed(former, field) === place,
    ),
  );
  return settled ? [next] : [...kept, next];
}

export interface Fresh {
  // Carried under no agreement: what the row holds of it was never agreed.
  readonly added: readonly string[];
  // Carried before, in another field of the row, by where it was.
  readonly replaced: ReadonlyMap<string, string>;
}

export function freshOn(
  kind: Spec,
  item: Item,
  servedAs: string | undefined,
  agreement: Agreement,
  carrying: readonly Carrying[],
): Fresh | undefined {
  const now = carrying.at(-1);
  const settled = agreement.carriedAs?.id;
  if (now === undefined || settled === now.id) return undefined;
  const former = carrying.find((one) => one.id === settled) ?? carrying[0];
  if (former === undefined || former === now) return undefined;
  const placeOn = (one: Carrying, field: string): string | undefined =>
    servedAs === one.target ? placed(one, field) : field;
  const added: string[] = [];
  const replaced = new Map<string, string>();
  for (const field of Object.keys(now.fields)) {
    if (field !== tagsKey && !kind.fields.includes(field)) continue;
    const before = placed(former, field);
    if (field === tagsKey ? before !== placed(now, field) : !before) {
      added.push(field);
      continue;
    }
    if (field === tagsKey) continue;
    // A rewrite that moved the row took each value to its new place.
    if (servedAs !== former.target && servedAs !== item.type) continue;
    const from = placeOn(former, field);
    if (from !== undefined && from !== placeOn(now, field))
      replaced.set(field, from);
  }
  return { added, replaced };
}

function without<T>(
  values: Readonly<Record<string, T>> | undefined,
  fields: ReadonlySet<string>,
): Record<string, T> | undefined {
  const left = Object.entries(values ?? {}).filter(([key]) => !fields.has(key));
  return left.length === 0 ? undefined : Object.fromEntries(left);
}

// Agrees what the row holds of these fields for both sides, so nothing of it is
// sent, a value of the vendor's that differs is the vendor's change, and an
// edit made from now on is a person's.
export function settleFields(
  kind: Spec,
  item: Item,
  raw: Readonly<Record<string, unknown>>,
  agreement: Agreement,
  fields: readonly string[],
  id: number,
  condition: (key: string, message: string) => void,
): Agreement {
  const settled = new Set(fields);
  const unread = item.properties[unreadKey];
  const values = Object.fromEntries(
    fields
      .filter(
        (field) =>
          field !== tagsKey &&
          !(Array.isArray(unread) && unread.includes(field)),
      )
      .map((field) => [field, markOf(item.properties, field)])
      .filter(([, value]) => value !== ""),
  ) as Record<string, string>;
  const next: Agreement = {
    ...agreement,
    vendor: { ...without(agreement.vendor, settled), ...values },
    marfa: { ...without(agreement.marfa, settled), ...values },
    carriedAs: { id, fields: [...fields] },
  };
  for (const key of ["waiting", "moved", "theirs"] as const) {
    Reflect.deleteProperty(next, key);
    const left = without<unknown>(agreement[key], settled);
    if (left !== undefined) Object.assign(next, { [key]: left });
  }
  const status = kind.fieldMap?.statusField() ?? kind.statusField;
  if (status !== undefined && settled.has(status)) {
    const word = literalOf(item.properties, status);
    const type = item.properties[statusTypeKey];
    next.paired = {
      type: typeof type === "string" ? type : item.type,
      row: word,
      base: word,
    };
    Reflect.deleteProperty(next, "statusWrite");
  }
  const place = kind.tags === undefined ? undefined : fieldOf(kind.tags);
  if (kind.tags !== undefined && place !== undefined && settled.has(tagsKey)) {
    const tags = held(raw, place);
    next.tags = {
      epoch: epochOf(kind.tags),
      held: Array.isArray(tags)
        ? tags.filter((tag): tag is string => typeof tag === "string").sort()
        : [],
    } satisfies AgreedTags;
  }
  if (!carriable(next.waiting)) {
    for (const key of ["refused", "declined", "made"] as const)
      Reflect.deleteProperty(next, key);
    if (next.tags?.due !== true) Reflect.deleteProperty(next, "copying");
  }
  return next.tags === undefined
    ? next
    : (fitTags(item.id, next, next.tags, condition) ?? next);
}
