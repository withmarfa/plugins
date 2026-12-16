import {
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
} from "@withmarfa/connector";
import { readwisePassageLimit } from "./display.js";
import type { HighlightDetail } from "./highlights-client.js";
import { colorFields, properties } from "./mapping.js";
import {
  linkOf,
  readwiseId,
  refuseLongTags,
  text,
  type Vendor,
} from "./outbound-vendor.js";
import {
  isReaderManaged,
  mapReaderHighlight,
  type ReaderDocument,
} from "./reader.js";
import type { ReaderBody } from "./reader/reader-write-client.js";
import { replacedWith, written, type Written } from "./replaced.js";

const excerptOf = "excerpt-of";

/** The source the highlight sits under: a create is told of it, anything else names it as the agreed placement. */
export function sourceOf(change: Change): Item | undefined {
  return (
    change.connections?.[excerptOf]?.added[0] ??
    change.placement?.[excerptOf]?.[0]
  );
}

export interface Identities {
  reader: string | undefined;
  highlights: number | undefined;
}
export function identitiesOf(change: Change): Identities {
  const { item } = change;
  const link = text(item, "canonical_key") || (item.source_id ?? "");
  const [, api, id = ""] = /:(reader-)?highlight:(.+)$/.exec(link) ?? [];
  const named = readwiseId(item);
  if (api !== undefined) return { reader: id, highlights: named };
  const highlights = id === "" ? named : Number(id);
  const external = text(item, "external_id");
  const origin =
    item.properties["readwise_source"] ??
    sourceOf(change)?.properties["readwise_source"] ??
    // A purge can come without the source, which leaves only the address to tell.
    (text(item, "url") === `https://read.readwise.io/read/${external}`
      ? "reader"
      : undefined);
  return {
    // Until a highlight made again is next read, only its link names it: the other IDs are the deleted one's.
    reader:
      (origin === "reader" && highlights === named ? external : "") ||
      undefined,
    highlights,
  };
}

export const gone = (api: string) =>
  new Refused(
    `${api} no longer has this highlight, so the change stays in Marfa`,
  );

export function refuseLong(item: Item, field: Written): void {
  if (text(item, field).trim().length > readwisePassageLimit)
    throw new Refused(
      `Readwise takes a highlight's ${field} up to ${String(readwisePassageLimit)} characters`,
    );
}

function wantedOf({ item, changed }: Change): Partial<Record<Written, string>> {
  const wanted: Partial<Record<Written, string>> = {};
  for (const field of written)
    if (changed.has(field)) wanted[field] = text(item, field).trim();
  if (wanted.text !== undefined) {
    if (wanted.text === "")
      throw new Refused("Readwise does not take a highlight without text");
    refuseLong(item, "text");
  }
  if (wanted.note !== undefined) refuseLong(item, "note");
  return wanted;
}

/** No API sets a favorite, so a highlight just made is none, and one an edit would change stays as it was. */
function favoriteOf({ kind, favorite }: Change): Pick<Entry, "favorite"> {
  return favorite === undefined
    ? {}
    : { favorite: kind === "updated" && !favorite };
}

/** The row as Readwise now holds the highlight. */
export function readwiseAnswer(
  change: Change,
  detail: HighlightDetail,
  more: Readonly<Record<string, unknown>>,
  tags: readonly string[] | undefined,
): Entry {
  const { item } = change;
  return {
    source_id: linkOf(item),
    properties: properties({
      ...item.properties,
      text: detail.text,
      note: detail.note,
      ...colorFields(detail.color),
      ...more,
    }),
    ...(tags !== undefined && { tags }),
    ...favoriteOf(change),
  };
}

async function updateInReadwise(
  change: Change,
  id: number,
  { highlights }: Vendor,
): Promise<Entry> {
  const wanted = wantedOf(change);
  const before = await highlights.highlight(id);
  if (before === undefined) throw gone("Readwise");
  const changes: Partial<Record<Written, string>> = {};
  const replaced: Partial<Record<Written, string>> = {};
  for (const [name, value] of Object.entries(wanted)) {
    const field = name as Written;
    const differs = before[field].trim() !== value;
    if (differs) changes[field] = value;
    // Where Readwise already holds the edit, an earlier send lost its answer and replaced what was agreed.
    const agreed = change.agreed?.[field];
    const old = differs ? before[field] : agreed;
    if (typeof old === "string" && old.trim() !== "" && old.trim() !== value)
      replaced[field] = old;
  }
  const after =
    Object.keys(changes).length > 0
      ? await highlights.update(id, changes)
      : before;
  const tags =
    change.tags && (await highlights.retag("highlights", id, change.tags));
  return readwiseAnswer(
    change,
    after,
    { readwise_replaced: replacedWith(change.item, replaced) },
    tags,
  );
}

