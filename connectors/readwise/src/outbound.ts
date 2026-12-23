import {
  Declined,
  holdLimit,
  Unreachable,
  type Change,
  type DeletingFrom,
  type Entry,
  type PreflightContext,
} from "@withmarfa/connector";
import * as books from "./books/outbound.js";
import { createHighlight, remakeHighlight } from "./highlight-create.js";
import { deleteHighlight, highlightDeletes } from "./highlight-delete.js";
import { updateHighlight } from "./highlight-outbound.js";
import { RateLimited, ReadFailed, ReadwiseAuthorizationError } from "./http.js";
import { vendorOf, type OutboundContext } from "./outbound-vendor.js";
import { accountOf, ofAnotherAccount } from "./mapping.js";
import { isReaderManaged } from "./reader.js";
import { parseConfig } from "./reader/config.js";
import {
  documentDeletes,
  onChange as documentChange,
} from "./reader/outbound.js";
import { refuseMoved } from "./saved-account.js";
import type { settings } from "./settings.js";
import { createSource, updateSource } from "./source-outbound.js";
import { highlightType } from "./types.js";

/** A refused token and a rate limit hold back only what goes through the API that answered so. */
async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RateLimited)
      throw new Unreachable(error.message, {
        scope: error.api,
        retryAt: error.until,
      });
    if (error instanceof ReadwiseAuthorizationError)
      throw new Unreachable(
        `${error.api} does not let this access token read (HTTP ${String(error.status)})`,
        { scope: error.api },
      );
    if (error instanceof ReadFailed)
      throw new Unreachable(
        `Readwise could not be read, so this is tried again next run: ${error.message}`,
      );
    throw error;
  }
}

const isHighlight = ({ item }: Change) => item.type === highlightType.id;
const called = ({ item: { type } }: Change) => type.split(".").at(-1) ?? type;

export function onChange(
  change: Change,
  context: OutboundContext,
): Promise<Entry | undefined> {
  return mapped(async () => {
    const vendor = vendorOf(context);
    const { item, kind } = change;
    const gone = kind === "trashed" || kind === "purged";
    const { account } = vendor.config;
    // Not a refusal, which the kit lifts only when a field it carries changes.
    if (
      kind === "created" &&
      context.outbound.get(item.id) === undefined &&
      ofAnotherAccount(item, account)
    )
      throw new Unreachable(
        `The ${called(change)} names the account ${String(accountOf(item))} and this connector's is ${account}, so it stays in Marfa until that is corrected or cleared`,
      );
    if (books.inBooks(change)) return books.onChange(change, context);
    if (isHighlight(change)) {
      if (kind === "created") return createHighlight(change, context, vendor);
      if (!gone) return updateHighlight(change, context, vendor);
      await deleteHighlight(change, context, vendor);
      return undefined;
    }
    const managed = isReaderManaged(item.type, item.properties);
    if (
      !vendor.config.reader &&
      (managed || item.properties["readwise_source"] === "reader") &&
      context.outbound.get(item.id) === undefined
    ) {
      if (gone) return undefined;
      throw new Declined("Reader is off, so a document's change stays here", {
        leave: true,
      });
    }
    if (managed || item.properties["reader_create"] === true)
      return documentChange(change, context);
    if (kind === "created") return createSource(change, context, vendor);
    return gone ? undefined : updateSource(change, vendor);
  });
}

export function remake(
  change: Change,
  context: OutboundContext,
): Promise<boolean> {
  return mapped(async () => {
    if (books.inBooks(change)) return books.remake(change, context);
    return isHighlight(change)
      ? remakeHighlight(change, context, vendorOf(context))
      : false;
  });
}

// A create goes out before the first read, which would refuse. A highlight from Reader goes there with Reader off too.
function refuseMovedAccount({
  env,
  state,
}: PreflightContext<typeof settings>): void {
  const { account, exportBase, readerBase, inboundOnly } = parseConfig(env);
  if (inboundOnly) return;
  for (const [progress, endpoint] of [
    ["export", exportBase],
    ["listing", readerBase],
  ] as const) {
    const saved = state.get(progress);
    if (saved !== undefined)
      refuseMoved(progress, saved as object, account, endpoint);
  }
}

export function preflight(
  {
    purges,
    trashes,
  }: {
    readonly purges: readonly Change[];
    readonly trashes: readonly Change[];
  },
  context: PreflightContext<typeof settings>,
): Promise<void> {
  return mapped(async () => {
    refuseMovedAccount(context);
    const from: DeletingFrom[] = [];
    const deletes = highlightDeletes(
      [...purges, ...trashes].filter(isHighlight),
      context,
    );
    if (deletes.length > 0)
      from.push({
        where: "in the library",
        // No whole can be over the limit, so nothing is read.
        size:
          deletes.length <= holdLimit
            ? deletes.length
            : await vendorOf(context).highlights.count(),
        deletes,
      });
    const documents = await documentDeletes(
      purges.filter((change) => !isHighlight(change) && !books.inBooks(change)),
      context,
    );
    if (documents !== undefined) from.push(documents);
    const inBooks = await books.deletesFrom(
      [...purges, ...trashes].filter(books.inBooks),
      context,
    );
    from.push(...inBooks);
    if (from.length > 0)
      context.holdDeletes({
        vendor: "Readwise",
        things: [
          ...(documents !== undefined && deletes.length > 0
            ? ["highlights and documents"]
            : documents !== undefined
              ? ["documents and highlights"]
              : deletes.length > 0
                ? ["highlights"]
                : []),
          ...(inBooks.length > 0 ? ["books and lists"] : []),
        ].join(", "),
        from,
      });
  });
}
