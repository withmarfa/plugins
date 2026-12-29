import {
  Refused,
  Unreachable,
  type Change,
  type Item,
  type JsonValue,
} from "@withmarfa/connector";
import { plainPassage, readwisePassageLimit } from "./display.js";
import { everyPage, passedOn } from "./highlight-create.js";
import {
  readerAnswer,
  readerHighlight,
  readwiseAnswer,
  sentAgain,
  sourceOf,
  type Identities,
} from "./highlight-outbound.js";
import type { HighlightDetail } from "./highlights-client.js";
import { ReadFailed } from "./http.js";
import { colorFields, date, mapSource, properties, webUrl } from "./mapping.js";
import { text, type OutboundContext, type Vendor } from "./outbound-vendor.js";
import {
  foldReaderNotes,
  isReaderManaged,
  type ReaderDocument,
} from "./reader.js";
import { exportIdOf } from "./reader/identity.js";
import { highlightType, sourceType } from "./types.js";

type Fields = Record<string, unknown>;

interface BeforeTrash {
  fields: Fields;
  tags?: string[];
  source?: Fields;
}

const words = {
  text: "text",
  note: "note",
  color: "color",
  readwise_color: "color",
  url: "link",
  location: "location",
  location_type: "location",
  reader_parent_id: "document",
  reader_passage: "original text",
} as const;

const sourceFields = [
  "title",
  "author",
  "category",
  "source_url",
  "readwise_url",
  "readwise_source",
  "readwise_id",
  "external_id",
];

const listed = new Intl.ListFormat("en");

function unsaid(context: OutboundContext) {
  const written = context.written(highlightType.id);
  const source = new Set(context.written(sourceType.id));
  return {
    fields: new Set(
      Object.keys(words).filter(
        (one) => one !== "reader_passage" && !written.includes(one),
      ),
    ),
    tags: !written.some((name) => /^@tags(:|$)/.test(name)),
    source: new Set(sourceFields.filter((field) => !source.has(field))),
  };
}
type Unsaid = ReturnType<typeof unsaid>;

const nothing = ({ fields, tags, source }: Unsaid) =>
  fields.size === 0 && !tags && source.size === 0;

const inWords = (
  fields: Iterable<string>,
  tags: boolean,
  source: boolean,
): string =>
  listed.format(
    new Set([
      ...[...fields].map((one) => words[one as keyof typeof words]),
      ...(tags ? ["tags"] : []),
      ...(source ? ["source"] : []),
    ]),
  );

const only = (values: Fields, names: ReadonlySet<string>): Fields =>
  Object.fromEntries(
    Object.entries(values).filter(
      ([name, value]) => names.has(name) && value !== "",
    ),
  );

const read = new WeakMap<OutboundContext, Map<number, Fields>>();

async function sourceHeld(
  id: number,
  context: OutboundContext,
  { config, highlights }: Vendor,
): Promise<Fields> {
  const known = read.get(context) ?? new Map<number, Fields>();
  read.set(context, known);
  let held = known.get(id);
  if (held === undefined) {
    const [source] = (await highlights.page({ sourceId: id })).results;
    if (source === undefined || source.is_deleted === true)
      throw new ReadFailed("Readwise did not list a highlight's source");
    held = mapSource(config.account, source).properties;
    known.set(id, held);
  }
  return held;
}

const childNotes = new WeakMap<OutboundContext, Promise<ReaderDocument[]>>();

// Reader lists notes by category alone, never by the highlight they sit under (readwise.io/reader_api, read 2026-12-22).
async function noteOf(
  document: ReaderDocument,
  context: OutboundContext,
  { reader }: Vendor,
): Promise<string | null | undefined> {
  if (document.notes !== undefined) return document.notes;
  const listing =
    childNotes.get(context) ?? everyPage(reader, { category: "note" });
  childNotes.set(context, listing);
  const notes = await listing;
  return foldReaderNotes(
    document,
    notes.filter(({ parent_id }) => parent_id === document.id),
  ).note;
}

// A row in the bin takes no ID, so where Reader has the highlight too, Readwise can hold it under one that the row doesn't name.
async function inReadwise(
  change: Change,
  { reader, highlights }: Identities,
  context: OutboundContext,
  vendor: Vendor,
): Promise<HighlightDetail | undefined> {
  const { item } = change;
  const known =
    reader === undefined
      ? highlights
      : ((await exportIdOf(item, context)) ?? highlights);
  const held =
    known === undefined ? undefined : await vendor.highlights.highlight(known);
  if (reader === undefined || held !== undefined) return held;
  const again = await sentAgain(known, context, vendor);
  if (again !== undefined) return again;
  const since = Date.parse(item.created_at);
  const passed = await passedOn(reader, since, change, context, vendor);
  return passed && (await vendor.highlights.highlight(passed.id));
}

