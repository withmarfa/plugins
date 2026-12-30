import {
  isUnansweredDelete,
  SettingsRefused,
  takeTurns,
  type Entry,
  type Item,
  type RunContext,
  type ScopedRunContext,
  type SettingsDeclaration,
} from "@withmarfa/connector";
import {
  forgetRefusals,
  type thumbnailFromAddress,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import {
  endpoint,
  everything,
  pageSize,
  trash,
  RaindropFailed,
  type RaindropBookmark,
  type RaindropClient,
  type RaindropCollection,
  type RaindropStats,
  type RaindropUser,
} from "./client.js";
import { Files, proKey } from "./files.js";
import {
  progressOf,
  type Progress,
  type Read,
  type Sweep,
  without,
} from "./progress.js";
import {
  bookmarkOf,
  bookmarkType,
  collectionOf,
  spaceOf,
  collectionType,
  copyType,
  excerptOf,
  fileType,
  highlightType,
  placementOf,
  viewOnlyOf,
} from "./rows.js";
import { Unclaimed, type Kind } from "./journal.js";
import type { Writing } from "./write.js";
import { pack, unpack } from "./seen.js";
import { heldThumbnails, makeThumbnails, type Covers } from "./thumbnails.js";

type Scope = Pick<
  ScopedRunContext<SettingsDeclaration>,
  | "upsert"
  | "archive"
  | "derive"
  | "held"
  | "state"
  | "log"
  | "signal"
  | "inspect"
  | "known"
  | "unread"
  | "stillThere"
>;

interface Shared {
  readonly account: string;
  readonly collections: () => Promise<readonly RaindropCollection[]>;
  readonly files: Files;
  readonly covers: Covers | undefined;
  readonly hinted: boolean;
  readonly unclaimed: Unclaimed;
  /** When the oldest bookmark last changed that was left out, itself or a highlight, since a create with no answer may have made it. */
  left: string | undefined;
  // A bookmark whose move to Trash got no answer is read again by the run that
  // finds out whether it was restored since.
  readonly undecided: boolean;
  /** What Raindrop refused to show, by the condition key that names it. */
  readonly refused: Map<string, string>;
  readonly refiled: Writing["refiled"];
}

export const scopeName = "library";
const progressKey = "library";
const askedKey = "edited-asked";

// Each takes a request, so a run that read only part asks about this many bookmarks changed in Marfa.
export const editedPerRun = 100;

const day = 24 * 60 * 60 * 1000;

export const unsettledKey = "sweep-unsettled";
export const parentMissingKey = (id: string): string =>
  `collection-parent-missing:${id}`;

const unreadableKey = (kind: "collection" | "bookmark", id: string): string =>
  `unreadable:${kind}:${id}`;

function refusedOne(error: unknown): error is RaindropFailed {
  return (
    error instanceof RaindropFailed &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429
  );
}

function readOf(at: Date, stats: RaindropStats): Read {
  return {
    at: at.toISOString(),
    all: stats.all,
    trash: stats.trash,
    changed: stats.changed,
  };
}

// Clocks differ and Raindrop may list a change late.
export const overlap = 10 * 60 * 1000;

export const maxChangedPasses = 3;

export function cutoffOf(last: Read): number {
  const at = Date.parse(last.at);
  const changed = last.changed === null ? Number.NaN : Date.parse(last.changed);
  return (Number.isNaN(changed) ? at : Math.min(at, changed)) - overlap;
}

type Listed = Map<string, Set<string>>;

export interface ReadOptions {
  readonly client: RaindropClient;
  readonly now: () => Date;
  readonly thumbnail: typeof thumbnailFromAddress;
  readonly apiUrl: string;
  readonly maxBytes: number;
  readonly refiled: Writing["refiled"];
}

// A change in the fields written, such as a kind turned on, is read in full, since a read of what changed would bring them only onto the bookmarks Raindrop changed.
function markOf(written: (type: string) => readonly string[]): string {
  return JSON.stringify(
    [bookmarkType, collectionType, highlightType, copyType, fileType].map(
      (type) => [type.id, [...written(type.id)].sort()],
    ),
  );
}

export async function read(
  context: Pick<
    RunContext<SettingsDeclaration>,
    | "forScope"
    | "log"
    | "written"
    | "hints"
    | "pendingOutbound"
    | "state"
    | "unsent"
  >,
  options: ReadOptions,
): Promise<void> {
  const { client, now } = options;
  const started = now();
  const user = await client.user();
  const account = String(user._id);
  const scope = context.forScope(scopeName);
  const kept = progressOf(scope.state.get(progressKey));
  if (kept.account !== undefined && kept.account !== account) {
    throw new SettingsRefused(
      "raindrop_token is for another Raindrop account than the one this connector reads; set the token of that account, or install the connector again for this one",
    );
  }
  const progress: Progress = { ...kept, account };
  const refusals: ThumbnailRefusals = { ...kept.thumbs };
  let collections: Promise<RaindropCollection[]> | undefined;
  const shared: Shared = {
    account,
    collections: () =>
      (collections ??= client.collections().then((found) => {
        scope.stillThere(
          collectionType.id,
          found.map(({ _id }) => String(_id)),
        );
        return found;
      })),
    files: new Files({
      client,
      account,
      now,
      api: endpoint(options.apiUrl),
      max: options.maxBytes,
      pro: user.pro,
      copies: context.written(copyType.id).length > 0,
      uploads: context.written(fileType.id).length > 0,
      kept: kept.files,
    }),
    covers: context.written(bookmarkType.id).includes("thumbnail")
      ? {
          make: options.thumbnail,
          signal: scope.signal,
          now,
          refusals,
          cursor: kept.thumbsCursor,
          waiting: new Map(),
        }
      : undefined,
    hinted: context.hints !== undefined,
    unclaimed: new Unclaimed(context.pendingOutbound()),
    left: kept.left,
    undecided: context
      .pendingOutbound()
      .some(
        (one) =>
          !one.acknowledged &&
          isUnansweredDelete(one) &&
          one.change.kind === "trashed",
      ),
    refused: new Map(),
    refiled: options.refiled,
  };
  if (shared.files.copies && user.pro === false) {
    context.log.condition(
      proKey,
      "Raindrop keeps permanent copies for Pro accounts only, and this account is not one, so its copies are not kept",
    );
  }
  if (context.hints !== undefined) {
    await readHinted(scope, client, shared, user, context.hints);
    await nameRefused(context, scope, shared);
    await thumbnailPass(scope, shared);
    return;
  }
  const { finished, whole } = await readLibrary(
    context,
    scope,
    options,
    shared,
    { user, kept, progress, started },
  );
  if (!whole) await readEdited(context, scope, client, shared);
  await nameRefused(context, scope, shared);
  await thumbnailPass(scope, shared);
  if (!finished) return;
  await shared.files.process(context.forScope, async (scope, state) => {
    const rest = without(progressOf(scope.state.get(progressKey)), "files");
    const result = await scope.state.checkpoint(progressKey, {
      ...rest,
      ...(state !== undefined && { files: state }),
    });
    return result.committed;
  });
}

async function readLibrary(
  context: Pick<RunContext<SettingsDeclaration>, "log" | "written">,
  scope: Scope,
  options: ReadOptions,
  shared: Shared,
  run: {
    user: RaindropUser;
    kept: Progress;
    progress: Progress;
    started: Date;
  },
): Promise<{ finished: boolean; whole: boolean }> {
  const { client } = options;
  const { user, kept, progress, started } = run;
  await readCollections(scope, client, shared, user);
  if (kept.account === undefined) await save(scope, progress, shared);

  const stats = await client.stats();
  const last = progress.read;
  const mark = markOf(context.written);
  const due =
    progress.sweep !== undefined ||
    progress.swept === undefined ||
    progress.mark !== mark ||
    started.getTime() - Date.parse(progress.swept) >= day ||
    // The copies and files kept waiting are done, and more wait unlisted.
    shared.files.drained ||
    // A bookmark deleted for good leaves no trace a read of changes finds.
    (last !== undefined && stats.all + stats.trash < last.all + last.trash);
  // With no read to reach back to, everything is read.
  if (due || last === undefined) {
    const resumed = progress.sweep !== undefined;
    const swept = await sweep(scope, options, shared, progress, stats, mark);
    const finished = swept !== "unsettled";
    // A sweep taken up where an earlier run stopped did not list the pages before it, so what those pages raised stands.
    if (!finished || resumed) Files.unreached(context.log);
    return { finished, whole: swept === "whole" && !resumed };
  } else {
    context.log.unreached({ keys: [unsettledKey] });
    Files.unreached(context.log);
    const { left } = shared;
    if (
      left !== undefined ||
      last.changed !== stats.changed ||
      last.trash !== stats.trash ||
      last.all !== stats.all
    ) {
      shared.left = undefined;
      const cutoff = cutoffOf(last);
      const settled = await readChanged(
        scope,
        client,
        shared,
        left === undefined
          ? cutoff
          : Math.min(cutoff, Date.parse(left) - overlap),
        stats,
      );
      if (!settled && left !== undefined) leaveOut(shared, left);
      // Measured from the stats it began with, so a bookmark deleted for good while it read still makes the next run sweep. One Raindrop changed under every time leaves the last read where it was.
      await save(
        scope,
        settled && !shared.undecided
          ? { ...progress, read: readOf(started, stats) }
          : progress,
        shared,
      );
      return { finished: true, whole: settled };
    }
  }
  return { finished: true, whole: true };
}

async function thumbnailPass(scope: Scope, shared: Shared): Promise<void> {
  const { covers } = shared;
  if (covers === undefined || covers.waiting.size === 0) return;
  // A thumbnail that cannot be made leaves the bookmark without one and is no condition.
  try {
    const done = await makeThumbnails(covers, (id, uri, address) =>
      scope.derive(
        bookmarkType.id,
        [id],
        { thumbnail: uri },
        { when: { image_url: address } },
      ),
    );
    scope.log.info(
      `thumbnails: ${String(done.made)} made, ${String(done.left)} left for the next run${done.error === undefined ? "" : `, ${String(done.unwritten)} not written: ${done.error}`}`,
    );
  } catch (error) {
    if (scope.signal.aborted) throw error;
    scope.log.info(
      `thumbnails: not made this run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const rest = without(
    progressOf(scope.state.get(progressKey)),
    "thumbs",
    "thumbsCursor",
  );
  const result = await scope.state.checkpoint(progressKey, {
    ...rest,
    ...coversOf(covers),
  });
  if (!result.committed) {
    scope.log.warn(
      `the refused covers were not saved (${result.reason}), so they are asked again`,
    );
  }
}

function coversOf(covers: Covers | undefined): Partial<Progress> {
  if (covers === undefined) return {};
  return {
    ...(Object.keys(covers.refusals).length > 0 && {
      thumbs: covers.refusals,
    }),
    ...(covers.cursor !== undefined && { thumbsCursor: covers.cursor }),
  };
}

async function save(
  scope: Scope,
  progress: Progress,
  shared: Shared,
): Promise<void> {
  const rest = without(progress, "files", "thumbs", "thumbsCursor", "left");
  const files = shared.files.state();
  const result = await scope.state.checkpoint(progressKey, {
    ...rest,
    ...(shared.left !== undefined && { left: shared.left }),
    ...(files !== undefined && { files }),
    ...coversOf(shared.covers),
  });
  if (!result.committed) {
    scope.log.warn(
      `the read's progress was not saved (${result.reason}), so it is read again`,
    );
  }
}

// A change during the read moves bookmarks between pages, which can leave one out, so a read during which `/user/stats` moved is read again, up to `maxChangedPasses`.
async function readChanged(
  scope: Scope,
  client: RaindropClient,
  shared: Shared,
  cutoff: number,
  stats: RaindropStats,
): Promise<boolean> {
  const listed: Listed = new Map();
  const written = new Map<number, string | undefined>();
  const before = (item: RaindropBookmark): boolean =>
    Date.parse(item.lastUpdate ?? "") < cutoff;
  let start = stats;
  let settled = false;
  for (let pass = 0; pass < maxChangedPasses; pass += 1) {
    for (const space of [everything, trash]) {
      for (let page = 0; ; page += 1) {
        const items = await client.page(space, page, "-lastUpdate");
        const fresh = items.filter(
          (item) =>
            !before(item) &&
            (!written.has(item._id) ||
              written.get(item._id) !== item.lastUpdate),
        );
        for (const item of fresh) written.set(item._id, item.lastUpdate);
        await write(scope, shared, fresh, new Set(), listed);
        const last = items.at(-1);
        if (items.length < pageSize || (last !== undefined && before(last))) {
          break;
        }
      }
    }
    const end = await client.stats();
    if (
      end.changed === start.changed &&
      end.all === start.all &&
      end.trash === start.trash
    ) {
      settled = true;
      break;
    }
    start = end;
  }
  await settleHighlights(scope, listed, new Set());
  if (!settled) {
    scope.log.warn(
      `Raindrop changed during each of ${String(maxChangedPasses)} reads of what changed, so the next run reads from the same point again`,
    );
  }
  return settled;
}

type Named = ReadonlyMap<string, ReadonlySet<string>>;

// Takes no checkpoint and moves no cursor, since the rest was not read; archives only a named row Raindrop no longer has.
async function readHinted(
  scope: Scope,
  client: RaindropClient,
  shared: Shared,
  user: RaindropUser,
  hints: Named,
): Promise<void> {
  const placement = placementOf(user.groups);
  const found: Entry[] = [];
  const goneCollections: string[] = [];
  for (const id of hints.get(collectionType.id) ?? []) {
    const collection = await oneOf(scope, shared, "collection", id, () =>
      client.collection(id),
    );
    if (collection === null) continue;
    if (collection === undefined) {
      goneCollections.push(id);
      continue;
    }
    if (
      shared.unclaimed.collection(collection) &&
      (await leftOut(scope, "collection", [id])).size > 0
    )
      continue;
    // Raindrop named the parent, so it is taken as there.
    const parent = collection.parent?.$id;
    const present = new Set(typeof parent === "number" ? [parent] : []);
    found.push(
      collectionOf(collection, shared.account, placement, present).entry,
    );
  }
  if (found.length > 0) await scope.upsert(collectionType.id, found);
  if (goneCollections.length > 0) {
    await scope.archive(collectionType.id, goneCollections);
  }

  const { ids, bookmarks } = await namedBookmarks(scope, hints);
  const failed = await readBookmarks(scope, client, shared, ids, bookmarks);
  if (failed !== undefined) throw failed;
}

// The bookmarks to read for the rows named, since a highlight is read with its bookmark, and the bookmark rows where they were read to tell.
async function namedBookmarks(
  scope: Scope,
  named: Named,
): Promise<{ ids: Set<string>; bookmarks: Item[] | undefined }> {
  const ids = new Set(named.get(bookmarkType.id) ?? []);
  const highlights = named.get(highlightType.id) ?? new Set<string>();
  if (highlights.size === 0) return { ids, bookmarks: undefined };
  const { rows: bookmarks } = await scope.held(bookmarkType.id, {
    state: "any",
  });
  const linkOf = new Map<string, string>();
  for (const row of bookmarks) {
    const id = row.properties["raindrop_id"];
    if (typeof id === "string") linkOf.set(row.id, id);
  }
  const { rows } = await scope.held(highlightType.id, {
    state: "any",
    edges: true,
  });
  for (const row of rows) {
    const id = row.properties["highlight_id"];
    if (typeof id !== "string" || !highlights.has(id)) continue;
    const target = row.edges?.[excerptOf]?.data[0]?.to_id;
    const bookmark = target === undefined ? undefined : linkOf.get(target);
    if (bookmark !== undefined) ids.add(bookmark);
  }
  return { ids, bookmarks };
}

// Stops at the first that Raindrop fails to answer, which it returns, and keeps what it read before.
async function readBookmarks(
  scope: Scope,
  client: RaindropClient,
  shared: Shared,
  ids: Iterable<string>,
  bookmarks: readonly Item[] | undefined,
  asking?: (id: string) => void,
): Promise<RaindropFailed | undefined> {
  const items: RaindropBookmark[] = [];
  const gone: string[] = [];
  let failed: RaindropFailed | undefined;
  for (const id of ids) {
    asking?.(id);
    try {
      const bookmark = await oneOf(scope, shared, "bookmark", id, () =>
        client.bookmark(id),
      );
      if (bookmark === null) continue;
      if (bookmark === undefined) gone.push(id);
      else items.push(bookmark);
    } catch (error) {
      if (scope.signal.aborted || !(error instanceof RaindropFailed))
        throw error;
      failed = error;
      break;
    }
  }
  const listed: Listed = new Map();
  await write(scope, shared, items, new Set(), listed);
  if (gone.length > 0) {
    await scope.archive(bookmarkType.id, gone);
    await shared.files.follow(scope, gone);
  }
  await settleHighlights(scope, listed, new Set(gone), bookmarks);
  return failed;
}

// An edit of a bookmark this run did not read waits, so it is not sent over a later change in Raindrop: those changed in Marfa are read by ID, some each run.
async function readEdited(
  context: Pick<RunContext<SettingsDeclaration>, "state" | "unsent">,
  scope: Scope,
  client: RaindropClient,
  shared: Shared,
): Promise<void> {
  for (const type of [bookmarkType.id, highlightType.id]) scope.unread(type);
  const { ids, bookmarks } = await namedBookmarks(
    scope,
    await context.unsent(),
  );
  if (ids.size === 0) return;
  const asked: string[] = [];
  const failed = await readBookmarks(
    scope,
    client,
    // What is read again here moves no place in the copies and files.
    { ...shared, hinted: true },
    takeTurns(ids, context.state.get(askedKey)).slice(0, editedPerRun),
    bookmarks,
    (id) => {
      asked.push(unreadableKey("bookmark", id));
      context.state.set(askedKey, id);
    },
  );
  const answered = new Set(failed === undefined ? asked : asked.slice(0, -1));
  scope.log.unreached({
    keys: [...ids]
      .map((id) => unreadableKey("bookmark", id))
      .filter((key) => !answered.has(key)),
  });
  if (failed !== undefined) {
    scope.log.warn(
      `Raindrop did not answer for each bookmark changed in Marfa (${failed.message}), so the change to the rest waits for a later run`,
    );
  }
}

const waitsFor = (kind: string, id: string, { message }: Error): string =>
  `Raindrop refuses to show the ${kind} ${id} (${message}), so the change made to it in Marfa waits until Raindrop shows it`;

/** Says which edits wait for something Raindrop refuses to show, since nothing else would for as long as it does. */
async function nameRefused(
  context: Pick<RunContext<SettingsDeclaration>, "unsent">,
  scope: Scope,
  { refused }: Shared,
): Promise<void> {
  if (refused.size === 0) return;
  const unsent = await context.unsent();
  const { ids: bookmarks } = await namedBookmarks(scope, unsent);
  const waiting = [
    ...[...(unsent.get(collectionType.id) ?? [])].map((id) =>
      unreadableKey("collection", id),
    ),
    ...[...bookmarks].map((id) => unreadableKey("bookmark", id)),
  ];
  for (const key of waiting) {
    const why = refused.get(key);
    if (why !== undefined) scope.log.condition(key, why);
  }
}

async function oneOf<T>(
  scope: Scope,
  { refused }: Shared,
  kind: "collection" | "bookmark",
  id: string,
  get: () => Promise<T>,
): Promise<T | null> {
  try {
    return await get();
  } catch (error) {
    if (!refusedOne(error)) throw error;
    scope.log.warn(
      `the Raindrop ${kind} ${id} could not be read (${error.message}), so it is left as it is`,
    );
    refused.set(unreadableKey(kind, id), waitsFor(kind, id, error));
    return null;
  }
}

const typeOf: Record<Kind, string> = {
  bookmark: bookmarkType.id,
  collection: collectionType.id,
  highlight: highlightType.id,
};

/** Those of these, which pending creates may have made, that no item in Marfa has. */
async function leftOut(
  scope: Scope,
  kind: Kind,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const known = await scope.known(typeOf[kind], ids);
  return new Set(ids.filter((id) => !known.has(id)));
}

function leaveOut(shared: Shared, at: string | undefined): void {
  if (at !== undefined && !(Date.parse(shared.left ?? "") <= Date.parse(at)))
    shared.left = at;
}

async function readCollections(
  scope: Scope,
  client: RaindropClient,
  shared: Shared,
  user: RaindropUser,
): Promise<void> {
  const { account, unclaimed, collections: listed, refused } = shared;
  const collections = await listed();
  const present = new Set(collections.map((collection) => collection._id));
  const placement = placementOf(user.groups);
  const entryOf = (
    collection: (typeof collections)[number],
    known: ReadonlySet<number>,
  ): Entry => {
    const { entry, orphaned } = collectionOf(
      collection,
      account,
      placement,
      known,
    );
    if (orphaned) {
      scope.log.condition(
        parentMissingKey(String(collection._id)),
        `the Raindrop collection ${String(collection._id)} names a parent collection Raindrop did not list, so it sits at the top level`,
      );
    }
    return entry;
  };
  const left = await leftOut(
    scope,
    "collection",
    collections
      .filter((collection) => unclaimed.collection(collection))
      .map(({ _id }) => String(_id)),
  );
  await scope.upsert(
    collectionType.id,
    collections
      .filter(({ _id }) => !left.has(String(_id)))
      .map((collection) => entryOf(collection, present)),
  );

  const gone: string[] = [];
  const found: Entry[] = [];
  let failed: Error | undefined;
  const { rows, waiting } = await scope.held(collectionType.id);
  const held = new Set(
    [...rows, ...waiting].map((row) => row.properties["collection_id"]),
  );
  for (const id of held) {
    if (typeof id !== "string" || present.has(Number(id))) continue;
    try {
      const collection = await client.collection(id);
      if (collection === undefined) gone.push(id);
      else found.push(entryOf(collection, present));
    } catch (error) {
      if (scope.signal.aborted) throw error;
      if (refusedOne(error)) {
        scope.log.warn(
          `the Raindrop collection ${id} was not listed and could not be read (${error.message}), so it is kept`,
        );
        scope.unread(collectionType.id, [id]);
        refused.set(
          unreadableKey("collection", id),
          waitsFor("collection", id, error),
        );
        continue;
      }
      failed = error instanceof Error ? error : new Error(String(error));
      break;
    }
  }
  if (found.length > 0) await scope.upsert(collectionType.id, found);
  if (gone.length > 0) await scope.archive(collectionType.id, gone);
  if (failed !== undefined) throw failed;
}

async function write(
  scope: Scope,
  shared: Shared,
  items: readonly RaindropBookmark[],
  seen: Set<number>,
  listed: Listed,
): Promise<void> {
  // One that a pending create may have made is not handed over.
  scope.stillThere(
    bookmarkType.id,
    items
      .filter((item) => spaceOf(item) !== trash)
      .map(({ _id }) => String(_id)),
  );
  const { unclaimed } = shared;
  const left = await leftOut(
    scope,
    "bookmark",
    items
      .filter((item) => unclaimed.bookmark(item))
      .map(({ _id }) => String(_id)),
  );
  const leftHighlights = await leftOut(
    scope,
    "highlight",
    items.flatMap((item) => [...unclaimed.highlightsOf(item)]),
  );
  for (const { _id, highlights = [], lastUpdate } of items)
    if (
      left.has(String(_id)) ||
      highlights.some((one) => leftHighlights.has(one._id))
    )
      leaveOut(shared, lastUpdate);
  const fresh = items.filter(
    ({ _id }) => !seen.has(_id) && !left.has(String(_id)),
  );
  for (const item of fresh) seen.add(item._id);
  if (fresh.length === 0) return;
  const wasIn = await heldCollections(
    scope,
    fresh
      .filter((item) => spaceOf(item) === trash)
      .map((item) => String(item._id)),
  );
  // Listed only when a bookmark is in a collection, so a hinted read of Unsorted bookmarks lists none.
  const viewOnly = fresh.some((item) => spaceOf(item) > 0)
    ? viewOnlyOf(await shared.collections())
    : new Set<number>();
  const bookmarks = fresh.map((item) => {
    const bookmark = bookmarkOf(
      item,
      shared.account,
      viewOnly,
      wasIn.get(String(item._id)),
    );
    const { changed_at: changedAt, ...entry } = bookmark.entry;
    const isRefiled = shared.refiled.get(item._id) === bookmark.space;
    return {
      ...bookmark,
      entry: {
        ...entry,
        ...(!isRefiled && { changed_at: changedAt }),
      },
      highlights: bookmark.highlights.filter(
        ({ properties }) =>
          !leftHighlights.has(String(properties["highlight_id"])),
      ),
    };
  });
  await scope.upsert(
    bookmarkType.id,
    await withThumbnails(scope, shared, bookmarks),
  );
  const trashed = bookmarks
    .filter((bookmark) => bookmark.space === trash)
    .map((bookmark) => bookmark.id);
  if (trashed.length > 0) {
    await scope.archive(bookmarkType.id, trashed);
    await shared.files.follow(scope, trashed);
  }
  if (!shared.hinted) await shared.files.offer(scope, fresh);
  const highlights = bookmarks.flatMap((bookmark) => bookmark.highlights);
  if (highlights.length > 0) await scope.upsert(highlightType.id, highlights);
  const blank = bookmarks.reduce((sum, bookmark) => sum + bookmark.blank, 0);
  if (blank > 0) {
    scope.log.warn(
      `${String(blank)} highlight${blank === 1 ? " has" : "s have"} no passage and ${blank === 1 ? "is" : "are"} left out`,
    );
  }
  for (const bookmark of bookmarks) {
    listed.set(
      bookmark.id,
      new Set(
        bookmark.highlights.map((highlight) =>
          String(highlight.properties["highlight_id"]),
        ),
      ),
    );
  }
}

async function heldCollections(
  scope: Scope,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  if (ids.length === 0) return held;
  const { items } = await scope.inspect(bookmarkType.id, { links: ids });
  for (const item of items) {
    const id = item.properties["raindrop_id"];
    const collection = item.properties["raindrop_collection"];
    if (typeof id === "string" && typeof collection === "string") {
      held.set(id, collection);
    }
  }
  return held;
}

async function withThumbnails(
  scope: Scope,
  shared: Shared,
  bookmarks: readonly ReturnType<typeof bookmarkOf>[],
): Promise<Entry[]> {
  const { covers } = shared;
  if (covers === undefined) return bookmarks.map((one) => one.entry);
  const covered = bookmarks.filter(
    (one) => typeof one.entry.properties["image_url"] === "string",
  );
  const held = new Map<string, string>();
  if (covered.length > 0) {
    const { items } = await scope.inspect(bookmarkType.id, {
      links: covered.map((one) => one.id),
    });
    for (const item of items) {
      const id = item.properties["raindrop_id"];
      const thumbnail = item.properties["thumbnail"];
      if (typeof id === "string" && typeof thumbnail === "string")
        held.set(id, thumbnail);
    }
  }
  const made = heldThumbnails(
    covers,
    covered.map((one) => ({
      id: one.id,
      entry: one.entry,
      trashed: one.space === trash,
    })),
    held,
  );
  const byId = new Map(covered.map((one, at) => [one.id, made[at]]));
  return bookmarks.map((one) => byId.get(one.id) ?? one.entry);
}

async function settleHighlights(
  scope: Scope,
  listed: Listed,
  gone: ReadonlySet<string>,
  bookmarks?: readonly Item[],
): Promise<void> {
  if (listed.size === 0 && gone.size === 0) return;
  const linkOf = new Map<string, string>();
  for (const row of bookmarks ??
    (await scope.held(bookmarkType.id, { state: "any" })).rows) {
    const id = row.properties["raindrop_id"];
    if (typeof id === "string") linkOf.set(row.id, id);
  }
  const archive: string[] = [];
  for (const { id, bookmark } of await heldHighlights(scope, linkOf)) {
    const kept = listed.get(bookmark);
    if (gone.has(bookmark) || (kept !== undefined && !kept.has(id))) {
      archive.push(id);
    }
  }
  if (archive.length > 0) await scope.archive(highlightType.id, archive);
}

// Past it, the sweep asks about these and leaves the rest to the next.
export const maxCandidates = 10_000;

export const maxPasses = 3;

// Passes that did not add up have shifted pages that can leave out bookmarks Raindrop still holds.
export const unsettledAsks = 100;

function fresh(at: Date, stats: RaindropStats, pass: number): Sweep {
  return {
    started: readOf(at, stats),
    space: everything,
    page: 0,
    pass,
    listed: [0, 0],
    candidates: pack(new Set()) ?? "",
  };
}

interface HeldBookmark {
  readonly id: string;
  readonly active: boolean;
  readonly space: number;
  // `Infinity` where its row says not, so it is weighed only once its space is read to the end.
  readonly saved: number;
}

interface Ledger {
  readonly spaces: ReadonlyMap<number, readonly HeldBookmark[]>;
  readonly highlights: Map<string, Set<string>>;
}

// Each highlight Marfa holds or may hold yet, with its bookmark's ID. `linkOf` has
// that ID by the bookmark's row.
async function heldHighlights(
  scope: Scope,
  linkOf: ReadonlyMap<string, string>,
): Promise<{ id: string; bookmark: string }[]> {
  const { rows, waiting } = await scope.held(highlightType.id, {
    state: "active",
    edges: true,
  });
  return [
    ...rows.map((row) => ({
      row,
      bookmark: linkOf.get(row.edges?.[excerptOf]?.data[0]?.to_id ?? ""),
    })),
    ...waiting.map((row) => ({
      row,
      bookmark: row.connections?.[excerptOf]?.[0]?.id,
    })),
  ].flatMap(({ row, bookmark }) => {
    const id = row.properties["highlight_id"];
    return typeof id === "string" && bookmark !== undefined
      ? [{ id, bookmark }]
      : [];
  });
}

async function ledgerOf(scope: Scope): Promise<Ledger> {
  const { rows, waiting } = await scope.held(bookmarkType.id, { state: "any" });
  const linkOf = new Map<string, string>();
  const spaces = new Map<number, HeldBookmark[]>([
    [everything, []],
    [trash, []],
  ]);
  for (const row of [...rows, ...waiting]) {
    const id = row.properties["raindrop_id"];
    if (typeof id !== "string") continue;
    if ("id" in row) linkOf.set(row.id, id);
    const savedAt = row.properties["saved_at"];
    const saved =
      typeof savedAt === "string" ? Date.parse(savedAt) : Number.NaN;
    const space = row.properties["in_trash"] === true ? trash : everything;
    spaces.get(space)?.push({
      id,
      active: !("state" in row) || row.state === "active",
      space,
      saved: Number.isNaN(saved) ? Number.POSITIVE_INFINITY : saved,
    });
  }
  for (const list of spaces.values()) list.sort((a, b) => a.saved - b.saved);
  const highlights = new Map<string, Set<string>>();
  for (const { id, bookmark } of await heldHighlights(scope, linkOf)) {
    const kept = highlights.get(bookmark) ?? new Set<string>();
    kept.add(id);
    highlights.set(bookmark, kept);
  }
  return { spaces, highlights };
}

async function settle(
  scope: Scope,
  ledger: Ledger,
  listed: Listed,
  gone: readonly string[] = [],
): Promise<void> {
  const archive: string[] = [];
  for (const [bookmark, kept] of listed) {
    const held = ledger.highlights.get(bookmark);
    if (held === undefined) continue;
    for (const id of held) {
      if (!kept.has(id)) {
        archive.push(id);
        held.delete(id);
      }
    }
    if (held.size === 0) ledger.highlights.delete(bookmark);
  }
  for (const bookmark of gone) {
    archive.push(...(ledger.highlights.get(bookmark) ?? []));
    ledger.highlights.delete(bookmark);
  }
  if (archive.length > 0) await scope.archive(highlightType.id, archive);
}

// A held bookmark the listing passed without naming is asked about and archived where Raindrop answers it has none. A pass during which `/user/stats` moved, or whose count differs from it, is read again.
async function sweep(
  scope: Scope,
  { client, now }: ReadOptions,
  shared: Shared,
  progress: Progress,
  stats: RaindropStats,
  mark: string,
): Promise<"whole" | "part" | "unsettled"> {
  let current = progress.sweep ?? fresh(now(), stats, 0);
  let resumed = progress.sweep !== undefined;
  // What the settle check compares against: the pass's start, or for a pass taken up after a stop, this run's start.
  let baseline: Read = resumed ? readOf(now(), stats) : current.started;
  let asks = unsettledAsks;
  const goneAll = new Set<string>();
  // This sweep offers every copy and file again, and reads what was left out.
  if (!resumed) {
    shared.files.relist();
    shared.left = undefined;
  }
  const ledger = await ledgerOf(scope);
  let candidates = unpack(current.candidates);
  let more = current.more === true;
  const keep = (): void => {
    current = {
      ...current,
      candidates: pack(candidates) ?? "",
      ...(more && { more: true }),
    };
  };
  const pass = (id: string): void => {
    if (candidates.size < maxCandidates) candidates.add(Number(id));
    else more = true;
  };
  const ask = async (ids: readonly number[]): Promise<Error | undefined> => {
    const gone: string[] = [];
    const answered: RaindropBookmark[] = [];
    let failed: Error | undefined;
    for (const id of ids) {
      try {
        const found = await client.bookmark(String(id));
        if (found === undefined) gone.push(String(id));
        else answered.push(found);
        candidates.delete(id);
      } catch (error) {
        if (scope.signal.aborted || error instanceof SettingsRefused) {
          throw error;
        }
        if (refusedOne(error)) {
          scope.log.warn(
            `the Raindrop bookmark ${String(id)} was not listed and could not be read (${error.message}), so it is kept`,
          );
          shared.refused.set(
            unreadableKey("bookmark", String(id)),
            waitsFor("bookmark", String(id), error),
          );
          scope.unread(bookmarkType.id, [String(id)]);
          scope.unread(
            highlightType.id,
            ledger.highlights.get(String(id)) ?? [],
          );
          candidates.delete(id);
          continue;
        }
        failed = error instanceof Error ? error : new Error(String(error));
        break;
      }
    }
    const listed: Listed = new Map();
    await write(scope, shared, answered, new Set(), listed);
    await settle(scope, ledger, listed);
    if (gone.length > 0) {
      for (const id of gone) goneAll.add(id);
      await scope.archive(bookmarkType.id, gone);
      await shared.files.follow(scope, gone);
      await settle(scope, ledger, new Map(), gone);
    }
    return failed;
  };
  const stop = async (failed: Error): Promise<never> => {
    keep();
    await save(scope, { ...progress, sweep: current }, shared);
    throw failed;
  };
  let listedIn = new Map<number, Set<number>>();
  for (;;) {
    listedIn = new Map<number, Set<number>>([
      [everything, new Set()],
      [trash, new Set()],
    ]);
    const spaces = [everything, trash].filter(
      (space) => space === trash || current.space === everything,
    );
    for (const space of spaces) {
      const seen = listedIn.get(space) ?? new Set<number>();
      const held = ledger.spaces.get(space) ?? [];
      const sameSpace = space === current.space;
      let page = !sameSpace
        ? 0
        : resumed
          ? Math.max(0, current.page - 1)
          : current.page;
      // The page read again after a stop was counted before it.
      const reread = sameSpace && resumed && current.page > 0 ? page : -1;
      const cursor = sameSpace ? current.cursor : undefined;
      let next =
        cursor === undefined ? 0 : held.findIndex((one) => one.saved >= cursor);
      if (next < 0) next = held.length;
      const unlisted = (one: HeldBookmark): boolean =>
        !goneAll.has(one.id) &&
        !listedIn.get(everything)?.has(Number(one.id)) &&
        !listedIn.get(trash)?.has(Number(one.id)) &&
        (one.active || ledger.highlights.has(one.id));
      resumed = false;
      for (;;) {
        const items = await client.page(space, page);
        const unseen = items.filter((item) => !seen.has(item._id));
        for (const item of unseen) {
          seen.add(item._id);
          candidates.delete(item._id);
        }
        const listed: Listed = new Map();
        await write(scope, shared, unseen, new Set(), listed);
        await settle(scope, ledger, listed);
        const end = items.length < pageSize;
        const until = Date.parse(items.at(-1)?.created ?? "");
        while (next < held.length) {
          const one = held[next];
          if (one === undefined || (!end && !(one.saved < until))) break;
          if (unlisted(one)) pass(one.id);
          next += 1;
        }
        const counted = page === reread ? 0 : unseen.length;
        const [all, trashed] = current.listed;
        page += 1;
        current = {
          started: current.started,
          space,
          page,
          pass: current.pass,
          listed:
            space === everything
              ? [all + counted, trashed]
              : [all, trashed + counted],
          ...(!Number.isNaN(until) && { cursor: until }),
          candidates: current.candidates,
        };
        keep();
        await save(scope, { ...progress, sweep: current }, shared);
        if (end) break;
      }
      if (space === everything) {
        current = {
          started: current.started,
          space: trash,
          page: 0,
          pass: current.pass,
          listed: current.listed,
          candidates: current.candidates,
        };
      }
    }
    const after = await client.stats();
    const [all, trashed] = current.listed;
    const settled =
      after.all === baseline.all &&
      after.trash === baseline.trash &&
      after.changed === baseline.changed &&
      all === after.all &&
      trashed === after.trash;
    if (settled) break;
    const asking = [...candidates].sort((a, b) => a - b).slice(0, asks);
    asks -= asking.length;
    const failed = await ask(asking);
    if (failed !== undefined) await stop(failed);
    if (current.pass + 1 >= maxPasses) {
      scope.log.condition(
        unsettledKey,
        `${String(maxPasses)} reads of every Raindrop bookmark each found ${String(all)} outside Trash and ${String(trashed)} in it, where Raindrop counts ${String(after.all)} and ${String(after.trash)}, or Raindrop changed while they read, so the next run reads them all again; only bookmarks Raindrop answers it has not got are archived meanwhile`,
      );
      await save(
        scope,
        {
          ...(progress.account !== undefined && { account: progress.account }),
          ...(progress.read !== undefined && { read: progress.read }),
          ...(progress.mark !== undefined && { mark: progress.mark }),
        },
        shared,
      );
      return "unsettled";
    }
    current = fresh(now(), after, current.pass + 1);
    baseline = current.started;
    candidates = new Set();
    more = false;
  }

  const failed = await ask([...candidates].sort((a, b) => a - b));
  if (shared.covers !== undefined) {
    const keep = new Set([
      ...[...ledger.spaces.values()].flatMap((list) =>
        list.map((one) => one.id),
      ),
      ...[...listedIn.values()].flatMap((ids) => [...ids].map(String)),
    ]);
    for (const id of goneAll) keep.delete(id);
    forgetRefusals(shared.covers.refusals, keep);
  }
  if (failed !== undefined) await stop(failed);
  await save(
    scope,
    {
      ...(progress.account !== undefined && { account: progress.account }),
      // A sweep that kept only some of what it passed sweeps again.
      ...(!more && { swept: current.started.at }),
      read: current.started,
      mark,
    },
    shared,
  );
  return more ? "part" : "whole";
}
