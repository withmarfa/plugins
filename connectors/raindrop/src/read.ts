import {
  SettingsRefused,
  type Entry,
  type Item,
  type RunContext,
  type ScopedRunContext,
  type SettingsDeclaration,
} from "@withmarfa/connector";
import {
  forgetRefusals,
  type HeldThumbnail,
  type thumbnailFromAddress,
  type ThumbnailRefusals,
} from "@withmarfa/connector/thumbnails";
import {
  everything,
  pageSize,
  trash,
  RaindropFailed,
  type RaindropBookmark,
  type RaindropClient,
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
} from "./rows.js";
import { Unclaimed } from "./journal.js";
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
>;

/** What one read shares between its pages: the copies and files it queues,
 *  and the covers it keeps for the thumbnails made after it. */
interface Shared {
  readonly account: string;
  readonly files: Files;
  /** Absent where the bookmark's `thumbnail` field is not written. */
  readonly covers: Covers | undefined;
  /** Set for a read of only the rows Marfa named, which queues no copy or
   *  file. */
  readonly hinted: boolean;
  /** What creates still waiting may have made, which the read leaves out. */
  readonly unclaimed: Unclaimed;
}

/** The one read scope, so every write and checkpoint is in order. */
export const scopeName = "library";
const progressKey = "library";

const day = 24 * 60 * 60 * 1000;

export const unsettledKey = "sweep-unsettled";
export const parentMissingKey = (id: string): string =>
  `collection-parent-missing:${id}`;

/** Whether Raindrop refused this one thing, as a 403 on a bookmark it does
 *  not let the token read is, rather than failed. */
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

/** How far before the last read a read of what changed reaches back, for
 *  clocks that differ and a change Raindrop listed late. */
export const overlap = 10 * 60 * 1000;

/** The most times a read of what changed reads again because Raindrop
 *  changed while it read. */
export const maxChangedPasses = 3;

/** The time a read of what changed reads back to: the earlier of when the
 *  last read started and Raindrop's last change then, less `overlap`. */
export function cutoffOf(last: Read): number {
  const at = Date.parse(last.at);
  const changed = last.changed === null ? Number.NaN : Date.parse(last.changed);
  return (Number.isNaN(changed) ? at : Math.min(at, changed)) - overlap;
}

/** The bookmarks a read listed, each with the highlights it listed. */
type Listed = Map<string, Set<string>>;

export interface ReadOptions {
  readonly client: RaindropClient;
  readonly now: () => Date;
  readonly thumbnail: typeof thumbnailFromAddress;
  /** The API's address and the largest copy or file to keep. */
  readonly apiUrl: string;
  readonly maxBytes: number;
}

/** The fields each kind is written with now: a change in them, such as a
 *  kind turned on, is read in full, since a read of what changed would bring
 *  them only onto the bookmarks Raindrop changed. */
function markOf(written: (type: string) => readonly string[]): string {
  return JSON.stringify(
    [bookmarkType, collectionType, highlightType, copyType, fileType].map(
      (type) => [type.id, [...written(type.id)].sort()],
    ),
  );
}

/**
 * One whole read: the account, every collection, then the bookmarks that
 * changed, or every bookmark when a sweep is due, and then the copies and
 * files that wait to be fetched.
 */
