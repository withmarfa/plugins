import type { RunContext } from "@withmarfa/connector";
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
import { sourceType } from "./types.js";
import {
  carrying,
  heldSources,
  makeThumbnails,
  thumbnailField,
  type SourceRows,
} from "./thumbnails.js";
import { parseConfig } from "./reader/config.js";
import { sync as exportSync, type ReadContext } from "./export-sync.js";
import { sync as readerSync, type ReaderContext } from "./reader/sync.js";

type Context = RunContext<typeof settings> & ReadContext & ReaderContext;

/**
 * Reads the export, then, with Reader on, Reader's documents. Reader reads
 * even when the export fails, since the two answer from separate APIs, and
 * the first failure is the run's. `fromReader` gains the source ID of each
 * export entry from Reader, whose row Reader takes over.
 */
export async function sync(
  context: Context,
  fromReader?: Set<string>,
): Promise<void> {
  const config = parseConfig(context.env);
  fromReader?.clear();
  const held = heldRows(
    context.pendingOutbound(),
    config.reader && !config.inboundOnly,
  );
  // A write of a source clears a property it leaves out, so each carries the
  // thumbnail its row holds while the image is the one it was made from.
  const thumbnails = context.written(sourceType.id).includes(thumbnailField);
  const rows = thumbnails ? await heldSources(context) : undefined;
  const reading = rows === undefined ? context : carrying(context, rows);
  try {
    await read(reading, held, config, fromReader);
  } catch (error) {
    throw explained(context, held, error);
  }
  if (rows !== undefined) await thumbnailPass(context, rows);
}

/**
 * A thumbnail that cannot be made leaves the source without one and is no
 * condition: the source is what it was.
 */
async function thumbnailPass(
  context: Context,
  rows: SourceRows,
): Promise<void> {
  try {
    const done = await makeThumbnails(context, {
      rows,
      refusals: (context.state.get("thumbnail_refusals") ??
        {}) as ThumbnailRefusals,
      cursor: context.state.get("thumbnail_cursor"),
    });
    context.state.set("thumbnail_refusals", done.refusals);
    if (done.cursor !== undefined)
      context.state.set("thumbnail_cursor", done.cursor);
    context.log.info(
      `thumbnails: ${String(done.made)} made, ${String(done.refused)} refused, ${String(done.left)} left for the next run`,
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    context.log.info(
      `thumbnails: not made this run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * A scope refused its progress because the kit holds every entry of a type
 * for a create whose answer was lost: say that, and how it settles, in place
 * of the kit's reason.
 */
function explained(context: Context, held: Held, error: unknown): unknown {
  if (
    !held.unlinkedCreate ||
    !(error instanceof ProgressNotSaved) ||
    error.reason !== "row-refused"
  )
    return error;
  context.log.condition("readwise:reader-save-unconfirmed", unconfirmedSave);
  return new Error(unconfirmedSave);
}

async function read(
  context: Context,
  held: Held,
  config: ReturnType<typeof parseConfig>,
  fromReader: Set<string> | undefined,
): Promise<void> {
  if (!config.reader) {
    await exportSync(context, { held });
    return;
  }
  // Pictures are a kind of their own, which ships off: with it off none is
  // listed, fetched or saved.
  const pictures =
    context.written(readerPictureType.id).length > 0
      ? pictureListing(context.forScope("reader-pictures").state)
      : undefined;
  let failure: { error: unknown } | undefined;
  try {
    await exportSync(context, {
      readerListing: true,
      held,
      ...(fromReader !== undefined && { fromReader }),
      ...(pictures !== undefined && { pictures }),
    });
  } catch (error) {
    context.signal.throwIfAborted();
    failure = { error };
  }
  try {
    await readerSync(context);
  } catch (error) {
    throw failure === undefined ? error : failure.error;
  }
  if (failure !== undefined) throw failure.error;
}
