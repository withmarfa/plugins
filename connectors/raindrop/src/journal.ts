import type { JsonValue, OutboundIntent } from "@withmarfa/connector";
import type {
  RaindropBookmark,
  RaindropCollection,
  RaindropHighlight,
} from "./client.js";

export type Kind = "bookmark" | "collection" | "highlight";

/**
 * A create kept in the outbound journal before it is sent, with what
 * Raindrop already held that the create could be taken for, read just
 * before it is kept: the bookmarks at its address, the collections of its
 * title under its parent, or the highlights of its bookmark. A create whose
 * answer was lost made only what is new since, so no clock is compared.
 */
export type Making =
  | {
      op: "create";
      kind: "bookmark";
      body: Record<string, JsonValue>;
      before: string[];
    }
  | {
      op: "create";
      kind: "collection";
      body: Record<string, JsonValue>;
      before: string[];
    }
  | {
      op: "create";
      kind: "highlight";
      bookmark: string;
      body: { text: string; note?: string; color?: string };
      before: string[];
    };

/** The delete of what a create made, under a trash that overtook it. */
export interface Undoing {
  op: "delete";
  kind: Kind;
  made: string;
  bookmark?: string;
}

export type Request = Making | Undoing;

/** The request a journal entry holds, or `undefined` where it is not one
 *  this connector keeps: a create without what was there before could take
 *  the owner's own for what it made. */
export function requestOf(value: JsonValue): Request | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { op, kind, before } = value as Readonly<Record<string, JsonValue>>;
  if (
    (op !== "create" && op !== "delete") ||
    (kind !== "bookmark" && kind !== "collection" && kind !== "highlight")
  ) {
    return undefined;
  }
  if (
    op === "create" &&
    !(Array.isArray(before) && before.every((id) => typeof id === "string"))
  ) {
    return undefined;
  }
  return value as unknown as Request;
}

/** The highlights a kept create may have made: one the bookmark did not
 *  hold before, with the text, note and color the create sent. Raindrop
 *  gives a highlight sent without a color its yellow. */
export function highlightsMadeBy(
  bookmark: RaindropBookmark,
  request: Extract<Making, { kind: "highlight" }>,
): RaindropHighlight[] {
  const before = new Set(request.before);
  const { text, note, color } = request.body;
  return (bookmark.highlights ?? []).filter(
    (one) =>
      !before.has(one._id) &&
      one.text === text &&
      (one.note ?? "") === (note ?? "") &&
      (one.color ?? "yellow") === (color ?? "yellow"),
  );
}

/** Whether a kept create may have made a bookmark: one Raindrop did not
 *  hold before at the address it sent, with the title it sent where it
 *  sent one. */
export function bookmarkMadeBy(
  request: Extract<Making, { kind: "bookmark" }>,
  bookmark: RaindropBookmark,
): boolean {
  const { link, title } = request.body;
  return (
    !request.before.includes(String(bookmark._id)) &&
    bookmark.link === link &&
    (typeof title !== "string" || bookmark.title === title)
  );
}

/** The parent a collection create sent, if any. */
function parentSent(
  request: Extract<Making, { kind: "collection" }>,
): number | undefined {
  return (request.body["parent"] as { $id?: number } | undefined)?.$id;
}

/** Whether a collection has the title and parent a create sends. */
export function sameCollection(
  collection: RaindropCollection,
  title: JsonValue | undefined,
  parent: number | undefined,
): boolean {
  return (
    collection.title === title &&
    (collection.parent?.$id ?? undefined) === parent
  );
}

/** Whether a kept create may have made a collection: one Raindrop did not
 *  hold before, of the title it sent, under the parent it sent. */
export function collectionMadeBy(
  request: Extract<Making, { kind: "collection" }>,
  collection: RaindropCollection,
): boolean {
  return (
    !request.before.includes(String(collection._id)) &&
    sameCollection(collection, request.body["title"], parentSent(request))
  );
}

/**
 * What the creates still waiting in the journal may have made, which a read
 * leaves out: the create links its own row to it, and a read that wrote it
 * first would make a second row the link could not then be set on. A
 * create Raindrop refused with a 429 made nothing; what an overtaken create
 * made is named by its delete.
 */
export class Unclaimed {
  private readonly bookmarks: Extract<Making, { kind: "bookmark" }>[] = [];
  private readonly collections: Extract<Making, { kind: "collection" }>[] = [];
  private readonly highlights = new Map<
    string,
    Extract<Making, { kind: "highlight" }>[]
  >();
  private readonly undone = new Map<Kind, Set<string>>();

  constructor(pending: readonly OutboundIntent[]) {
    for (const held of pending) {
      if (held.acknowledged || held.requestNotApplied === true) continue;
      const request = requestOf(held.request);
      if (request === undefined) continue;
      if (request.op === "delete") {
        const ids = this.undone.get(request.kind) ?? new Set<string>();
        ids.add(request.made);
        this.undone.set(request.kind, ids);
        continue;
      }
      switch (request.kind) {
        case "bookmark":
          this.bookmarks.push(request);
          break;
        case "collection":
          this.collections.push(request);
          break;
        case "highlight": {
          const on = this.highlights.get(request.bookmark) ?? [];
          on.push(request);
          this.highlights.set(request.bookmark, on);
          break;
        }
      }
    }
  }

  bookmark(bookmark: RaindropBookmark): boolean {
    return (
      this.undone.get("bookmark")?.has(String(bookmark._id)) === true ||
      this.bookmarks.some((request) => bookmarkMadeBy(request, bookmark))
    );
  }

  collection(collection: RaindropCollection): boolean {
    return (
      this.undone.get("collection")?.has(String(collection._id)) === true ||
      this.collections.some((request) => collectionMadeBy(request, collection))
    );
  }

  /** The highlights of a bookmark a waiting create may have made. */
  highlightsOf(bookmark: RaindropBookmark): Set<string> {
    const ids = new Set(this.undone.get("highlight") ?? []);
    for (const request of this.highlights.get(String(bookmark._id)) ?? []) {
      for (const made of highlightsMadeBy(bookmark, request)) ids.add(made._id);
    }
    return ids;
  }
}
