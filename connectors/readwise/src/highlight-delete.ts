import {
  journaledDelete,
  sendDelete,
  settleDelete,
  Unreachable,
  type Change,
  type Deleting,
} from "@withmarfa/connector";
import { plainPassage } from "./display.js";
import type { OutboundContext, Vendor } from "./outbound-vendor.js";
import { ownSourceType } from "./own-source.js";
import { keepHeld } from "./before-trash.js";
import {
  identitiesOf,
  keptIdentities,
  none,
  otherHolders,
  type Identities,
} from "./highlight-outbound.js";
import { remember, remembered } from "./highlight-memory.js";
import type { Source } from "./export.js";
import { identity } from "./mapping.js";
import { readerIdentity } from "./reader.js";
import { WriteRefused } from "./write-http.js";
import {
  stepOf,
  passageOf,
  everyPage,
  exportedLinks,
  overlapMs,
  type Create,
  type Step,
} from "./highlight-create.js";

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

// Readwise gives a highlight no color or yellow (readwise.io/api_deets, read 2026-12-29).
const isRecolored = (sources: readonly Source[], readerId: string): boolean =>
  sources
    .flatMap(({ highlights }) => highlights)
    .some(
      ({ external_id: id, color }) =>
        id === readerId && !["", "yellow"].includes(color ?? ""),
    );

// Only the first try can have made anything, since the API refused any before it.
async function unanswered(
  { item }: Change,
  { tries: [sent], since }: Create,
  context: OutboundContext,
  { config: { account }, highlights, reader }: Vendor,
): Promise<Identities> {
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
        .map((one) => ({
          ...one,
          text: one.content,
          isBare: !one.notes && Object.keys(one.tags ?? {}).length === 0,
        }))
    : (await everyPage(highlights, query))
        .filter(({ source }) => source === ownSourceType)
        .flatMap((source) => source.highlights)
        .filter((one) => one.is_deleted !== true);
  const madeAt = (one: { created_at?: string | null }) =>
    Date.parse(one.created_at ?? "");
  const alike = standing.filter(
    (one) =>
      plainPassage(one.text ?? "") === passage &&
      !known.includes(String(one.id)) &&
      !(madeAt(one) < start - overlapMs),
  );
  const exported =
    inReader && alike.length > 0 ? await everyPage(highlights, query) : [];
  const found: typeof alike = [];
  for (const one of alike) {
    const links = inReader
      ? [
          readerIdentity(account, "highlight", String(one.id)),
          ...exportedLinks(exported, String(one.id), account),
        ]
      : [identity(account, "highlight", Number(one.id))];
    if ((await otherHolders(item, links, context)).length === 0)
      found.push(one);
  }
  const [one] = found;
  if (one === undefined) return none;
  // Only Marfa writes to its own sources, but the person can mark the same passage in Reader.
  // The create sent the bare passage, so more than that is theirs, and else only the time tells.
  const isOurs =
    !("isBare" in one) ||
    (one.isBare &&
      !isRecolored(exported, one.id) &&
      madeAt(one) >= start &&
      madeAt(one) < start + overlapMs);
  if (found.length > 1 || !isOurs)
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
  const pending = context.outbound.get(change.item.id);
  const named = doomedId(doomed(change, context));
  // Once Readwise gives the highlight a new ID, its row can say nothing of where it is in Reader.
  const inReader = journaledDelete(pending)?.["reader"];
  const isDeleted = (id: string | undefined) =>
    id !== undefined && remembered("deleted", context).includes(id);
  const { reader, highlights } =
    step?.op === "create"
      ? pending?.requestNotApplied === true
        ? none
        : await unanswered(change, step, context, vendor)
      : step === undefined && !isDeleted(named)
        ? typeof inReader === "string"
          ? { ...identitiesOf(change), reader: inReader }
          : await keptIdentities(change, context, vendor)
        : doomed(change, context);
  const id = doomedId({ reader, highlights });
  if (id !== undefined && !isDeleted(id)) {
    // A highlight whose remake is unfinished holds less than its earlier trash kept.
    if (change.kind === "trashed" && step === undefined)
      await keepHeld(change, { reader, highlights }, context, vendor);
    const send = async () => {
      if (reader !== undefined) await vendor.reader.delete(reader);
      else if (highlights !== undefined)
        await vendor.highlights.remove(highlights);
    };
    if (step === undefined) {
      if (pending?.requestNotApplied === true)
        await context.outbound.prepareRetry(change.item.id, pending.token);
      // A deleted highlight never comes back, so its ID says all a version would.
      await sendDelete(
        change,
        context,
        { version: id, ...(reader !== undefined && { reader }) },
        { send, isRefused: (error) => error instanceof WriteRefused },
      );
    } else await send();
    remember("deleted", id, context);
    // A purge that follows says no more than the row does.
    if (named !== undefined && named !== id)
      remember("deleted", named, context);
  }
  await settleDelete(change, context);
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
