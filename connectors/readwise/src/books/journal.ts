import {
  journaledDelete,
  type Item,
  type JsonValue,
  type OutboundIntent,
} from "@withmarfa/connector";
import type { Book, Identity, List } from "./client.js";
import { booksLike } from "./join.js";
import { deletedShelf } from "./mapping.js";

/** Saved once Books was seen to hold no such book: what was sent, when the newest book it held was made, and those its API made at that time. */
interface BookMaking {
  op: "create-book";
  product: Identity;
  newest: string | null;
  at: number[];
}
/** Two lists may share a name, so a create whose answer was lost made only one that was not there before. */
interface ListMaking {
  op: "create-list";
  name: string;
  before: string[];
}
export type Making = BookMaking | ListMaking;

export function makingOf(request: JsonValue | undefined): Making | undefined {
  const { op } = (request ?? {}) as { op?: unknown };
  return op === "create-book" || op === "create-list"
    ? (request as unknown as Making)
    : undefined;
}

export function makingBook(
  product: Identity,
  library: readonly Book[],
): BookMaking {
  const newest = library.reduce<string | null>(
    (latest, { created }) =>
      latest === null || Date.parse(created) > Date.parse(latest)
        ? created
        : latest,
    null,
  );
  return {
    op: "create-book",
    product,
    newest,
    at: library
      .filter(
        ({ created, creation_origin: origin }) =>
          created === newest && origin === "api",
      )
      .map(({ id }) => id),
  };
}

/** The books a create may have made, by Readwise's own times: those like what it sent, and those Readwise has still to give a title, as it makes one from an ISBN or ASIN alone. */
export function booksMadeBy(
  { product, newest, at }: BookMaking,
  books: readonly Book[],
): { like: Book[]; untitled: Book[] } {
  const since = newest === null ? -Infinity : Date.parse(newest);
  const made = books.filter(
    (book) =>
      book.creation_origin === "api" &&
      book.status !== deletedShelf &&
      Date.parse(book.created) >= since &&
      !at.includes(book.id),
  );
  return {
    like: booksLike(product, made),
    untitled: made.filter(({ title, product }) => !title && !product),
  };
}

export const listsMadeBy = (
  { name, before }: ListMaking,
  lists: readonly List[],
): List[] =>
  lists.filter((list) => list.name === name && !before.includes(list.id));

/** Leaves out what a create still without its answer may have made, since the create links its own row to it. A book another row holds is none of those. */
export function unclaimed(intents: readonly OutboundIntent[]): {
  books(found: readonly Book[], rows: ReadonlyMap<number, Item>): Book[];
  lists(found: readonly List[]): List[];
} {
  const waiting = intents.filter(({ acknowledged }) => !acknowledged);
  const pending = waiting.map(({ request }) => makingOf(request));
  const making = new Set(waiting.map(({ change }) => change.item.id));
  // A trash that overtook a create deletes the book it made.
  const deleting = new Set(
    waiting.map((held) => journaledDelete(held)?.["book"]),
  );
  return {
    books(found, rows) {
      const made = new Set(
        pending.flatMap((one) =>
          one?.op === "create-book"
            ? [
                ...booksLike(one.product, found),
                ...booksMadeBy(one, found).untitled,
              ]
            : [],
        ),
      );
      return found.filter((book) => {
        const row = rows.get(book.id);
        const isMade = made.has(book) || deleting.has(book.id);
        return !isMade || (row !== undefined && !making.has(row.id));
      });
    },
    lists(found) {
      const made = new Set(
        pending.flatMap((one) =>
          one?.op === "create-list" ? listsMadeBy(one, found) : [],
        ),
      );
      return found.filter((list) => !made.has(list));
    },
  };
}
