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
import { nothingDone, type DoneSince } from "./restored.js";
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

// Agrees a row as it stands: Marfa's side becomes the row's and the vendor's
// stays, so nothing is sent for what differs, and the vendor's next change to
// it lands. A field the vendor alone says keeps its mark, to be put back.
export function settleRow(
  kind: Spec,
  row: TaggedRow,
  agreement: Agreement,
  connections: Readonly<
    Record<string, Readonly<Record<string, number | null>>>
  >,
  condition: (key: string, message: string) => void,
  // What was done since, where that is known. `connections` then holds none that
  // was made since.
  done: DoneSince = nothingDone,
  before: "backup" | "kind" = "kind",
): { next: Agreement; differs: boolean } {
  const { item } = row;
  const own = (field: string) => !mirrors(kind, field, item.properties);
  const changed = changedInMarfa(
    agreement,
    watchedFields(kind).filter(own),
    item.properties,
  ).filter((field) => !done.fields.has(field));
  const marfa = { ...agreement.marfa };
  for (const field of changed) {
    const value = mark(held(item.properties, field));
    if (value === "") Reflect.deleteProperty(marfa, field);
    else marfa[field] = value;
  }
  const state = done.state ? agreement.state : agreedState(item.state);
  const edits = { ...agreement.unsent };
  // A row with nothing agreed holds no edit of a person's to tell apart.
  if (Object.keys(agreement.marfa).length > 0)
    for (const field of changed)
      edits[field] = { mark: unsentMark(kind, item, field) };
  // Without the time that would send a status from before.
  const unsent = Object.fromEntries(
    Object.entries(
      unsentEdits(kind, item, { ...agreement, unsent: edits }),
    ).map(([field, edit]) => {
      if (done.fields.has(field)) return [field, edit];
      const from = { ...edit };
      Reflect.deleteProperty(from, "at");
      return [
        field,
        // One that a later beginning settles again is still of the first.
        { ...from, before: edit.before ?? before },
      ];
    }),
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
    (!done.state && agreement.stateBy === "cascade" && chosenTrash(item))
  ) {
    Reflect.deleteProperty(next, "stateBy");
    Reflect.deleteProperty(next, "stateAt");
    if (state === "trashed" && unchosenTrash(item)) {
      next.stateBy = "cascade";
      next.stateAt = item.updated_at;
    }
  }
  const status = kind.fieldMap?.statusField() ?? kind.statusField;
  if (
    agreement.paired !== undefined &&
    status !== undefined &&
    !done.fields.has(status)
  ) {
    const { type } = agreement.paired;
    const vendor = lastVendorWord(agreement.paired);
    const word = literalOf(item.properties, status);
    // One never sent is no word the two sides agreed.
    const agreed =
      unsent[status] === undefined ? word : vendorBase(kind, agreement);
    next.paired = {
      ...(vendor !== undefined && { vendor }),
      type,
      row: word,
      base: agreed === undefined ? word : agreed,
    };
  }
  let differs = changed.length > 0 || state !== agreement.state;
  for (const [type, standing] of Object.entries(connections)) {
    for (const target of Object.keys(agreement.positions?.[type] ?? {})) {
      const was = agreedPosition(agreement, type, target);
      const now = standing[target] ?? null;
      if (was === undefined || now === was.marfa) continue;
      differs = true;
      next = withPosition(next, type, target, now, was.vendor);
    }
    const now = Object.keys(standing).sort();
    const was = agreement.connections?.[type] ?? [];
    if (mark([...was].sort()) === mark(now)) continue;
    differs = true;
    next = withConnections(
      next,
      type,
      now,
      vendorConnections(agreement, type) ?? [],
    );
  }
  if (kind.tags?.sends !== true || done.tags) return { next, differs };
  const tags = apartTags(kind.tags, agreement.tags, {
    tags: new Set(carriedTags(row, kind.tags)),
    favorite: row.tags.includes(favoriteTag),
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
