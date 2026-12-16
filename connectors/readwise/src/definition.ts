import { defineConnector } from "@withmarfa/connector";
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
  readerPictureType,
  readerPictureFields,
} from "./readwise.js";
import { settings } from "./settings.js";
import { parseConfig } from "./reader/config.js";
import { readerArchived } from "./reader/sync.js";
import { onChange, preflight, remake } from "./outbound.js";
import { rowPolicy, type PolicyConfig } from "./policy.js";
import { sync } from "./sync.js";
import { thumbnailField } from "./thumbnails.js";

// Changing this settles every row again as it stands, with nothing done before then sent.
const carriesFrom = "highlights-both-ways";

export function connector() {
  const adopting = new Set<string>();
  let config: PolicyConfig | undefined;
  return defineConnector({
    name: "readwise",
    title: "Readwise",
    mark: "lucide:highlighter",
    maker: "WithMarfa",
    source: "readwise",
    sourceName: "Readwise",
    description:
      "Sources and complete highlights from one Readwise account, with changes carried both ways, and, when turned on, Reader documents.",
    readme: "connectors/readwise/README.md",
    settings,
    checkEnv(values) {
      const parsed = parseConfig(values);
      config = {
        account: parsed.account,
        reader: parsed.reader,
        inboundOnly: parsed.inboundOnly,
        keepMine: parsed.keepMine,
        adopting,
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
        retired: retiredHighlightFields,
        tags: true,
        favorite: true,
        agreedBase: true,
        holdArchives: true,
        carriesFrom,
        readOnly: [
          ...highlightFields.filter(
            (field) =>
              !(writableHighlightFields as readonly string[]).includes(field),
          ),
          "excerpt-of",
        ],
        policy: (item, entry, archiving) =>
          rowPolicy(highlightType.id, config, item, entry, archiving),
      },
      {
        name: "file",
        direction: "in",
        type: readerFileType,
        fields: readerFileFields,
        policy: (item, entry) => readerFilePolicy(config?.account, item, entry),
      },
      {
        name: "picture",
        direction: "in",
        enabled: false,
        type: readerPictureType,
        fields: readerPictureFields,
        policy: (item, entry) => readerFilePolicy(config?.account, item, entry),
      },
    ],
    retired: [{ type: highlightType.id, connection: "references" }],
    connections: [
      {
        id: "excerpt-of",
        label: "Excerpt of",
        cardinality: "many-to-one",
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
        id: "attached-to",
        label: "Attached to",
        cardinality: "many-to-many",
        cascade_on_delete: "with-hosts",
        from_type_constraints: [readerFileType.id, readerPictureType.id],
        to_type_constraints: [sourceType.id, highlightType.id],
      },
    ],
    carries: (values) =>
      parseConfig(values).inboundOnly ? [] : [sourceType.id, highlightType.id],
    run: (context) => sync(context, adopting),
    preflight,
    onChange,
    remake,
  });
}
