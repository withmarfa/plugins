import type { Entry, Item, TableRow } from "@withmarfa/connector";
import { fitKinds, isDate, kindsOf } from "../kinds.js";
import { identity, properties } from "../mapping.js";
import { bookType, listType } from "../types.js";
import type { Book, List, Session } from "./client.js";

const bookKinds = kindsOf(bookType, {
  url: "url",
  image_url: "url",
  published_at: "datetime",
});
const listKinds = kindsOf(listType);

const progressOf = new Map<string, string | undefined>([
  ["unsorted", undefined],
  ["interested", undefined],
  ["want_to_read", "planned"],
  ["currently_reading", "started"],
  ["paused", "started"],
  ["finished", "finished"],
  ["did_not_finish", "abandoned"],
]);
export const deletedShelf = "deleted";

/** The shelf and the word for it that every media item shares, which `shelf` says more exactly. */
export function shelfPair(status: string): {
  shelf: string | undefined;
  progress: string | undefined;
} {
  return {
    shelf: progressOf.has(status) ? status : undefined,
    progress: progressOf.get(status),
  };
}

/** The shelf an edit to `progress` alone asks for, or none where the present one already means it. */
export function shelfFor(
  progress: string,
  present: string | undefined,
): string | undefined {
  if (present !== undefined && progressOf.get(present) === progress)
    return undefined;
  return [...progressOf].find(([, word]) => word === progress)?.[0];
}

/** The exact rating and it in whole stars, a half rounded up. */
export function ratingPair(exact: number | null): {
  readwise_rating: number | undefined;
  rating: number | undefined;
} {
  return exact === null
    ? { readwise_rating: undefined, rating: undefined }
    : {
        readwise_rating: exact,
        rating: Math.min(5, Math.max(1, Math.round(exact))),
      };
}

/** A time as Books keeps it: in UTC, to the second, with a bare date at noon. */
export function booksTime(value: string): string {
  return isDate(value)
    ? `${value}T12:00:00Z`
    : new Date(value).toISOString().replace(/\.\d+Z$/, "Z");
}

export const listLink = (account: string, id: string): string =>
  `${account}:list:${id}`;

// Read from the link alone, since a row made by hand gets its link before its account.
function linkedId(
  { properties: { canonical_key: link } }: Pick<Item, "properties">,
  mark: string,
): string | undefined {
  return typeof link === "string" && link.startsWith(mark)
    ? link.slice(mark.length)
    : undefined;
}
/** The row's book in this account, or none where it has no link or names another account. */
export function bookId(
  item: Pick<Item, "properties">,
  account: string,
): number | undefined {
  const id = Number(linkedId(item, `${account}:book:`));
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
export const listId = (
  item: Pick<Item, "properties">,
  account: string,
): string | undefined => linkedId(item, listLink(account, ""));

// The catalog writes a language as three letters, such as `eng`.
function language(code: string | null | undefined): string | undefined {
  try {
    return code ? Intl.getCanonicalLocales(code)[0] : undefined;
  } catch {
    return undefined;
  }
}

// What a person typed stays as typed where Books keeps the same in its own form.
function asHeld(
  row: Readonly<Record<string, unknown>> | undefined,
  field: string,
  value: string | null,
  form: (typed: string) => string,
): string | null {
  const typed = row?.[field];
  return typeof typed === "string" && typed !== "" && form(typed) === value
    ? typed
    : value;
}

/** A book as its row holds it. What a person wrote in `notes` stands, so Books' own note is kept beside it where the two differ. */
export function mapBook(
  account: string,
  book: Book,
  row: Readonly<Record<string, unknown>> | undefined,
): Entry {
  const { product } = book;
  // What a person typed stands where Readwise says nothing of it. Another edition's silence clears what the last one said.
  const matched = row?.["product_id"] ?? product?.id;
  const own = product && matched !== product.id ? undefined : row;
  const held = row?.["title"];
  const { shelf, progress } = shelfPair(book.status);
  const spoken = language(product?.language_code);
  const values: Record<string, unknown> = {
    canonical_key: identity(account, "book", book.id),
    readwise_id: String(book.id),
    account,
    title:
      [book.title?.trim(), held].find(
        (title) => typeof title === "string" && title.trim() !== "",
      ) ?? "Untitled book",
    author: book.author ?? own?.["author"],
    description: product?.summary ?? own?.["description"],
    published_at: product?.publishing_date ?? own?.["published_at"],
    url: product?.store_url ?? own?.["url"],
    image_url: product?.cover_url ?? own?.["image_url"],
    language: spoken ?? own?.["language"],
    isbn: product?.isbn ?? own?.["isbn"],
    page_count: product?.page_count ?? own?.["page_count"],
    shelf,
    progress,
    shelved_at: book.status_changed_at,
    started_reading_at: asHeld(
      row,
      "started_reading_at",
      book.started_reading_at,
      booksTime,
    ),
    finished_reading_at: asHeld(
      row,
      "finished_reading_at",
      book.finished_reading_at,
      booksTime,
    ),
    ...ratingPair(book.rating),
    review: asHeld(row, "review", book.review, (typed) => typed.trim()),
    notes: book.note,
    readwise_note:
      row !== undefined && (row["notes"] ?? "") !== (book.note ?? "")
        ? book.note
        : undefined,
    reading_progress: book.progress,
    is_private: book.is_private,
    origin: book.creation_origin,
    asin: product?.asin ?? own?.["asin"],
    product_id: product?.id ?? own?.["product_id"],
    format: product?.format ?? own?.["format"],
    word_count: product?.word_count ?? own?.["word_count"],
    manual_total_pages: book.manual_total_pages,
    manual_total_seconds: book.manual_total_seconds,
    readwise_updated_at: book.updated,
    original_values: {
      ...(shelf === undefined && { shelf: book.status }),
      ...(product?.language_code &&
        spoken === undefined && { language: product.language_code }),
    },
  };
  fitKinds(values, bookKinds);
  return {
    source_id: identity(account, "book", book.id),
    occurred_at: book.created,
    changed_at: book.updated,
    properties: properties(values),
  };
}

export function mapList(account: string, list: List): Entry {
  const values: Record<string, unknown> = {
    canonical_key: listLink(account, list.id),
    readwise_id: list.id,
    account,
    title: list.name,
    description: list.description === "" ? undefined : list.description,
    readwise_updated_at: list.updated,
  };
  fitKinds(values, listKinds);
  return {
    source_id: listLink(account, list.id),
    occurred_at: list.created ?? undefined,
    changed_at: list.updated ?? undefined,
    properties: properties(values),
  };
}

const sessionColumns = Object.keys(
  bookType.tables?.["reading_sessions"]?.columns ?? {},
).filter((column) => column !== "device");

export function sessionRow(session: Session): TableRow {
  const { device } = session;
  const named = [device?.["vendor"], device?.["model"]].filter(
    (part) => typeof part === "string" && part !== "",
  );
  return {
    key: String(session.id),
    values: properties({
      ...Object.fromEntries(
        sessionColumns.map((column) => [column, session[column]]),
      ),
      device: named.length > 0 ? named.join(" ") : undefined,
    }),
  };
}
