import {
  LinkTaken,
  Refused,
  type Change,
  type Entry,
  type Item,
  type JsonValue,
  type OutboundIntent,
} from "@withmarfa/connector";
import { sayWhatIsUnknown, withHeld } from "./before-trash.js";
import { plainPassage, readwisePassageLimit } from "./display.js";
import type { Query } from "./export-client.js";
import type { Highlight } from "./export.js";
import type { NewHighlight } from "./highlights-client.js";
import { ReadFailed } from "./http.js";
import { colorFields, identity, properties, webUrl } from "./mapping.js";
import {
  readwiseId,
  refuseLongTags,
  text,
  type OutboundContext,
  type Vendor,
} from "./outbound-vendor.js";
import { ownSourceType, sentSource } from "./own-source.js";
import { readerIdentity, readerIdOf } from "./reader.js";
import { exportIdOf } from "./reader/identity.js";
import type { ReturnedState } from "./returned.js";
import { linkSource } from "./source-outbound.js";
import { written } from "./replaced.js";
import { WriteRefused } from "./write-http.js";
import {
  sourceOf,
  identitiesOf,
  gone,
  refuseLong,
  readwiseAnswer,
  readerHighlight,
  sendToReader,
  colorWaits,
  readerAnswer,
} from "./highlight-outbound.js";
import { remember } from "./highlight-memory.js";

type Try =
  | { api: "Reader"; body: { parent_id: string; content: string } }
  | { api: "Readwise"; body: NewHighlight };
export interface Create {
  op: "create";
  since: string;
  tries: Try[];
}
// Saved only once the row is linked, so a trash that finds it deletes what this row made or took and nothing else.
type Fill = { op: "fill"; since: string } & (
  { api: "Reader"; id: string } | { api: "Readwise"; id: number }
);
export type Step = Create | Fill;

export function stepOf(request: JsonValue): Step | undefined {
  const saved = request as { op?: unknown } | null;
  return saved?.op === "create" || saved?.op === "fill"
    ? (saved as Step)
    : undefined;
}

export const passageOf = ({ api, body }: Try): string =>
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

/** The Reader document a source is, or nothing for a source of another kind. */
function documentOf(source: Item): string {
  return (
    readerIdOf(source.type, source.properties) ??
    (source.properties["readwise_source"] === "reader"
      ? text(source, "external_id")
      : "")
  );
}

/** Where the highlight can be made, in the order to try: in Reader under its document, then in a source of Marfa's own. */
function triesFor(change: Change): Try[] {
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
    text(item, "reader_parent_id") || (source ? documentOf(source) : "");
  if (parent !== "" && (row["readwise_source"] ?? "reader") === "reader") {
    const passages = new Set([
      text(item, "reader_passage"),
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

export async function everyPage<Asked, Result>(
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

const dayMs = 24 * 60 * 60 * 1000;
export const overlapMs = 5 * 60 * 1000;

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

function exportedSource(
  change: Change,
  { state }: OutboundContext,
): number | undefined {
  const source = sourceOf(change);
  return readwiseId(source) ?? (source && exportIdOf(source, state));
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
      const sourceId = exportedSource(change, context);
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
    const sourceId = exportedSource(change, context);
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
  remade?: Change,
): Promise<Entry | undefined> {
  const making = remade ?? change;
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
    tries: triesFor(making),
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
      next = await send(attempt, making, context, vendor);
    } catch (error) {
      if (!(error instanceof WriteRefused) || rest.length === 0) throw error;
      next = { ...step, tries: rest };
    }
    held = await journal(held, next);
    if (next.op === "fill") remember("taken", String(next.id), context);
    step = next;
  }
  const answer =
    step.api === "Reader"
      ? await fillInReader(step, making, context, vendor)
      : await fillInReadwise(step.id, making, context, vendor);
  await context.outbound.acknowledge(
    id,
    held.token,
    remade && answer ? remadeAnswer(change.item, answer) : answer,
  );
  return answer;
}

/** The live highlight the source sent in place of the one a row names, where it has. */
async function sentAgain(
  id: number | undefined,
  { state }: OutboundContext,
  { highlights }: Vendor,
): Promise<number | undefined> {
  const { returned = [] } = (state.get("export") ?? {}) as ReturnedState;
  for (const [sent, held] of [...returned].reverse())
    if (held === id && (await highlights.highlight(sent)) !== undefined)
      return sent;
  return undefined;
}

/** False where the highlight still stands, or its source sent it again, so the restore has nothing to make. */
export async function remakeHighlight(
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<boolean> {
  const { reader, highlights } = identitiesOf(change);
  if (context.outbound.get(change.item.id) === undefined) {
    const standing =
      reader !== undefined
        ? await readerHighlight(reader, vendor)
        : highlights !== undefined
          ? await vendor.highlights.highlight(highlights)
          : undefined;
    if (standing !== undefined) return false;
    const sent = await sentAgain(highlights, context, vendor);
    if (sent !== undefined) {
      const link = identity(vendor.config.account, "highlight", sent);
      await take(change.item, [link], undefined, context);
      return false;
    }
  }
  try {
    await createHighlight(change, context, vendor, withHeld(change, context));
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new Refused(
      `${error.message}; the highlight itself is gone from ${reader === undefined ? "Readwise" : "Reader"}`,
    );
  }
  sayWhatIsUnknown(change, context);
  return true;
}
