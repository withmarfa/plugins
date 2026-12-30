import {
  journaledDelete,
  sendDelete,
  settleDelete,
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
  type Identities,
} from "./highlight-outbound.js";
import { remember, remembered } from "./highlight-memory.js";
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

/**
 * The highlight that a create with no answer made, where the row is linked to it. One
 * that only looks like it can be the person's own, marked a minute later, so it stays,
 * and a condition says how to delete it.
 */
async function unanswered(
  { item, kind }: Change,
  { tries: [sent], since }: Create,
  context: OutboundContext,
  { config: { account }, highlights, reader }: Vendor,
): Promise<Identities> {
  // Only the first try can have made anything, since the API refused any before it.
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
  const alike = standing.filter(
    (one) =>
      plainPassage(one.text ?? "") === passage &&
      !known.includes(String(one.id)) &&
      !(Date.parse(one.created_at ?? "") < start - overlapMs),
  );
  const exported =
    inReader && alike.length > 0 ? await everyPage(highlights, query) : [];
  let isLeft = false;
  for (const { id } of alike) {
    const links = inReader
      ? [
          readerIdentity(account, "highlight", String(id)),
          ...exportedLinks(exported, String(id), account),
        ]
      : [identity(account, "highlight", Number(id))];
    const { items, tombstones } = await context.inspect(item.type, { links });
    if (items.some((one) => one.id !== item.id)) continue;
    if (items.length > 0 || (kind === "purged" && tombstones.length > 0))
      return inReader
        ? { ...none, reader: String(id) }
        : { ...none, highlights: Number(id) };
    isLeft = true;
  }
  if (isLeft)
    context.log.condition(
      `highlight-left:${item.id}`,
      `The highlight ${item.id} went to the bin before ${sent.api} said whether it was made. ${sent.api} has a highlight of this text that may be it or may be yours, so nothing is deleted there. If it comes into Marfa as an item you don't want, put that in the bin to delete it in ${sent.api}`,
    );
  return none;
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
