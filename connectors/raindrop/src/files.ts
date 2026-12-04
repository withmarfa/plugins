import {
  SettingsRefused,
  type Entry,
  type FileSource,
  type Item,
  type Log,
  type ScopedRunContext,
  type SettingsDeclaration,
} from "@withmarfa/connector";
import { trash, type RaindropBookmark, type RaindropClient } from "./client.js";
import {
  download,
  received,
  StorageRefused,
  TooLarge,
  type DownloadOptions,
  type Fetched,
} from "./download.js";
import type { FilesState, Retry } from "./progress.js";
import {
  copyBytesKey,
  copyKey,
  copyOf,
  copyType,
  fileBytesKey,
  fileKey,
  fileOf,
  fileType,
  nameOf,
  spaceOf,
} from "./rows.js";
import { pack, unpack } from "./seen.js";

/** The scope the copies and files are written in, after the metadata, so a
 *  file that will not load never holds back the read's own progress. */
export const filesScope = "files";

/** The most copies and files a run fetches, and the most bytes it takes, so
 *  the request budget is shared with the next read. The queue holds the rest. */
export const maxLoadsPerRun = 40;
export const maxBytesPerRun = 1024 ** 3;
/** The most jobs a run looks at, loaded or not. */
export const maxJobsPerRun = 200;
/** The most copies, and the most files, kept waiting in the state; past it
 *  the next sweep finds the rest. */
export const maxQueued = 5000;
/** The most failed tries whose wait is kept. */
const maxRetries = 500;

/** Bookmarks whose description is kept in memory between the listing and the
 *  job; a job past this asks Raindrop for its bookmark when it comes. */
const keptDescriptions = 2000;
const halfHour = 30 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;

export const proKey = "copies-need-pro";
export const copyLargePrefix = "copy-too-large:";
export const fileLargePrefix = "file-too-large:";

export type FilesScope = Pick<
  ScopedRunContext<SettingsDeclaration>,
  "upsert" | "state" | "log" | "signal"
>;

type OfferScope = Pick<
  ScopedRunContext<SettingsDeclaration>,
  "inspect" | "log"
>;

export interface FilesOptions {
  readonly client: RaindropClient;
  readonly account: string;
  readonly now: () => Date;
  /** The API's address, which a link to storage is judged against. */
  readonly api: string;
  /** The largest copy or file to keep, in bytes. */
  readonly max: number;
  /** Whether the account is Pro, where `/user` says. */
  readonly pro: boolean | undefined;
  /** Whether each kind is written now; a kind turned off costs no request. */
  readonly copies: boolean;
  readonly uploads: boolean;
  readonly kept: FilesState | undefined;
}

type Outcome = "loaded" | "gone" | "large";
type Kind = "copy" | "file";

interface Meter {
  loads: number;
  bytes: number;
  /** The entries the kit asked the bytes of. */
  readonly called: Set<string>;
  readonly outcome: Map<string, Outcome>;
}

/** Raindrop has no copy or file to give. */
class Gone extends Error {
  override name = "Gone";
}

const megabytes = (bytes: number): string =>
  `${(bytes / 1_000_000).toFixed(1)} MB`;

const keyOf = (kind: Kind, id: number): string =>
  kind === "copy" ? copyKey(String(id)) : fileKey(String(id));

/** Whether a property Marfa holds is the one an entry would write: times
 *  are compared as instants, since Marfa may write one another way. */
function same(held: unknown, written: unknown): boolean {
  if (held === written) return true;
  return (
    typeof held === "string" &&
    typeof written === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(written) &&
    Date.parse(held) === Date.parse(written)
  );
}

/** Whether `row` holds what `entry` would write. */
function unchanged(row: Item | undefined, entry: Entry): boolean {
  if (row?.state !== "active") return false;
  return Object.entries(entry.properties).every(([name, value]) =>
    same(row.properties[name], value),
  );
}

const none: FileSource = {
  key: "",
  load: () => Promise.reject(new Error("not loaded")),
};

/**
 * The copies and uploaded files of the bookmarks a read lists. A read offers
 * each bookmark it lists, and each copy or file whose row Marfa does not
 * already hold as Raindrop describes it waits, by kind, in the read's
 * progress, to be done after the metadata, in its own scope, a few at a
 * time, with a checkpoint after each. Every request for bytes is made inside
 * the entry's `load`, so the kit asks for it only where the bytes changed,
 * and a kind turned off asks for nothing.
 */
export class Files {
  private readonly queues: Record<Kind, Set<number>>;
  private retries: Map<string, Retry>;
  /** Whether more waited than the state kept. */
  private more: boolean;
  private readonly described = new Map<number, RaindropBookmark>();
  /** Whether the queue or the waits changed since they were last saved. */
  private dirty = false;
  /** The log of the scope in use, for what a load finds. */
  private log: Log | undefined;

