import {
  agreedPosition,
  agreementIn,
  at,
  marksOf,
  stateEdited,
  vendorConnections,
  type Agreement,
} from "./agreement.js";
import { positionOn } from "./connections.js";
import type { Change, Connector, Item, SettingsDeclaration } from "./define.js";
import { checkedJson, digest } from "./inbound-retry.js";
import type { Edge } from "./marfa.js";
import {
  captureChange,
  outboundToken,
  type OutboundRecord,
} from "./outbound.js";
import {
  forRow,
  linkOf,
  trashedByMarfa,
  unchosenTrash,
  type Spec,
} from "./rows.js";
import type { Purge } from "./store.js";
import type { Frame } from "./watch.js";

// An unanswered create or remake ends in linking its row, so a person's
// trash or purge of the row since overtakes it.
export const making = (record: OutboundRecord | undefined): boolean =>
  record !== undefined &&
  !record.acknowledged &&
  (record.change.kind === "created" || record.operation === "remake");

export const deleting = (record: OutboundRecord | undefined): boolean =>
  record !== undefined &&
  !record.acknowledged &&
  record.rejected === undefined &&
  record.change.kind === "trashed" &&
  !making(record);

// A purge of the row leaves nothing of such a write to finish.
export const changing = (record: OutboundRecord | undefined): boolean =>
  record !== undefined &&
  !record.acknowledged &&
  record.rejected === undefined &&
  !making(record) &&
  !deleting(record) &&
  record.change.kind !== "purged";

// Whether the purge of a row last seen so is sent in its unanswered write's
// place. What a create or remake may have made is deleted though another
// row's trash took the row.
export const settles = (
  record: OutboundRecord,
  last: Item | undefined,
): boolean =>
  making(record)
    ? last === undefined || !trashedByMarfa(last)
    : deleting(record) && (last === undefined || !unchosenTrash(last));

// The link that the vendor's answer to a journaled write gave its item.
export function linkAnswered(
  kind: Spec,
  { answer, confirmationAgreement: confirmed }: OutboundRecord,
): string | undefined {
  return (
    (confirmed && agreementIn(confirmed).link) ??
    (answer && linkOf(kind, answer.properties))
  );
}

export function heldFromReplay<E extends SettingsDeclaration>(
  record: OutboundRecord,
  declared: Spec | undefined,
  connector: Pick<Connector<E>, "onChange" | "remake">,
): string | undefined {
  if (declared === undefined || connector.onChange === undefined)
    return "its kind has no declared write handler";
  if (declared.off !== undefined) return declared.off;
  if (
    !record.acknowledged &&
    record.operation === "remake" &&
    connector.remake === undefined
  )
    return "its remake handler is no longer declared";
  const kind = forRow(declared, record.change.item);
  if (!kind.twoWay || kind.owned === false)
    return "its kind no longer has write authority";
  return undefined;
}

// What a journaled write gives way to where a trash or purge overtook its
// create or remake, or a purge its trash. A refused create whose row is in the
// bin is carried as any refused change is.
export function overtaking(
  record: OutboundRecord,
  live: Item | undefined,
  purge: Purge | undefined,
):
  | { readonly by: "purge"; readonly purge: Purge }
  | { readonly by: "trash"; readonly row: Item }
  | { readonly by: "unchosen"; readonly reason: string }
  | undefined {
  if (!making(record) && !deleting(record)) return undefined;
  if (live === undefined)
    return purge === undefined ? undefined : { by: "purge", purge };
  if (
    !making(record) ||
    live.type !== record.change.item.type ||
    live.state !== "trashed" ||
    record.rejected !== undefined
  )
    return undefined;
  return unchosenTrash(live)
    ? {
        by: "unchosen",
        reason: "its row is in the bin, though nobody chose to delete it",
      }
    : { by: "trash", row: live };
}

export function whyUnproven(
  { item, kind }: Change,
  live: Item | undefined,
  declared: Spec | undefined,
): string | undefined {
  if (kind === "trashed" && live !== undefined && unchosenTrash(live))
    return "its row is in the bin, though nobody chose to delete it";
  if (kind === "purged" && live !== undefined)
    return "its item is in Marfa again";
  return (live === undefined && kind !== "purged") ||
    (live !== undefined &&
      (live.type !== item.type ||
        declared === undefined ||
        !forRow(declared, live).twoWay))
    ? "the current row does not prove write authority"
    : undefined;
}

// A row that Marfa does not answer proves nothing, so it is not taken back.
const takenBack = (
  { change: { item } }: OutboundRecord,
  live: Item | undefined,
): live is Item => live?.type === item.type && live.state !== "trashed";

