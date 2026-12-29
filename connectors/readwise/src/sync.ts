import type { Item, RunContext } from "@withmarfa/connector";
import type { ThumbnailRefusals } from "@withmarfa/connector/thumbnails";
import { readerPictureType } from "./content-types.js";
import { pictureListing } from "./readwise.js";
import {
  heldRows,
  ProgressNotSaved,
  unconfirmedSave,
  type Held,
} from "./held.js";
import { settings } from "./settings.js";
import { bookType, listType, sourceType } from "./types.js";
import {
  carrying,
  makeThumbnails,
  thumbnailField,
  thumbnailRows,
  type ThumbnailRows,
} from "./thumbnails.js";
import { bookId } from "./books/mapping.js";
import { syncBooks, syncEditedLists } from "./books/sync.js";
import { parseConfig } from "./reader/config.js";
import {
  sync as exportSync,
  type ExportRead,
  type ReadContext,
} from "./export-sync.js";
import { sync as readerSync, type ReaderContext } from "./reader/sync.js";
import { readUnsent, type Part } from "./unsent.js";

// How many rows changed in Marfa a run that read only part of an API reads by ID.
const exportRowsPerRun = 100;
// Reader takes 20 requests a minute, which its listing uses too.
const readerRowsPerRun = 20;

type Context = RunContext<typeof settings> & ReadContext & ReaderContext;

/** Runs each in turn, the rest even when one fails, since they answer from separate APIs; the first failure is the run's. */
async function inTurn(
  { signal, log }: Pick<Context, "signal" | "log">,
  ...works: (() => Promise<void>)[]
): Promise<void> {
  let failure: { error: unknown } | undefined;
  for (const work of works)
    try {
      await work();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProgressNotSaved && error.refusal === undefined) {
        // It stopped before the rest of its checks, so what they said stands.
        log.unreached({ prefixes: ["readwise:"] });
        log.condition(
          "readwise:progress-held",
          `${error.message}, so this part of the run stopped there and the next run goes on from what was saved last`,
        );
      } else failure ??= { error };
    }
  if (failure !== undefined) throw failure.error;
}

export async function sync(context: Context): Promise<void> {
  const config = parseConfig(context.env);
  const held = heldRows(context.pendingOutbound(), config.account);
  await inTurn(
    context,
    async () => {
      const rows = context.written(sourceType.id).includes(thumbnailField)
        ? (await context.held(sourceType.id, { state: "any" })).rows
        : [];
      await withThumbnails(context, sourceType.id, "thumbnail", rows, (inner) =>
        read(inner, held, config),
      );
    },
    async () => {
      if (!config.books) return;
      if (context.written(bookType.id).length === 0) {
        await syncEditedLists(context, config);
        return;
      }
      const { hints } = context;
      if (hints && !hints.has(bookType.id) && !hints.has(listType.id)) return;
      const { rows } = await context.held(bookType.id, {
        state: "any",
        edges: true,
      });
      const own = rows.filter((row) => bookId(row, config.account));
      await withThumbnails(
        context,
        bookType.id,
        "book_thumbnail",
        own,
        (inner) => syncBooks(inner, config, own),
      );
    },
  );
}

/** Reads with the thumbnail each row holds carried onto its entry, since a write clears what it leaves out, then makes those still wanted. */
async function withThumbnails(
  context: Context,
  type: string,
  key: string,
  held: readonly Item[],
  work: (context: Context) => Promise<void>,
): Promise<void> {
  if (!context.written(type).includes(thumbnailField)) {
    await work(context);
    return;
  }
  const rows = thumbnailRows(held);
  await work(carrying(context, type, rows));
  await thumbnailPass(context, type, key, rows);
}

// A thumbnail that cannot be made leaves the row as it was and is no condition.
async function thumbnailPass(
  context: Context,
  type: string,
  key: string,
  rows: ThumbnailRows,
): Promise<void> {
  try {
    const done = await makeThumbnails(context, {
      type,
      rows,
      refusals: (context.state.get(`${key}_refusals`) ??
        {}) as ThumbnailRefusals,
      cursor: context.state.get(`${key}_cursor`),
    });
    context.state.set(`${key}_refusals`, done.refusals);
    if (done.cursor !== undefined)
      context.state.set(`${key}_cursor`, done.cursor);
    context.log.info(
      `${key.replaceAll("_", " ")}s: ${String(done.made)} made, ${String(done.refused)} refused, ${String(done.left)} left for the next run`,
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    context.log.info(
      `${key.replaceAll("_", " ")}s: not made this run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function read(
  context: Context,
  held: Held,
  config: ReturnType<typeof parseConfig>,
): Promise<void> {
  const options = { held, keepMine: config.keepMine };
  const unconfirmed = (error: unknown): undefined => {
    if (
      !held.unlinkedCreate ||
      !(error instanceof ProgressNotSaved) ||
      error.reason !== "row-refused" ||
      error.refusal !== undefined
    )
      throw error;
    context.log.unreached({ prefixes: ["readwise:"] });
    context.log.condition("readwise:create-unconfirmed", unconfirmedSave);
  };
  const { reader: readerListing } = config;
  const pictures =
    readerListing && context.written(readerPictureType.id).length > 0
      ? pictureListing(context.forScope("reader-pictures").state)
      : undefined;
  // What stops short of the end, or goes on in silence after progress was not saved, is not whole.
  const got: { export: ExportRead; reader: boolean } = {
    export: "part",
    reader: !readerListing,
  };
  await inTurn(
    context,
    async () => {
      got.export =
        (await exportSync(context, {
          ...options,
          readerListing,
          ...(pictures !== undefined && { pictures }),
        }).catch(unconfirmed)) ?? "part";
    },
    async () => {
      if (readerListing)
        got.reader = (await readerSync(context).catch(unconfirmed)) ?? false;
    },
  );
  if (context.hints !== undefined) return;
  const parts: Part<Context>[] = [];
  if (got.export !== "all")
    parts.push({
      name: "export",
      limit: exportRowsPerRun,
      // Readwise documents `updatedAfter` for highlights alone, so a source whose title changed may not be listed.
      leaves: (kind) =>
        kind === "source" ||
        (got.export === "part" &&
          (kind === "highlight" ||
            (!readerListing && kind.startsWith("reader-")))),
      read: (inner, asking) =>
        exportSync(inner, { ...options, readerListing, asking }),
    });
  if (readerListing && (got.export === "part" || !got.reader))
    parts.push({
      name: "reader",
      limit: readerRowsPerRun,
      // The color of a highlight Reader manages is in the export alone.
      leaves: (kind) =>
        kind === "reader-highlight" ||
        (!got.reader && kind === "reader-document"),
      read: (inner, asking) => readerSync(inner, { asking }),
    });
  await readUnsent(context, config.account, parts);
}
