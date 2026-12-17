import type { JsonValue, OutboundIntent } from "@withmarfa/connector";
import { bookType, listType } from "../types.js";
import type { Book, List } from "./client.js";
import { booksLike } from "./join.js";

/** Saved once Books was seen to hold no such book, so one found after a lost answer is what the create made. */
export interface BookMaking {
  op: "create-book";
}
/** Two lists may share a name, so a create whose answer was lost made only one that was not there before. */
export interface ListMaking {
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

export const listsMadeBy = (
  { name, before }: ListMaking,
  lists: readonly List[],
): List[] =>
  lists.filter((list) => list.name === name && !before.includes(list.id));

/** Leaves out what a create still without its answer may have made, since the create links its own row to it. */
export function unclaimed(intents: readonly OutboundIntent[]): {
  books(found: readonly Book[]): Book[];
  lists(found: readonly List[]): List[];
} {
  const pending = intents.filter(({ acknowledged }) => !acknowledged);
  return {
    books(found) {
      const made = new Set(
        pending
          .filter(
            ({ change, request }) =>
              change.item.type === bookType.id &&
              makingOf(request) !== undefined,
          )
          .flatMap(({ change }) => booksLike(change.item.properties, found)),
      );
      return found.filter((book) => !made.has(book));
    },
    lists(found) {
      const made = new Set(
        pending
          .filter(({ change }) => change.item.type === listType.id)
          .map(({ request }) => makingOf(request))
          .flatMap((making) =>
            making?.op === "create-list" ? listsMadeBy(making, found) : [],
          ),
      );
      return found.filter((list) => !made.has(list));
    },
  };
}
