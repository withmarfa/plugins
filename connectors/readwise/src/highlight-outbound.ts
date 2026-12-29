import { isDeepStrictEqual } from "node:util";
import {
  Declined,
  Refused,
  Unreachable,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
} from "@withmarfa/connector";
import { readwisePassageLimit } from "./display.js";
import { everyPage } from "./highlight-create.js";
import type { HighlightDetail } from "./highlights-client.js";
import { ReadFailed } from "./http.js";
import { colorFields, properties } from "./mapping.js";
import {
  linkOf,
  readwiseId,
  refuseLongTags,
  text,
  type OutboundContext,
  type Vendor,
} from "./outbound-vendor.js";
import {
  isReaderManaged,
  mapReaderHighlight,
  validId,
  type ReaderDocument,
} from "./reader.js";
import { exportIdOf } from "./reader/identity.js";
import type { ReaderBody } from "./reader/reader-write-client.js";
import { withReadBack } from "./read-back.js";
import { digestOf, replacedWith, written, type Written } from "./replaced.js";
import type { ReturnedState } from "./returned.js";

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
export const none: Identities = { reader: undefined, highlights: undefined };

/** The highlight the row's link names: the kit gives only the link agreed for that row, and Marfa copies every other field into a conflicted copy. */
export function identitiesOf({ item }: Change): Identities {
  const [, api, id] =
    /:(reader-)?highlight:(.+)$/.exec(text(item, "canonical_key")) ?? [];
  if (id === undefined) return none;
  const named = readwiseId(item);
  if (api !== undefined)
    return {
      reader: id,
      // A copy with a highlight of its own can still hold the IDs of its original.
      highlights: text(item, "external_id") === id ? named : undefined,
    };
  const highlights = Number(id);
  return {
    // Until a highlight made again is next read, only its link names it: the other IDs are the deleted one's.
    reader:
      (item.properties["readwise_source"] === "reader" && highlights === named
        ? text(item, "external_id")
        : "") || undefined,
    highlights,
  };
}

/** The live highlight the source sent in place of the one a row names, where it has. */
export async function sentAgain(
  id: number | undefined,
  { state }: OutboundContext,
  { highlights }: Vendor,
): Promise<HighlightDetail | undefined> {
  const { returned = [] } = (state.get("export") ?? {}) as ReturnedState;
  for (const [sent, held] of [...returned].reverse()) {
    const standing = held === id ? await highlights.highlight(sent) : undefined;
    if (standing !== undefined) return standing;
  }
  return undefined;
}

/** The Reader ID Readwise gives a highlight, undefined for one that is not from Reader. */
async function readerIdOf(
  id: number,
  context: OutboundContext,
  vendor: Vendor,
): Promise<string | undefined> {
  const detail =
    (await vendor.highlights.highlight(id)) ??
    (await sentAgain(id, context, vendor));
  if (detail === undefined) return undefined;
  const sources = await everyPage(vendor.highlights, {
    sourceId: detail.book_id,
  });
  for (const { source, highlights } of sources)
    for (const one of highlights)
      if (one.id === detail.id)
        return source === "reader" && validId(one.external_id)
          ? one.external_id
          : undefined;
  throw new ReadFailed("Readwise did not list a highlight it has");
}

/** The other rows that go by one of the links, in the bin or not. */
export async function otherHolders(
  item: Item,
  links: readonly string[],
  { inspect }: Pick<OutboundContext, "inspect">,
): Promise<Item[]> {
  if (links.length === 0) return [];
  const { items } = await inspect(item.type, { links });
  return items.filter(({ id }) => id !== item.id);
}