  private unsaved(): boolean {
    return this.dirty;
  }

  constructor(private readonly options: FilesOptions) {
    const kept = options.kept;
    this.queues = {
      copy: options.copies ? unpack(kept?.copies ?? "") : new Set(),
      file: options.uploads ? unpack(kept?.uploads ?? "") : new Set(),
    };
    this.retries = new Map(Object.entries(kept?.retries ?? {}));
    this.more = kept?.more === true;
  }

  get on(): boolean {
    return this.options.copies || this.options.uploads;
  }

  get copies(): boolean {
    return this.options.copies;
  }

  /** Whether every copy and file kept waiting is done while more wait that
   *  only a sweep lists again. */
  get drained(): boolean {
    return (
      this.on &&
      this.more &&
      this.queues.copy.size === 0 &&
      this.queues.file.size === 0
    );
  }

  /** Forgets that more waited than were kept, for a sweep that lists every
   *  bookmark again. */
  relist(): void {
    if (this.more) this.dirty = true;
    this.more = false;
  }

  /** What to keep in the read's progress. */
  state(): FilesState | undefined {
    const kept = (kind: Kind): Set<number> => {
      const ids = [...this.queues[kind]].sort((a, b) => a - b);
      return new Set(ids.slice(0, maxQueued));
    };
    const copies = kept("copy");
    const uploads = kept("file");
    const more =
      this.more ||
      copies.size < this.queues.copy.size ||
      uploads.size < this.queues.file.size;
    if (copies.size === 0 && uploads.size === 0 && !more) return undefined;
    const retries: Record<string, Retry> = {};
    let count = 0;
    for (const [key, retry] of this.retries) {
      if (count >= maxRetries) break;
      const [kind, id] = key.split(":");
      const queue =
        kind === "copy" ? copies : kind === "file" ? uploads : undefined;
      if (queue?.has(Number(id)) === true) {
        retries[key] = retry;
        count += 1;
      }
    }
    return {
      copies: pack(copies) ?? "",
      uploads: pack(uploads) ?? "",
      retries,
      ...(more && { more: true }),
    };
  }

  /** What to do for `bookmark`: raises the condition for what it will not
   *  keep. */
  private plan(bookmark: RaindropBookmark, log: Log): Record<Kind, boolean> {
    const id = String(bookmark._id);
    let copy = false;
    let file = false;
    if (
      this.options.copies &&
      this.options.pro !== false &&
      bookmark.cache?.status === "ready"
    ) {
      const size = bookmark.cache.size;
      if (typeof size === "number" && size > this.options.max) {
        log.condition(
          `${copyLargePrefix}${id}`,
          `the permanent copy of the Raindrop bookmark ${id} (${nameOf(bookmark)}) is ${megabytes(size)}, more than raindrop_file_max_bytes allows, so it is not kept`,
        );
      } else {
        copy = true;
      }
    }
    const name = bookmark.file?.name;
    if (this.options.uploads && typeof name === "string" && name !== "") {
      const size = bookmark.file?.size;
      if (typeof size === "number" && size > this.options.max) {
        log.condition(
          `${fileLargePrefix}${id}`,
          `the file uploaded as the Raindrop bookmark ${id} (${name}) is ${megabytes(size)}, more than raindrop_file_max_bytes allows, so it is not kept`,
        );
      } else {
        file = true;
      }
    }
    return { copy, file };
  }

  /** The entry of `kind` for `item`. */
  private entry(kind: Kind, item: RaindropBookmark, file: FileSource): Entry {
    return kind === "copy"
      ? copyOf(item, this.options.account, file)
      : fileOf(item, this.options.account, file);
  }

  /** Queues the copy or file of each bookmark a read listed that has one to
   *  keep and that Marfa does not hold as Raindrop describes it. A bookmark
   *  in Trash has none: it follows its bookmark. */
  async offer(
    scope: OfferScope,
    items: readonly RaindropBookmark[],
  ): Promise<void> {
    if (!this.on) return;
    const wanted: Record<Kind, RaindropBookmark[]> = { copy: [], file: [] };
    for (const item of items) {
      if (spaceOf(item) === trash) continue;
      const plan = this.plan(item, scope.log);
      for (const kind of ["copy", "file"] as const) {
        if (plan[kind]) wanted[kind].push(item);
        // Raindrop no longer offers it; what Marfa holds stays.
        else if (this.queues[kind].delete(item._id)) this.dirty = true;
      }
    }
    for (const kind of ["copy", "file"] as const) {
      const list = wanted[kind];
      if (list.length === 0) continue;
      const type = kind === "copy" ? copyType : fileType;
      const { items: rows } = await scope.inspect(type.id, {
        links: list.map((item) => String(item._id)),
      });
      const held = new Map<string, Item>();
      for (const row of rows) {
        const id = row.properties["raindrop_id"];
        if (typeof id === "string" && row.state === "active") held.set(id, row);
      }
      for (const item of list) {
        if (
          unchanged(held.get(String(item._id)), this.entry(kind, item, none))
        ) {
          if (this.queues[kind].delete(item._id)) this.dirty = true;
          continue;
        }
        this.queues[kind].add(item._id);
        this.dirty = true;
        this.describe(item);
      }
    }
  }

