import type { Item } from "@withmarfa/connector";
import type { Book, Identity } from "./client.js";
import { deletedShelf } from "./mapping.js";

function plain(value: unknown): string {
  return typeof value === "string"
    ? value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()
    : "";
}

/** One work by its title and author, or nothing where either is missing. */
export function workOf(title: unknown, author: unknown): string | undefined {
  const named = [plain(title), plain(author)];
  return named.includes("") ? undefined : named.join("\n");
}

function grouped<T>(
  rows: readonly T[],
  by: (row: T) => string | undefined,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = by(row);
    if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

const asinOf = (value: unknown) => plain(value) || undefined;

// Every upload in Books is a document in Reader, so one title and author on each side is one file.
const uploaded = (book: Book) => book.creation_origin === "uploaded_ebook";
const fromReader = ({ properties: row }: Item) =>
  row["category"] === "epub" ||
  (row["readwise_source"] === "reader" && row["category"] === "books");

/** The links of the sources that are the same book, by the book's ID. A title and author that names two on either side joins none. */
export function joinSources(
  books: readonly Book[],
  sources: readonly Item[],
): Map<number, string[]> {
  const byAsin = grouped(sources, ({ properties: row }) => asinOf(row["asin"]));
  const readerWorks = grouped(
    sources.filter(fromReader),
    ({ properties: row }) => workOf(row["title"], row["author"]),
  );
  const uploads = grouped(books.filter(uploaded), (book) =>
    workOf(book.title, book.author),
  );
  const joined = new Map<number, string[]>();
  for (const book of books) {
    const same = [...(byAsin.get(asinOf(book.product?.asin) ?? "") ?? [])];
    const work = uploaded(book) ? workOf(book.title, book.author) : undefined;
    const documents =
      work === undefined ? undefined : (readerWorks.get(work) ?? []);
    if (
      work !== undefined &&
      documents?.length === 1 &&
      uploads.get(work)?.length === 1
    )
      same.push(...documents);
    const links = same
      .map((source) => source.properties["canonical_key"])
      .filter((link) => typeof link === "string");
    if (links.length > 0) joined.set(book.id, [...new Set(links)].sort());
  }
  return joined;
}

// A ten-digit ISBN as the thirteen digits that name the same edition.
function isbnOf(value: unknown): string | undefined {
  const digits = plain(value).replace(/[\s-]/g, "");
  if (!/^\d{9}[\dx]$/.test(digits)) return digits || undefined;
  const body = `978${digits.slice(0, 9)}`;
  const sum = Array.from(body, Number).reduce(
    (total, digit, at) => total + digit * (at % 2 === 0 ? 1 : 3),
    0,
  );
  return `${body}${String((10 - (sum % 10)) % 10)}`;
}

type Row = Readonly<Record<string, unknown>>;

const written = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/** What makes a book in Books, or none where the row says too little. */
export function identityOf(row: Row): Identity | undefined {
  const [asin, isbn, title, author] = [
    row["asin"],
    row["isbn"],
    row["title"],
    row["author"],
  ].map(written) as [string, string, string, string];
  const named = title !== "" && author !== "" ? { title, author } : undefined;
  if (isbn !== "") return { isbn, ...named };
  return asin !== "" ? { asin } : named;
}

/** The books that may be the one a row names, by the surest thing it says; more than one leaves it open. */
export function booksLike(row: Row, books: readonly Book[]): Book[] {
  const isbn = isbnOf(row["isbn"]);
  const asin = asinOf(row["asin"]);
  const rules: [unknown, (book: Book) => unknown][] = [
    [written(row["product_id"]), ({ product }) => product?.id],
    [isbn, ({ product }) => isbnOf(product?.isbn)],
    [asin, ({ product }) => asinOf(product?.asin)],
    [
      workOf(row["title"], row["author"]),
      ({ title, author }) => workOf(title, author),
    ],
  ];
  for (const [value, of] of rules) {
    if (value === undefined || value === "") continue;
    const same = books.filter((book) => of(book) === value);
    const shelved = same.filter(({ status }) => status !== deletedShelf);
    const found = shelved.length > 0 ? shelved : same;
    if (found.length > 0) return found;
  }
  return [];
}
