import type { Entry, FileSource, TypeDefinition } from "@withmarfa/connector";
import {
  trash,
  unsorted,
  type RaindropBookmark,
  type RaindropCollection,
  type RaindropHighlight,
} from "./client.js";
import bookmarkJson from "./raindrop.bookmark.json" with { type: "json" };
import collectionJson from "./raindrop.collection.json" with { type: "json" };
import copyJson from "./raindrop.copy.json" with { type: "json" };
import fileJson from "./raindrop.file.json" with { type: "json" };
import highlightJson from "./raindrop.highlight.json" with { type: "json" };

// Imported JSON widens every string; the kit holds each file to the server's shape when it starts.
export const bookmarkType = bookmarkJson as TypeDefinition;
export const collectionType = collectionJson as TypeDefinition;
export const highlightType = highlightJson as TypeDefinition;
export const copyType = copyJson as TypeDefinition;
export const fileType = fileJson as TypeDefinition;

export const inCollection = "in-collection";
export const childOf = "child-of";
export const excerptOf = "excerpt-of";
export const attachedTo = "attached-to";

export const untitledCollection = "Untitled collection";

export const raindropColors = new Set([
  "blue",
  "brown",
  "cyan",
  "gray",
  "green",
  "indigo",
  "orange",
  "pink",
  "purple",
  "red",
  "teal",
  "yellow",
]);

// Raindrop's other six colors live only in `raindrop_color`.
export const coreColors = new Set([
  "yellow",
  "blue",
  "green",
  "pink",
  "orange",
  "purple",
]);

// Raindrop's `access.level`: 1 and 2 let the account only view a collection, 3 change what it holds, and 4 own it.
export function viewOnlyOf(
  collections: readonly RaindropCollection[],
): ReadonlySet<number> {
  return new Set(
    collections
      .filter((one) => one.access?.level === 1 || one.access?.level === 2)
      .map((one) => one._id),
  );
}

export const viewOnlyReason =
  "The account can only view the collection this is in, in Raindrop.";

function collectionReadOnly(
  collection: RaindropCollection,
): string | undefined {
  const level = collection.access?.level;
  if (level === 1 || level === 2)
    return "The account can only view this collection in Raindrop.";
  if (typeof level === "number" && level < 4)
    return "The account doesn't own this collection in Raindrop.";
  return undefined;
}

export const bookmarkKey = (id: string): string => `bookmark:${id}`;
export const collectionKey = (id: string): string => `collection:${id}`;
export const highlightKey = (id: string): string => `highlight:${id}`;

/** What a bookmark parses into. */
export interface Bookmark {
  readonly id: string;
  readonly space: number;
  readonly entry: Entry;
  readonly highlights: readonly Entry[];
  readonly blank: number;
}

export function urlValue(text: string): string | undefined {
  const trimmed = text.trim().replace(/[\t\n\r]/g, "");
  return URL.canParse(trimmed) ? trimmed : undefined;
}

