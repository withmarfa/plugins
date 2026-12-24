import type {
  TypeDefinition,
  Item,
  Entry,
  RowPolicy,
} from "@withmarfa/connector";
import { ofAnotherAccount } from "./mapping.js";
export const readerFileType: TypeDefinition = {
  id: "readwise.file",
  label: "Readwise file",
  description:
    "Reader content retained independently of its upstream availability.",
  parent: "core.file",
  link_field: "canonical_key",
  fields: {
    canonical_key: { type: "string", required: true },
    account: { type: "string", required: true },
    document_key: { type: "string", required: true },
    resource_kind: { type: "string", required: true },
    content_key: { type: "string" },
    reader_revision: { type: "string" },
    preservation: { type: "string" },
    source_url: {
      type: "url",
      description:
        "Where a picture the document's HTML draws was fetched from, as the URL parser writes the address, so that a reader of the HTML finds the picture by its attachment and this address.",
    },
  },
};
export const readerFileFields = [
  "title",
  "blob_ref",
  "mime_type",
  "canonical_key",
  "account",
  "document_key",
  "resource_kind",
  "content_key",
  "reader_revision",
  "preservation",
  "source_url",
] as const;

export const readerPictureType: TypeDefinition = {
  id: "readwise.picture",
  label: "Readwise picture",
  description:
    "A picture Readwise Reader's document draws from another website, saved with the document.",
  parent: "core.file.image",
  link_field: "canonical_key",
  fields: {
    canonical_key: { type: "string", required: true },
    account: { type: "string", required: true },
    document_key: { type: "string", required: true },
    resource_kind: { type: "string", required: true },
    content_key: { type: "string" },
    reader_revision: { type: "string" },
    preservation: { type: "string" },
    source_url: {
      type: "url",
      description:
        "Where the picture was fetched from, as the URL parser writes the address, so that a reader of the HTML finds the picture by its attachment and this address.",
    },
  },
};
export const readerPictureFields = readerFileFields;

/** What later content work reads back from a file it saved, on any type. */
export const readerFileReadsBack = [
  "resource_kind",
  "content_key",
  "reader_revision",
  "preservation",
  "source_url",
] as const;

// Every type a file can land on holds its link, which starts with the document's own.
function savedFor(
  account: string,
  { properties }: Pick<Item, "properties">,
): boolean {
  const link = properties["canonical_key"];
  return (
    typeof link === "string" &&
    ["document", "highlight"].some((kind) =>
      link.startsWith(`${account}:reader-${kind}:`),
    )
  );
}

export function readerFilePolicy(
  account: string | undefined,
  item?: Item,
  entry?: Entry,
): RowPolicy {
  const file = entry ?? item;
  if (
    account === undefined ||
    file === undefined ||
    (item !== undefined && ofAnotherAccount(item, account)) ||
    !savedFor(account, file)
  )
    return { owned: false };
  return {
    // Both connectors retain these files. Only a fresh preservation write can
    // replace them; a watch must not replay its own older agreement.
    fields: Object.fromEntries(
      readerFileFields.map((field) => [
        field,
        entry === undefined ? "observe" : "mirror",
      ]),
    ),
    owned: true,
  };
}
