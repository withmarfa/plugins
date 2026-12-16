import { createHash } from "node:crypto";
import {
  LinkTaken,
  Refused,
  Unreachable,
  type Change,
  type Deleting,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
} from "@withmarfa/connector";
import { plainPassage, readwisePassageLimit } from "./display.js";
import type { Query } from "./export-client.js";
import type { Highlight } from "./export.js";
import type { HighlightDetail, NewHighlight } from "./highlights-client.js";
import { ReadFailed } from "./http.js";
import { colorFields, identity, properties, webUrl } from "./mapping.js";
import {
  linkOf,
  readwiseId,
  refuseLongTags,
  text,
  type OutboundContext,
  type Vendor,
} from "./outbound-vendor.js";
import { ownSourceType, sentSource } from "./own-source.js";
import {
  isReaderManaged,
  mapReaderHighlight,
  readerIdentity,
  type ReaderDocument,
} from "./reader.js";
import type { ReaderBody } from "./reader/reader-write-client.js";
import { linkSource } from "./source-outbound.js";
import { WriteRefused } from "./write-http.js";

const excerptOf = "excerpt-of";
const written = ["text", "note", "color"] as const;
type Written = (typeof written)[number];

/** The source the highlight sits under: a create is told of it, anything else names it as the agreed placement. */
function sourceOf(change: Change): Item | undefined {
  return (
    change.connections?.[excerptOf]?.added[0] ??
    change.placement?.[excerptOf]?.[0]
  );
}