function size(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function time(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
}

function link(
  properties: Record<string, unknown>,
  originals: Record<string, unknown>,
  field: string,
  value: unknown,
): void {
  if (typeof value !== "string" || value.trim() === "") return;
  const fitted = urlValue(value);
  if (fitted === undefined) originals[field] = value;
  else properties[field] = fitted;
}

function tags(bookmark: RaindropBookmark): string[] {
  return (bookmark.tags ?? []).filter(
    (tag): tag is string => typeof tag === "string",
  );
}

export function spaceOf(bookmark: RaindropBookmark): number {
  const id = bookmark.collection?.$id ?? bookmark.collectionId;
  return typeof id === "number" ? id : unsorted;
}

export function bookmarkOf(
  bookmark: RaindropBookmark,
  account: string,
  viewOnly: ReadonlySet<number>,
  wasIn?: string,
): Bookmark {
  const id = String(bookmark._id);
  const space = spaceOf(bookmark);
  const readOnlyReason = viewOnly.has(space) ? viewOnlyReason : undefined;
  const originals: Record<string, unknown> = {};
  const properties: Record<string, unknown> = {
    raindrop_id: id,
    raindrop_account: account,
    title: text(bookmark.title),
    description: text(bookmark.excerpt),
    notes: text(bookmark.note),
    raindrop_type: text(bookmark.type),
    reminder_at: time(bookmark.reminder?.date),
    broken: bookmark.broken === true,
    domain: text(bookmark.domain),
    copy_status: text(bookmark.cache?.status),
    saved_at: time(bookmark.created),
    in_trash: space === trash,
    raindrop_collection:
      space > 0 ? String(space) : space === trash ? wasIn : undefined,
  };
  link(properties, originals, "url", bookmark.link);
  link(properties, originals, "image_url", bookmark.cover);
  const creator = bookmark.creatorRef;
  if (
    creator !== null &&
    creator !== undefined &&
    typeof creator._id === "number" &&
    String(creator._id) !== account
  ) {
    properties["saved_by"] = text(creator.fullName) ?? text(creator.name);
  }
  if (Object.keys(originals).length > 0) {
    properties["original_values"] = originals;
  }
  // A bookmark in Trash keeps the collection it had, which Raindrop no longer names.
  const connections: Record<string, { type: string; id: string }[]> = {};
  if (space !== trash) {
    connections[inCollection] =
      space > 0 ? [{ type: collectionType.id, id: String(space) }] : [];
  }
  const highlights: Entry[] = [];
  let blank = 0;
  for (const highlight of bookmark.highlights ?? []) {
    const entry = highlightOf(highlight, id, account, readOnlyReason);
    if (entry === undefined) blank += 1;
    else highlights.push(entry);
  }
  return {
    id,
    space,
    entry: {
      source_id: bookmarkKey(id),
      properties: withoutUndefined(properties),
      occurred_at: time(bookmark.created),
      changed_at: time(bookmark.lastUpdate),
      connections,
      tags: tags(bookmark),
      favorite: bookmark.important === true,
      readOnlyReason,
    },
    highlights,
    blank,
  };
}

export const copyKey = (id: string): string => `copy:${id}`;
export const fileKey = (id: string): string => `file:${id}`;

const attachment = (id: string): Entry["connections"] => ({
  [attachedTo]: [{ type: bookmarkType.id, id }],
});

export function nameOf(bookmark: RaindropBookmark): string {
  return text(bookmark.title) ?? text(bookmark.link) ?? "a bookmark";
}

// The bytes change when Raindrop makes the copy again, or when its size does.
export function copyBytesKey(bookmark: RaindropBookmark): string {
  return `${bookmark.cache?.created ?? ""}:${String(bookmark.cache?.size ?? "")}`;
}

// Not `lastUpdate`, which every edit of the bookmark, a tag included, moves.
export function fileBytesKey(bookmark: RaindropBookmark): string {
  return `${bookmark.file?.name ?? ""}:${String(bookmark.file?.size ?? "")}`;
}

export function copyOf(
  bookmark: RaindropBookmark,
  account: string,
  file: FileSource,
): Entry {
  const id = String(bookmark._id);
  const copied = time(bookmark.cache?.created);
  return {
    source_id: copyKey(id),
    properties: withoutUndefined({
      raindrop_id: id,
      raindrop_account: account,
      copied_at: copied,
      raindrop_size: size(bookmark.cache?.size),
      title: `Copy of ${nameOf(bookmark)}`,
    }),
    occurred_at: copied,
    connections: attachment(id),
    file,
  };
}

export function fileOf(
  bookmark: RaindropBookmark,
  account: string,
  file: FileSource,
): Entry {
  const id = String(bookmark._id);
  const name = text(bookmark.file?.name);
  return {
    source_id: fileKey(id),
    properties: withoutUndefined({
      raindrop_id: id,
      raindrop_account: account,
      file_name: name,
      raindrop_size: size(bookmark.file?.size),
      title: name ?? nameOf(bookmark),
    }),
    occurred_at: time(bookmark.created),
    connections: attachment(id),
    file,
  };
}

export function highlightOf(
  highlight: RaindropHighlight,
  bookmark: string,
  account: string,
  readOnlyReason?: string,
): Entry | undefined {
  const passage = text(highlight.text);
  if (typeof highlight._id !== "string" || passage === undefined) {
    return undefined;
  }
  const color = text(highlight.color);
  return {
    source_id: highlightKey(highlight._id),
    properties: withoutUndefined({
      highlight_id: highlight._id,
      raindrop_account: account,
      text: passage,
      note: text(highlight.note),
      color: color !== undefined && coreColors.has(color) ? color : undefined,
      raindrop_color: color,
      highlighted_at: time(highlight.created),
      raindrop_bookmark: bookmark,
    }),
    occurred_at: time(highlight.created),
    changed_at: time(highlight.lastUpdate),
    connections: { [excerptOf]: [{ type: bookmarkType.id, id: bookmark }] },
    readOnlyReason,
  };
}

export type Placement = ReadonlyMap<
  number,
  { position: number; group?: string }
>;

export function placementOf(
  groups: readonly { title?: string; collections?: number[] }[] | undefined,
): Placement {
  const placed = new Map<number, { position: number; group?: string }>();
  for (const group of groups ?? []) {
    (group.collections ?? []).forEach((id, position) => {
      if (typeof id !== "number" || placed.has(id)) return;
      const title = text(group.title);
      placed.set(
        id,
        title === undefined ? { position } : { position, group: title },
      );
    });
  }
  return placed;
}

export function collectionOf(
  collection: RaindropCollection,
  account: string,
  placement: Placement,
  present: ReadonlySet<number>,
): { entry: Entry; orphaned: boolean } {
  const id = String(collection._id);
  const originals: Record<string, unknown> = {};
  let title = text(collection.title);
  if (title === undefined) {
    originals["title"] = collection.title ?? "";
    title = untitledCollection;
  }
  const parent = collection.parent?.$id;
  const nested = typeof parent === "number";
  const orphaned = nested && !present.has(parent);
  const placed = nested ? undefined : placement.get(collection._id);
  const cover = Array.isArray(collection.cover)
    ? collection.cover[0]
    : collection.cover;
  const properties: Record<string, unknown> = {
    collection_id: id,
    raindrop_account: account,
    raindrop_parent: nested && !orphaned ? String(parent) : undefined,
    title,
    public: collection.public === true,
    shared:
      collection.collaborators !== undefined &&
      collection.collaborators !== null,
    access_level:
      typeof collection.access?.level === "number"
        ? collection.access.level
        : undefined,
    color: text(collection.color),
    view: text(collection.view),
    position: nested
      ? Number.isInteger(collection.sort)
        ? collection.sort
        : undefined
      : placed?.position,
    group: placed?.group,
  };
  link(properties, originals, "cover_url", cover);
  if (Object.keys(originals).length > 0) {
    properties["original_values"] = originals;
  }
  return {
    entry: {
      source_id: collectionKey(id),
      properties: withoutUndefined(properties),
      occurred_at: time(collection.created),
      changed_at: time(collection.lastUpdate),
      readOnlyReason: collectionReadOnly(collection),
      connections: {
        [childOf]:
          nested && !orphaned
            ? [{ type: collectionType.id, id: String(parent) }]
            : [],
      },
    },
    orphaned,
  };
}

function withoutUndefined(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).filter(([, value]) => value !== undefined),
  );
}