  private describe(item: RaindropBookmark): void {
    if (this.described.size >= keptDescriptions) return;
    const { _id, title, link, cache, file, collection, collectionId, created } =
      item;
    this.described.set(item._id, {
      _id,
      ...(title !== undefined && { title }),
      ...(link !== undefined && { link }),
      ...(cache !== undefined && { cache }),
      ...(file !== undefined && { file }),
      ...(collection !== undefined && { collection }),
      ...(collectionId !== undefined && { collectionId }),
      ...(created !== undefined && { created }),
    });
  }

  /** Archives the copy and file of each bookmark that went to Trash or is
   *  gone, and queues nothing for it. */
  async follow(
    scope: Pick<ScopedRunContext<SettingsDeclaration>, "archive">,
    ids: readonly string[],
  ): Promise<void> {
    if (!this.on || ids.length === 0) return;
    for (const id of ids) {
      this.queues.copy.delete(Number(id));
      this.queues.file.delete(Number(id));
    }
    this.dirty = true;
    if (this.options.copies) await scope.archive(copyType.id, ids);
    if (this.options.uploads) await scope.archive(fileType.id, ids);
  }

  /** Raises nothing and clears nothing of what the read's own listing would
   *  have judged, for a read that did not list every bookmark. */
  static unreached(log: Log): void {
    log.unreached({ prefixes: [copyLargePrefix, fileLargePrefix] });
  }

  /**
   * Does the queued jobs that are due, up to the run's bounds, each copy and
   * each file in a scope of its own. A scope whose entry could not be loaded
   * does not advance, so one that failed never holds back the next. The state
   * that says what is done is saved by the next scope that advances, or by the
   * last, which holds no row.
   */
  async process(
    open: (name: string) => FilesScope,
    checkpoint: (
      scope: FilesScope,
      files: FilesState | undefined,
    ) => Promise<boolean>,
  ): Promise<void> {
    if (!this.on) return;
    const meter: Meter = {
      loads: 0,
      bytes: 0,
      called: new Set(),
      outcome: new Map(),
    };
    const at = this.options.now().getTime();
    const due = (["copy", "file"] as const)
      .flatMap((kind) => [...this.queues[kind]].map((id) => ({ kind, id })))
      .sort((a, b) => a.id - b.id || a.kind.localeCompare(b.kind))
      .filter(({ kind, id }) => {
        const retry = this.retries.get(keyOf(kind, id));
        return retry === undefined || Date.parse(retry.due) <= at;
      })
      .slice(0, maxJobsPerRun);
    const last = open(filesScope);
    this.log = last.log;
    // The read saved what it queued.
    this.dirty = false;
    for (const { kind, id } of due) {
      if (meter.loads >= maxLoadsPerRun || meter.bytes >= maxBytesPerRun) break;
      last.signal.throwIfAborted();
      await this.job(kind, id, open, last.signal, meter, checkpoint);
    }
    if (this.unsaved() && !(await this.save(last, checkpoint))) {
      last.log.warn(
        "what was done of the copies and files was not saved, so it is done again",
      );
    }
  }

  /** Saves the queue and the waits as they are now. */
  private async save(
    scope: FilesScope,
    checkpoint: (
      scope: FilesScope,
      files: FilesState | undefined,
    ) => Promise<boolean>,
  ): Promise<boolean> {
    // Changes made while the scope saves are not in what it saved.
    this.dirty = false;
    const saved = await checkpoint(scope, this.state());
    if (!saved) this.dirty = true;
    return saved;
  }

  /** One bookmark's copy or file, written in a scope of its own. */
  private async job(
    kind: Kind,
    id: number,
    open: (name: string) => FilesScope,
    signal: AbortSignal,
    meter: Meter,
    checkpoint: (
      scope: FilesScope,
      files: FilesState | undefined,
    ) => Promise<boolean>,
  ): Promise<void> {
    let item = this.described.get(id);
    if (item === undefined) {
      try {
        item = await this.options.client.bookmark(String(id));
      } catch (error) {
        if (signal.aborted || error instanceof SettingsRefused) throw error;
        this.fail(kind, id);
        return;
      }
    }
    if (item === undefined || spaceOf(item) === trash) {
      this.done(kind, id);
      return;
    }
    if (!this.plan(item, this.log ?? open(filesScope).log)[kind]) {
      this.done(kind, id);
      return;
    }
    const key = keyOf(kind, id);
    const source =
      kind === "copy"
        ? {
            key: copyBytesKey(item),
            load: (loadSignal: AbortSignal) =>
              this.loadCopy(String(id), loadSignal, meter),
          }
        : this.fileSource(item, meter);
    const scope = open(`${filesScope}:${key}`);
    await scope.upsert(kind === "copy" ? copyType.id : fileType.id, [
      this.entry(kind, item, source),
    ]);
    const outcome = meter.outcome.get(key);
    if (meter.called.has(key) && outcome === undefined) {
      this.fail(kind, id);
      return;
    }
    // Done only once the scope that wrote it advances.
    this.done(kind, id);
    if (outcome === "loaded" && !(await this.save(scope, checkpoint))) {
      this.fail(kind, id);
    }
  }

