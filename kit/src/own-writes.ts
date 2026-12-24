import { at, held, laterThan, mark, type Agreement } from "./agreement.js";
import type { Item } from "./define.js";
import type { Marfa, Version } from "./marfa.js";
import type { Store } from "./store.js";
import type { Seen } from "./watch.js";

// One version of a row: who wrote it, where that is known, and when.
interface Stand {
  readonly version: number;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly at: string;
  readonly writer?: Item["writer"];
}

interface Stands {
  // Newest first, with none missing between them.
  readonly found: readonly Stand[];
  // Nothing changed the row between what its agreement notes and the oldest.
  readonly whole: boolean;
}

function unbroken(stands: readonly Stand[]): readonly Stand[] {
  const gap = stands.findIndex(
    ({ version }, index) =>
      index > 0 && version + 1 !== stands[index - 1]?.version,
  );
  return gap === -1 ? stands : stands.slice(0, gap);
}

function standsInLog({ frames }: Seen, whole: boolean, newest?: Item): Stands {
  const byVersion = new Map<number, Stand>();
  for (const { item } of frames)
    if (!byVersion.has(item.version))
      byVersion.set(item.version, {
        version: item.version,
        properties: item.properties,
        at: item.updated_at,
        ...(item.version === newest?.version && { writer: newest.writer }),
      });
  const all = [...byVersion.values()].reverse();
  const found = unbroken(all);
  return { found, whole: whole && found.length === all.length };
}

// Marfa answers each version as another replaced it, with the time of that.
function standsInHistory(
  row: Item,
  type: string,
  versions: readonly Version[],
): Stands {
  const before = versions.toReversed();
  // A row on another type is read by other names.
  const moved = before.findIndex((version) => version.type !== type);
  const read = moved === -1 ? before : before.slice(0, moved);
  return {
    found: unbroken(
      [row, ...read].map(({ version, properties, writer }, index) => ({
        version,
        properties,
        writer,
        at: read[index]?.created_at ?? row.created_at,
      })),
    ),
    whole: false,
  };
}

// The mark of what the connector last gave the field after its agreement was
// kept. `ask` where only the row's history can say who wrote it.
function unagreedMark(
  field: string,
  agreement: Agreement,
  { found, whole }: Stands,
  keptAt: string | undefined,
  isOwn: (writer: Item["writer"]) => boolean,
): { readonly mark: string } | "ask" | undefined {
  const agreed = at(agreement.marfa, field);
  const noted =
    agreement.waiting?.[field] === undefined
      ? agreed
      : agreement.edited?.[field];
  const marks = found.map(({ properties }) => mark(held(properties, field)));
  if (marks[0] === noted && noted !== agreed) return undefined;
  // Who gave the row the agreed value again, over what is looked for.
  let returned: Stand | undefined;
  for (const [index, stand] of found.entries()) {
    const value = marks[index] ?? "";
    const before = marks[index + 1] ?? (whole ? noted : undefined);
    if (value === before) continue;
    if (!laterThan(stand.at, keptAt)) return undefined;
    if (value === agreed) {
      if (marks.slice(0, index).some((one) => one !== value)) return undefined;
      returned = stand;
      continue;
    }
    if (
      before === undefined ||
      stand.writer === undefined ||
      (returned !== undefined && returned.writer === undefined)
    )
      return "ask";
    if (isOwn(stand.writer))
      return returned !== undefined && isOwn(returned.writer)
        ? undefined
        : { mark: value };
  }
  return undefined;
}

// Both sides held the value as it was written, whatever became of it since.
function agreedOn(
  agreement: Agreement,
  written: ReadonlyMap<string, string>,
): Agreement {
  const next = {
    ...agreement,
    vendor: { ...agreement.vendor },
    marfa: { ...agreement.marfa },
    byHand: (agreement.byHand ?? []).filter((field) => !written.has(field)),
  };
  for (const [field, value] of written)
    for (const side of [next.vendor, next.marfa])
      if (value === "") Reflect.deleteProperty(side, field);
      else side[field] = value;
  for (const key of ["waiting", "edited", "moved", "theirs"] as const) {
    const left = Object.entries(agreement[key] ?? {}).filter(
      ([field]) => !written.has(field),
    );
    Reflect.deleteProperty(next, key);
    if (left.length > 0)
      Object.assign(next, { [key]: Object.fromEntries(left) });
  }
  return next;
}

export interface Written {
  readonly seen: Seen;
  readonly fields: readonly string[];
  // Those of them whose edits the agreement does not note.
  readonly unnoted: ReadonlySet<string> | undefined;
  // The log holds every change since the row's agreement was noted.
  readonly whole: boolean;
}

// A run cut off between a write and its agreement leaves the service's value
// looking like a person's edit. Agrees on each such value, by who wrote it.
export async function agreeOwnWrites(
  rows: ReadonlyMap<string, Written>,
  {
    store,
    marfa,
    isOwn,
  }: {
    readonly store: Store;
    readonly marfa: Marfa;
    readonly isOwn: (writer: Item["writer"]) => boolean;
  },
): Promise<void> {
  const look = (
    id: string,
    fields: readonly string[],
    { found, whole }: Stands,
  ): { written: Map<string, string>; asks: string[] } => {
    const written = new Map<string, string>();
    const asks: string[] = [];
    const agreement = store.get(id);
    if (agreement === undefined) return { written, asks };
    for (const field of fields) {
      const last = unagreedMark(
        field,
        agreement,
        { found, whole: whole && rows.get(id)?.unnoted?.has(field) !== true },
        store.keptAt(id),
        isOwn,
      );
      if (last === "ask") asks.push(field);
      else if (last !== undefined) written.set(field, last.mark);
    }
    return { written, asks };
  };
  const doubtful = new Map(
    [...rows].flatMap(([id, row]) => {
      const { asks } = look(id, row.fields, standsInLog(row.seen, row.whole));
      return asks.length === 0 ? [] : [[id, { ...row, fields: asks }] as const];
    }),
  );
  const binned = (id: string): boolean =>
    doubtful.get(id)?.seen.frames.at(-1)?.item.state === "trashed";
  const ids = [...doubtful.keys()];
  for (const raw of await marfa.withWriters(
    ids.filter((id) => !binned(id)),
    ids.filter(binned),
  )) {
    const row = doubtful.get(raw.id);
    if (row === undefined) continue;
    const { written, asks } = look(
      raw.id,
      row.fields,
      standsInLog(row.seen, row.whole, raw),
    );
    if (asks.length > 0) {
      const item = marfa.seen(raw);
      const history = standsInHistory(
        item,
        raw.type,
        await marfa.versions(raw.id),
      );
      for (const [field, value] of look(raw.id, asks, history).written)
        written.set(field, value);
    }
    const agreement = store.get(raw.id);
    if (agreement !== undefined && written.size > 0)
      store.set(raw.id, agreedOn(agreement, written));
  }
}
