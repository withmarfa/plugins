import type { JsonValue, OutboundIntent } from "@withmarfa/connector";
import {
  unsorted,
  type RaindropBookmark,
  type RaindropCollection,
  type RaindropHighlight,
} from "./client.js";
import { spaceOf } from "./rows.js";

export type Kind = "bookmark" | "collection" | "highlight";

// A create whose answer was lost made only what is new since this snapshot, so no clock is compared to link it.
export type Making = {
  /** When it was last sent, by this machine's clock. */
  sent?: string;
} & (
  | {
      op: "create";
      kind: "bookmark";
      body: Record<string, JsonValue>;
      before: string[];
      /** The collection it goes in, where Raindrop has none to make it in. */
      into?: number;
      /** The bookmark it made, while that waits for its collection. */
      made?: string;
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
    }
);

export interface Undoing {
  op: "delete";
  kind: Kind;
  made: string;
  bookmark?: string;
}

/** A collection made again and linked, whose bookmarks are yet to be put back. */
export interface Filling {
  op: "fill";
  kind: "collection";
  made: string;
}

export type Request = Making | Undoing | Filling;

// A create without what was there before could take the owner's own for what it made.
export function requestOf(value: JsonValue): Request | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { op, kind, before } = value as Readonly<Record<string, JsonValue>>;
  if (
    (op !== "create" && op !== "delete" && op !== "fill") ||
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

function parentSent(
  request: Extract<Making, { kind: "collection" }>,
): number | undefined {
  return (request.body["parent"] as { $id?: number } | undefined)?.$id;
}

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

export function collectionMadeBy(
  request: Extract<Making, { kind: "collection" }>,
  collection: RaindropCollection,
): boolean {
  return (
    !request.before.includes(String(collection._id)) &&
    sameCollection(collection, request.body["title"], parentSent(request))
  );
}

const clocksApartMs = 10 * 60 * 1000;

/** Whether something was made as a create was sent, rather than by the owner before or after it. */
export function isMadeAt(
  { created = "" }: { created?: string },
  sent = "",
): boolean {
  return Math.abs(Date.parse(created) - Date.parse(sent)) <= clocksApartMs;
}

/** Whether a bookmark holds nothing that its create didn't send, which the owner would have added. */
export function isAsMade(
  { body, into }: Extract<Making, { kind: "bookmark" }>,
  bookmark: RaindropBookmark,
): boolean {
  const note = typeof body["note"] === "string" ? body["note"] : "";
  const sent = new Set(
    ((body["tags"] ?? []) as string[]).map((tag) => tag.toLowerCase()),
  );
  const { $id } = body["collection"] as { $id: number };
  return (
    (bookmark.note ?? "").trim() === note.trim() &&
    (bookmark.tags ?? []).every((tag) => sent.has(tag.toLowerCase())) &&
    (bookmark.important !== true || body["important"] === true) &&
    (bookmark.highlights ?? []).length === 0 &&
    [$id, into, unsorted].includes(spaceOf(bookmark))
  );
}

// A read leaves these out, unless an item in Marfa has them already: the create links its own row to what it made, and a read that wrote it first would make a second row. A create refused with 429 made nothing.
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
      if (request === undefined || request.op === "fill") continue;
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

  /** Whether a trash is taking away what its create made. */
  undoes(kind: Kind, id: string): boolean {
    return this.undone.get(kind)?.has(id) === true;
  }

  bookmark(bookmark: RaindropBookmark): boolean {
    return (
      this.undoes("bookmark", String(bookmark._id)) ||
      this.bookmarks.some((request) => bookmarkMadeBy(request, bookmark))
    );
  }

  collection(collection: RaindropCollection): boolean {
    return (
      this.undoes("collection", String(collection._id)) ||
      this.collections.some((request) => collectionMadeBy(request, collection))
    );
  }

  highlightsOf(bookmark: RaindropBookmark): Set<string> {
    const ids = new Set(this.undone.get("highlight") ?? []);
    for (const request of this.highlights.get(String(bookmark._id)) ?? []) {
      for (const made of highlightsMadeBy(bookmark, request)) ids.add(made._id);
    }
    return ids;
  }
}