// Nothing of the edit is on the row any more, and some of it is the vendor's
// again: a later change there replaced it, which sending it again would undo, or
// a person undid it.
function isReplaced(
  { kind, item, changed, connections = {} }: Change,
  live: Item | undefined,
  agreement: Agreement | undefined,
  edges: readonly Edge[],
): boolean {
  if (kind !== "updated" || live === undefined) return false;
  const now = marksOf(changed, live.properties);
  const sent = marksOf(changed, item.properties);
  const parts = [...changed].map((field) => ({
    stands: now[field] === sent[field],
    isVendors: now[field] === at(agreement?.vendor ?? {}, field),
  }));
  for (const [type, { added, removed, moved }] of Object.entries(connections)) {
    const edgeTo = ({ id }: Item): Edge | undefined =>
      edges.find((edge) => edge.edge_type === type && edge.to_id === id);
    const agreed = (agreement && vendorConnections(agreement, type)) ?? [];
    parts.push(
      ...added.map((row) => ({
        stands: edgeTo(row) !== undefined,
        isVendors: true,
      })),
      // Where the vendor has since taken it out too, nothing is left to send.
      ...removed.map((row) => ({
        stands: edgeTo(row) === undefined && agreed.includes(row.id),
        isVendors: true,
      })),
      ...moved.map(({ item: row, position }) => {
        const edge = edgeTo(row);
        const place = edge && positionOn(edge);
        const was = agreement && agreedPosition(agreement, type, row.id);
        return {
          stands: place === position,
          isVendors: place === was?.vendor,
        };
      }),
    );
  }
  return (
    parts.every(({ stands }) => !stands) &&
    parts.some(({ isVendors }) => isVendors)
  );
}

export type ReplayOutcome =
  | { readonly does: "waits"; readonly reason: string }
  | {
      readonly does:
        "carried" | "replaced" | "asked later" | "refused" | "sent";
    }
  | { readonly does: "restored"; readonly row: Item };

// What becomes of a journaled write, by what its row says now.
export function replayOutcome(
  record: OutboundRecord,
  change: Change,
  live: Item | undefined,
  known: {
    readonly declared: Spec | undefined;
    // Whether `change` is the trash or purge that overtook the journaled one.
    readonly overtook: boolean;
    readonly sharesLink: boolean;
    // The vendor refused the journaled write on an earlier run.
    readonly refused: boolean;
    readonly purgeWaits: boolean;
    readonly refusedAsIs: boolean;
    readonly agreement: Agreement | undefined;
    // The row's own, where the change has connections.
    readonly edges: readonly Edge[];
  },
): ReplayOutcome {
  const open = !record.acknowledged;
  if (open && known.sharesLink)
    return { does: "waits", reason: "another item holds its link" };
  if (!known.overtook && known.refused) return { does: "carried" };
  if (open && change.kind === "purged" && known.purgeWaits)
    return { does: "asked later" };
  if (known.overtook && known.refusedAsIs) return { does: "refused" };
  if (!open) return { does: "sent" };
  const reason = whyUnproven(change, live, known.declared);
  if (reason !== undefined) return { does: "waits", reason };
  if (isReplaced(change, live, known.agreement, known.edges))
    return { does: "replaced" };
  return change.kind === "trashed" && takenBack(record, live)
    ? { does: "restored", row: live }
    : { does: "sent" };
}

// A row restored before the overtaking trash or purge was answered gets its
// create or remake back with its own request, never the trash's journaled
// step.
export function givenBack(
  record: OutboundRecord,
  live: Item | undefined,
): OutboundRecord | undefined {
  const { original } = record;
  if (original === undefined || record.acknowledged || !takenBack(record, live))
    return undefined;
  const back: OutboundRecord = {
    ...record,
    token: original.token,
    request: original.request,
    baseline: original.baseline,
  };
  Reflect.deleteProperty(back, "original");
  Reflect.deleteProperty(back, "requestNotApplied");
  if (original.requestNotApplied === true) back.requestNotApplied = true;
  return back;
}

// The vendor may have taken the trash all the same: a restore that waits has
// `remake` ask it. The log says when the row came to its state; its own time
// moves with any later edit.
export function restoredOver(
  agreement: Agreement,
  live: Item,
  frames: readonly Frame[],
): Agreement {
  const last = frames.findLastIndex(({ item }) => item.state !== live.state);
  const updated_at = frames[last + 1]?.item.updated_at ?? live.updated_at;
  const next: Agreement = {
    ...stateEdited(agreement, { ...live, updated_at }),
    state: "trashed",
    doubted: true,
  };
  Reflect.deleteProperty(next, "stateBy");
  Reflect.deleteProperty(next, "stateAt");
  return next;
}

// The journaled change becomes the live word before the handler runs, so the
// settlement records it and not the one first captured.
export function recaptured(
  current: OutboundRecord | undefined,
  sending: Change,
): OutboundRecord | undefined {
  if (current === undefined || current.acknowledged) return undefined;
  const change = captureChange(sending);
  if (digest(change) === digest(current.change)) return undefined;
  const content = checkedJson({
    change,
    request: current.request,
    baseline: current.baseline,
    operation: current.operation,
    ...(current.agreement !== undefined && { agreement: current.agreement }),
    ...(current.moved !== undefined && { moved: current.moved }),
  }) as Omit<
    OutboundRecord,
    | "token"
    | "acknowledged"
    | "answer"
    | "confirmationAgreement"
    | "rejected"
    | "requestNotApplied"
    | "superseding"
    | "original"
  >;
  return { ...current, ...content, token: outboundToken(content) };
}