  private done(kind: Kind, id: number): void {
    if (this.queues[kind].delete(id)) this.dirty = true;
    if (this.retries.delete(keyOf(kind, id))) this.dirty = true;
  }

  /** Puts a job back for a later run, after a wait that doubles. */
  private fail(kind: Kind, id: number): void {
    const key = keyOf(kind, id);
    const tried = this.retries.get(key)?.n ?? 0;
    this.queues[kind].add(id);
    this.dirty = true;
    this.retries.set(key, {
      n: tried + 1,
      due: new Date(
        this.options.now().getTime() + Math.min(day, halfHour * 2 ** tried),
      ).toISOString(),
    });
  }

  private downloads(
    signal: AbortSignal,
    id: string,
    source: string,
    meter: Meter,
  ): DownloadOptions {
    return {
      api: this.options.api,
      max: this.options.max,
      signal,
      // A body that grows past the limit ends while it is read, after `load`
      // has returned.
      onError: (error) => {
        if (error instanceof TooLarge) this.tooLarge(id, source, meter);
      },
    };
  }

  private counted(
    source: string,
    body: ReadableStream<Uint8Array>,
    meter: Meter,
  ): ReadableStream<Uint8Array> {
    return body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          meter.bytes += chunk.length;
          controller.enqueue(chunk);
        },
        flush() {
          meter.outcome.set(source, "loaded");
        },
      }),
    );
  }

  private tooLarge(id: string, source: string, meter: Meter): void {
    meter.outcome.set(source, "large");
    const prefix = source.startsWith("copy:")
      ? copyLargePrefix
      : fileLargePrefix;
    this.log?.condition(
      `${prefix}${id}`,
      `the ${source.startsWith("copy:") ? "permanent copy" : "uploaded file"} of the Raindrop bookmark ${id} is larger than raindrop_file_max_bytes allows, so it is not kept`,
    );
  }

  private async loadCopy(
    id: string,
    signal: AbortSignal,
    meter: Meter,
  ): Promise<{ bytes: ReadableStream<Uint8Array>; mime_type: string }> {
    const source = copyKey(id);
    meter.loads += 1;
    meter.called.add(source);
    const options = this.downloads(signal, id, source, meter);
    const { client } = this.options;
    const link = async (): Promise<string> => {
      const found = await client.copyLink(id);
      if (found === undefined) {
        meter.outcome.set(source, "gone");
        throw new Gone();
      }
      return found;
    };
    try {
      let fetched: Fetched;
      try {
        fetched = await download(await link(), options);
      } catch (error) {
        if (!(error instanceof StorageRefused) || signal.aborted) throw error;
        // The address was signed for a short time: ask for a new one, once.
        fetched = await download(await link(), options);
      }
      const type = fetched.type;
      return {
        bytes: this.counted(source, fetched.body, meter),
        mime_type:
          type === undefined || type.endsWith("/octet-stream")
            ? "text/html"
            : type,
      };
    } catch (error) {
      if (error instanceof TooLarge) this.tooLarge(id, source, meter);
      throw error;
    }
  }

  private fileSource(item: RaindropBookmark, meter: Meter): FileSource {
    const id = String(item._id);
    const source = fileKey(id);
    const declared = item.file?.type;
    return {
      key: fileBytesKey(item),
      load: async (signal) => {
        meter.loads += 1;
        meter.called.add(source);
        const options = this.downloads(signal, id, source, meter);
        try {
          const answer = await this.options.client.file(id);
          if (answer === undefined) {
            meter.outcome.set(source, "gone");
            throw new Gone();
          }
          const fetched =
            "link" in answer
              ? await download(answer.link, options)
              : await received(answer.bytes, options);
          const type = fetched.type;
          return {
            bytes: this.counted(source, fetched.body, meter),
            mime_type:
              type !== undefined && !type.endsWith("/octet-stream")
                ? type
                : (declared ?? "application/octet-stream"),
          };
        } catch (error) {
          if (error instanceof TooLarge) this.tooLarge(id, source, meter);
          throw error;
        }
      },
    };
  }
}