export async function readerHighlight(
  id: string,
  { reader }: Vendor,
): Promise<ReaderDocument | undefined> {
  const document = await reader.document(id);
  if (document !== undefined && document.category !== "highlight")
    throw new Refused("Reader holds something else under this highlight's ID");
  return document;
}

export async function sendToReader(
  before: ReaderDocument,
  note: string | undefined,
  change: Change,
  vendor: Vendor,
): Promise<ReaderDocument> {
  const body: ReaderBody = {};
  if (note !== undefined && note !== (before.notes ?? "").trim())
    body["notes"] = note;
  if (change.tags !== undefined) {
    const held = Object.keys(before.tags ?? {});
    const removed = new Set(change.tags.removed);
    const tags = new Set([
      ...held.filter((tag) => !removed.has(tag)),
      ...change.tags.added.map((tag) => tag.trim()),
    ]);
    if (tags.size !== held.length || !held.every((tag) => tags.has(tag)))
      body["tags"] = [...tags];
  }
  if (Object.keys(body).length === 0) return before;
  await vendor.reader.update(before.id, body);
  const after = await readerHighlight(before.id, vendor);
  if (after === undefined) throw gone("Reader");
  return after;
}

export const colorWaits = () =>
  new Unreachable(
    "Readwise has not yet passed this highlight on from Reader, so its color is sent on a later run",
  );

async function updateInReader(
  change: Change,
  id: string,
  vendor: Vendor,
): Promise<Entry | undefined> {
  const { item } = change;
  const wanted = wantedOf(change);
  const before = await readerHighlight(id, vendor);
  if (before === undefined) throw gone("Reader");
  const document = await sendToReader(before, wanted.note, change, vendor);
  const known = readwiseId(item);
  let detail: HighlightDetail | undefined;
  if (wanted.color !== undefined) {
    detail =
      known === undefined
        ? undefined
        : await vendor.highlights.highlight(known);
    if (detail === undefined) throw colorWaits();
    if (detail.color !== wanted.color)
      detail = await vendor.highlights.update(detail.id, {
        color: wanted.color,
      });
  }
  if (isReaderManaged(item.type, item.properties))
    return readerAnswer(change, document, vendor, {
      ...item.properties,
      ...(detail !== undefined && { readwise_color: detail.color }),
    });
  detail ??=
    known === undefined ? undefined : await vendor.highlights.highlight(known);
  return (
    detail &&
    readwiseAnswer(
      change,
      { ...detail, note: document.notes ?? "" },
      {},
      change.tags && Object.keys(document.tags ?? {}),
    )
  );
}

/** Undefined where the highlight holds more than a row takes, so what was sent is agreed as it was sent. */
export function readerAnswer(
  change: Change,
  document: ReaderDocument,
  { config }: Vendor,
  held: Readonly<Record<string, unknown>>,
): Entry | undefined {
  const { item } = change;
  const { entry, textFiles } = mapReaderHighlight(config.account, document, {
    ...(item.source_id != null && { sourceId: item.source_id }),
    properties: held,
  });
  if (textFiles.length > 0) return undefined;
  return { ...entry, ...favoriteOf(change) };
}

export async function updateHighlight(
  change: Change,
  vendor: Vendor,
): Promise<Entry | undefined> {
  if (
    !written.some((field) => change.changed.has(field)) &&
    change.tags === undefined &&
    change.favorite === undefined
  )
    return undefined;
  refuseLongTags(change);
  const { reader, highlights } = identitiesOf(change);
  if (reader !== undefined) return updateInReader(change, reader, vendor);
  if (highlights === undefined)
    throw new Refused("This highlight names nothing at Readwise to change");
  return updateInReadwise(change, highlights, vendor);
}