export async function keepHeld(
  change: Change,
  identities: Identities,
  context: OutboundContext,
  vendor: Vendor,
): Promise<void> {
  const { item, beforeTrash } = change;
  const { reader } = identities;
  const left = unsaid(context);
  // Reader marks a document only by a passage it holds, which a row edited in Marfa may not have.
  const marks = reader !== undefined && text(item, "reader_passage") === "";
  const detail = await inReadwise(change, identities, context, vendor);
  const isManaged = isReaderManaged(item.type, item.properties);
  const isRenewed =
    reader !== undefined &&
    detail !== undefined &&
    identities.highlights !== undefined &&
    identities.highlights !== detail.id;
  // Reader takes far fewer reads a minute, but Highlights can lag behind it, and its time for a new ID is when it gave that.
  const fromReader =
    reader !== undefined &&
    (detail === undefined || !nothing(left) || isManaged || isRenewed);
  const document = fromReader
    ? await readerHighlight(reader, vendor)
    : undefined;
  // Gone already, as after a delete whose answer was lost, so what was kept then stands.
  if ((fromReader ? document : detail) === undefined) return;
  if (detail === undefined && left.fields.has("color"))
    throw new Unreachable(
      "The mapping leaves out this highlight's color, and Readwise has not yet passed it on from Reader, so it is deleted on a later run",
    );
  const theirs = document
    ? {
        text: document.content,
        note: await noteOf(document, context, vendor),
        reader_parent_id: document.parent_id,
      }
    : { text: detail?.text, note: detail?.note };
  // Readwise can leave the color out when it gives a highlight a new ID.
  const isColorUnsaid = isRenewed && detail.color === "";
  const color = isColorUnsaid
    ? text(item, "color") || text(item, "readwise_color")
    : detail?.color;
  const changedAt = date(isRenewed ? document?.updated_at : detail?.updated);
  const tags = document
    ? Object.keys(document.tags ?? {})
    : detail
      ? (await vendor.highlights.tags("highlights", detail.id)).map(
          ({ name }) => name,
        )
      : [];
  const answer =
    document && isManaged
      ? readerAnswer(
          change,
          { ...document, notes: theirs.note ?? null },
          vendor,
          {
            ...item.properties,
            ...(color !== undefined && { readwise_color: color }),
          },
        )
      : detail && {
          ...readwiseAnswer(
            change,
            { ...detail, note: theirs.note ?? "", color: color ?? "" },
            {},
            tags,
          ),
          ...(changedAt !== undefined && { changed_at: changedAt }),
        };
  const fields = only(
    properties({
      ...theirs,
      ...colorFields(detail?.color),
      url: webUrl(detail?.url),
      location: detail?.location,
      location_type: detail?.location_type,
    }),
    left.fields,
  );
  const passage = plainPassage(theirs.text ?? "");
  const said = [item.properties["readwise_text"], item.properties["text"]];
  const lost =
    marks &&
    passage !== "" &&
    passage.length <= readwisePassageLimit &&
    ![...said, fields["text"]].some(
      (one) => typeof one === "string" && plainPassage(one) === passage,
    );
  const source =
    detail && left.source.size > 0
      ? only(await sourceHeld(detail.book_id, context, vendor), left.source)
      : {};
  if (lost) fields["reader_passage"] = passage;
  const unsaidTags = left.tags && tags.length > 0;
  const kept: BeforeTrash = {
    fields,
    ...(unsaidTags && { tags }),
    ...(Object.keys(source).length > 0 && { source }),
  };
  // Without a value, a restore of a highlight whose row holds all of it says nothing of what isn't known.
  const isKept = await context.keepBeforeTrash(
    item,
    nothing(left) && !lost && beforeTrash === undefined
      ? undefined
      : (kept as unknown as JsonValue),
    answer,
  );
  if (isKept) return;
  const without = inWords(
    Object.keys(fields),
    unsaidTags,
    kept.source !== undefined,
  );
  if (without !== "")
    throw new Refused(
      `Marfa leaves out the ${without} of this highlight, which is too long to keep for a restore, so it stays in Readwise though it is in the bin in Marfa`,
    );
}

function beforeTrashOf(
  value: JsonValue | undefined,
): Partial<BeforeTrash> | undefined {
  const kept = value as Partial<BeforeTrash> | null | undefined;
  return typeof kept?.fields === "object" ? kept : undefined;
}

const filled = (
  row: Readonly<Fields> | undefined,
  kept: Fields,
  changed?: ReadonlySet<string>,
): Fields => ({
  ...row,
  ...Object.fromEntries(
    Object.entries(kept).filter(
      ([name]) =>
        row?.[name] == null &&
        changed?.has(name === "readwise_color" ? "color" : name) !== true,
    ),
  ),
});

export function withHeld(change: Change): Change {
  const kept = beforeTrashOf(change.beforeTrash);
  if (kept === undefined) return change;
  const { item } = change;
  const { fields = {}, tags, source } = kept;
  const row = sourceOf(change);
  const under: Item | undefined = source
    ? {
        ...(row ?? { ...item, type: sourceType.id }),
        properties: filled(row?.properties, source),
      }
    : row;
  const tagged = (change.tags?.added.length ?? 0) > 0;
  return {
    ...change,
    item: {
      ...item,
      properties: filled(item.properties, fields, change.changed),
    },
    ...(!tagged && tags && { tags: { added: tags, removed: [] } }),
    ...(under && {
      connections: {
        ...change.connections,
        "excerpt-of": {
          added: [{ ...under, position: null }],
          removed: [],
          moved: [],
        },
      },
    }),
  };
}

export function sayWhatIsUnknown(
  { item, beforeTrash }: Change,
  context: OutboundContext,
): void {
  const left = unsaid(context);
  if (beforeTrashOf(beforeTrash) !== undefined || nothing(left)) return;
  context.log.condition(
    `restored-without:${item.id}`,
    `the ${inWords(left.fields, left.tags, left.source.size > 0)} of this highlight, which the mapping leaves out, aren't known, so ${item.id} was made again without them`,
  );
}
