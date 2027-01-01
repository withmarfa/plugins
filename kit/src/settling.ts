import {
  agreedPosition,
  agreedState,
  changedInMarfa,
  laterThan,
  mark,
  held,
  vendorConnections,
  withConnections,
  withPosition,
  type AgreedTags,
  type Agreement,
} from "./agreement.js";
import type { TaggedRow } from "./marfa.js";
import { asItStands, type StoodAt } from "./restored.js";
import {
  chosenTrash,
  connectKey,
  mirrors,
  unchosenTrash,
  watchedFields,
  type Spec,
} from "./rows.js";
import { lastVendorWord, literalOf } from "./status.js";
import type { CarriedKind } from "./store.js";
import {
  apartTags,
  carriedTags,
  favoriteTag,
  fitTags,
  tagsUnkept,
} from "./tags.js";
import { unsentEdits, unsentMark, vendorBase } from "./unsent.js";

// With no record and no key, the kind is taken as carried all along.
export function begins(
  twoWay: boolean,
  record: CarriedKind | undefined,
  key: string | undefined,
): boolean {
  if (!twoWay) return false;
  if (record === undefined) return key !== undefined;
  return !record.on || record.key !== key;
}

// Whether nothing happened to a row since its kind was last settled, as far as
// its times say: all there is to go by where nothing was agreed for it.
export function fromBefore(
  at: string | undefined,
  record: CarriedKind | undefined,
): boolean {
  return record?.since !== undefined && !laterThan(at, record.since);
}

// Agrees a row as it stood: Marfa's side becomes the row's and the vendor's
// stays, so nothing is sent for what differed then, and the vendor's next change
// to it lands. A field the vendor alone says keeps its mark, to be put back.
export function settleRow(
  kind: Spec,
  row: TaggedRow,
  agreement: Agreement,
  connections: Readonly<
    Record<string, Readonly<Record<string, number | null>>>
  >,
  condition: (key: string, message: string) => void,
  stood: StoodAt = asItStands,
  before: "backup" | "kind" = "kind",
): { next: Agreement; differs: boolean } {
  const { item } = row;
  const own = (field: string) => !mirrors(kind, field, item.properties);
  const changed =
    stood.fieldsUnread === true
      ? []
      : changedInMarfa(
          agreement,
          watchedFields(kind).filter(own),
          item.properties,
        ).filter((field) => !stood.fields.has(field));
  const stoodIn = (field: string) => stood.fields.get(field) ?? item.properties;
  const marfa = { ...agreement.marfa };
  for (const field of [...changed, ...stood.fields.keys()]) {
    const value = mark(held(stoodIn(field), field));
    if (value === "") Reflect.deleteProperty(marfa, field);
    else marfa[field] = value;
  }
  const state = stood.state ?? agreedState(item.state);
  const edits = { ...agreement.unsent };
  // A row with nothing agreed holds no edit of a person's to tell apart.
  if (Object.keys(agreement.marfa).length > 0)
    for (const field of changed)
      edits[field] = { mark: unsentMark(kind, item, field) };
  // Without the time that would send a status from before.
  const unsent = Object.fromEntries(
    Object.entries(
      unsentEdits(kind, item, { ...agreement, unsent: edits }),
    ).map(([field, { mark, place, before: first = before }]) => [
      field,
      // One that a later beginning settles again is still of the first.
      { mark, ...(place !== undefined && { place }), before: first },
    ]),
  );
  let next: Agreement = { ...agreement, marfa, state, unsent };
  for (const key of [
    "waiting",
    "refused",
    "declined",
    "made",
    "theirs",
    "moved",
    "copying",
    "statusWrite",
    "writing",
    "sent",
    "edges",
    "restoredWith",
    ...(state === "trashed" ? [] : (["beforeBin"] as const)),
  ] as const)
    Reflect.deleteProperty(next, key);
  const waiting = Object.entries(agreement.waiting ?? {}).filter(
    ([key]) => key === connectKey || (!key.startsWith("@") && !own(key)),
  );
  if (waiting.length > 0) next.waiting = Object.fromEntries(waiting);
  // A row that expired, was restored and was binned by hand reads as trashed
  // all along.
  if (
    state !== agreement.state ||
    (agreement.stateBy === "cascade" && chosenTrash(item))
  ) {
    Reflect.deleteProperty(next, "stateBy");
    Reflect.deleteProperty(next, "stateAt");
    if (state === "trashed" && unchosenTrash(item)) {
      next.stateBy = "cascade";
      next.stateAt = item.updated_at;
    }
  }
  const status = kind.fieldMap?.statusField() ?? kind.statusField;
  if (agreement.paired !== undefined && status !== undefined) {
    const { type } = agreement.paired;
    const vendor = lastVendorWord(agreement.paired);
    const word = literalOf(stoodIn(status), status);
    // The two sides agreed the vendor's word alone, also where the row's reads as
    // the same one, unless the vendor's has no place or somebody has since
    // written over the row's.
    const theirs = vendorBase(kind, agreement);
    const isKept =
      stood.fields.has(status) ||
      (theirs === null && unsent[status] === undefined);
    next.paired = {
      ...(vendor !== undefined && { vendor }),
      type,
      row: word,
      base: theirs === undefined || isKept ? word : theirs,
    };
  }
  let differs =
    changed.length > 0 ||
    (stood.state === undefined && state !== agreement.state);
  for (const [type, now] of Object.entries(connections)) {
    const standing = stood.connections?.[type] ?? now;
    for (const target of Object.keys(agreement.positions?.[type] ?? {})) {
      const was = agreedPosition(agreement, type, target);
      const position = standing[target] ?? null;
      if (was === undefined || position === was.marfa) continue;
      differs ||= (now[target] ?? null) !== was.marfa;
      next = withPosition(next, type, target, position, was.vendor);
    }
    const targets = Object.keys(standing).sort();
    const was = mark([...(agreement.connections?.[type] ?? [])].sort());
    if (was === mark(targets)) continue;
    differs ||= was !== mark(Object.keys(now).sort());
    next = withConnections(
      next,
      type,
      targets,
      vendorConnections(agreement, type) ?? [],
    );
  }
  if (kind.tags?.sends !== true || stood.tagsWritten) return { next, differs };
  const tagged = stood.tagged ?? row;
  const tags = apartTags(kind.tags, agreement.tags, {
    tags: new Set(carriedTags(tagged, kind.tags)),
    favorite: tagged.tags.includes(favoriteTag),
  });
  differs ||= (tags.untaken ?? []).length > 0;
  Reflect.deleteProperty(next, "tags");
  const fitted = fitTags(item.id, next, tags, condition);
  if (fitted !== undefined) return { next: fitted, differs };
  condition(...tagsUnkept(item.id));
  // Both sides stand as they are whenever the tags are next settled.
  const standing = {
    epoch: tags.epoch,
    adopt: { parts: ["tags", "favorite"] },
    due: true,
  } satisfies AgreedTags;
  return {
    next: fitTags(item.id, next, standing, condition) ?? next,
    differs,
  };
}