/** The highlight's IDs, from what the connector keeps beside the row, or Readwise itself, where its type says less. */
export async function keptIdentities(
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<Identities> {
  const item = await withReadBack(
    change.item,
    ["readwise_id", "external_id", "readwise_source"],
    context,
  );
  const known = identitiesOf({ ...change, item });
  if (
    known.reader !== undefined ||
    known.highlights === undefined ||
    !["", "reader"].includes(text(item, "readwise_source"))
  )
    return known;
  return {
    ...known,
    reader: await readerIdOf(known.highlights, context, vendor),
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
  // Readwise shows a highlight without a note as one with an empty note.
  const hasNone =
    detail.note === "" &&
    item.properties["note"] === undefined &&
    !change.changed.has("note");
  return {
    source_id: linkOf(item),
    properties: properties({
      ...item.properties,
      text: detail.text,
      ...(!hasNone && { note: detail.note }),
      ...colorFields(detail.color),
      ...more,
    }),
    ...(tags !== undefined && { tags }),
    ...favoriteOf(change),
  };
}

interface Update {
  op: "update";
  before: Partial<Record<Written, string>>;
  replaced: string[];
}

function updateOf(request: JsonValue | undefined): Update | undefined {
  const saved = request as { op?: unknown } | null | undefined;
  return saved?.op === "update" ? (saved as Update) : undefined;
}

const isJournaled = ({ item }: Change, { outbound }: OutboundContext) =>
  updateOf(outbound.get(item.id)?.request) !== undefined;

const overtaken = (api: string) =>
  new Declined(
    `${api} changed this highlight since an edit to it was sent, so the next read settles the two`,
    { leave: true },
  );

interface Sending {
  /** What the edit changes there, less what is as it asks already. */
  changes: Partial<Record<Written, string>>;
  replaced: string[] | undefined;
  intent: OutboundIntent | undefined;
}

/** Journals what the edit replaces before it is sent, since once it lands the service no longer says. */
async function journaled(
  change: Change,
  wanted: Partial<Record<Written, string>>,
  held: Partial<Record<Written, string>>,
  api: string,
  context: OutboundContext,
): Promise<Sending> {
  const { outbound } = context;
  const { item, agreed } = change;
  let intent = outbound.get(item.id);
  const saved = updateOf(intent?.request);
  const there = (field: Written) => held[field] ?? "";
  const fields = Object.keys(wanted) as Written[];
  const differing = fields.filter(
    (field) => there(field).trim() !== wanted[field],
  );
  if (
    saved !== undefined &&
    differing.some((field) => digestOf(there(field)) !== saved.before[field])
  )
    throw overtaken(api);
  // A part that landed while the rest waited shows only in what was agreed.
  const was = (field: Written) => {
    if (differing.includes(field)) return there(field);
    const before = agreed?.[field];
    return typeof before === "string" ? before : "";
  };
  const kept = await withReadBack(item, ["readwise_replaced"], context);
  const replaced =
    saved?.replaced ??
    replacedWith(
      kept,
      Object.fromEntries(
        fields
          .map((field) => [field, was(field)] as const)
          .filter(
            ([field, value]) => !["", wanted[field]].includes(value.trim()),
          ),
      ),
    );
  if (
    intent === undefined &&
    replaced !== undefined &&
    differing.length > 0 &&
    !isDeepStrictEqual(replaced, kept.properties["readwise_replaced"])
  ) {
    const before = Object.fromEntries(
      differing.map((field) => [field, digestOf(there(field))]),
    );
    const request = { op: "update", before, replaced };
    intent = await outbound.save(change, { request, baseline: null });
  }
  if (intent?.requestNotApplied === true)
    await outbound.prepareRetry(item.id, intent.token);
  const changes = Object.fromEntries(
    differing.map((field) => [field, wanted[field]]),
  );
  return { changes, replaced, intent };
}

async function updateInReadwise(
  change: Change,
  id: number,
  context: OutboundContext,
  { highlights }: Vendor,
): Promise<Entry> {
  const { outbound } = context;
  const { item } = change;
  const wanted = wantedOf(change);
  const before = await highlights.highlight(id);
  if (before === undefined)
    throw isJournaled(change, context)
      ? overtaken("Readwise")
      : gone("Readwise");
  const { changes, replaced, intent } = await journaled(
    change,
    wanted,
    before,
    "Readwise",
    context,
  );
  const after =
    Object.keys(changes).length > 0
      ? await highlights.update(id, changes)
      : before;
  const tags =
    change.tags && (await highlights.retag("highlights", id, change.tags));
  const answer = readwiseAnswer(
    change,
    after,
    { readwise_replaced: replaced },
    tags,
  );
  if (intent !== undefined)
    await outbound.acknowledge(item.id, intent.token, answer);
  return answer;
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
  highlights: number | undefined,
  context: OutboundContext,
  vendor: Vendor,
): Promise<Entry | undefined> {
  const { item } = change;
  const wanted = wantedOf(change);
  const before = await readerHighlight(id, vendor);
  const known = highlights ?? (await exportIdOf(item, context));
  let detail =
    known === undefined || wanted.color === undefined
      ? undefined
      : await vendor.highlights.highlight(known);
  const waits = wanted.color !== undefined && detail === undefined;
  if ((before === undefined || waits) && isJournaled(change, context))
    throw overtaken("Reader");
  if (before === undefined) throw gone("Reader");
  if (waits) {
    // Not journaled, since that would keep the row from the read that brings its new ID.
    await sendToReader(before, wanted.note, change, vendor);
    throw colorWaits();
  }
  const { changes, replaced, intent } = await journaled(
    change,
    wanted,
    { note: before.notes ?? "", color: detail?.color ?? "" },
    "Reader",
    context,
  );
  const document = await sendToReader(before, wanted.note, change, vendor);
  if (detail !== undefined && changes.color !== undefined)
    detail = await vendor.highlights.update(detail.id, {
      color: changes.color,
    });
  detail ??=
    known === undefined || isReaderManaged(item.type, item.properties)
      ? undefined
      : await vendor.highlights.highlight(known);
  const answer = answerFromReader(change, document, detail, replaced, vendor);
  if (intent !== undefined)
    await context.outbound.acknowledge(item.id, intent.token, answer);
  return answer;
}

function answerFromReader(
  change: Change,
  document: ReaderDocument,
  detail: HighlightDetail | undefined,
  replaced: string[] | undefined,
  vendor: Vendor,
): Entry | undefined {
  const { item } = change;
  const more = { readwise_replaced: replaced };
  if (isReaderManaged(item.type, item.properties))
    return readerAnswer(change, document, vendor, {
      ...item.properties,
      ...more,
      ...(detail !== undefined && { readwise_color: detail.color }),
    });
  if (detail === undefined)
    return { source_id: linkOf(item), properties: properties(more) };
  return readwiseAnswer(
    change,
    { ...detail, note: document.notes ?? "" },
    more,
    change.tags && Object.keys(document.tags ?? {}),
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
  context: OutboundContext,
  vendor: Vendor,
): Promise<Entry | undefined> {
  const isOutOfBin = change.kind === "restored" && change.was !== "archived";
  if (
    !isOutOfBin &&
    !written.some((field) => change.changed.has(field)) &&
    change.tags === undefined &&
    change.favorite === undefined
  )
    return undefined;
  refuseLongTags(change);
  const { reader, highlights } = await keptIdentities(change, context, vendor);
  if (reader !== undefined)
    return updateInReader(change, reader, highlights, context, vendor);
  if (highlights === undefined)
    throw new Refused("This highlight names nothing at Readwise to change");
  return updateInReadwise(change, highlights, context, vendor);
}
