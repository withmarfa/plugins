import { defineConnector, type Item } from "@withmarfa/connector";
import {
  sourceType,
  highlightType,
  sourceFields,
  highlightFields,
  retiredSourceFields,
  retiredHighlightFields,
  readerMutableSourceFields,
  writableHighlightFields,
  readerFileType,
  readerFileFields,
  readerFilePolicy,
  readerFileReadsBack,
  readerPictureType,
  readerPictureFields,
} from "./readwise.js";
import { settings } from "./settings.js";
import { parseConfig } from "./reader/config.js";
import { readerArchived } from "./reader/sync.js";
import { onChange, preflight, remake } from "./outbound.js";
import { rowPolicy, type PolicyConfig } from "./policy.js";
import { highlightReadsBack, sourceReadsBack } from "./read-back.js";
import { sync } from "./sync.js";
import { thumbnailField } from "./thumbnails.js";
import {
  bookFields,
  bookType,
  highlightsIn,
  listFields,
  listType,
  writableBookFields,
  writableListFields,
} from "./types.js";

// Changing this settles every row again as it stands, with nothing done before then sent.
const carriesFrom = "highlights-both-ways";
const carriesBooksFrom = "books-both-ways";

const except = (
  fields: readonly string[],
  ...left: (readonly string[])[]
): string[] => fields.filter((field) => !left.flat().includes(field));

const keptCopy = ({ properties: { title } }: Item): string =>
  `"${typeof title === "string" ? title : "A book"}" holds a change to a book that Readwise did not take. Copy what you need into the book, then put the copy in the bin.`;

export function connector() {
  let config: PolicyConfig | undefined;
  return defineConnector({
    name: "readwise",
    title: "Readwise",
    mark: "lucide:highlighter",
    maker: "WithMarfa",
    source: "readwise",
    sourceName: "Readwise",
    description:
      "Sources and complete highlights from one Readwise account, with changes carried both ways, and, when turned on, Reader documents and Readwise Books.",
    readme: "connectors/readwise/README.md",
    settings,
    checkEnv(values) {
      const parsed = parseConfig(values);
      config = {
        account: parsed.account,
        reader: parsed.reader,
        books: parsed.books,
        inboundOnly: parsed.inboundOnly,
        keepMine: parsed.keepMine,
      };
    },
    types: [
      {
        name: "source",
        direction: "both",
        type: sourceType,
        fields: [...sourceFields, thumbnailField],
        retired: retiredSourceFields,
        tags: true,
        readOnly: [
          ...sourceFields.filter(
            (field) =>
              !(readerMutableSourceFields as readonly string[]).includes(field),
          ),
          thumbnailField,
        ],
        derived: [thumbnailField],
        readsBack: sourceReadsBack,
        policy: (item, entry, archiving) =>
          rowPolicy(sourceType.id, config, item, entry, archiving),
        archived: readerArchived,
        holdArchives: true,
        // A Reader document is carried only with Reader on, so turning it on settles the sources first.
        get carriesFrom() {
          return config?.reader === true
            ? `${carriesFrom}-with-reader`
            : carriesFrom;
        },
      },
      {
        name: "highlight",
        direction: "both",
        type: highlightType,
        fields: highlightFields,
        readsBack: highlightReadsBack,
        retired: retiredHighlightFields,
        tags: true,
        favorite: true,
        holdArchives: true,
        carriesFrom,
        agreedBase: true,
        readOnly: [
          ...highlightFields.filter(
            (field) =>
              !(writableHighlightFields as readonly string[]).includes(field),
          ),
          "excerpt-of",
        ],
        // Said only where the row's own text is another, so neither is a change of Readwise's.
        derived: ["reader_passage", "readwise_text"],
        policy: (item, entry, archiving) =>
          rowPolicy(highlightType.id, config, item, entry, archiving),
      },
      {
        name: "book",
        direction: "both",
        type: bookType,
        fields: [...bookFields, thumbnailField],
        readOnly: [
          ...except(bookFields, writableBookFields, ["notes"]),
          thumbnailField,
        ],
        derived: [thumbnailField, "highlights_source"],
        policy: (item, entry) => rowPolicy(bookType.id, config, item, entry),
        holdArchives: true,
        carriesFrom: carriesBooksFrom,
        // Readwise keeps a deleted book, which a person can put back on a shelf.
        revive: true,
        conflictedCopy: { create: false, condition: keptCopy },
      },
      {
        name: "list",
        direction: "both",
        type: listType,
        fields: listFields,
        readOnly: except(listFields, writableListFields),
        policy: (item, entry) => rowPolicy(listType.id, config, item, entry),
        holdArchives: true,
        carriesFrom: carriesBooksFrom,
      },
      {
        name: "file",
        direction: "in",
        type: readerFileType,
        fields: readerFileFields,
        readsBack: readerFileReadsBack,
        policy: (item, entry) => readerFilePolicy(config?.account, item, entry),
      },
      {
        name: "picture",
        direction: "in",
        enabled: false,
        type: readerPictureType,
        fields: readerPictureFields,
        readsBack: readerFileReadsBack,
        policy: (item, entry) => readerFilePolicy(config?.account, item, entry),
      },
    ],
    retired: [{ type: highlightType.id, connection: "references" }],
    connections: [
      {
        id: "excerpt-of",
        label: "Excerpt of",
        cardinality: "many-to-one",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [highlightType.id],
        to_type_constraints: [sourceType.id],
      },
      // Retired: cleared on every highlight written, so one synced before holds only `excerpt-of`.
      {
        id: "references",
        cardinality: "many-to-many",
        from_type_constraints: [highlightType.id],
        to_type_constraints: [sourceType.id],
      },
      {
        id: "in-collection",
        label: "In collection",
        cardinality: "many-to-many",
        from_type_constraints: [bookType.id],
        to_type_constraints: [listType.id],
      },
      {
        id: highlightsIn,
        label: "Highlights in",
        reverse_label: "Highlights for",
        cardinality: "many-to-many",
        from_type_constraints: [bookType.id],
        to_type_constraints: [sourceType.id],
      },
      {
        id: "attached-to",
        label: "Attached to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [readerFileType.id, readerPictureType.id],
        to_type_constraints: [sourceType.id, highlightType.id],
      },
    ],
    carries(values) {
      const { books, inboundOnly } = parseConfig(values);
      if (inboundOnly) return [];
      return [
        sourceType.id,
        highlightType.id,
        ...(books ? [bookType.id, listType.id] : []),
      ];
    },
    run: sync,
    preflight,
    onChange,
    remake,
  });
}