interface Identities {
  reader: string | undefined;
  highlights: number | undefined;
}
function identitiesOf(change: Change): Identities {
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

const gone = (api: string) =>
  new Refused(
    `${api} no longer has this highlight, so the change stays in Marfa`,
  );

function refuseLong(item: Item, field: Written): void {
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

const replacedLimit = 3;

/** The digests of the values Marfa replaced at Readwise, with these added: the last few of each field. */
function replacedWith(
  item: Item,
  values: Partial<Record<Written, string>>,
): string[] | undefined {
  const held: unknown = item.properties["readwise_replaced"];
  let digests = Array.isArray(held)
    ? held.filter((one): one is string => typeof one === "string")
    : [];
  for (const [field, value] of Object.entries(values)) {
    const digest = `${field}:${createHash("sha256").update(value.trim()).digest("hex").slice(0, 12)}`;
    digests = [...digests.filter((one) => one !== digest), digest];
    const own = digests.filter((one) => one.startsWith(`${field}:`));
    digests = digests.filter(
      (one) => !own.slice(0, -replacedLimit).includes(one),
    );
  }
  return digests.length === 0 ? undefined : digests;
}

/** No API sets a favorite, so a highlight just made is none, and one an edit would change stays as it was. */
function favoriteOf({ kind, favorite }: Change): Pick<Entry, "favorite"> {
  return favorite === undefined
    ? {}
    : { favorite: kind === "updated" && !favorite };
}

/** The row as Readwise now holds the highlight. */
function readwiseAnswer(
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

async function readerHighlight(
  id: string,
  { reader }: Vendor,
): Promise<ReaderDocument | undefined> {
  const document = await reader.document(id);
  if (document !== undefined && document.category !== "highlight")
    throw new Refused("Reader holds something else under this highlight's ID");
  return document;
}

async function sendToReader(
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

const colorWaits = () =>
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
function readerAnswer(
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

type Try =
  | { api: "Reader"; body: { parent_id: string; content: string } }
  | { api: "Readwise"; body: NewHighlight };
interface Create {
  op: "create";
  since: string;
  tries: Try[];
}
// Saved only once the row is linked, so a trash that finds it deletes what this row made or took and nothing else.
type Fill = { op: "fill"; since: string } & (
  { api: "Reader"; id: string } | { api: "Readwise"; id: number }
);
type Step = Create | Fill;

function stepOf(request: JsonValue): Step | undefined {
  const saved = request as { op?: unknown } | null;
  return saved?.op === "create" || saved?.op === "fill"
    ? (saved as Step)
    : undefined;
}

const passageOf = ({ api, body }: Try): string =>
  plainPassage(api === "Reader" ? body.content : body.text);

/** What a saved create says of its highlight: the passage sent while nothing is known of the answer, then the link it was given. */
export function sentHighlight(
  request: JsonValue,
  account: string,
): { passage?: string; link?: string } | undefined {
  const step = stepOf(request);
  if (step === undefined) return undefined;
  if (step.op === "fill")
    return {
      link:
        step.api === "Reader"
          ? readerIdentity(account, "highlight", step.id)
          : identity(account, "highlight", step.id),
    };
  const [sent] = step.tries;
  return sent && { passage: passageOf(sent) };
}

const locationTypes = [
  "page",
  "location",
  "none",
  "order",
  "offset",
  "time_offset",
];

/** Where the highlight can be made, in the order to try: in Reader under its document, then in a source of Marfa's own. */
function triesFor(change: Change, kept: string | undefined): Try[] {
  const { item } = change;
  refuseLong(item, "note");
  refuseLongTags(change);
  const { properties: row } = item;
  const source = sourceOf(change);
  const files: unknown = row["reader_text_files"];
  // The row of a passage over Marfa's limit holds a line in its place.
  const replaced =
    Array.isArray(files) &&
    files.some((key) => String(key).includes(":text:text:"));
  const passage = replaced ? "" : text(item, "text").trim();
  const fits = (value: string) =>
    value !== "" && value.length <= readwisePassageLimit;
  const tries: Try[] = [];
  const parent =
    text(item, "reader_parent_id") ||
    (source?.properties["readwise_source"] === "reader" ||
    (source && isReaderManaged(source.type, source.properties))
      ? text(source, "reader_id") || text(source, "external_id")
      : "");
  if (parent !== "" && (row["readwise_source"] ?? "reader") === "reader") {
    const passages = new Set([
      text(item, "reader_passage") || (kept ?? ""),
      // Ahead of the text, which an edit can have cut to another passage Reader would find.
      plainPassage(text(item, "readwise_text")),
      passage,
      plainPassage(passage),
    ]);
    for (const content of passages)
      if (fits(content))
        tries.push({ api: "Reader", body: { parent_id: parent, content } });
  }
  if (source !== undefined && fits(passage)) {
    const type = text(item, "location_type");
    const located =
      typeof row["location"] === "number" && locationTypes.includes(type);
    tries.push({
      api: "Readwise",
      body: {
        text: passage,
        ...sentSource(source),
        source_type: ownSourceType,
        ...(located && {
          location: row["location"] as number,
          location_type: type,
        }),
        highlighted_at: text(item, "highlighted_at") || item.occurred_at,
      },
    });
  }
  if (tries.length > 0) return tries;
  refuseLong(item, "text");
  throw new Refused(
    replaced
      ? "The passage is longer than Readwise takes"
      : passage === ""
        ? "Readwise does not take a highlight without text"
        : "Connect the highlight to its source first, since Readwise keeps every highlight in one",
  );
}

const alreadyHeld = () =>
  new Refused(
    "Readwise already has a highlight of this text in this source, and a source keeps one of each, so this one stays in Marfa",
  );

async function everyPage<Asked, Result>(
  from: {
    page(
      query: Asked,
    ): Promise<{ results: Result[]; nextPageCursor: string | null }>;
  },
  query: Asked,
): Promise<Result[]> {
  const seen = new Set<string>();
  const results: Result[] = [];
  for (let next = query; ;) {
    const got = await from.page(next);
    results.push(...got.results);
    const cursor = got.nextPageCursor;
    if (cursor === null) return results;
    if (seen.has(cursor)) throw new ReadFailed("Readwise repeated a cursor");
    seen.add(cursor);
    next = { ...query, cursor };
  }
}

async function findHighlight(
  { highlights }: Vendor,
  query: Query,
  matches: (highlight: Highlight) => boolean,
): Promise<Highlight | undefined> {
  const sources = await everyPage(highlights, query);
  return sources
    .flatMap((source) => source.highlights)
    .find((one) => one.is_deleted !== true && matches(one));
}

/** Takes what the create made, or what already stood there, unless it is another row's or holds another note. */
async function take(
  item: Item,
  links: readonly string[],
  theirNote: string | null | undefined,
  context: OutboundContext,
): Promise<void> {
  const own = text(item, "note").trim();
  const theirs = (theirNote ?? "").trim();
  if (own !== "" && theirs !== "" && own !== theirs) throw alreadyHeld();
  try {
    for (const link of links) await context.setLink(item, link);
  } catch (error) {
    if (error instanceof LinkTaken) throw alreadyHeld();
    throw error;
  }
}

async function send(
  attempt: Try,
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<Fill> {
  const { item } = change;
  const { account } = vendor.config;
  const since = new Date().toISOString();
  if (attempt.api === "Reader") {
    const { id, made } = await vendor.reader.save(attempt.body);
    const links = [readerIdentity(account, "highlight", id)];
    let note: string | null | undefined;
    if (!made) {
      note = (await readerHighlight(id, vendor))?.notes;
      // With Reader off, the row that holds it is linked by its Highlights ID.
      const sourceId = readwiseId(sourceOf(change));
      const exported =
        sourceId === undefined
          ? undefined
          : await findHighlight(
              vendor,
              { sourceId },
              (one) => one.external_id === id,
            );
      if (exported !== undefined)
        links.unshift(identity(account, "highlight", exported.id));
    }
    await take(item, links, note, context);
    return { op: "fill", api: "Reader", id, since };
  }
  const { sourceId, made } = await vendor.highlights.create(attempt.body);
  let id = made;
  let note: string | null | undefined;
  if (id === undefined) {
    const held = await findHighlight(
      vendor,
      { sourceId },
      (one) => one.text?.trim() === attempt.body.text,
    );
    if (held === undefined) throw alreadyHeld();
    ({ id, note } = held);
  }
  await take(item, [identity(account, "highlight", id)], note, context);
  return { op: "fill", api: "Readwise", id, since };
}

/** The kit writes none of a remake's answer to the row, so this says what the row still holds, and the next read corrects what names the highlight. */
function remadeAnswer(item: Item, answer: Entry): Entry {
  const held = { ...item.properties };
  for (const field of [...written, "readwise_color"])
    held[field] = answer.properties[field];
  return { ...answer, properties: properties(held) };
}

function wantedColor(item: Item): string | undefined {
  const other = text(item, "readwise_color");
  return (
    text(item, "color") ||
    // A color Marfa has no name for is kept beside an empty `color`.
    (colorFields(other).color === undefined ? other : "") ||
    undefined
  );
}

async function fillInReadwise(
  id: number,
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<Entry> {
  const { item } = change;
  const before = await vendor.highlights.highlight(id);
  if (before === undefined) throw gone("Readwise");
  const source = sourceOf(change);
  if (source !== undefined)
    await linkSource(source, before.book_id, context, vendor);
  const wanted = {
    note: text(item, "note").trim(),
    color: wantedColor(item) ?? "",
    url: webUrl(text(item, "url")) ?? "",
  };
  const changes = Object.fromEntries(
    Object.entries(wanted).filter(
      ([field, value]) =>
        value !== "" && value !== before[field as keyof typeof wanted],
    ),
  );
  const after =
    Object.keys(changes).length > 0
      ? await vendor.highlights.update(id, changes)
      : before;
  const tags =
    change.tags &&
    (await vendor.highlights.retag("highlights", id, change.tags));
  const { account } = vendor.config;
  const link = identity(account, "highlight", id);
  const answer = readwiseAnswer(
    change,
    after,
    {
      canonical_key: link,
      account,
      readwise_id: String(id),
      readwise_source_id: String(after.book_id),
      readwise_source: ownSourceType,
      url: webUrl(after.url),
    },
    tags,
  );
  return {
    ...answer,
    source_id: item.source_id ?? link,
  };
}

const dayMs = 24 * 60 * 60 * 1000;
const overlapMs = 5 * 60 * 1000;

async function fillInReader(
  step: Extract<Fill, { api: "Reader" }>,
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<Entry | undefined> {
  const { item } = change;
  const before = await readerHighlight(step.id, vendor);
  if (before === undefined) throw gone("Reader");
  const note = text(item, "note").trim();
  const document = await sendToReader(
    before,
    note === "" ? undefined : note,
    change,
    vendor,
  );
  const color = wantedColor(item);
  let colored = false;
  if (color !== undefined) {
    const sourceId = readwiseId(sourceOf(change));
    const since = Date.parse(step.since);
    const found = await findHighlight(
      vendor,
      sourceId === undefined
        ? { updatedAfter: new Date(since - overlapMs).toISOString() }
        : { sourceId },
      (one) => one.external_id === step.id,
    );
    if (found !== undefined) {
      if (found.color !== color)
        await vendor.highlights.update(found.id, { color });
      colored = true;
    } else if (Date.now() - since < dayMs) throw colorWaits();
    else
      context.log.condition(
        `readwise:color:${item.id}`,
        "Readwise never passed this highlight on from Reader, so its color stays in Marfa",
      );
  }
  const held = { ...item.properties };
  for (const field of [
    "text",
    "canonical_key",
    "readwise_id",
    "readwise_color",
  ])
    Reflect.deleteProperty(held, field);
  const answer = readerAnswer(change, document, vendor, {
    ...held,
    ...(colored && { readwise_color: color }),
  });
  if (
    answer !== undefined &&
    document.content !== text(item, "text") &&
    (document.content?.length ?? 0) <= readwisePassageLimit
  )
    answer.properties = {
      ...answer.properties,
      reader_passage: document.content,
    };
  delete answer?.connections;
  return answer;
}

/** Makes the highlight one journaled step at a time, each safe to repeat: the bare passage, the row's link, then the rest of it. */
export async function createHighlight(
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
  remake = false,
): Promise<Entry | undefined> {
  const { id } = change.item;
  const journal = (
    from: OutboundIntent | undefined,
    to: Step,
  ): Promise<OutboundIntent> => {
    const next = { request: to as unknown as JsonValue, baseline: null };
    return from === undefined
      ? context.outbound.save(change, next)
      : context.outbound.advance(id, from.token, next);
  };
  const found = context.outbound.get(id);
  const saved = found && stepOf(found.request);
  let step: Step = saved ?? {
    op: "create",
    since: new Date().toISOString(),
    tries: triesFor(change, passagesIn(context).get(id)),
  };
  let held =
    found === undefined || saved === undefined
      ? await journal(found, step)
      : found;
  if (held.requestNotApplied === true)
    await context.outbound.prepareRetry(id, held.token);
  while (step.op === "create") {
    const [attempt, ...rest]: Try[] = step.tries;
    if (attempt === undefined)
      throw new Refused("Readwise did not take this highlight");
    let next: Step;
    try {
      next = await send(attempt, change, context, vendor);
    } catch (error) {
      if (!(error instanceof WriteRefused) || rest.length === 0) throw error;
      next = { ...step, tries: rest };
    }
    held = await journal(held, next);
    if (next.op === "fill") remember(takenKey, String(next.id), context);
    step = next;
  }
  const answer =
    step.api === "Reader"
      ? await fillInReader(step, change, context, vendor)
      : await fillInReadwise(step.id, change, context, vendor);
  await context.outbound.acknowledge(
    id,
    held.token,
    remake && answer !== undefined ? remadeAnswer(change.item, answer) : answer,
  );
  return answer;
}

/** False where the highlight still stands, so the restore has nothing to make. */
export async function remakeHighlight(
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<boolean> {
  if (context.outbound.get(change.item.id) === undefined) {
    const { reader, highlights } = identitiesOf(change);
    const standing =
      reader !== undefined
        ? await readerHighlight(reader, vendor)
        : highlights !== undefined
          ? await vendor.highlights.highlight(highlights)
          : undefined;
    if (standing !== undefined) return false;
  }
  await createHighlight(change, context, vendor, true);
  dropPassage(change.item.id, context);
  return true;
}

const passagesKey = "passages";
const passagesLimit = 64_000;
function passagesIn(context: OutboundContext): Map<string, string> {
  return new Map(
    (context.state.get(passagesKey) ?? []) as [row: string, passage: string][],
  );
}

// Reader marks a document only by a passage it holds, which a row edited in Marfa may not have.
async function keepPassage(
  { item }: Change,
  { reader, highlights }: Identities,
  context: OutboundContext,
  vendor: Vendor,
): Promise<void> {
  if (reader === undefined || text(item, "reader_passage") !== "") return;
  const standing =
    highlights === undefined
      ? (await readerHighlight(reader, vendor))?.content
      : (await vendor.highlights.highlight(highlights))?.text;
  const passage = plainPassage(standing ?? "");
  const held = ["readwise_text", "text"].map((field) =>
    plainPassage(text(item, field)),
  );
  if (passage === "" || held.includes(passage)) return;
  const kept = [...passagesIn(context).set(item.id, passage)];
  while (JSON.stringify(kept).length > passagesLimit) kept.shift();
  context.state.set(passagesKey, kept);
}

function dropPassage(id: string, context: OutboundContext): void {
  const kept = passagesIn(context);
  if (kept.delete(id)) context.state.set(passagesKey, [...kept]);
}

const deletedKey = "deleted";
const takenKey = "taken";
const rememberedLimit = 1_000;
function remembered(
  key: string,
  { state }: Pick<OutboundContext, "state">,
): string[] {
  return (state.get(key) ?? []) as string[];
}
export const deletedIds = (context: Pick<OutboundContext, "state">): string[] =>
  remembered(deletedKey, context);
function remember(key: string, id: string, context: OutboundContext): void {
  context.state.set(
    key,
    [...remembered(key, context), id].slice(-rememberedLimit),
  );
}

function pendingStep(
  change: Change,
  context: OutboundContext,
): Step | undefined {
  const pending = context.outbound.get(change.item.id);
  return pending?.acknowledged === false ? stepOf(pending.request) : undefined;
}

function doomed(change: Change, context: OutboundContext): Identities {
  const step = pendingStep(change, context);
  if (step?.op !== "fill") return identitiesOf(change);
  return step.api === "Reader"
    ? { reader: step.id, highlights: undefined }
    : { reader: undefined, highlights: step.id };
}

// Only the first try can have made anything, since the API refused any before it.
async function unanswered(
  { tries: [sent], since }: Create,
  context: OutboundContext,
  { highlights, reader }: Vendor,
): Promise<Identities> {
  const none = { reader: undefined, highlights: undefined };
  if (sent === undefined) return none;
  const start = Date.parse(since);
  const passage = passageOf(sent);
  const known = [...deletedIds(context), ...remembered(takenKey, context)];
  const query = { updatedAfter: new Date(start - overlapMs).toISOString() };
  const inReader = sent.api === "Reader";
  const standing = inReader
    ? (await everyPage(reader, { ...query, category: "highlight" }))
        .filter(({ parent_id }) => parent_id === sent.body.parent_id)
        .map((one) => ({ ...one, text: one.content }))
    : (await everyPage(highlights, query))
        .filter(({ source }) => source === ownSourceType)
        .flatMap((source) => source.highlights)
        .filter((one) => one.is_deleted !== true);
  const madeAt = (one: { created_at?: string | null }) =>
    Date.parse(one.created_at ?? "");
  const found = standing.filter(
    (one) =>
      plainPassage(one.text ?? "") === passage &&
      !known.includes(String(one.id)) &&
      !(madeAt(one) < start - overlapMs),
  );
  const [one] = found;
  if (one === undefined) return none;
  // Only Marfa writes to its own sources, but the person can mark the same passage in Reader.
  if (found.length > 1 || (inReader && !(madeAt(one) >= start)))
    throw new Unreachable(
      `${sent.api} has a highlight of this text that this one may have made or that may be yours, so it is not deleted. Delete it there, or restore this one to keep it`,
    );
  return inReader
    ? { ...none, reader: String(one.id) }
    : { ...none, highlights: Number(one.id) };
}

const doomedId = ({ reader, highlights }: Identities) =>
  reader ?? (highlights === undefined ? undefined : String(highlights));

/** Deletes the highlight once: a purge after its trash was carried sends nothing. */
export async function deleteHighlight(
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<void> {
  const step = pendingStep(change, context);
  const { reader, highlights } =
    step?.op === "create"
      ? await unanswered(step, context, vendor)
      : doomed(change, context);
  const id = doomedId({ reader, highlights });
  const pending = context.outbound.get(change.item.id);
  if (id !== undefined && !deletedIds(context).includes(id)) {
    if (change.kind === "trashed")
      await keepPassage(change, { reader, highlights }, context, vendor);
    if (reader !== undefined) await vendor.reader.delete(reader);
    else if (highlights !== undefined)
      await vendor.highlights.remove(highlights);
    remember(deletedKey, id, context);
  }
  if (change.kind === "purged") dropPassage(change.item.id, context);
  if (pending?.acknowledged === false)
    await context.outbound.acknowledge(change.item.id, pending.token);
}

export function highlightDeletes(
  changes: readonly Change[],
  context: OutboundContext,
): Deleting[] {
  const deleted = new Set(deletedIds(context));
  const deletes = new Map<string, Deleting>();
  for (const change of changes) {
    const id = doomedId(doomed(change, context));
    if (
      id !== undefined &&
      !deleted.has(id) &&
      change.item.trashed_by_cascade !== true
    )
      deletes.set(id, {
        id: `highlight:${id}`,
        trashed: change.kind === "trashed",
      });
  }
  return [...deletes.values()];
}
