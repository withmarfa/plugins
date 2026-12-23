import {
  Declined,
  Unreachable,
  type Change,
  type Item,
  type JsonValue,
} from "@withmarfa/connector";
import { plainPassage } from "./display.js";
import {
  readerHighlight,
  sourceOf,
  type Identities,
} from "./highlight-outbound.js";
import { ReadFailed } from "./http.js";
import { colorFields, mapSource, properties, webUrl } from "./mapping.js";
import { text, type OutboundContext, type Vendor } from "./outbound-vendor.js";
import { exportIdOf } from "./reader/identity.js";
import { highlightType, sourceType } from "./types.js";

type Fields = Record<string, unknown>;

/** What Readwise held of a highlight that its rows don't say. */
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

/** The fields the owner's mapping leaves out, which no row says. */
function unsaid(context: OutboundContext) {
  const written = context.written(highlightType.id);
  const source = new Set(context.written(sourceType.id));
  return {
    fields: new Set(Object.keys(words).filter((one) => !written.includes(one))),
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
      ...[...fields].flatMap((one) => words[one as keyof typeof words] ?? []),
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
    held = mapSource(config.account, source).properties ?? {};
    known.set(id, held);
  }
  return held;
}

export async function keepHeld(
  { item }: Change,
  { reader, highlights }: Identities,
  context: OutboundContext,
  vendor: Vendor,
): Promise<void> {
  const left = unsaid(context);
  // Reader marks a document only by a passage it holds, which a row edited in Marfa may not have.
  const marks = reader !== undefined && text(item, "reader_passage") === "";
  if (nothing(left) && !marks) return;
  const known =
    highlights ??
    (reader === undefined ? undefined : exportIdOf(item, context.state));
  const detail =
    known === undefined ? undefined : await vendor.highlights.highlight(known);
  // Reader takes far fewer reads a minute, but Highlights can lag behind it.
  const fromReader =
    reader !== undefined && (detail === undefined || !nothing(left));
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
        note: document.notes,
        reader_parent_id: document.parent_id,
      }
    : { text: detail?.text, note: detail?.note };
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
    ![...said, fields["text"]].some(
      (one) => typeof one === "string" && plainPassage(one) === passage,
    );
  const tags = !left.tags
    ? []
    : document
      ? Object.keys(document.tags ?? {})
      : detail
        ? (await vendor.highlights.tags("highlights", detail.id)).map(
            ({ name }) => name,
          )
        : [];
  const source =
    detail && left.source.size > 0
      ? only(await sourceHeld(detail.book_id, context, vendor), left.source)
      : {};
  const kept: BeforeTrash = {
    fields: { ...fields, ...(lost && { reader_passage: passage }) },
    ...(tags.length > 0 && { tags }),
    ...(Object.keys(source).length > 0 && { source }),
  };
  if (Object.keys(kept.fields).length + tags.length === 0 && !kept.source)
    return;
  if (await context.keepBeforeTrash(item, kept as unknown as JsonValue)) return;
  const without = inWords(
    Object.keys(fields),
    tags.length > 0,
    kept.source !== undefined,
  );
  if (without !== "")
    throw new Declined(
      `the mapping leaves out the ${without} of this highlight, which is too long to keep for a restore, so it stays in Readwise though it is in the bin in Marfa`,
    );
}

function beforeTrashOf(
  value: JsonValue | undefined,
): Partial<BeforeTrash> | undefined {
  const kept = value as Partial<BeforeTrash> | null | undefined;
  return typeof kept?.fields === "object" ? kept : undefined;
}

/** The change with what its rows don't say as Readwise held it. */
export function withHeld(change: Change, context: OutboundContext): Change {
  const kept = beforeTrashOf(change.beforeTrash);
  if (kept === undefined) return change;
  const { item } = change;
  const left = unsaid(context);
  const { fields = {}, tags, source } = kept;
  const passage = fields["reader_passage"];
  const row = sourceOf(change);
  const under: Item | undefined = source
    ? {
        ...(row ?? { ...item, type: sourceType.id }),
        properties: { ...row?.properties, ...only(source, left.source) },
      }
    : row;
  return {
    ...change,
    item: {
      ...item,
      properties: {
        ...item.properties,
        ...only(fields, left.fields),
        ...(text(item, "reader_passage") === "" &&
          passage !== undefined && { reader_passage: passage }),
      },
    },
    ...(left.tags && tags && { tags: { added: tags, removed: [] } }),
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