export async function read(
  context: Pick<
    RunContext<SettingsDeclaration>,
    "forScope" | "log" | "written" | "hints" | "pendingOutbound"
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
  const shared: Shared = {
    account,
    files: new Files({
      client,
      account,
      now,
      api: options.apiUrl,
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
  };
  if (shared.files.copies && user.pro === false) {
    context.log.condition(
      proKey,
      "Raindrop keeps permanent copies for Pro accounts only, and this account is not one, so its copies are not kept",
    );
  }
  if (context.hints !== undefined) {
    await readHinted(scope, client, shared, user, context.hints);
    await thumbnailPass(scope, shared);
    return;
  }
  const finished = await readLibrary(context, scope, options, shared, {
    user,
    kept,
    progress,
    started,
  });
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

/** The collections, then the bookmarks that changed, or every bookmark when
 *  a sweep is due. Answers whether the read finished, so the copies and files
 *  that wait may be fetched. */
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
): Promise<boolean> {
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
    const finished = await sweep(scope, options, shared, progress, stats, mark);
    // A sweep taken up where an earlier run stopped did not list the pages
    // before it, so what those pages raised stands.
    if (!finished || resumed) Files.unreached(context.log);
    if (!finished) return false;
  } else {
    context.log.unreached({ keys: [unsettledKey] });
    Files.unreached(context.log);
    if (
      last.changed !== stats.changed ||
      last.trash !== stats.trash ||
      last.all !== stats.all
    ) {
      const settled = await readChanged(
        scope,
        client,
        shared,
        cutoffOf(last),
        stats,
      );
      // Measured from the stats it began with, so a bookmark deleted for
      // good while it read still makes the next run sweep. One Raindrop
      // changed under every time leaves the last read where it was.
      await save(
        scope,
        settled ? { ...progress, read: readOf(started, stats) } : progress,
        shared,
      );
    }
  }
  return true;
}

/**
 * Makes the thumbnails of the covers the read listed without one, and saves
 * the refusals and the cursor with the progress the read saved. A thumbnail
 * that cannot be made leaves the bookmark without one and is no condition.
 */
async function thumbnailPass(scope: Scope, shared: Shared): Promise<void> {
  const { covers } = shared;
  if (covers === undefined || covers.waiting.size === 0) return;
  try {
    const done = await makeThumbnails(covers, (id, uri) =>
      scope.derive(bookmarkType.id, [id], { thumbnail: uri }),
    );
    scope.log.info(
      `thumbnails: ${String(done.made)} made, ${String(done.left)} left for the next run`,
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

/** What the progress keeps of the covers. */
function coversOf(covers: Covers | undefined): Partial<Progress> {
  if (covers === undefined) return {};
  return {
    ...(Object.keys(covers.refusals).length > 0 && {
      thumbs: covers.refusals,
    }),
    ...(covers.cursor !== undefined && { thumbsCursor: covers.cursor }),
  };
}

/** Saves `progress` with what the read shares: the queue of copies and files
 *  and what it keeps of the covers. */
async function save(
  scope: Scope,
  progress: Progress,
  shared: Shared,
): Promise<void> {
  const rest = without(progress, "files", "thumbs", "thumbsCursor");
  const files = shared.files.state();
  const result = await scope.state.checkpoint(progressKey, {
    ...rest,
    ...(files !== undefined && { files }),
    ...coversOf(shared.covers),
  });
  if (!result.committed) {
    scope.log.warn(
      `the read's progress was not saved (${result.reason}), so it is read again`,
    );
  }
}

/**
 * Reads what changed since `cutoff`: each of all bookmarks and Trash from
 * the bookmark changed last, a page at a time, until a page ends with one
 * changed before `cutoff`. Raindrop lists a change there at once, where its
 * search lags by minutes. A change during the read moves bookmarks between
 * pages, which can leave one out, so a read during which `/user/stats`
 * moved is read again, up to `maxChangedPasses`, writing only what is new
 * or changed since it was listed. Answers whether one read began and ended
 * with the same stats.
 */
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

/**
 * Reads only the rows Marfa named, such as those whose change it just
 * carried: each bookmark and collection by its id, and each highlight
 * through its bookmark. It takes no checkpoint and moves no cursor, since
 * the rest was not read, and archives only a named row Raindrop no longer
 * has.
 */
async function readHinted(
  scope: Scope,
  client: RaindropClient,
  shared: Shared,
  user: RaindropUser,
  hints: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  const placement = placementOf(user.groups);
  const found: Entry[] = [];
  const goneCollections: string[] = [];
  for (const id of hints.get(collectionType.id) ?? []) {
    const collection = await oneOf(scope, "collection", id, () =>
      client.collection(id),
    );
    if (collection === null) continue;
    if (collection === undefined) {
      goneCollections.push(id);
      continue;
    }
    if (shared.unclaimed.collection(collection)) continue;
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

  const ids = new Set(hints.get(bookmarkType.id) ?? []);
  const highlights = hints.get(highlightType.id) ?? new Set<string>();
  let bookmarks: Item[] | undefined;
  if (highlights.size > 0) {
    bookmarks = await scope.held(bookmarkType.id, { state: "any" });
    const linkOf = new Map<string, string>();
    for (const row of bookmarks) {
      const id = row.properties["raindrop_id"];
      if (typeof id === "string") linkOf.set(row.id, id);
    }
    for (const row of await scope.held(highlightType.id, {
      state: "any",
      edges: true,
    })) {
      const id = row.properties["highlight_id"];
      if (typeof id !== "string" || !highlights.has(id)) continue;
      const target = row.edges?.[excerptOf]?.data[0]?.to_id;
      const bookmark = target === undefined ? undefined : linkOf.get(target);
      if (bookmark !== undefined) ids.add(bookmark);
    }
  }
  const items: RaindropBookmark[] = [];
  const gone: string[] = [];
  for (const id of ids) {
    const bookmark = await oneOf(scope, "bookmark", id, () =>
      client.bookmark(id),
    );
    if (bookmark === null) continue;
    if (bookmark === undefined) gone.push(id);
    else items.push(bookmark);
  }
  const listed: Listed = new Map();
  await write(scope, shared, items, new Set(), listed);
  if (gone.length > 0) {
    await scope.archive(bookmarkType.id, gone);
    await shared.files.follow(scope, gone);
  }
  await settleHighlights(scope, listed, new Set(gone), bookmarks);
}

/** What `get` answers, or `null` where Raindrop refused that one thing,
 *  which is then left as Marfa holds it. */
async function oneOf<T>(
  scope: Scope,
  kind: string,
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
    return null;
  }
}

/** Every collection, whole. One neither listing names is archived once
 *  Raindrop answers that it has no such collection. */
async function readCollections(
  scope: Scope,
  client: RaindropClient,
  { account, unclaimed }: Shared,
  user: RaindropUser,
): Promise<void> {
  const collections = await client.collections();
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
  await scope.upsert(
    collectionType.id,
    collections
      .filter((collection) => !unclaimed.collection(collection))
      .map((collection) => entryOf(collection, present)),
  );

  const gone: string[] = [];
  const found: Entry[] = [];
  let failed: Error | undefined;
  for (const row of await scope.held(collectionType.id)) {
    const id = row.properties["collection_id"];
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

/**
 * Writes one page of bookmarks with their highlights, leaving out any
 * `seen` holds already, and adds each to `seen` and `listed`. A bookmark in
 * Trash is archived.
 */
async function write(
  scope: Scope,
  shared: Shared,
  items: readonly RaindropBookmark[],
  seen: Set<number>,
  listed: Listed,
): Promise<void> {
  const fresh = items.filter(
    (item) => !seen.has(item._id) && !shared.unclaimed.bookmark(item),
  );
  for (const item of fresh) seen.add(item._id);
  if (fresh.length === 0) return;
  const wasIn = await heldCollections(
    scope,
    fresh
      .filter((item) => spaceOf(item) === trash)
      .map((item) => String(item._id)),
  );
  const bookmarks = fresh.map((item) => {
    const bookmark = bookmarkOf(
      item,
      shared.account,
      wasIn.get(String(item._id)),
    );
    const unclaimed = shared.unclaimed.highlightsOf(item);
    return unclaimed.size === 0
      ? bookmark
      : {
          ...bookmark,
          highlights: bookmark.highlights.filter(
            (highlight) =>
              !unclaimed.has(String(highlight.properties["highlight_id"])),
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

/** The collection each of these bookmarks in Trash was in, as its row
 *  holds it, by the bookmark's id. */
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

/** The bookmarks' entries, each with the thumbnail of its cover. */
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
  const held = new Map<string, HeldThumbnail>();
  if (covered.length > 0) {
    const { items } = await scope.inspect(bookmarkType.id, {
      links: covered.map((one) => one.id),
    });
    for (const item of items) {
      const id = item.properties["raindrop_id"];
      const image = item.properties["image_url"];
      const thumbnail = item.properties["thumbnail"];
      if (typeof id === "string") {
        held.set(id, {
          image: typeof image === "string" ? image : undefined,
          thumbnail: typeof thumbnail === "string" ? thumbnail : undefined,
        });
      }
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

/**
 * Archives each highlight whose bookmark this read listed without it, since
 * a listed bookmark carries all its highlights, and each highlight of a
 * bookmark in `gone`.
 */
async function settleHighlights(
  scope: Scope,
  listed: Listed,
  gone: ReadonlySet<string>,
  bookmarks?: readonly Item[],
): Promise<void> {
  if (listed.size === 0 && gone.size === 0) return;
  const linkOf = new Map<string, string>();
  for (const row of bookmarks ??
    (await scope.held(bookmarkType.id, { state: "any" }))) {
    const id = row.properties["raindrop_id"];
    if (typeof id === "string") linkOf.set(row.id, id);
  }
  const archive: string[] = [];
  for (const row of await scope.held(highlightType.id, {
    state: "active",
    edges: true,
  })) {
    const id = row.properties["highlight_id"];
    const target = row.edges?.[excerptOf]?.data[0]?.to_id;
    const bookmark = target === undefined ? undefined : linkOf.get(target);
    if (typeof id !== "string" || bookmark === undefined) continue;
    const kept = listed.get(bookmark);
    if (gone.has(bookmark) || (kept !== undefined && !kept.has(id))) {
      archive.push(id);
    }
  }
  if (archive.length > 0) await scope.archive(highlightType.id, archive);
}

/** The most held bookmarks a sweep keeps to ask about; past it, the sweep
 *  asks about these and leaves the rest to the next. */
export const maxCandidates = 10_000;

/** The most passes a sweep makes before it gives up on one during which
 *  nothing changed. */
export const maxPasses = 3;

/** The most bookmarks a run asks about after passes that did not add up,
 *  whose shifted pages can leave out bookmarks Raindrop still holds. */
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

/** A held bookmark as a sweep weighs it. */
interface HeldBookmark {
  readonly id: string;
  readonly active: boolean;
  readonly space: number;
  /** When it was saved, in milliseconds, or `Infinity` where its row says
   *  not, so it is weighed only once its space is read to the end. */
  readonly saved: number;
}

/** What a sweep reads of Marfa once a run: the held bookmarks of each space,
 *  oldest first, and the active highlights of each bookmark. */
interface Ledger {
  readonly spaces: ReadonlyMap<number, readonly HeldBookmark[]>;
  readonly highlights: Map<string, Set<string>>;
}

async function ledgerOf(scope: Scope): Promise<Ledger> {
  const rows = await scope.held(bookmarkType.id, { state: "any" });
  const linkOf = new Map<string, string>();
  const spaces = new Map<number, HeldBookmark[]>([
    [everything, []],
    [trash, []],
  ]);
  for (const row of rows) {
    const id = row.properties["raindrop_id"];
    if (typeof id !== "string") continue;
    linkOf.set(row.id, id);
    const savedAt = row.properties["saved_at"];
    const saved =
      typeof savedAt === "string" ? Date.parse(savedAt) : Number.NaN;
    const space = row.properties["in_trash"] === true ? trash : everything;
    spaces.get(space)?.push({
      id,
      active: row.state === "active",
      space,
      saved: Number.isNaN(saved) ? Number.POSITIVE_INFINITY : saved,
    });
  }
  for (const list of spaces.values()) list.sort((a, b) => a.saved - b.saved);
  const highlights = new Map<string, Set<string>>();
  for (const row of await scope.held(highlightType.id, {
    state: "active",
    edges: true,
  })) {
    const id = row.properties["highlight_id"];
    const target = row.edges?.[excerptOf]?.data[0]?.to_id;
    const bookmark = target === undefined ? undefined : linkOf.get(target);
    if (typeof id !== "string" || bookmark === undefined) continue;
    const kept = highlights.get(bookmark) ?? new Set<string>();
    kept.add(id);
    highlights.set(bookmark, kept);
  }
  return { spaces, highlights };
}

/** Archives the highlights `ledger` holds active for each bookmark in
 *  `listed` that its listing left out, and every one of each bookmark in
 *  `gone`. */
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

/**
 * Reads every bookmark, in Trash too, oldest first, saving its place after
 * each page and taking it up a page early after a stop. Each page settles
 * its bookmarks' highlights at once. A held bookmark the listing passed
 * without naming is kept to ask about, and archived where Raindrop answers
 * that it has none, which proves it gone whatever the pass found. A pass
 * during which `/user/stats` moved, or whose count differs from it, is read
 * again, up to `maxPasses`, and only one that adds up finishes the sweep.
 * After one that adds up, every kept bookmark is asked about; after one
 * that does not, at most `unsettledAsks` in the run. A pass taken up after
 * a stop is measured from the stats at this run's start.
 */
async function sweep(
  scope: Scope,
  { client, now }: ReadOptions,
  shared: Shared,
  progress: Progress,
  stats: RaindropStats,
  mark: string,
): Promise<boolean> {
  let current = progress.sweep ?? fresh(now(), stats, 0);
  let resumed = progress.sweep !== undefined;
  // What the settle check compares against: the pass's start, or for a pass
  // taken up after a stop, this run's start.
  let baseline: Read = resumed ? readOf(now(), stats) : current.started;
  let asks = unsettledAsks;
  const goneAll = new Set<string>();
  // This sweep offers every copy and file again.
  if (!resumed) shared.files.relist();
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
  /** Asks Raindrop about each of `ids`, archives each it has not got and
   *  writes each it has; answers the failure that stopped it, if any. */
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
  /** Saves where the sweep is and throws `failed`. */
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
      return false;
    }
    current = fresh(now(), after, current.pass + 1);
    baseline = current.started;
    candidates = new Set();
    more = false;
  }

  const failed = await ask([...candidates].sort((a, b) => a - b));
  if (shared.covers !== undefined) {
    // What Marfa held when the sweep began and what it listed since, less
    // what Raindrop deleted for good.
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
  return true;
}
