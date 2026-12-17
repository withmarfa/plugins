import { Unreachable, type Change, type Deleting } from "@withmarfa/connector";
import { plainPassage } from "./display.js";
import { text, type OutboundContext, type Vendor } from "./outbound-vendor.js";
import { ownSourceType } from "./own-source.js";
import {
  identitiesOf,
  readerHighlight,
  type Identities,
} from "./highlight-outbound.js";
import {
  dropPassage,
  remember,
  remembered,
  savePassage,
} from "./highlight-memory.js";
import {
  stepOf,
  passageOf,
  everyPage,
  overlapMs,
  type Create,
  type Step,
} from "./highlight-create.js";

// Reader marks a document only by a passage it holds, which a row edited in Marfa may not have.
async function keepPassage(
  { item }: Change,
  { reader, highlights }: Identities,
  context: OutboundContext,
  vendor: Vendor,
): Promise<void> {
  if (reader === undefined || text(item, "reader_passage") !== "") return;
  const standing =
    highlights === undefined
      ? (await readerHighlight(reader, vendor))?.content
      : (await vendor.highlights.highlight(highlights))?.text;
  const passage = plainPassage(standing ?? "");
  const held = ["readwise_text", "text"].map((field) =>
    plainPassage(text(item, field)),
  );
  if (passage === "" || held.includes(passage)) return;
  savePassage(item.id, passage, context);
}

function pendingStep(
  change: Change,
  context: OutboundContext,
): Step | undefined {
  const pending = context.outbound.get(change.item.id);
  return pending?.acknowledged === false ? stepOf(pending.request) : undefined;
}

function doomed(change: Change, context: OutboundContext): Identities {
  const step = pendingStep(change, context);
  if (step?.op !== "fill") return identitiesOf(change);
  return step.api === "Reader"
    ? { reader: step.id, highlights: undefined }
    : { reader: undefined, highlights: step.id };
}

// Only the first try can have made anything, since the API refused any before it.
async function unanswered(
  { tries: [sent], since }: Create,
  context: OutboundContext,
  { highlights, reader }: Vendor,
): Promise<Identities> {
  const none = { reader: undefined, highlights: undefined };
  if (sent === undefined) return none;
  const start = Date.parse(since);
  const passage = passageOf(sent);
  const known = [
    ...remembered("deleted", context),
    ...remembered("taken", context),
  ];
  const query = { updatedAfter: new Date(start - overlapMs).toISOString() };
  const inReader = sent.api === "Reader";
  const standing = inReader
    ? (await everyPage(reader, { ...query, category: "highlight" }))
        .filter(({ parent_id }) => parent_id === sent.body.parent_id)
        .map((one) => ({ ...one, text: one.content }))
    : (await everyPage(highlights, query))
        .filter(({ source }) => source === ownSourceType)
        .flatMap((source) => source.highlights)
        .filter((one) => one.is_deleted !== true);
  const madeAt = (one: { created_at?: string | null }) =>
    Date.parse(one.created_at ?? "");
  const found = standing.filter(
    (one) =>
      plainPassage(one.text ?? "") === passage &&
      !known.includes(String(one.id)) &&
      !(madeAt(one) < start - overlapMs),
  );
  const [one] = found;
  if (one === undefined) return none;
  // Only Marfa writes to its own sources, but the person can mark the same passage in Reader.
  if (found.length > 1 || (inReader && !(madeAt(one) >= start)))
    throw new Unreachable(
      `${sent.api} has a highlight of this text that this one may have made or that may be yours, so it is not deleted. Delete it there, or restore this one to keep it`,
    );
  return inReader
    ? { ...none, reader: String(one.id) }
    : { ...none, highlights: Number(one.id) };
}

const doomedId = ({ reader, highlights }: Identities) =>
  reader ?? (highlights === undefined ? undefined : String(highlights));

/** Deletes the highlight once: a purge after its trash was carried sends nothing. */
export async function deleteHighlight(
  change: Change,
  context: OutboundContext,
  vendor: Vendor,
): Promise<void> {
  const step = pendingStep(change, context);
  const { reader, highlights } =
    step?.op === "create"
      ? await unanswered(step, context, vendor)
      : doomed(change, context);
  const id = doomedId({ reader, highlights });
  const pending = context.outbound.get(change.item.id);
  if (id !== undefined && !remembered("deleted", context).includes(id)) {
    if (change.kind === "trashed")
      await keepPassage(change, { reader, highlights }, context, vendor);
    if (reader !== undefined) await vendor.reader.delete(reader);
    else if (highlights !== undefined)
      await vendor.highlights.remove(highlights);
    remember("deleted", id, context);
  }
  if (change.kind === "purged") dropPassage(change.item.id, context);
  if (pending?.acknowledged === false)
    await context.outbound.acknowledge(change.item.id, pending.token);
}

export function highlightDeletes(
  changes: readonly Change[],
  context: OutboundContext,
): Deleting[] {
  const deleted = new Set(remembered("deleted", context));
  const deletes = new Map<string, Deleting>();
  for (const change of changes) {
    const id = doomedId(doomed(change, context));
    if (
      id !== undefined &&
      !deleted.has(id) &&
      change.item.trashed_by_cascade !== true
    )
      deletes.set(id, {
        id: `highlight:${id}`,
        trashed: change.kind === "trashed",
      });
  }
  return [...deletes.values()];
}
