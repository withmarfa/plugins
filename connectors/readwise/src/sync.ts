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
import { syncBooks } from "./books/sync.js";
import { parseConfig } from "./reader/config.js";
import { sync as exportSync, type ReadContext } from "./export-sync.js";
import { sync as readerSync, type ReaderContext } from "./reader/sync.js";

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
      if (
        error instanceof ProgressNotSaved &&
        error.refusal === undefined
      ) {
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
      if (!config.books || context.written(bookType.id).length === 0) return;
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

function explained(context: Context, held: Held, error: unknown): unknown {
  if (
    !held.unlinkedCreate ||
    !(error instanceof ProgressNotSaved) ||
    error.reason !== "row-refused"
  )
    return error;
  context.log.condition("readwise:create-unconfirmed", unconfirmedSave);
  return new Error(unconfirmedSave);
}

async function read(
  context: Context,
  held: Held,
  config: ReturnType<typeof parseConfig>,
): Promise<void> {
  const options = { held, keepMine: config.keepMine };
  const explain = (error: unknown): never => {
    throw explained(context, held, error);
  };
  if (!config.reader) {
    await exportSync(context, options).catch(explain);
    return;
  }
  const pictures =
    context.written(readerPictureType.id).length > 0
      ? pictureListing(context.forScope("reader-pictures").state)
      : undefined;
  await inTurn(
    context,
    () =>
      exportSync(context, {
        ...options,
        readerListing: true,
        ...(pictures !== undefined && { pictures }),
      }).catch(explain),
    () => readerSync(context).catch(explain),
  );
}
