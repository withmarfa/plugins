import { isDeepStrictEqual } from "node:util";
import {
  agreedUnder,
  agreedAs,
  agreedLink,
  marksOf,
  agreedPosition,
  agreeWritten,
  asAgreedSince,
  agreedState,
  agreementIn,
  at,
  carried,
  changedInMarfa,
  connectionsIn,
  createKey,
  isSettledPartly,
  settledPartly,
  held,
  isSince,
  laterThan,
  awaitsLink,
  isUnfilled,
  wasSentAs,
  mark,
  noteEdited,
  noteWaiting,
  occurredKey,
  outOfBin,
  sideOf,
  stateEdited,
  stateKey,
  unreadKey,
  vendorConnections,
  withConnections,
  withPosition,
  holdsSent,
  alikeBy,
  isAlike,
  without,
  withoutSent,
  withoutSentEdges,
  withoutTries,
  withSent,
  withSentAs,
  type SentValue,
  withSentEdges,
  withTried,
  withTry,
  type Agreement,
  type EdgeWrite,
  type Unsent,
  unsettled,
} from "./agreement.js";
import { settingsRefused } from "./environment.js";
import type {
  ArchiveOptions,
  CheckpointResult,
  ScopedRunContext,
  Change,
  ChangeKind,
  Connector,
  Entry,
  FoundBy,
  Kind,
  SettingsDeclaration,
  SettingValues,
  Item,
  HeldRows,
  JsonValue,
  Log,
  RunContext,
  State,
  PreflightContext,
  Target,
} from "./define.js";
import { journaledDelete } from "./deletes.js";
import {
  Connections,
  connectionsKey,
  differingIn,
  mayHaveLeft,
  positionOn,
  readEdges,
  sentOf,
  undoOf,
  type Carried,
  type Undo,
  type EdgeListings,
} from "./connections.js";
import { collect, type Collected } from "./inbound.js";
import { cap, keepSecret, reportCap, type Logger } from "./log.js";
import {
  KeyNarrowed,
  Refusal,
  causeOf,
  limited,
  retryAfterOf,
  conflictedCopyTag,
  type Cause,
  type Edge,
  type Marfa,
  type PurgedLink,
  type RunReport,
  type TaggedRow,
  type Version,
} from "./marfa.js";
import {
  notKept,
  carriable,
  chosenTrash,
  forRow,
  isBinnedAgain,
  isTold,
  keyUnder,
  linkOf,
  mirrors,
  putBackText,
  watchedFields,
  connectKey,
  Declined,
  LinkTaken,
  Moved,
  ownersItem,
  Refused,
  Rows,
  Stopped,
  tallied,
  trashedByMarfa,
  unchosenTrash,
  unpaired,
  Unreachable,
  type Counts,
  type CopyKept,
  type OwnTombstone,
  type Purged,
  type Unwritten,
  type Spec,
  specFor,
  finerOf,
  sentValues,
} from "./rows.js";
import { pointerNames } from "./pointer.js";
import { cleaned, instant } from "./values.js";
import {
  Holds,
  keyHash,
  packed,
  unpacked,
  type ConfirmedDelete,
  type DeletesWaiting,
  type Settling,
} from "./holds.js";
import { OwnerLinks } from "./owner-links.js";
import {
  observe,
  placedInLog,
  readEdits,
  readPurge,
  readUnagreed,
} from "./log-reading.js";
import { setOnOwn, statusHistory } from "./status-history.js";
import { lacking, RewriteWaits } from "./rewrite-waits.js";
import {
  Buried,
  keysBehind,
  relinkedTo,
  renamedAmong,
  Renamed,
  RowsBehind,
  withoutPlace,
  type Behind,
  type LeftRow,
  type LeftRows,
  type Waiting,
} from "./left-rows.js";
import {
  carryingKept,
  carryingNow,
  freshOn,
  keepCarrying,
  landedIn,
  leftOutSaid,
  markOf,
  placeIn,
  placesBefore,
  placesOf,
  placesOn,
  settleFields,
  tagsKey,
  writtenIn,
  type Carrying,
  type Landed,
  type Places,
} from "./carrying.js";
import {
  editedOn,
  madeWithout,
  narrowStatus,
  statusAsSeen,
  statusBeforeMove,
  startedOn,
  statusUnsent,
  lastVendorWord,
  pairedAsMade,
  rememberMove,
  statusLiteralKey,
  literalOf,
} from "./status.js";
import type { Narrowed } from "./own-types.js";
import {
  defaultMapping,
  kindEnabled,
  landsOnOwn,
  namedField,
  narrowedBy,
  planKinds,
  readOnlyTargets,
  stampStatus,
  type Closed,
  type FieldMap,
  type KindMapping,
  type KindPlan,
  type Mapping,
  type Plan,
  type ResolvedType,
  type Rewrite,
  type TypeMap,
} from "./mapping.js";
import { readOnlyTypesOf } from "./read-only-types.js";
import type { Clock } from "./runtime.js";
import {
  asItStands,
  Dropped,
  cameRestored,
  SinceRestore,
  rememberUnsent,
  saysRestored,
  standingAt,
  stateBefore,
  takeOver,
  withoutDropped,
  writtenSince,
  type StoodAt,
  type Written,
} from "./restored.js";
import { begins, fromBefore, settleRow } from "./settling.js";
import {
  type CarriedKind,
  type Kept,
  capBytes,
  fits,
  holdsAddress,
  reasonBytes,
  Store,
  beforeTrashBytes,
  restoreBytes,
  withRefusal,
  purgeOf,
  purgeRefusalLimit,
  purgesPerRun,
  quoted,
  shownLink,
  withdrawnBytes,
  fittedState,
  stateBytes,
  stateCap,
  type Purge,
  type RowCount,
  type Relinked,
  isListed,
} from "./store.js";
import {
  keptPurges,
  packPositions,
  purgeRoom,
  unpackPositions,
  type LoggedPurges,
  type PurgedWith,
} from "./purges.js";
import {
  checkedJson,
  digest,
  hangsFrom,
  keptEntry,
  keyOf,
  partsOf,
  rowKey,
  shownWaiting,
  WaitingRows,
  type WaitingRow,
} from "./inbound-retry.js";
import { shellWord } from "./setup.js";
import { edgeTypesOf, endsOf, takesPosition, wireOf } from "./shipped.js";
import { Tables } from "./tables.js";
import { Watch, type LogRead, type Seen } from "./watch.js";
import {
  agreeWrittenTags,
  withSentTags,
  choiceSeen,
  type ChoiceSeen,
  tagChoiceOf,
  tagsFieldOf,
  TagSync,
  type DueTags,
  vendorTagsOf,
  writtenMarks,
  type TagChoice,
  carriedTags,
  favoriteTag,
  fitTags,
  newerTags,
  remadeTags,
  tagsChanged,
  withHeldTags,
  withTagsDue,
  tagsStand,
} from "./tags.js";
import {
  backup,
  isUnsent,
  leftUnsent,
  ownWord,
  ownWordsText,
  holdsDetail,
  permitsStatus,
  statusAgain,
  statusOf,
  unsentEdits,
  unsentMark,
  unsentText,
} from "./unsent.js";
import {
  copiedLater,
  isForgotten,
  outOfSight,
  saysUnanswered,
  Unanswered,
} from "./unanswered.js";
import { accessTokenOf } from "./access-token.js";
import { EarlierLinks } from "./earlier-links.js";
import { keptLink } from "./purged-links.js";
import {
  changing,
  linkAnswered,
  deleting,
  givenBack,
  heldFromReplay,
  making,
  overtaking,
  recaptured,
  restoredOver,
  settles,
  replayOutcome,
  whyUnproven,
  type ReplayOutcome,
} from "./replay.js";
import {
  agreedIn,
  captureChange,
  withoutKept,
  restoreChange,
  publicIntent,
  tookNone,
  outboundToken,
  readConnected,
  type JournaledCarried,
  type OutboundRecord,
} from "./outbound.js";

export interface RunSetup<E extends SettingsDeclaration> {
  connector: Connector<E>;
  values: SettingValues<E>;
  marfa: Marfa;
  connectorId: string;
  instance: string;
  keyId: string;
  keyCreatedAt: string;
  process: string;
  logger: Logger;
  clock: Clock;
  signal: AbortSignal;
  fenced?: () => boolean;
  stopping?: () => boolean;
  narrowed?: Narrowed | undefined;
  closed: Closed;
  plugin?: string;
  mapped?: Mapped;
  requested?: string | undefined;
  // Whether the last scheduled run failed.
  unfinished?: boolean;
}

export interface Mapped {
  version: number | undefined;
  plan: Plan | undefined;
}

export type Trigger = "schedule" | "look";

export interface RunResult {
  readonly succeeded: boolean;
  readonly cause: Cause | undefined;
  readonly retryAfterMs: number | undefined;
  // Ended by Marfa's limit on the key's requests.
  readonly limited: boolean;
  // Sends the run's report again, where the limit refused it.
  readonly reportAgain?: () => Promise<void>;
  readonly cursor: string | undefined;
  readonly settled: boolean;
  // Whether it changed a row, connection, tag or table row in Marfa, or
  // carried a change to the vendor.
  readonly moved: boolean;
  readonly failure?: unknown;
  // It did not start, since whether the owner paused the connector is unknown.
  readonly pauseUnread?: true;
}

const wholeAbove = 200;

const marksPerRequest = 200;

// About 100 bytes each, a small part of the state's cap.
const relinkedCap = 1000;

export function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause: unknown = error.cause;
  if (!(cause instanceof Error)) return error.message;
  const code = (cause as NodeJS.ErrnoException).code;
  return `${error.message} (${code ?? cause.message})`;
}

function tally(
  counts: Counts,
  outbound: { pushed: number; own: number } | undefined,
  deliveries:
    { processed: number; rejected: number; duplicate: number } | undefined,
): string {
  let summary = `created ${String(counts.created)}, updated ${String(counts.updated)}, archived ${String(counts.archived)}, unchanged ${String(counts.unchanged)}, skipped ${String(counts.skipped)}`;
  if (counts.purged > 0) summary += `, purged ${String(counts.purged)}`;
  if (outbound !== undefined) {
    summary += `, pushed ${String(outbound.pushed)}, its own writes ${String(outbound.own)}, conflicts ${String(counts.conflicts)}`;
  }
  if (deliveries !== undefined) {
    summary += `; deliveries processed ${String(deliveries.processed)}, rejected ${String(deliveries.rejected)}, duplicate ${String(deliveries.duplicate)}`;
  }
  return summary;
}

const moreNote = 80;

// So one condition never crowds out the rest.
const conditionCap = 500;

// The types one count of rows may name.
const countedAtOnce = 10;

const journalFull = "retry-journal-full";

const keptConditions = 200;

function grouped(standing: ReadonlyMap<string, string>): Map<string, string[]> {
  const lines = new Map<string, string[]>();
  for (const [key, message] of standing) {
    const text = message.trim().replace(/\.+$/, "");
    const keys = lines.get(text) ?? [];
    keys.push(key);
    lines.set(text, keys);
  }
  return lines;
}

function line(text: string, keys: readonly string[]): string {
  return keys.length > 1 ? `${text} (${String(keys.length)} conditions)` : text;
}

function fitting(
  counts: string,
  standing: ReadonlyMap<string, string>,
): Set<string> {
  let length = counts.length;
  const shown = new Set<string>();
  for (const [text, keys] of grouped(standing)) {
    length += 2 + line(text, keys).length;
    if (length > reportCap - moreNote) break;
    for (const key of keys) shown.add(key);
  }
  return shown;
}

function summarize(
  counts: string,
  standing: ReadonlyMap<string, string>,
  shown: ReadonlySet<string>,
): string {
  let summary = counts;
  for (const [text, keys] of grouped(standing)) {
    if (keys.every((key) => shown.has(key))) summary += `. ${line(text, keys)}`;
  }
  const more = standing.size - shown.size;
  if (more > 0) {
    summary += `. ${String(more)} more ${more === 1 ? "condition is" : "conditions are"} in the connector's log`;
  }
  return summary;
}

// What the run did that needs nothing of the owner, in the room that is left.
function withRemarks(summary: string, remarks: ReadonlySet<string>): string {
  let text = summary;
  let left = remarks.size;
  for (const remark of remarks) {
    if (text.length + 2 + remark.length > reportCap - moreNote)
      return `${text}. ${String(left)} more ${left === 1 ? "note is" : "notes are"} in the connector's log`;
    text += `. ${remark}`;
    left -= 1;
  }
  return text;
}

function sending(change: Change): string {
  const ids = (items: readonly Item[]): string[] =>
    items.map((item) => item.id).sort();
  return mark({
    kind: change.kind,
    state: change.item.state,
    was: change.was,
    withAnother: change.withAnother,
    values: [...change.changed].sort().map((field) => {
      const value = change.item.properties[field];
      return value === undefined || value === null ? [field] : [field, value];
    }),
    connections: Object.fromEntries(
      Object.entries(change.connections ?? {}).map(([type, connected]) => [
        type,
        {
          added: ids(connected.added),
          removed: ids(connected.removed),
          ...(connected.moved.length > 0 && {
            moved: connected.moved
              .map(({ item, position }) => [item.id, position])
              .sort(),
          }),
        },
      ]),
    ),
  });
}

const purgeAgainMs = 24 * 3_600_000;

// A delete is sent only once the state keeps it, which it has no room for.
class NoRoom extends Unreachable {
  constructor(id: string) {
    super(
      `the delete of ${id} waits, since the connector's state has no room to keep it until the vendor answers`,
    );
  }
}

const unsentOf = (
  [one, many]: readonly [string, string],
  { behind, roomless }: { behind: number; roomless: number },
): string => {
  const count = behind + roomless;
  return `${String(count)} ${count === 1 ? `${one} waits` : `${many} wait`} for a later run, since ${behind > 0 ? "earlier ones are not settled with the vendor and the state has no room to keep more until they are" : `the connector's state has no room to keep ${count === 1 ? "it" : "them"} until the vendor answers`}`;
};

// A connector may journal each purge with its whole row, so a run starts no
// more of them while the unanswered ones take this much of the state.
const unansweredBytes = 96 * 1024;

// Past this many, purges given up share one condition.
const givenUpNamed = 5;

const mostMisplaced = 500;
const mostUnkept = 500;
const roomlessText = (
  id: string,
  whose: "vendor" | "person" | "unsaved",
): string =>
  ({
    vendor: `not all that the vendor changed of ${id} is written, and nothing changed of it in Marfa is sent`,
    person: `what changed in Marfa of ${id} isn't sent`,
    unsaved: `nothing that changes in Marfa of ${id} is sent`,
  })[whose];
// What is left in the agreement of an item to be made for the vendor's link.
const linkRoom = 512;

// Thrown where a purge was about to be sent of an item that is in Marfa again.
class ItemBack extends Error {}
// The same, of one that was in Marfa again and was purged with nothing agreed.
class Unvouched extends Error {}

// What the state keeps of the log, which only a run that passed it moves.
type LogKeys = "cursor" | "watched" | "instance" | "linked";

// Named empty, since `Store.set` keeps a mark that an agreement leaves out.
const withoutMark = (agreement: Agreement): Agreement => ({
  ...agreement,
  settled: "",
});

const unreadIn = (lost: number): string =>
  `${String(lost)} ${lost === 1 ? "purge that waited is" : "purges that waited are"} no longer in Marfa's log, so ${lost === 1 ? "it is" : "they are"} not sent and the vendor may still hold ${lost === 1 ? "that row" : "those rows"}`;

const linkPutBack = (field: string, id: string): [string, string] => [
  `link-put-back:${id}`,
  `the ${field} of ${id} was changed in Marfa and put back, since it names the vendor's own item`,
];

// One save takes over a state that came with a restored archive, before anything
// else is written: a run that stops leaves the state of one instance, whole.
async function takeOverState<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
  { kinds }: Plan,
  kept: Kept,
): Promise<void> {
  const { connector, marfa, connectorId, process } = setup;
  const { restore, savedAt } = kept;
  const at = restore?.at ?? savedAt;
  if (at === undefined || !cameRestored(kept, setup.instance)) return;
  const syncing = [...kinds.values()].flatMap(({ target, mapped }) =>
    // Any of the owner's items may be one of the creates left unnamed.
    mapped?.owner_items === true || kept.unanswered?.more !== undefined
      ? [`${target}+owner`]
      : [],
  );
  takeOver(kept, {
    instance: setup.instance,
    at,
    from: restore?.eventId,
    owners: [
      ...new Set([
        ...(kept.restored?.owners ?? []),
        ...(kept.watched ?? []).filter((type) => type.endsWith("+owner")),
        ...syncing,
      ]),
    ],
    carries: carriedTypes(connector, setup.values).size > 0,
    kinds: connector.types.map(({ type, carriesFrom }) => ({
      type: type.id,
      carriesFrom,
      target: kinds.get(type.id)?.target,
    })),
  });
  await new Store(marfa, connectorId, process).save(kept);
}

// What a run let go of is said nowhere else, so these conditions are kept
// before any other where the state has no room for all.
function lossesFirst(
  conditions: readonly (readonly [string, string])[],
): Record<string, string> {
  const lost = ([key]: readonly [string, string]): boolean =>
    saysUnanswered(key) ||
    saysRestored(key) ||
    /^purges?-(given-up|let-go|left|unread|unconfirmed|unvouched)/.test(key);
  return Object.fromEntries(
    [
      ...conditions.filter(lost),
      ...conditions.filter((one) => !lost(one)),
    ].slice(0, keptConditions),
  );
}

export function carriedTypes<E extends SettingsDeclaration>(
  connector: Connector<E>,
  env: SettingValues<E>,
): ReadonlySet<string> {
  return new Set(
    connector.onChange === undefined
      ? []
      : (connector.carries?.(env) ??
          connector.types.map((kind) => kind.type.id)),
  );
}

export function specsOf<E extends SettingsDeclaration>(
  connector: Connector<E>,
  env: SettingValues<E>,
  narrowed: Narrowed | undefined,
  plan?: Plan,
  store?: Pick<Store, "get">,
): Map<string, Spec> {
  const carried = carriedTypes(connector, env);
  return new Map(
    connector.types.map((kind) => {
      const planned = plan?.kinds.get(kind.type.id);
      const off = planned?.off;
      const unfit = planned?.unfit ?? new Set<string>();
      const twoWay = off === undefined && carried.has(kind.type.id);
      const omitted = new Set(narrowed?.fields.get(kind.type.id) ?? []);
      const kept = (names: readonly string[]): string[] =>
        names.filter((name) => !omitted.has(name));
      const mapped = off === undefined ? planned?.fields : undefined;
      // The fields the mapping fills are the vendor's to say, so a change
      // made to one in Marfa is put back, never carried.
      const made = mapped?.made ?? [];
      const fields = [...kept(kind.fields), ...made];
      const statusField =
        planned?.ownStatus?.field ??
        Object.entries(kind.type.fields).find(
          ([, definition]) => definition.type === "status",
        )?.[0];
      const readOnly = new Set(twoWay ? kept(kind.readOnly ?? []) : fields);
      for (const field of made) readOnly.add(field);
      const link = kind.type.link_field;
      if (link !== undefined) readOnly.add(link);
      return [
        kind.type.id,
        {
          policy: kind.policy,
          finer: kind.finer,
          readBack: kind.readBack,
          occurrences: kind.occurrences,
          merges: kind.merges,
          unreadable: kind.unreadable,
          type: kind.type.id,
          source: connector.source,
          link,
          fields,
          omitted,
          readsBack: kind.readsBack ?? [],
          ...(store !== undefined &&
            kind.readsBack !== undefined && {
              besideOf: (id: string) => store.get(id)?.beside,
            }),
          readOnly,
          derived: new Set(kept(kind.derived ?? [])),
          retired: retiredOf(kind, planned),
          twoWay,
          revive: kind.revive ?? false,
          ...(kind.agreedBase === true && { agreedBase: true }),
          ...(kind.comparesBeforeWrite === true && {
            comparesBeforeWrite: true,
          }),
          ...(kind.conflictedCopy !== undefined && {
            copies: kind.conflictedCopy,
          }),
          archived: kind.archived,
          connections: new Set(
            (connector.connections ?? [])
              .filter(
                (connection) =>
                  connection.from_type_constraints?.includes(kind.type.id) ===
                    true && !unfit.has(connection.id),
              )
              .map((connection) => connection.id),
          ),
          positioned: new Set(
            (connector.connections ?? [])
              .filter(takesPosition)
              .map((connection) => connection.id),
          ),
          ...(unfit.size > 0 && { unfit }),
          ...(off !== undefined && { off, owned: false }),
          ...(off === undefined &&
            plan !== undefined &&
            planned !== undefined &&
            planned.target !== kind.type.id && {
              ownerItems: {
                // Only a run that carries the kind back keeps the owner's edits.
                sync:
                  twoWay &&
                  kind.direction === "both" &&
                  planned.mapped?.owner_items === true,
                servedAs: (id: string) => plan.map.servedAs(id),
                linkHeld: new Map<string, string>(),
              },
            }),
          ...(mapped !== undefined && { fieldMap: mapped }),
          ...(off === undefined &&
            tagged(kind, planned?.mapped, plan?.version ?? 0)),
          ...(statusField !== undefined &&
            fields.includes(statusField) && { statusField }),
          ...(statusField !== undefined
            ? { outboundStatusField: statusField }
            : kind.fields.includes("status") &&
              (kind.type.fields["status"]?.type === "enum" ||
                kind.type.fields["status"] === undefined) && {
                outboundStatusField: "status",
              }),
          ...(planned?.ownStatus !== undefined && {
            statusWords: new Set(
              planned.ownStatus.words.map(({ value }) => value),
            ),
            startWords: new Set(
              planned.ownStatus.words.flatMap(({ value, group }) =>
                group === "not_started" ? [value] : [],
              ),
            ),
          }),
        },
      ];
    }),
  );
}

// What an earlier version of the connector wrote on the kind's own type, as a
// row there names it, but never a field the owner's mapping fills.
function retiredOf(kind: Kind, planned: KindPlan | undefined): string[] {
  const tagsField = tagsFieldOf(kind, planned?.mapped);
  const map = planned?.target === kind.type.id ? planned.fields : undefined;
  return (kind.retired ?? []).flatMap((field) => {
    if (field === tagsField) return [];
    return map === undefined ? [field] : (map.unfilled(field) ?? []);
  });
}

function tagged(
  kind: Kind,
  mapped: unknown,
  since: number,
): { tags: TagChoice } | undefined {
  const tags = tagChoiceOf(kind, mapped, since);
  return tags === undefined ? undefined : { tags };
}

function madeBefore(one: Item, other: Item): boolean {
  return one.created_at === other.created_at
    ? one.id < other.id
    : Date.parse(one.created_at) < Date.parse(other.created_at);
}

function partFrames(map: TypeMap, seen: Seen): Seen {
  return {
    ...seen,
    frames: seen.frames.map((frame) => ({
      ...frame,
      item: map.apart(frame.item),
    })),
  };
}

function sumOf(counts: readonly Counts[]): Counts {
  const total: Counts = {
    created: 0,
    updated: 0,
    archived: 0,
    purged: 0,
    unchanged: 0,
    skipped: 0,
    conflicts: 0,
  };
  for (const each of counts) {
    for (const key of Object.keys(total) as (keyof Counts)[]) {
      total[key] += each[key];
    }
  }
  return total;
}

// JSON is the durable contract: reject values JSON.stringify would silently
// lose.
function jsonValue(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || seen.has(value))
    throw new Error("checkpoint state must be JSON-compatible");
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) {
    throw new Error("checkpoint state must be JSON-compatible");
  }
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw new Error("checkpoint state must be JSON-compatible");
  seen.add(value);
  try {
    return Array.isArray(value)
      ? Array.from(value, (entry) => jsonValue(entry, seen))
      : Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [
            key,
            jsonValue(entry, seen),
          ]),
        );
  } finally {
    seen.delete(value);
  }
}

interface Applied {
  readonly plan: Plan | undefined;
  readonly mapping: Mapping | undefined;
  readonly conditions: ReadonlyMap<string, string>;
  readonly failure: unknown;
  readonly emptied?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  readonly left?: ReadonlyMap<string, ReadonlyMap<string, RowCount>>;
  readonly unmoved?: ReadonlySet<string>;
  readonly behind?: readonly Behind[];
  // To be cleared as the run ends, since Marfa then closes the types they name.
  readonly finished?: readonly Finished[];
  readonly waiting?: readonly Waiting[];
  // The state it read, where it left that as it was.
  readonly kept?: Kept | undefined;
}

function sameTypes(a: readonly string[], b: readonly string[]): boolean {
  return isDeepStrictEqual([...a].sort(), [...b].sort());
}

const ending = new Set<Cause>(["key", "registration", "address"]);

interface Landing {
  readonly properties: Record<string, unknown>;
  readonly clear: readonly string[];
  // What the owner or another app filled in, which the new type may refuse.
  readonly kept: readonly string[];
  readonly faults: ReadonlyMap<string, string>;
}

interface Leaving {
  readonly wrote: (field: string, value: unknown) => boolean;
  readonly former: ResolvedType | undefined;
  readonly entered: ResolvedType | undefined;
}

function landedOn(row: Item, landing: Landing): Record<string, unknown> {
  const properties: Record<string, unknown> = { ...row.properties };
  for (const field of landing.clear) Reflect.deleteProperty(properties, field);
  return { ...properties, ...landing.properties };
}

function refusedFields(error: unknown, kept: readonly string[]): string[] {
  if (!(error instanceof Refusal) || error.code !== "invalid_properties")
    return [];
  const named = error.details["errors"];
  const refused = (Array.isArray(named) ? named : []).map((one: unknown) => {
    const [root, field] = pointerNames(
      typeof one === "object" && one !== null
        ? Reflect.get(one, "path")
        : undefined,
    );
    return root === "properties" ? field : undefined;
  });
  return kept.filter((field) => refused.includes(field));
}

function leavingOut(landing: Landing, fields: readonly string[]): Landing {
  const properties = { ...landing.properties };
  for (const field of fields) Reflect.deleteProperty(properties, field);
  return {
    ...landing,
    properties,
    clear: [...landing.clear, ...fields],
    kept: landing.kept.filter((field) => !fields.includes(field)),
  };
}

// The tags kept in a field go with the row as it holds them now, or the next
// run would read their absence as a person's removal.
function movedProperties(
  kind: Kind,
  planned: KindPlan,
  row: Item,
  leaving: Leaving,
  own?: Readonly<Record<string, unknown>>,
): Landing {
  const landing = movedFields(kind, planned, row, leaving, own);
  const field = tagsFieldOf(kind, planned.mapped);
  if (field === undefined) return landing;
  const properties = { ...landing.properties };
  const clear = landing.clear.filter((one) => one !== field);
  const tags = row.properties[field];
  // The new type would refuse anything but a list of text.
  if (Array.isArray(tags) && tags.every((tag) => typeof tag === "string"))
    properties[field] = tags;
  else {
    Reflect.deleteProperty(properties, field);
    if (Object.hasOwn(row.properties, field)) clear.push(field);
  }
  return { ...landing, properties, clear };
}

function placesUnder(kind: Kind, planned: KindPlan): Places {
  return placesOf(
    {
      fields:
        planned.fields?.fields ??
        kind.fields.filter((field) => !planned.omitted.includes(field)),
      ...(planned.fields !== undefined && { fieldMap: planned.fields }),
    },
    tagsFieldOf(kind, planned.mapped),
  );
}

function movedFields(
  kind: Kind,
  planned: KindPlan,
  row: Item,
  { wrote, former, entered }: Leaving,
  own: Readonly<Record<string, unknown>> = row.properties,
): Landing {
  const filled = new Set(Object.values(placesUnder(kind, planned)).flat());
  const mapped = mappedFields(planned, row, own, filled);
  const properties = { ...mapped.properties };
  const retired = planned.target === planned.own ? (kind.retired ?? []) : [];
  const holds = (field: string): boolean =>
    entered?.fields.has(field) !== false && !retired.includes(field);
  const clear: string[] = [];
  const kept: string[] = [];
  const stays = planned.fields === undefined && own === row.properties;
  for (const [field, value] of Object.entries(row.properties)) {
    if (Object.hasOwn(properties, field) || (stays && filled.has(field)))
      continue;
    // Marfa keeps a property neither type declares.
    if (
      !wrote(field, value) &&
      (holds(field) || former?.fields.has(field) === false)
    )
      kept.push(field);
    else clear.push(field);
  }
  // Back from a type that had no place for it.
  if (own !== row.properties)
    for (const [field, value] of Object.entries(own)) {
      if (
        Object.hasOwn(row.properties, field) ||
        filled.has(field) ||
        kind.fields.includes(field) ||
        kind.retired?.includes(field) === true ||
        former?.fields.has(field) !== false ||
        entered?.fields.has(field) !== true
      )
        continue;
      properties[field] = value;
      kept.push(field);
    }
  return { properties, clear, kept, faults: mapped.faults };
}

function mappedFields(
  planned: KindPlan,
  row: Item,
  own: Readonly<Record<string, unknown>>,
  filled: ReadonlySet<string>,
): Pick<Landing, "properties" | "faults"> {
  const fields = planned.fields;
  if (fields === undefined)
    return {
      properties:
        own === row.properties
          ? {}
          : Object.fromEntries(
              Object.entries(own).filter(([field]) => filled.has(field)),
            ),
      faults: new Map(),
    };
  const statusField = fields.statusField();
  const targetField = fields.targetStatusField();
  let source: Readonly<Record<string, unknown>> = own;
  let literal: string | undefined;
  // A row already on a target keeps the literal that was read. Passing it
  // through `word` would replace it with the group's fallback.
  if (
    own === row.properties &&
    row.type !== planned.own &&
    statusField !== undefined
  ) {
    const named =
      row.type === planned.target && targetField !== undefined
        ? targetField
        : statusField;
    const raw = row.properties[named];
    if (typeof raw === "string") {
      literal = raw;
      const reading = fields.wordBack(raw);
      const copy: Record<string, unknown> = { ...own };
      if (reading !== undefined) copy[statusField] = reading;
      else Reflect.deleteProperty(copy, statusField);
      source = copy;
    }
  }
  const shaped = fields.entry(
    { source_id: row.source_id ?? row.id, properties: source },
    row.id,
  );
  const viewed: Record<string, unknown> = { ...shaped.entry.properties };
  if (literal !== undefined) viewed[statusLiteralKey] = literal;
  const properties = fields.write(viewed);
  return { properties, faults: shaped.faults };
}

// Exactness only narrows a field that was already going to be sent.
function authorisedStatus(
  kind: Spec,
  item: Item,
  agreement: Agreement,
  changed: readonly string[],
): { changed: string[]; agreement: Agreement } {
  const name = kind.outboundStatusField;
  if (
    kind.fieldMap?.statusField() === undefined &&
    name !== undefined &&
    changed.includes(name) &&
    !permitsStatus(kind, item, name)
  )
    return { agreement, changed: changed.filter((field) => field !== name) };
  return narrowStatus({
    map: kind.fieldMap,
    properties: item.properties,
    agreement,
    changed,
    editedAt: item.updated_at,
    carriable: (field) =>
      !mirrors(kind, field, item.properties) &&
      kind.observed?.has(field) !== true,
  });
}

function changesOf(
  kind: Spec,
  item: Item,
  agreed: Agreement,
): { changed: string[]; agreement: Agreement } {
  const agreement = statusAsSeen(kind.fieldMap, agreed, item.properties);
  const carriable = watchedFields(kind).filter(
    (field) => !mirrors(kind, field, item.properties),
  );
  return authorisedStatus(
    kind,
    item,
    agreement,
    changedInMarfa(agreement, carriable, item.properties),
  );
}

// Completing an item that repeats uses up a date, which no later edit gives back.
const isReopened = (
  { occurrences }: Spec,
  { properties }: Item,
  now: Item,
): boolean =>
  occurrences?.of(properties) !== undefined &&
  occurrences.completedBy(properties).length > 0 &&
  occurrences.completedBy(now.properties).length === 0;

function replayedStatus(
  kind: Spec,
  change: Change,
  live: Item,
  agreement: Agreement,
  remake: boolean,
): Change {
  const field = kind.outboundStatusField;
  if (field === undefined) return change;
  const literal = literalOf(live.properties, field);
  const changed = new Set(change.changed);
  const candidate =
    changed.has(field) ||
    ((change.kind === "created" || remake) && literal !== null);
  const properties = { ...change.item.properties };
  const writable = permitsStatus(kind, live, field);
  if (literal === null || !writable) Reflect.deleteProperty(properties, field);
  else properties[field] = literal;
  if (kind.fieldMap?.statusField() !== undefined) {
    if (writable) properties[statusLiteralKey] = literal;
    else Reflect.deleteProperty(properties, statusLiteralKey);
  }
  if (candidate) {
    const rebuilding = remake || change.kind === "created";
    if (
      writable &&
      (rebuilding ||
        authorisedStatus(kind, live, agreement, [field]).changed.includes(
          field,
        ))
    )
      changed.add(field);
    else changed.delete(field);
  }
  const replayed: Change = {
    ...change,
    item: { ...change.item, properties },
    changed,
  };
  if (
    remake &&
    changed.has(field) &&
    changedInMarfa(agreement, [field], live.properties).length === 0
  )
    return { ...replayed, statusAsAgreed: true };
  Reflect.deleteProperty(replayed, "statusAsAgreed");
  return replayed;
}

function carryingBy(
  kept: Readonly<Record<string, Carrying[]>> | undefined,
  specs: ReadonlyMap<string, Spec>,
  plan: Plan,
): Record<string, Carrying[]> {
  const by: Record<string, Carrying[]> = { ...kept };
  for (const [type, spec] of specs)
    if (spec.off === undefined)
      by[type] = carryingNow(
        kept?.[type],
        spec,
        plan.kinds.get(type)?.target ?? type,
        plan.version,
      );
  return by;
}

// Where the state holds no record of a kind, the mapping it holds says what the
// kind carried. Only a kind mapped another way since has its types read.
async function carriedBefore<E extends SettingsDeclaration>(
  { connector, marfa, values, narrowed, closed }: RunSetup<E>,
  { carrying, carried, mapping }: Kept,
  specs: ReadonlyMap<string, Spec>,
  plan: Plan,
): Promise<Record<string, Carrying[]>> {
  if (mapping === undefined && carried === undefined) return { ...carrying };
  const { version, kinds } = mapping ?? defaultMapping();
  const placing = (kind: Kind, mapped: KindMapping | undefined): unknown => [
    mapped?.target_type ?? kind.type.id,
    mapped?.fields,
    mapped?.status_overrides,
    tagsFieldOf(kind, mapped),
  ];
  const known = new Map<string, Spec>();
  const others: Record<string, KindMapping> = {};
  for (const kind of connector.types) {
    const type = kind.type.id;
    const spec = specs.get(type);
    const was = kind.name === undefined ? undefined : kinds[kind.name];
    const same = isDeepStrictEqual(
      placing(kind, was),
      placing(kind, plan.kinds.get(type)?.mapped),
    );
    if (spec !== undefined && (same || carrying?.[type] !== undefined))
      known.set(type, spec);
    // A kind the owner turned off still holds the rows it wrote.
    if (kind.name !== undefined)
      others[kind.name] = { ...was, enabled: !known.has(type) };
  }
  const before = {
    ...carryingBy(undefined, known, { ...plan, version }),
    ...carrying,
  };
  if (known.size === specs.size) return before;
  const former = await planKinds(
    connector,
    { version, kinds: others, rewrites: [] },
    (type) => marfa.resolvedType(closed.get(type) ?? type),
    () => marfa.edgeTypes(),
  );
  const formerly = specsOf(
    connector,
    values,
    narrowedBy(former, narrowed),
    former,
  );
  return { ...carryingBy(undefined, formerly, former), ...before };
}

// A kind mapped back onto a type it left finds its rows there as the mapping of
// that time laid them out.
async function takeUpAgain<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
  kept: Kept,
  before: Record<string, Carrying[]>,
  plan: Plan,
): Promise<void> {
  for (const kind of setup.connector.types) {
    const own = kind.type.id;
    const planned = plan.kinds.get(own);
    const last = before[own]?.at(-1);
    if (
      planned === undefined ||
      planned.off !== undefined ||
      last === undefined ||
      planned.target === own ||
      planned.target === last.target ||
      (kept.onTypes?.[own]?.[planned.target] === undefined &&
        kept.landed?.[own]?.includes(planned.target) !== true)
    )
      continue;
    kept.rejoined = rejoining(kept, own);
    const former = await formerReading(setup, kept, kind, planned.target);
    if (former !== undefined)
      before[own] = [
        ...(before[own] ?? []),
        {
          id: `${String(plan.version)}.0`,
          target: planned.target,
          fields: former.places,
        },
      ];
  }
}

const rejoining = (kept: Kept, own: string): Record<string, number> => ({
  ...kept.rejoined,
  [own]: (kept.rejoined?.[own] ?? 0) + 1,
});

// The kind's fields as an own-type row holds them, by the kind's names.
function ownFields(
  { properties }: Item,
  fields: readonly string[],
  before: Places,
): Readonly<Record<string, unknown>> {
  const taken = new Set(Object.values(before).flat());
  const placeOf = (field: string): string | undefined =>
    placeIn(before, field) ?? (taken.has(field) ? undefined : field);
  if (fields.every((field) => placeOf(field) === field)) return properties;
  const view = { ...properties };
  for (const field of fields) {
    const place = placeOf(field);
    if (place !== undefined && Object.hasOwn(properties, place))
      view[field] = properties[place];
    else Reflect.deleteProperty(view, field);
  }
  return view;
}

// Noted as waiting where the row's edges may not be as agreed, and the agreement
// has room to say so.
function waitsConnected(
  agreement: Agreement,
  edges: readonly Edge[],
  since: string,
): Agreement {
  if (differingIn(agreement, edges).length === 0) return agreement;
  const waiting = { [connectionsKey]: since, ...agreement.waiting };
  const next = { ...agreement, waiting };
  return fits(next) ? next : agreement;
}

// Few enough that the state holds what each row held.
const movedAtOnce = 100;

// Settles the rows a rewrite moved, and names what of a person's it left out.
async function settleMoved(
  {
    connector,
    marfa,
    connectorId,
    process,
    logger,
  }: RunSetup<SettingsDeclaration>,
  kept: Kept,
  carried: Readonly<Record<string, readonly Carrying[]>>,
  specs: ReadonlyMap<string, Spec>,
  plan: Plan,
  conditions: Map<string, string>,
): Promise<void> {
  const { moving } = kept;
  const spec = moving === undefined ? undefined : specs.get(moving.type);
  if (moving === undefined || spec === undefined || spec.off !== undefined)
    return;
  const store = new Store(marfa, connectorId, process, () => moving.type);
  store.restoredAt = kept.restored?.at;
  const carrying = carried[moving.type] ?? [];
  const now = carrying.at(-1);
  const since = kept.tagChoices?.[moving.type]?.since;
  const kind =
    spec.tags === undefined || since === undefined
      ? spec
      : { ...spec, tags: { ...spec.tags, since } };
  const read = await readEdges(
    marfa,
    moving.to,
    moving.ids,
    connector.connections ?? [],
  );
  const data = [...read.values()].map(({ item }) => item);
  await store.fetch(data.map(({ id }) => id));
  const leftOut = { ...kept.leftOut };
  if (
    moving.from !== moving.type &&
    data.some(({ type }) => type === moving.to)
  )
    kept.rejoined = rejoining(kept, moving.type);
  let missed = false;
  for (const row of data) {
    if (row.type !== moving.to) continue;
    const { id, properties } = row;
    const was = moving.was[id] ?? {};
    let agreement = store.get(id);
    const status = statusOf(kind);
    const word = moving.landed[id]?.status;
    if (
      moving.unsent?.includes(id) === true &&
      agreement !== undefined &&
      status !== undefined &&
      word !== undefined
    ) {
      agreement = rememberUnsent(
        agreement,
        status,
        word,
        word === null
          ? undefined
          : (plan.kinds.get(moving.type)?.fields?.wordBack(word) ?? word),
        moving.to,
      );
      store.set(id, agreement);
    }
    const before = placesBefore(
      agreement,
      carrying,
      moving.from,
      moving.type,
      moving.places,
    );
    const written =
      agreement === undefined ? undefined : writtenIn(kind, agreement, before);
    const byPeople = Object.entries(was).filter(
      ([place, value]) => written === undefined || written(place) !== value,
    );
    const holds = new Set(
      Object.values(properties).map((value) => mark(value)),
    );
    const lost = byPeople.filter(([, value]) => !holds.has(value));
    for (const [place] of lost) {
      const key = `rewrite-left:${moving.type}:${place}`;
      leftOut[key] = { place, ...tallied(leftOut[key], id) };
      logger.warn(`the rewrite left out what was in ${place} on ${id}`);
    }
    if (
      now?.target !== moving.to ||
      plan.kinds.get(moving.type)?.target !== moving.to ||
      agreement === undefined ||
      (kind.link !== undefined && agreement.link === undefined)
    )
      continue;
    const item = plan.map.item(row);
    const landed =
      moving.landed[id] ?? landedIn(kind, item.properties, properties);
    // An entry's mark of what it filled is agreed though the row, on its old type,
    // had no place for it.
    missed ||=
      moving.from === moving.type &&
      agreement.carriedAs?.entered === true &&
      kind.fieldMap?.made.some(
        (field) => at(agreement.vendor, field) !== at(landed.marks, field),
      ) === true;
    const fresh = freshOn(kind, properties, agreement, before, now.fields);
    const people = new Set(byPeople.map(([, value]) => value));
    const settled = carrying.find(({ id }) => id === agreement.carriedAs?.id);
    // A run cut short had settled this row for a later layout than the move read
    // it by, so what differs from its agreement is no one's edit.
    const misread =
      moving.from !== moving.type &&
      settled?.target === moving.from &&
      !isDeepStrictEqual(settled.fields, moving.places);
    const quiet: string[] = misread
      ? Object.keys(now.fields).filter((field) => field !== kind.link)
      : [];
    const byHand: string[] = [];
    for (const field of misread ? [] : [...fresh.quiet, ...fresh.byHand]) {
      const place = placeIn(now.fields, field) ?? field;
      const value = at(landed.marks, field);
      // The move took the value along, except where the row held none.
      if (
        field !== tagsKey &&
        placeIn(before, field) !== undefined &&
        (value === "" ||
          value !== at(was, place) ||
          value === at(agreement.marfa, field))
      )
        continue;
      const theirs =
        value !== "" &&
        value !== written?.(place, held(properties, place)) &&
        people.has(value);
      (theirs ? byHand : quiet).push(field);
    }
    const next = settleFields(
      kind,
      item,
      properties,
      agreement,
      { quiet, byHand, wrote: fresh.wrote },
      now.id,
      (key, message) => conditions.set(key, message),
      landed,
    );
    // The log shows a tag or connection changed before the move under the former
    // type alone.
    const due =
      kind.tags === undefined
        ? next
        : withTagsDue(id, next, (key, message) => conditions.set(key, message));
    store.set(
      id,
      waitsConnected(due, read.get(id)?.edges ?? [], row.updated_at),
    );
  }
  // Kept first: once the rows are settled, nothing says that they missed it.
  if (missed) {
    kept.rejoined = rejoining(kept, moving.type);
    await store.save(kept);
  }
  await store.flush();
  // One write, so a run that stops neither counts a row twice nor drops it.
  if (Object.keys(leftOut).length > 0) kept.leftOut = leftOut;
  Reflect.deleteProperty(kept, "moving");
  await store.save(kept);
  for (const [key, message] of leftOutSaid(kept.leftOut))
    conditions.set(key, message);
}

interface Former {
  readonly read: (
    properties: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
  readonly landed: (
    own: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
  readonly carried: ReadonlySet<string>;
  readonly places: Places;
  readonly fields?: FieldMap;
  readonly plan: Plan;
}

async function formerReading<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
  kept: Kept | undefined,
  kind: RunSetup<E>["connector"]["types"][number],
  former: string,
  resolve = (type: string): Promise<ResolvedType | undefined> =>
    setup.marfa.resolvedType(setup.closed.get(type) ?? type),
): Promise<Former | undefined> {
  const name = kind.name;
  if (name === undefined) return undefined;
  const last = kept?.mapping?.kinds[name];
  const entry =
    kept?.landedUnder?.[kind.type.id]?.[former] ??
    (last?.target_type === former ? last : undefined);
  if (entry === undefined) return undefined;
  const plan = await planKinds(
    setup.connector,
    { version: 0, kinds: { [name]: entry }, rewrites: [] },
    resolve,
    () => setup.marfa.edgeTypes(),
  );
  const planned = plan.kinds.get(kind.type.id);
  if (
    planned === undefined ||
    planned.off !== undefined ||
    planned.target !== former
  )
    return undefined;
  const fields = planned.fields;
  const places = placesUnder(kind, planned);
  if (fields === undefined)
    return {
      plan,
      places,
      read: (properties) => ({ ...properties }),
      landed: (own) => ({ ...own }),
      carried: new Set(
        kind.fields.filter((field) => !planned.omitted.includes(field)),
      ),
    };
  return {
    plan,
    fields,
    places,
    read: (properties) => fields.read(properties),
    landed: (own) =>
      fields.read(
        fields.write(
          fields.entry({ source_id: "", properties: own }).entry.properties,
        ),
      ),
    carried: new Set(fields.fields.filter((field) => !field.startsWith("@"))),
  };
}

interface Return {
  readonly own: Record<string, unknown>;
  readonly agreement: Agreement | undefined;
  readonly older: readonly string[];
  readonly edited: ReadonlySet<string>;
}

// A row moved back to its own type keeps what a person changed in Marfa: a
// former-type field differing from the last agreed value is kept, both sides,
// for the watch to carry. Any other takes the newest own-type value that lands
// as last agreed, else its pre-move value where agreed, else keeps its value
// for the next read. A failed move is judged the same way again.
function returning(
  row: Item,
  versions: readonly Readonly<Record<string, unknown>>[],
  agreement: Agreement | undefined,
  former: Former | undefined,
  kindFields: readonly string[],
  statusField: string | undefined,
  link: string | undefined,
  keepsStatus: boolean,
): Return {
  const own: Record<string, unknown> = { ...(versions[0] ?? {}) };
  const before = former?.read(row.properties);
  const unread = new Set(
    Array.isArray(before?.[unreadKey]) ? (before[unreadKey] as string[]) : [],
  );
  if (agreement === undefined) {
    if (former && before)
      for (const field of former.carried) {
        if (field === statusField || unread.has(field)) continue;
        if (Object.hasOwn(before, field)) own[field] = before[field];
        else Reflect.deleteProperty(own, field);
      }
    return { own, agreement, older: [], edited: new Set() };
  }
  const landings = new Map<object, Record<string, unknown>>();
  const landed = (
    properties: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> => {
    if (former === undefined) return { ...properties };
    const known = landings.get(properties);
    if (known !== undefined) return known;
    const view = former.landed(properties);
    landings.set(properties, view);
    return view;
  };
  const candidates =
    former === undefined ? [row.properties, ...versions] : versions;
  const { carriedAs } = agreement;
  const isKnownEmpty = (field: string): boolean =>
    carriedAs === undefined || carriedAs.unheard?.includes(field) === false;
  const edited = new Set<string>();
  const older: string[] = [];
  const restored: Record<string, string> = {};
  const marfa: Record<string, string> = {};
  const fields = new Set(
    Object.keys(agreement.vendor).filter((field) => !field.startsWith("@")),
  );
  for (const field of kindFields)
    if (former?.carried.has(field) === true) fields.add(field);
  if (link !== undefined && agreement.link !== undefined) {
    // The key can't write one that the vendor gives the item on the type it left.
    fields.delete(link);
    own[link] = agreement.link;
  }
  for (const field of fields) {
    if (field === statusField && former !== undefined) {
      // Projected marks and former own versions cannot identify a collapsed
      // word.
      const paired = agreement.paired;
      const original = paired && lastVendorWord(paired);
      if (keepsStatus) edited.add(field);
      const read =
        before === undefined || unread.has(field)
          ? undefined
          : held(before, field);
      let word: string | null | undefined;
      if (
        original !== undefined &&
        (original === null || former.fields?.declaresOwn(original) !== false)
      ) {
        word = original;
        restored[field] = mark(original);
      } else if (original !== undefined && typeof read === "string")
        word = read;
      else older.push(field);
      const isLanding =
        typeof original === "string" &&
        former.fields?.word(original) === paired?.base;
      // An exact local baseline can differ from the vendor's, for example
      // when the row policy kept it. The move preserves both sides.
      // One that a person cleared, unsent, takes the vendor's, which may have
      // changed since.
      const local =
        paired?.type === row.type &&
        (keepsStatus ||
          (paired.choice !== null && !isLanding) ||
          word === undefined)
          ? paired.base
          : undefined;
      if (
        local === null
          ? former.fields?.statusIdentity()
          : local !== undefined && former.fields?.exactLiteral(local)
      )
        word = local;
      if (word === null) Reflect.deleteProperty(own, field);
      else if (word !== undefined) own[field] = word;
      continue;
    }
    const wanted = agreement.vendor[field] ?? "";
    const readable =
      before !== undefined &&
      former?.carried.has(field) === true &&
      !unread.has(field);
    const value = readable ? held(before, field) : undefined;
    // A restore agrees the vendor's own word, so a move tried again finds
    // the agreed value stored as it is, not as the former mapping lands it.
    const agreed = (properties: Readonly<Record<string, unknown>>): boolean =>
      Object.hasOwn(properties, field) &&
      (mark(held(properties, field)) === wanted ||
        (readable && mark(held(landed(properties), field)) === wanted));
    const found = wanted === "" ? undefined : candidates.find(agreed);
    const landsAs =
      found === undefined || !readable
        ? wanted
        : mark(held(landed(found), field));
    const isEdit = mark(value) !== wanted && mark(value) !== landsAs;
    if (isEdit && readable) edited.add(field);
    if (readable && (isEdit || (wanted === "" && isKnownEmpty(field)))) {
      if (value === undefined) Reflect.deleteProperty(own, field);
      else own[field] = value;
      continue;
    }
    if (wanted === "") continue;
    if (found !== undefined) {
      const raw = held(found, field);
      const rawMark = mark(raw);
      own[field] = raw;
      restored[field] = rawMark;
      marfa[field] = rawMark;
    } else if (readable && mark(value) === wanted) own[field] = value;
    else older.push(field);
  }
  const vendor: Record<string, string> = {};
  for (const [field, mark] of Object.entries(agreement.vendor))
    if (
      (!field.startsWith("@") || field === occurredKey) &&
      !older.includes(field)
    )
      vendor[field] = restored[field] ?? mark;
  for (const field of edited) {
    const previous = agreement.marfa[field];
    if (previous !== undefined) marfa[field] = previous;
  }
  return {
    own,
    older,
    edited,
    agreement: { ...agreement, vendor, marfa },
  };
}

interface Finished {
  readonly rewrite: Rewrite;
  readonly moved: number;
}

interface Rewritten {
  readonly behind: readonly Behind[];
  readonly finished: readonly Finished[];
  readonly waiting: readonly Waiting[];
  readonly emptied: ReadonlyMap<string, ReadonlySet<string>>;
  // By each kind's own type, what is left on each type a rewrite listed.
  readonly left: ReadonlyMap<string, ReadonlyMap<string, RowCount>>;
  // The own types of the kinds that an open rewrite still names.
  readonly unmoved: ReadonlySet<string>;
  readonly unreached: string | undefined;
}

function landedTypes<E extends SettingsDeclaration>(
  connector: RunSetup<E>["connector"],
  kept: Kept | undefined,
): Map<string, Set<string>> {
  const landed = new Map<string, Set<string>>();
  for (const kind of connector.types) {
    const held = new Set(kept?.landed?.[kind.type.id] ?? []);
    held.delete(kind.type.id);
    landed.set(kind.type.id, held);
  }
  return landed;
}

function landedAfter<E extends SettingsDeclaration>(
  connector: RunSetup<E>["connector"],
  kept: Kept,
  plan: Plan | undefined,
  emptied: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): Record<string, string[]> | undefined {
  const landed: Record<string, string[]> = {};
  for (const [own, types] of landedTypes(connector, kept)) {
    const planned = plan?.kinds.get(own);
    if (planned !== undefined && planned.off === undefined)
      types.add(planned.target);
    types.delete(own);
    for (const type of emptied?.get(own) ?? []) types.delete(type);
    if (types.size > 0) landed[own] = [...types].sort();
  }
  return Object.keys(landed).length > 0 ? landed : undefined;
}

function onTypesAfter<E extends SettingsDeclaration>(
  connector: RunSetup<E>["connector"],
  kept: Kept,
  left: Applied["left"],
  landed: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, Record<string, RowCount>> {
  const on: Record<string, Record<string, RowCount>> = {};
  for (const kind of connector.types) {
    const own = kind.type.id;
    const counts = {
      ...Object.fromEntries(
        (landed?.[own] ?? []).map((type) => [type, { binned: 0 }]),
      ),
      ...kept.onTypes?.[own],
      ...Object.fromEntries(left?.get(own) ?? []),
    };
    const held = Object.entries<RowCount>(counts).filter(
      ([type, count]) =>
        type !== own &&
        (landed?.[own]?.includes(type) === true || holdsRows(count)),
    );
    if (held.length > 0) on[own] = Object.fromEntries(held);
  }
  return on;
}

const holdsRows = ({ live, binned }: RowCount): boolean =>
  live !== 0 || binned > 0;

function mayHold(kept: Kept | undefined, own: string, type: string): boolean {
  const count = kept?.onTypes?.[own]?.[type];
  return count === undefined
    ? kept?.landed?.[own]?.includes(type) === true
    : holdsRows(count);
}

const rewriteCommand = (
  plugin: string,
  kind: string,
  binned: boolean,
): string =>
  `\`marfa plugins mapping rewrite ${plugin} --kind ${kind}\`${binned ? ", after you restore those in the bin or purge them" : ""}`;

// What a full comparison keeps in memory of the rows that stand as agreed. A
// connector can hand over one entry at a time, which asks for each row not kept,
// so with none a run that Marfa's request limit ends gets no further than the last.
const knownBytes = 16 * 1024 * 1024;

// The keys of entries held back that the state names, and a condition shows.
const heldBackKept = 50;
const heldBackSaid = 3;

const rowsOf = (count: number): string =>
  `${String(count)} ${count === 1 ? "row" : "rows"}`;

function saysFormer(
  kind: string,
  plugin: string,
  target: string,
  former: readonly (readonly [string, RowCount])[],
): string {
  const where = former.flatMap(([type, { live, binned }]) => [
    ...(live === undefined
      ? [`any on ${type}`]
      : live > 0
        ? [`${rowsOf(live)} on ${type}`]
        : []),
    ...(binned > 0 ? [`${String(binned)} in the bin on ${type}`] : []),
  ]);
  const binned = former.some(([, count]) => count.binned > 0);
  return `the rows of the kind ${kind} that an earlier mapping put on another type don't sync, because Marfa now closes that type to the connector. To move them onto ${target}, run ${rewriteCommand(plugin, kind, binned)}: ${where.join(", ")}`;
}

function landedUnderAfter<E extends SettingsDeclaration>(
  connector: RunSetup<E>["connector"],
  kept: Kept,
  plan: Plan | undefined,
  mapping: Mapping | undefined,
  onTypes: Readonly<Record<string, Readonly<Record<string, RowCount>>>>,
): Record<string, Record<string, KindMapping>> | undefined {
  const under: Record<string, Record<string, KindMapping>> = {};
  for (const kind of connector.types) {
    const own = kind.type.id;
    const held: Record<string, KindMapping> = {};
    for (const type of Object.keys(onTypes[own] ?? {})) {
      const entry = kept.landedUnder?.[own]?.[type];
      if (entry !== undefined) held[type] = entry;
    }
    const planned = plan?.kinds.get(own);
    const entry =
      kind.name === undefined ? undefined : mapping?.kinds[kind.name];
    if (
      planned !== undefined &&
      planned.off === undefined &&
      planned.target !== own &&
      entry?.target_type === planned.target
    )
      held[planned.target] = entry;
    if (Object.keys(held).length > 0) under[own] = held;
  }
  return Object.keys(under).length > 0 ? under : undefined;
}

// Kept before a row moves: a run cut short after that leaves a row without its
// former tags field, which the former choice would read as a person's removal.
async function keepTagChoice(
  store: Store,
  kept: Kept,
  kind: Kind,
  planned: KindPlan,
  version: number,
): Promise<void> {
  if (kind.tags !== true && kind.favorite !== true) return;
  const before = kept.tagChoices?.[planned.own];
  const choice = tagChoiceOf(kind, planned.mapped, version);
  const seen = choiceSeen(choice, before, version);
  if (seen === before) return;
  kept.tagChoices = { ...kept.tagChoices, [planned.own]: seen };
  await store.save(kept);
}

// Kept before a row moves too, or a run cut short leaves rows on the target
// that no later rewrite can read.
async function keepLanding(
  store: Store,
  kept: Kept,
  { own, target, mapped }: KindPlan,
): Promise<void> {
  if (target !== own && mapped !== undefined) {
    kept.landed = {
      ...kept.landed,
      [own]: [...new Set([...(kept.landed?.[own] ?? []), target])].sort(),
    };
    kept.landedUnder = {
      ...kept.landedUnder,
      [own]: { ...kept.landedUnder?.[own], [target]: mapped },
    };
    kept.onTypes = {
      ...kept.onTypes,
      [own]: { ...kept.onTypes?.[own], [target]: { binned: 0 } },
    };
    const { cursor, watched } = kept;
    if (cursor !== undefined && watched?.includes(target) !== true)
      kept.leftRows = {
        ...kept.leftRows,
        [own]: {
          ...kept.leftRows?.[own],
          [target]: { from: cursor, ...kept.leftRows?.[own]?.[target] },
        },
      };
  }
  await store.save(kept);
}

// How a kind's rows stand on a type of the owner's, with where the log is read on
// from for them.
function leftOf(
  { leftRows, watched, cursor, restored }: Kept,
  own: string,
  type: string,
): LeftRows {
  const left = leftRows?.[own]?.[type];
  if (left?.from !== undefined || cursor === undefined) return left ?? {};
  if (watched?.includes(type) === true) return { ...left, from: cursor };
  // The last run here followed no type, so it kept no link that a row was agreed
  // under where the row holds another.
  return restored !== undefined && watched?.length === 0
    ? { ...left, from: cursor, unproven: true }
    : (left ?? {});
}

// Moves every row a kind wrote, on each type the request's `from` names, under
// the connector's source and outside the bin, to the kind's target, clearing
// fields the target lacks. The agreement is written first (one write at the
// version read), so a failed move leaves the row for the next run. The request
// clears only once every kind is done; a refused row, a gone target, a disabled
// kind or a type another kind's rows may share waits, with a condition. A type
// the key may not list keeps it open and stops the run starting.
async function carryOutRewrites<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
  plugin: string,
  mapping: Mapping,
  plan: Plan,
  kept: Kept | undefined,
  carried: Readonly<Record<string, readonly Carrying[]>>,
  specs: ReadonlyMap<string, Spec>,
  conditions: Map<string, string>,
): Promise<Rewritten> {
  const { connector, marfa } = setup;
  // Then only Marfa's own word says where a kind may have rows.
  const stateless = kept?.mapping === undefined;
  const emptied = new Map<string, Set<string>>();
  const leftOn = new Map<string, Map<string, RowCount>>();
  const unmoved = new Set<string>();
  const unreachedAll: string[] = [];
  const behinds: Behind[] = [];
  const finished: Finished[] = [];
  const waiting: Waiting[] = [];
  const resolved = new Map<string, Promise<ResolvedType | undefined>>();
  const resolve = (type: string): Promise<ResolvedType | undefined> => {
    const known =
      resolved.get(type) ?? marfa.resolvedType(setup.closed.get(type) ?? type);
    resolved.set(type, known);
    return known;
  };
  const sharing = (type: string, own: string): string[] =>
    connector.types
      .filter(
        (kind) =>
          kind.type.id !== own &&
          (kind.type.id === type ||
            mayHold(kept, kind.type.id, type) ||
            (kind.name !== undefined &&
              ((plan.kinds.get(kind.type.id)?.off === undefined &&
                mapping.kinds[kind.name]?.target_type === type) ||
                (stateless &&
                  mapping.rewrites.some(
                    (rewrite) =>
                      kind.name !== undefined &&
                      rewrite.from[kind.name]?.includes(type) === true,
                  ))))),
      )
      .map((kind) => kind.name ?? kind.type.id);
  const nowEmpty = (own: string, former: string): void => {
    if (former === own) return;
    emptied.set(own, (emptied.get(own) ?? new Set()).add(former));
  };
  const countOn = (own: string, former: string, count: RowCount): void => {
    if (former === own) return;
    const counts = leftOn.get(own) ?? new Map<string, RowCount>();
    leftOn.set(own, counts.set(former, count));
  };
  for (const rewrite of mapping.rewrites) {
    const unfinished = new RewriteWaits();
    const binned: { id: string; type: string }[] = [];
    const unreached: string[] = [];
    const older = new Map<string, number>();
    let moved = 0;
    for (const name of rewrite.kinds) {
      const kind = connector.types.find((one) => one.name === name);
      const planned =
        kind === undefined ? undefined : plan.kinds.get(kind.type.id);
      const spec = planned === undefined ? undefined : specs.get(planned.own);
      if (kind === undefined || planned === undefined || spec === undefined) {
        unfinished.add(`this build has no kind ${name}`);
        continue;
      }
      if (planned.off !== undefined) {
        unfinished.add(
          mapping.kinds[name]?.enabled === false
            ? `the kind ${name} is turned off, so its rows move once it is on again`
            : planned.off,
        );
        continue;
      }
      const layouts = carried[planned.own] ?? [];
      if (
        planned.target !== planned.own &&
        mayHold(kept, planned.own, planned.target) &&
        layouts.some(
          ({ target, fields }) =>
            target === planned.target &&
            !isDeepStrictEqual(fields, layouts.at(-1)?.fields),
        )
      ) {
        unfinished.add(
          `the rows that the kind ${name} has on ${planned.target} take its new mapping first`,
        );
        continue;
      }
      for (const former of rewrite.from[name] ?? []) {
        if (former === planned.target) continue;
        if (setup.closed.has(former)) {
          unfinished.add(
            `the kind ${name}'s rows on ${former} are not moved, since the connector's key does not reach that type`,
          );
          continue;
        }
        let listed: Item[] | undefined;
        try {
          listed = await marfa.ownRows(former, "any");
        } catch (error) {
          if (!(
            error instanceof Refusal &&
            error.status === 403 &&
            error.code === "type_not_permitted"
          ))
            throw error;
        }
        if (listed === undefined) {
          unreached.push(
            `the kind ${name}'s rows on ${former} cannot be moved to ${planned.target}, since the key does not reach ${former}, and Marfa must let the connector reach its own rows there while the rewrite is open`,
          );
          continue;
        }
        const others = sharing(former, planned.own);
        const found = listed.filter(
          (row) => row.type === former && row.source === connector.source,
        );
        if (others.length > 0) {
          if (found.length === 0) {
            nowEmpty(planned.own, former);
            countOn(planned.own, former, { live: 0, binned: 0 });
          } else if (
            found.some((row) => row.state !== "trashed") &&
            (stateless ||
              former === planned.own ||
              mayHold(kept, planned.own, former))
          )
            unfinished.add(
              `the kind ${name}'s rows on ${former} are not moved, since the rows of ${others.join(", ")} may be there too and Marfa does not say which kind wrote each`,
            );
          continue;
        }
        const before = kept && leftOf(kept, planned.own, former);
        const behind =
          former === planned.own
            ? undefined
            : await RowsBehind.read(
                marfa,
                former,
                before,
                before?.from,
                setup.signal,
              );
        const store = new Store(
          marfa,
          setup.connectorId,
          setup.process,
          () => planned.own,
        );
        store.restoredAt = kept?.restored?.at;
        store.begunAt = behind && kept?.carried?.[planned.own]?.since;
        const savedAt = new Map<string, string>();
        await store.fetch(
          found
            .filter((row) => behind !== undefined || row.state !== "trashed")
            .map((row) => row.id),
          savedAt,
        );
        // One that a person moved there stays the kind's that it was agreed as.
        const agreedHere = found.filter((row) => {
          const agreement = store.get(row.id);
          const as = agreement && agreedAs(agreement);
          return (
            as === undefined ||
            as === planned.own ||
            !connector.types.some(({ type }) => type.id === as)
          );
        });
        const mine = behind?.now(agreedHere) ?? agreedHere;
        const rows = mine.filter((row) => row.state !== "trashed");
        const count = {
          live: rows.length,
          binned: mine.length - rows.length,
        };
        const link = kind.type.link_field;
        const { knownAs = {} } = kept?.leftRows?.[planned.own]?.[former] ?? {};
        for (const row of behind === undefined ? [] : mine) {
          const agreement = store.get(row.id);
          if (agreement?.link === undefined) continue;
          const to = knownAs[agreement.link];
          if (link !== undefined && to !== undefined)
            store.set(row.id, agreedUnder(agreement, link, to));
          if (
            spec.twoWay &&
            row.source_id !== undefined &&
            row.state === "trashed" &&
            agreement.state !== "trashed" &&
            chosenTrash(row) &&
            !fromBefore(
              row.trashed_at ?? row.updated_at,
              kept?.carried?.[planned.own],
            )
          )
            binned.push({ id: row.id, type: former });
        }
        countOn(planned.own, former, count);
        // None is left to move, so what was held back for them is read again.
        if (
          kept !== undefined &&
          rows.length === 0 &&
          mayHold(kept, planned.own, former) &&
          kept.onTypes?.[planned.own]?.[former]?.live !== 0
        ) {
          kept.rejoined = rejoining(kept, planned.own);
          await new Store(marfa, setup.connectorId, setup.process).save(kept);
        }
        let left = false;
        const leave = (row: Item, error: unknown): void => {
          if (ending.has(causeOf(error)) || causeOf(error) === "marfa")
            throw error;
          left = true;
          unfinished.add(`${row.id} was not moved: ${describe(error)}`);
        };
        const unreadOn = (row: Item): string =>
          `${row.id} is left on ${former}, since no run kept the mapping it was written by: map the kind back onto ${former} with the same fields, let the connector run, then map it onto ${planned.target} and ask again`;
        const back = former !== planned.own && rows.length > 0;
        const reading = behind
          ? await formerReading(setup, kept, kind, former, resolve)
          : undefined;
        const lacks = (
          { id }: Item,
          live: string | null | undefined,
          ways: {
            readonly agreed?: string | null | undefined;
            readonly clears?: boolean;
            readonly lands: (word: string) => boolean;
            readonly unplaced?: string | undefined;
          },
        ): void => {
          left = true;
          const isText = reading?.fields?.plainStatus === true;
          const words = isText ? destinationStatus : formerType?.status;
          unfinished.addRow(
            lacking({
              target: planned.target,
              hasStatus: destinationStatus !== undefined,
              textField: isText ? sourceField : undefined,
              agreed: ways.agreed === live ? undefined : ways.agreed,
              clears: ways.clears === true,
              words: (words?.words ?? [])
                .map(({ value }) => value)
                .filter(
                  (word) =>
                    word !== live && word !== ways.agreed && ways.lands(word),
                ),
              unplaced: ways.unplaced,
            }),
            isText ? id : `${id} (${live ?? "none"})`,
          );
        };
        const destination = await resolve(planned.target);
        const formerType = await resolve(former);
        const carrying = carried[planned.own] ?? [];
        const now = carrying.at(-1);
        const first = carrying[0];
        // Where no mapping says what the connector wrote on a type, its kind's
        // own names do.
        const places =
          reading?.places ??
          (!back && first?.target === planned.own
            ? placesOn(first, planned.own)
            : placesOf({ fields: kind.fields }, undefined));
        const linkHeld = ({ properties }: Pick<Item, "properties">): unknown =>
          (reading?.read(properties) ?? properties)[link ?? ""];
        const names = new Set(Object.values(reading?.places ?? {}).flat());
        if (reading === undefined)
          for (const one of kind.fields) names.add(one);
        const always = new Set([
          ...(kind.type.link_field === undefined ? [] : [kind.type.link_field]),
          ...(back ? [] : (kind.retired ?? [])),
        ]);
        const leaves = (
          row: Item,
        ): {
          leaving: Leaving;
          own: Readonly<Record<string, unknown>>;
          was: Record<string, string>;
        } => {
          const kept = store.get(row.id);
          const before = placesBefore(
            kept,
            carrying,
            former,
            planned.own,
            places,
          );
          const own = back
            ? (reading?.read(row.properties) ?? row.properties)
            : ownFields(row, kind.fields, before);
          const agreement =
            kept &&
            agreeWritten(kept, [{ version: row.version, properties: own }]);
          if (agreement !== undefined && agreement !== kept)
            store.set(row.id, agreement);
          const written =
            agreement === undefined
              ? undefined
              : writtenIn(spec, agreement, before);
          const wrote = (field: string, value: unknown): boolean =>
            always.has(field) ||
            (written === undefined
              ? names.has(field)
              : written(field, value) === mark(value));
          const held = new Map(
            Object.keys(before).map((field) => [placeIn(before, field), field]),
          );
          const goes = (field: string, value: unknown): boolean => {
            const from = held.get(field);
            return (
              (from !== undefined && now?.fields[from] !== undefined) ||
              wrote(field, value)
            );
          };
          return {
            leaving: { wrote, former: formerType, entered: destination },
            own: back ? row.properties : own,
            was: Object.fromEntries(
              Object.entries(row.properties)
                .filter(
                  ([field, value]) =>
                    mark(value) !== "" &&
                    !always.has(field) &&
                    !goes(field, value),
                )
                .map(([field, value]) => [field, mark(value)]),
            ),
          };
        };
        const destinationStatus =
          planned.fields !== undefined
            ? planned.fields.statusThere()
            : planned.target === planned.own
              ? planned.ownWords
              : undefined;
        const declaresStatus = (word: string): boolean =>
          destinationStatus?.words.some((one) => one.value === word) === true;
        const statusName =
          planned.ownWords?.field ??
          planned.fields?.statusField() ??
          Object.entries(kind.type.fields).find(
            ([, field]) => field.type === "status",
          )?.[0];
        const sourceField = back
          ? reading === undefined
            ? formerType?.status?.field
            : reading.fields?.targetStatusField()
          : statusName;
        // The owner is told that any other mapping sends no clear, so one made
        // under it must not reopen what the vendor holds as finished.
        const clearsWereSent = reading?.fields?.sendsClear() === true;
        const prior = kept?.mapping?.kinds[name];
        const priorField =
          statusName === undefined ? undefined : prior?.fields?.[statusName];
        const unprojected =
          !back &&
          (prior?.target_type ?? former) === former &&
          (prior?.fields === undefined ||
            (priorField !== undefined &&
              "from" in priorField &&
              priorField.from === statusName &&
              Object.values(prior.fields).filter(
                (source) => "from" in source && source.from === statusName,
              ).length === 1)) &&
          Object.entries(prior?.status_overrides ?? {}).every(
            ([from, to]) => from === to,
          );
        let ownWords: Map<string, string> | undefined;
        const reached: {
          row: Item;
          landing: Landing;
          was: Record<string, string>;
          decision: "choice" | "fallback";
          choice: string | null | undefined;
          statusEdited: boolean;
          // The row held another link there before.
          relinked?: boolean;
          isLeft: boolean;
        }[] = [];
        for (const row of rows) {
          if (setup.signal.aborted) throw new Stopped();
          const stored = store.get(row.id);
          if (back && !stored && !reading && statusName !== undefined) {
            left = true;
            unfinished.add(unreadOn(row));
            continue;
          }
          const liveStatus =
            sourceField === undefined ? undefined : row.properties[sourceField];
          const live =
            typeof liveStatus === "string"
              ? liveStatus
              : liveStatus == null
                ? null
                : undefined;
          let current = stored?.paired;
          let history: Version[] = [];
          if (
            back ||
            (stored !== undefined &&
              (current === undefined || current.row !== live) &&
              unprojected &&
              sourceField !== undefined)
          ) {
            try {
              history = row.version === 1 ? [] : await marfa.versions(row.id);
            } catch (error) {
              leave(row, error);
              continue;
            }
          }
          // What a move that a stopped run made left the agreement behind.
          const isBehind = back && current?.type !== row.type;
          let trace: ReturnType<typeof statusHistory> | undefined;
          if (
            (current === undefined || current.row !== live || isBehind) &&
            (unprojected ||
              reading?.fields?.targetStatusField() !== undefined) &&
            live !== undefined &&
            statusName !== undefined &&
            sourceField !== undefined
          ) {
            ownWords ??= new Map(
              planned.ownWords?.words.map(({ value }) => [mark(value), value]),
            );
            let stamped: Item | undefined;
            try {
              stamped = await marfa.item(row.id, true);
            } catch (error) {
              leave(row, error);
              continue;
            }
            if (stamped?.version !== row.version) {
              left = true;
              unfinished.add(
                `${row.id} changed while its status was read; the next run retries the move`,
              );
              continue;
            }
            trace = statusHistory(
              history,
              stamped,
              sourceField,
              setup.keyId,
              setup.keyCreatedAt,
              savedAt.get(row.id),
              kept?.statusWriters,
            );
            const sameStatus =
              history.length > 0 &&
              history.every((version) => {
                const value = version.properties[statusName];
                return (typeof value === "string" ? value : null) === live;
              });
            if (trace.origin === "gap" && !trace.edited && !sameStatus) {
              left = true;
              unfinished.add(
                `${row.id} was not moved: its retained versions do not identify the status change. Choose the intended status on the row and retry the rewrite`,
              );
              continue;
            }
            if (stored)
              current ??= statusBeforeMove(
                stored,
                statusName,
                row.type,
                live,
                ownWords,
                reading?.fields,
                trace.base,
              );
            if (isBehind && current !== undefined)
              current = {
                ...current,
                type: row.type,
                // The move kept a word that a person had chosen as theirs.
                ...((trace.origin !== "move" || current.choice === undefined) &&
                  trace.base !== undefined && { base: trace.base }),
              };
            else if (trace.origin === "connector") {
              const vendor =
                stored?.paired?.base === trace.base
                  ? lastVendorWord(stored.paired)
                  : undefined;
              current = {
                type: row.type,
                row: live,
                base: trace.base,
                ...(vendor !== undefined && { vendor }),
              };
            } else if (
              trace.edited &&
              current?.base === live &&
              trace.origin === "gap" &&
              trace.base !== undefined
            ) {
              current = { ...current, base: trace.base };
            }
          }
          if (
            stored !== undefined &&
            current?.type === row.type &&
            live !== undefined &&
            sourceField !== undefined
          ) {
            const choice = live === current.base ? undefined : live;
            if (
              current !== stored.paired ||
              current.row !== live ||
              current.choice !== choice
            ) {
              const paired = { ...current, row: live };
              if (choice === undefined) delete paired.choice;
              else paired.choice = choice;
              // `paired.row` holds the edit from here, so only `waiting` says
              // that a person made it.
              const edited =
                statusName !== undefined &&
                choice !== undefined &&
                stored.paired?.row !== live;
              store.set(row.id, {
                ...stored,
                paired,
                ...(edited && {
                  waiting: { [statusName]: row.updated_at, ...stored.waiting },
                }),
              });
            }
          }
          const judged = store.get(row.id);
          const held = judged?.paired;
          const means = (word: string): string | undefined =>
            planned.fields !== undefined
              ? planned.fields.word(word)
              : declaresStatus(word)
                ? word
                : undefined;
          const isOurs =
            trace?.base === live &&
            (trace?.origin === "move" || trace?.origin === "connector");
          const isSet = held !== undefined && Object.hasOwn(held, "choice");
          const isUnagreed =
            back && stored === undefined && sourceField !== undefined;
          // The word of the kind's own that the one here stands for, where the
          // connector put it here.
          const stands =
            back && typeof live === "string" && (isUnagreed || isSet)
              ? (setOnOwn(row, history, planned.own, sourceField, statusName) ??
                (isUnagreed && isOurs
                  ? reading?.fields?.wordBack(live)
                  : undefined))
              : undefined;
          const chosen = isSet
            ? held.choice
            : isUnagreed
              ? destinationStatus === undefined && (isOurs || live === null)
                ? undefined
                : live
              : typeof live === "string" &&
                  planned.fields?.statusField() !== undefined &&
                  planned.fields.word(live) === undefined &&
                  holdsDetail(spec, live, planned.ownWords?.words ?? [])
                ? live
                : undefined;
          const landsAs = (word: string): string | undefined =>
            back
              ? declaresStatus(word)
                ? word
                : undefined
              : planned.fields?.word(word);
          const choice =
            typeof chosen !== "string"
              ? chosen
              : stands === undefined
                ? landsAs(chosen)
                : means(stands);
          // The move to a type with no status leaves the word out, and says so.
          const decision =
            chosen === undefined ||
            (chosen === null && back && !clearsWereSent) ||
            (destinationStatus === undefined && (!back || chosen === null))
              ? "fallback"
              : "choice";
          if (
            decision === "choice" &&
            (choice === undefined || destinationStatus === undefined)
          ) {
            const theirs = held && lastVendorWord(held);
            const isTaken =
              destinationStatus === undefined ||
              theirs === null ||
              (theirs !== undefined && means(theirs) !== undefined);
            // One from before a stopped move is no word of this type.
            const isWord =
              held?.base === null ||
              reading?.fields?.plainStatus === true ||
              formerType?.status?.words.some(
                ({ value }) => value === held?.base,
              ) === true;
            const agreed = back && isTaken && isWord ? held?.base : undefined;
            lacks(row, live, {
              agreed,
              clears:
                back &&
                agreed === undefined &&
                (!clearsWereSent || planned.fields?.sendsClear() === false),
              lands: (word) => landsAs(word) !== undefined,
              unplaced: back ? stands : (live ?? undefined),
            });
            continue;
          }
          const holdChoice = (landing: Landing): Landing => {
            if (
              decision !== "choice" ||
              choice === undefined ||
              destinationStatus === undefined
            )
              return landing;
            const properties = { ...landing.properties };
            const clear = landing.clear.filter(
              (field) => field !== destinationStatus.field,
            );
            if (choice === null) {
              Reflect.deleteProperty(properties, destinationStatus.field);
              clear.push(destinationStatus.field);
            } else properties[destinationStatus.field] = choice;
            return { ...landing, properties, clear };
          };
          const { leaving, own, was } = leaves(row);
          const isLeft =
            statusName !== undefined &&
            destinationStatus !== undefined &&
            leftUnsent(judged, statusName, live);
          if (!back) {
            const baseline = judged?.paired?.base;
            reached.push({
              row,
              was,
              landing: holdChoice(
                movedProperties(kind, planned, row, leaving, own),
              ),
              decision,
              choice,
              statusEdited: baseline !== undefined && live !== baseline,
              isLeft,
            });
            continue;
          }
          try {
            const versions = history
              .filter((one) => one.type === planned.own)
              .reverse()
              .map((one) => one.properties);
            if (versions.length === 0 && reading === undefined) {
              left = true;
              unfinished.add(unreadOn(row));
              continue;
            }
            const returned = returning(
              row,
              versions,
              store.get(row.id),
              reading,
              kind.fields,
              statusName,
              link,
              decision === "choice",
            );
            // Only a conflicted copy has no natural key, and the link it holds
            // on a type that keeps it as a plain property is its original's.
            if (
              versions.length === 0 &&
              row.source_id === undefined &&
              kind.type.link_field !== undefined
            )
              Reflect.deleteProperty(returned.own, kind.type.link_field);
            const landing = holdChoice(
              movedProperties(kind, planned, row, leaving, returned.own),
            );
            if (returned.agreement !== undefined) {
              const view = plan.map.item({
                ...row,
                type: planned.target,
                properties: landedOn(row, landing),
              }).properties;
              const side = sideOf(Object.keys(view), view);
              for (const field of returned.edited)
                Reflect.deleteProperty(side, field);
              store.set(row.id, {
                ...returned.agreement,
                marfa: { ...side, ...returned.agreement.marfa },
              });
            }
            for (const field of returned.older)
              older.set(field, (older.get(field) ?? 0) + 1);
            reached.push({
              row,
              was,
              landing,
              decision,
              choice,
              statusEdited:
                statusName !== undefined && returned.edited.has(statusName),
              relinked: history.some(
                (one) => one.type === former && linkHeld(one) !== linkHeld(row),
              ),
              isLeft,
            });
          } catch (error) {
            leave(row, error);
          }
        }
        // Agreed first: a move that then fails leaves the row where it was,
        // and the next run moves it on what this one agreed.
        const unagreed = await store.flush();
        const moves = reached.filter(({ row }) => {
          if (!unagreed.has(row.id)) return true;
          leave(row, new Error("Marfa didn't keep what was agreed for it"));
          return false;
        });
        if (moves.length > 0 && kept !== undefined) {
          await keepLanding(store, kept, planned);
          await keepTagChoice(store, kept, kind, planned, plan.version);
        }
        const remembered: string[] = [];
        const settleMoves = async (): Promise<void> => {
          if (remembered.length > 0) await store.flush(remembered.splice(0));
          if (kept !== undefined)
            await settleMoved(setup, kept, carried, specs, plan, conditions);
        };
        const landedAs = (
          row: Item,
          properties: Readonly<Record<string, unknown>>,
        ): Landed =>
          landedIn(
            spec,
            plan.map.item({ ...row, type: planned.target, properties })
              .properties,
            properties,
          );
        // A field of the owner's that Marfa refuses on the new type is left out.
        const enter = async (
          row: Item,
          wanted: Landing,
        ): Promise<{ movedRow: Item; landing: Landing }> => {
          for (let landing = wanted; ;) {
            try {
              const movedRow = await marfa.retype(
                row.id,
                row.version,
                planned.target,
                landing.properties,
                landing.clear,
              );
              return { movedRow, landing };
            } catch (error) {
              const refused = refusedFields(error, landing.kept);
              if (refused.length === 0) throw error;
              landing = leavingOut(landing, refused);
              if (kept?.moving !== undefined) {
                kept.moving.landed[row.id] = landedAs(
                  row,
                  landedOn(row, landing),
                );
                await store.save(kept);
              }
            }
          }
        };
        for (const [
          at,
          {
            row,
            landing: wanted,
            decision,
            choice,
            statusEdited,
            relinked,
            isLeft,
          },
        ] of moves.entries()) {
          if (setup.signal.aborted) throw new Stopped();
          if (at % movedAtOnce === 0) {
            await settleMoves();
            if (kept !== undefined) {
              const moving = moves.slice(at, at + movedAtOnce);
              const unsent = moving.flatMap((one) =>
                one.isLeft ? [one.row.id] : [],
              );
              kept.moving = {
                type: planned.own,
                from: former,
                to: planned.target,
                places,
                ids: moving.map(({ row }) => row.id),
                was: Object.fromEntries(
                  moving.map(({ row, was }) => [row.id, was]),
                ),
                landed: Object.fromEntries(
                  moving.map(({ row, landing }) => [
                    row.id,
                    landedAs(row, landedOn(row, landing)),
                  ]),
                ),
                ...(unsent.length > 0 && { unsent }),
              };
              await store.save(kept);
            }
          }
          try {
            for (const [field, message] of wanted.faults)
              conditions.set(field, message);
            const { movedRow, landing } = await enter(row, wanted);
            moved += 1;
            behind?.moved(row.id);
            if (
              decision === "fallback" &&
              choice === null &&
              destinationStatus !== undefined &&
              typeof landing.properties[destinationStatus.field] === "string"
            )
              setup.logger.info(
                `the vendor's status on ${row.id} replaces none, which the vendor was not told of`,
              );
            count.live -= 1;
            if (kept?.moving !== undefined)
              kept.moving.landed[row.id] = landedAs(row, movedRow.properties);
            const agreedMove = store.get(row.id);
            const heldLink = linkHeld(row);
            if (
              relinked === true &&
              link !== undefined &&
              agreedMove?.link !== undefined &&
              heldLink !== agreedMove.link &&
              knownAs[String(heldLink)] !== agreedMove.link
            )
              conditions.set(...linkPutBack(link, row.id));
            const statusField = statusName;
            if (
              agreedMove !== undefined &&
              statusField !== undefined &&
              destinationStatus !== undefined &&
              !isLeft
            ) {
              const written = landedOn(row, landing)[destinationStatus.field];
              const literal = typeof written === "string" ? written : null;
              const view =
                literal === null
                  ? undefined
                  : (planned.fields?.wordBack(literal) ?? literal);
              const agreed = rememberMove(
                agreedMove,
                statusField,
                literal,
                view,
                planned.target,
                decision === "choice" && literal === choice,
                statusEdited,
              );
              store.set(
                row.id,
                back
                  ? editedOn(
                      agreed,
                      statusField,
                      planned.fields,
                      reading?.fields,
                      row.updated_at,
                    )
                  : agreed,
              );
              remembered.push(row.id);
            }
          } catch (error) {
            leave(row, error);
          }
        }
        await settleMoves();
        if (behind !== undefined) {
          plan.map.leave(former, planned.own, reading?.plan.map);
          behinds.push({
            own: planned.own,
            type: former,
            plan: reading?.plan,
            ...behind.read(
              connector.source,
              (item) => plan.map.item(item),
              link,
              (id) => store.get(id),
            ),
          });
        }
        if (!left) nowEmpty(planned.own, former);
      }
    }
    const waits = !unfinished.isEmpty || binned.length > 0;
    if (waits || unreached.length > 0)
      for (const name of rewrite.kinds) {
        const kind = connector.types.find((one) => one.name === name);
        if (kind !== undefined) unmoved.add(kind.type.id);
      }
    const conditionKey = rewriteKey(rewrite);
    if (older.size > 0)
      conditions.set(
        `${conditionKey}:older`,
        `the rewrite ${String(rewrite.number)} moved rows that hold an older value, because no stored value of that field matches what the vendor last agreed: ${[...older].map(([field, rows]) => `${field} on ${String(rows)} ${rows === 1 ? "row" : "rows"}`).join(", ")}; each takes the vendor's value when the vendor next sends the row`,
      );
    if (unreached.length > 0) {
      const message = `the rewrite ${String(rewrite.number)} of ${rewrite.kinds.join(", ")} stays open and this run does not start: ${unreached.join("; ")}`;
      conditions.set(conditionKey, message);
      unreachedAll.push(message);
      continue;
    }
    if (waits) {
      waiting.push({ rewrite, unfinished, binned });
      continue;
    }
    finished.push({ rewrite, moved });
  }
  return {
    behind: behinds,
    finished,
    waiting,
    emptied,
    left: leftOn,
    unmoved,
    unreached: unreachedAll.length > 0 ? unreachedAll.join("; ") : undefined,
  };
}

const rewriteKey = ({ number }: Rewrite): string => `rewrite:${String(number)}`;

function sayWaiting(
  waiting: readonly Waiting[],
  isTaken: (id: string) => boolean,
  say: (key: string, message: string) => void,
): void {
  for (const { rewrite, unfinished, binned } of waiting) {
    for (const { id, type } of binned)
      if (!isTaken(id))
        unfinished.addRow(
          `{rows} in the bin on ${type} may still be at the vendor, which has not taken the trash. Restore {one} so that it can move, or purge it`,
          id,
        );
    if (!unfinished.isEmpty)
      say(
        rewriteKey(rewrite),
        `the rewrite ${String(rewrite.number)} of ${rewrite.kinds.join(", ")} is not finished, so it waits for the next run: ${unfinished.toString()}`,
      );
  }
}

// Answers why it could not.
async function clearRewrite(
  marfa: Marfa,
  plugin: string,
  { rewrite, moved }: Finished,
  logger: Logger,
): Promise<string | undefined> {
  const number = String(rewrite.number);
  try {
    await marfa.rewriteDone(plugin, rewrite.number);
    logger.info(
      `carried out the rewrite ${number} of ${rewrite.kinds.join(", ")}, moving ${rowsOf(moved)}`,
    );
    return undefined;
  } catch (error) {
    return `the rewrite ${number} was carried out and could not be cleared, so the next run looks at it again: ${describe(error)}`;
  }
}

// `403` to a connector key (only the plugin's own connector key passes) or
// `404` to a key holding `connectors.manage` means no installed plugin's
// connector holds this key.
export function noPluginHolds(error: unknown): boolean {
  return (
    error instanceof Refusal &&
    ((error.status === 403 && error.code === "forbidden") ||
      (error.status === 404 &&
        (error.code === "plugin_not_found" ||
          error.code === "plugin_connector_not_found")))
  );
}

// Reads the owner's mapping and works out what each kind does this run. If the
// read fails the run applies the last kept mapping and says so; with none kept,
// or where Marfa says no plugin now holds a key that once had a mapping, it
// does not start, since writing a kind's own type where the owner chose another
// would be wrong. Re-registers read-only types where the mapping's version or
// the types moved, and carries out the rewrites.
async function applyMapping<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
): Promise<Applied> {
  const { connector, logger, marfa } = setup;
  const plugin = setup.plugin ?? connector.name;
  const conditions = new Map<string, string>();
  const failed = (failure: unknown): Applied => ({
    plan: undefined,
    mapping: undefined,
    conditions,
    failure,
  });
  let read: Kept | undefined;
  const keptState = async (): Promise<Kept> =>
    (read ??= await new Store(marfa, setup.connectorId, setup.process).load());
  let mapping: Mapping;
  let fresh = true;
  let unmapped = false;
  try {
    mapping = await marfa.mapping(plugin, setup.signal);
  } catch (error) {
    if (setup.signal.aborted || ending.has(causeOf(error)))
      return failed(error);
    let kept: Mapping | undefined;
    try {
      kept = (await keptState()).mapping;
    } catch (unread) {
      logger.error(
        `the connector's mapping could not be read from Marfa, nor the one the last run kept, so this run does not start: ${describe(error)}`,
      );
      return failed(unread);
    }
    if (noPluginHolds(error)) {
      if (kept !== undefined) {
        const gone = new Error(
          `Marfa says no installed plugin's connector holds this key, though a run kept the owner's mapping of ${plugin}, so this run does not start and writes no kind on its own type: ${describe(error)}`,
        );
        logger.error(gone.message);
        return failed(gone);
      }
      // No plugin's connector holds this key and none ever did, so there is
      // no owner's mapping: every kind lands on its own type, and nothing
      // is kept that a later run would take for one.
      mapping = defaultMapping();
      unmapped = true;
    } else if (kept === undefined) {
      logger.error(
        `the connector's mapping could not be read from Marfa, and no run kept one, so this run does not start: ${describe(error)}`,
      );
      return failed(error);
    } else {
      mapping = kept;
      fresh = false;
      conditions.set(
        "mapping-unread",
        `the mapping could not be read from Marfa, so this run applies version ${String(kept.version)}, the last one read, and the next reads it again: ${describe(error)}`,
      );
    }
  }
  const landing = connector.types.find(
    (kind) => setup.closed.has(kind.type.id) && landsOnOwn(kind, mapping),
  );
  if (landing !== undefined)
    return failed(
      new KeyNarrowed(
        `the key does not write ${landing.type.id}, and the mapping has just put a kind there, so the run stops`,
      ),
    );
  let plan: Plan;
  let rewritten: Rewritten | undefined;
  try {
    plan = await planKinds(
      connector,
      mapping,
      (type) => marfa.resolvedType(setup.closed.get(type) ?? type),
      () => marfa.edgeTypes(),
      async (target, own) => {
        const others = connector.types.filter(({ type }) => type.id !== own);
        if (others.length === 0) return undefined;
        const kept = await keptState();
        if (mayHold(kept, own, target)) return undefined;
        const holder = others.find(({ type }) =>
          mayHold(kept, type.id, target),
        );
        if (holder === undefined) return undefined;
        const kind = holder.name ?? holder.type.id;
        const count = kept.onTypes?.[holder.type.id]?.[target];
        return {
          kind,
          command: rewriteCommand(plugin, kind, (count?.binned ?? 0) > 0),
        };
      },
      setup.closed,
    );
    for (const [key, message] of plan.conditions) conditions.set(key, message);
    const shared = setup.mapped;
    if (shared !== undefined) {
      const wanted = readOnlyTargets(
        plan,
        readOnlyTypesOf(specsOf(connector, setup.values, undefined).values()),
      );
      // Compared with what Marfa holds, which another start or a setup
      // beside this process may have registered.
      const holds = await marfa.readOnlyTypes(setup.connectorId, setup.signal);
      if (
        (shared.version !== undefined && shared.version !== plan.version) ||
        !sameTypes(wanted, holds)
      )
        await marfa.register(connector.name, connector.description, wanted);
      shared.version = plan.version;
      shared.plan = plan;
    }
    if (fresh && mapping.rewrites.length > 0) {
      const store = new Store(marfa, setup.connectorId, setup.process);
      const kept = await keptState();
      read = undefined;
      await takeOverState(setup, plan, kept);
      const specs = specsOf(
        connector,
        setup.values,
        narrowedBy(plan, setup.narrowed),
        plan,
      );
      const before = await carriedBefore(setup, kept, specs, plan);
      await settleMoved(setup, kept, before, specs, plan, conditions);
      await takeUpAgain(setup, kept, before, plan);
      // Kept before a row moves, so an agreement never names one a later run
      // gives to another mapping.
      const carried = carryingBy(before, specs, plan);
      const carrying = carryingKept(carried, plan);
      if (!isDeepStrictEqual(carrying, kept.carrying)) {
        if (carrying === undefined) Reflect.deleteProperty(kept, "carrying");
        else kept.carrying = carrying;
        await store.save(kept);
      }
      rewritten = await carryOutRewrites(
        setup,
        plugin,
        mapping,
        plan,
        kept,
        carried,
        specs,
        conditions,
      );
      if (rewritten.unreached !== undefined) {
        sayWaiting(
          rewritten.waiting,
          () => false,
          (key, message) => conditions.set(key, message),
        );
        logger.error(rewritten.unreached);
        return failed(new Error(rewritten.unreached));
      }
    }
  } catch (error) {
    if (!setup.signal.aborted && !ending.has(causeOf(error)))
      logger.error(
        `the mapping could not be applied, so this run does not start: ${describe(error)}`,
      );
    return failed(error);
  }
  return {
    plan,
    mapping: unmapped ? undefined : mapping,
    conditions,
    failure: undefined,
    kept: read,
    emptied: rewritten?.emptied,
    ...(rewritten !== undefined && {
      left: rewritten.left,
      unmoved: rewritten.unmoved,
      behind: rewritten.behind,
      finished: rewritten.finished,
      waiting: rewritten.waiting,
    }),
  };
}

export async function runOnce<E extends SettingsDeclaration>(
  given: RunSetup<E>,
  trigger: Trigger,
): Promise<RunResult> {
  const writesBefore = given.marfa.writes;
  const applied = await applyMapping(given);
  const setup: RunSetup<E> =
    applied.plan === undefined
      ? given
      : {
          ...given,
          marfa: given.marfa.withTypes(applied.plan.map),
          narrowed: narrowedBy(applied.plan, given.narrowed),
        };
  const { connector, logger, clock } = setup;
  const env = setup.values;
  interface Scope {
    name: string;
    ids: Set<string>;
    blocked?: Extract<CheckpointResult, { committed: false }>["reason"];
    refusal?: string;
  }
  const scopes = new Map<string, Scope>();
  const roomProven = new Set<string>();
  const owners = new Map<string, Set<Scope | undefined>>();
  let activeScope: Scope | undefined;
  const phase = {
    mutating: false,
    reading: false,
    uncertainState: false,
    failedPrerequisite: false,
    unfinishedOperations: false,
    rootInFlight: 0,
  };
  const checkDurability = (): void => {
    if (phase.failedPrerequisite)
      throw new Error(
        "watch agreement prerequisite was not acknowledged; restart before writing again",
      );
    if (phase.unfinishedOperations)
      throw new Error(
        "scope operations were not awaited before the read ended",
      );
    if (phase.uncertainState)
      throw new Error(
        "state acknowledgment was lost; restart before writing again",
      );
    if (setup.fenced?.() === true) throw new Stopped();
  };
  const check = (): void => {
    checkDurability();
    if (setup.signal.aborted) throw new Stopped();
  };
  // A connector may have caught the refusal and gone on without the row.
  const checkLimit = (): void => {
    const { gaveUp } = setup.marfa;
    if (gaveUp !== undefined) throw gaveUp;
  };
  // The own type of the kind whose type the row is on, once the run has read it.
  const viewedIn = (id: string): string | undefined => {
    for (const { spec, rows } of lanes.values())
      if ((rows.known(id) ?? rows.waiting(id)) !== undefined) return spec.type;
    return applied.plan?.map.viewedAs(id);
  };
  const [first, ...others] = connector.types;
  const only = others.length === 0 ? first?.type.id : undefined;
  const store: Store = new Store(
    setup.marfa,
    setup.connectorId,
    setup.process,
    (id) => only ?? viewedIn(id),
    {
      changed: (id) => {
        const ownership = owners.get(id) ?? new Set<Scope | undefined>();
        ownership.add(activeScope);
        owners.set(id, ownership);
        activeScope?.ids.add(id);
      },
      isUnanswered: (id) => outbound.get(id)?.acknowledged === false,
      acknowledged: (id) => {
        const ownership = owners.get(id);
        ownership?.delete(undefined);
        if (ownership?.size === 0) owners.delete(id);
      },
      kindOf: (id) => (only === undefined ? viewedIn(id) : undefined),
      check: checkDurability,
    },
  );
  const serial = async <T>(
    scope: Scope | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    check();
    if (phase.mutating) {
      if (scope !== undefined) scope.blocked = "row-refused";
      throw new Error("scope operations must be awaited serially");
    }
    phase.mutating = true;
    activeScope = scope;
    try {
      return await work();
    } catch (error) {
      if (scope !== undefined) scope.blocked ??= "row-refused";
      throw error;
    } finally {
      activeScope = undefined;
      phase.mutating = false;
    }
  };
  // Existing unscoped callers may read several feeds concurrently. Queue
  // their shared row operations; scoped callers must await attribution.
  let rootTail: Promise<unknown> = Promise.resolve();
  const unscoped = <T>(work: () => Promise<T>): Promise<T> => {
    phase.rootInFlight += 1;
    const next = rootTail
      .then(() => serial(undefined, work))
      .finally(() => {
        phase.rootInFlight -= 1;
      });
    rootTail = next.catch(() => undefined);
    return next;
  };
  const specs = specsOf(connector, env, setup.narrowed, applied.plan, store);
  const twoWay = [...specs.values()].some((spec) => spec.twoWay);
  const watching = [...specs.values()]
    .filter((spec) => spec.off === undefined)
    .map((spec) => spec.type);
  // A kind whose owner's items newly sync is not followed, so its target is
  // read whole once and the owner's items there are found.
  const watched = [
    ...watching.flatMap((type) => applied.plan?.map.reads(type) ?? [type]),
    ...[...specs.values()]
      .filter((spec) => spec.ownerItems?.sync === true)
      .map((spec) => `${applied.plan?.map.out(spec.type) ?? spec.type}+owner`),
  ];
  const raised = new Map<string, string>(applied.conditions);
  const remarks = new Set<string>();
  const remark = (message: string): void => {
    logger.info(message);
    remarks.add(message);
  };
  for (const [key, condition] of setup.narrowed?.conditions ?? []) {
    raised.set(key, condition);
  }
  const unreachedKeys = new Set<string>();
  const unreachedBatches: { prefixes: string[]; exceptKeys: string[] }[] = [];
  const waiting = new Map<string, { message: string; ids: Set<string> }>();
  const unreached = (change: Change, error: Unreachable): void => {
    const { id } = change.item;
    if (error.scope === undefined) {
      raised.set(`unreachable:${id}`, error.message);
      return;
    }
    const scope = waiting.get(error.scope);
    if (scope === undefined) {
      waiting.set(error.scope, { message: error.message, ids: new Set([id]) });
    } else {
      scope.ids.add(id);
    }
  };
  const refusedOf = (
    id: string,
    kind: ChangeKind,
    reason: string | undefined,
    remembered = true,
  ): void => {
    const change =
      kind === "trashed" ? `the trash of ${id}` : `the change to ${id}`;
    const what = !remembered
      ? `${change} was refused, and the row's agreement has no room to remember the refusal, so it is sent again next run`
      : kind === "trashed"
        ? `${change} was refused, so it waits until the row is restored in Marfa`
        : `${change} was refused, so it waits until the row changes in Marfa`;
    raised.set(
      `change-refused:${id}`,
      `${what}: ${reason ?? "its reason was too long to keep"}`,
    );
  };
  // A refusal of a merge stands only while the vendor holds what was merged,
  // so its marks of the merged fields are part of what was tried.
  const tried = (change: Change, agreement: Agreement | undefined): string => {
    const merged = (specs.get(change.item.type)?.merges ?? []).filter((field) =>
      change.changed.has(field),
    );
    return merged.length === 0
      ? sending(change)
      : mark([
          sending(change),
          merged.map((field) => agreement?.vendor[field] ?? ""),
        ]);
  };
  // What a refusal names is kept with the row, so it stands until settled,
  // but never at the cost of the row's agreement.
  const refuse = (id: string, change: Change, error: Refused): void => {
    const said = logger.redact(error.message);
    const agreement = store.get(id);
    const marked =
      agreement === undefined
        ? undefined
        : withRefusal(agreement, tried(change, agreement), said);
    refusedOf(id, change.kind, said, marked !== undefined);
    if (marked !== undefined) store.set(id, marked);
  };
  const refusedAsIs = (agreement: Agreement, change: Change): boolean =>
    agreement.refused?.change === tried(change, agreement);
  const refusedBefore = (
    id: string,
    agreement: Agreement,
    change: Change,
  ): boolean => {
    if (!refusedAsIs(agreement, change)) return false;
    refusedOf(id, change.kind, agreement.refused?.reason);
    return true;
  };
  const declinedBefore = (
    id: string,
    agreement: Agreement,
    change: Change,
  ): boolean => {
    const declined = agreement.declined;
    if (declined?.change !== sending(change)) return false;
    raised.set(
      `declined:${id}`,
      declined.reason ??
        `the change to ${id} was declined, so it waits until the row changes in Marfa: its reason was too long to keep`,
    );
    return true;
  };
  const purgeRefusedOf = (id: string, reason: string | undefined): void => {
    raised.set(
      `change-refused:${id}`,
      `the purge of ${id} was refused, so it is asked again a day after: ${reason ?? "its reason was not kept"}`,
    );
  };
  const startedAt = clock.now();
  let failure: unknown = applied.failure;
  let loaded: Kept | undefined;
  let carriedUnder: Record<string, Carrying[]> = {};
  if (failure === undefined) {
    try {
      loaded = applied.kept ?? (await store.load());
      if (applied.plan !== undefined)
        await takeOverState(given, applied.plan, loaded);
      store.restoredAt = loaded.restored?.at;
      if (applied.plan !== undefined) {
        const before = await carriedBefore(given, loaded, specs, applied.plan);
        await takeUpAgain(given, loaded, before, applied.plan);
        carriedUnder = carryingBy(before, specs, applied.plan);
      }
    } catch (error) {
      failure = error;
      loaded = undefined;
    }
  }
  const stored = loaded ?? { state: {}, conditions: {} };
  const { restored } = stored;
  const logAfter = (types: readonly string[], position?: string): Watch =>
    new Watch(
      setup.marfa,
      types,
      position,
      setup.signal,
      endsOf(connector.connections ?? []),
    );
  const restoreEnd = stored.restore?.eventId;
  const sinceRestore = new SinceRestore(restored?.at, async (ids) => {
    if (restoreEnd === undefined) return undefined;
    // Marfa refuses one that it doesn't hold, which left no log either.
    const types = (applied.behind ?? []).flatMap(({ type, log }) =>
      log.cursor === undefined ? [] : [type],
    );
    return logAfter([...watching, ...types]).around(
      restoreEnd,
      ids,
      read?.cursor,
    );
  });
  const dropped = new Dropped(restored?.dropped, stored.conditions);
  const createsWaited = unpacked(restored?.creates);
  let droppedKept = dropped.size;
  const { earlier } = stored;
  const earlierLinks = earlier && new EarlierLinks(earlier);
  const uncleared = unpacked(stored.uncleared) ?? new Set();
  if (
    applied.plan !== undefined &&
    stored.mapping?.version !== applied.plan.version
  )
    for (const note of applied.plan.notes.values()) logger.info(note);
  const ownerLinks = new OwnerLinks(stored.ownerLinks);
  if (connector.types.length > 1)
    for (const [own, spec] of specs)
      specs.set(own, {
        ...spec,
        otherKind(item) {
          const agreement = store.get(item.id);
          const as = agreement && agreedAs(agreement);
          const link = agreement?.link ?? linkOf(spec, item.properties);
          const kind = connector.types.find(({ type }) =>
            as === undefined
              ? // A purged item has no agreement, and one of an earlier release
                // names no kind.
                link !== undefined &&
                ownersItem(spec, item) &&
                !ownerLinks.has(own, link) &&
                ownerLinks.has(type.id, link)
              : type.id === as,
          );
          return kind === undefined || kind.type.id === own
            ? undefined
            : kind.type.id;
        },
      });
  const pairedMapping = [...(applied.plan?.kinds.values() ?? [])].some(
    (kind) => kind.fields?.statusField() !== undefined,
  );
  // Host keys are revoked on replacement. Remember recent authenticated
  // writer IDs; an evicted writer remains unknown when tracing a move.
  const statusWriters = pairedMapping
    ? [
        setup.keyId,
        ...(stored.statusWriters ?? []).filter((id) => id !== setup.keyId),
      ].slice(0, 8)
    : stored.statusWriters;
  // Kept on every run, not only when a status pair is mapped: an archive
  // and its agreement are two writes, and the next key has to recognize
  // the one that made the archive.
  const ownKeys = [
    setup.keyId,
    ...(stored.ownKeys ?? []).filter((id) => id !== setup.keyId),
  ].slice(0, 8);
  const withdrawnIds = new Set(stored.withdrawn ?? []);
  const trashing = new Map(Object.entries(stored.trashing ?? {}));
  const ownTombstones = new Map(Object.entries(stored.ownTombstones ?? {}));
  const unanswered = new Unanswered(stored.unanswered);
  let unansweredRead = false;
  const keptUnanswered = (): Pick<Kept, "unanswered"> => {
    const kept = unanswered.kept();
    return kept === undefined ? {} : { unanswered: kept };
  };
  const keptWithdrawn = (): Pick<
    Kept,
    "withdrawn" | "trashing" | "ownTombstones"
  > => ({
    ...(withdrawnIds.size > 0 && { withdrawn: [...withdrawnIds] }),
    ...(trashing.size > 0 && { trashing: Object.fromEntries(trashing) }),
    ...(ownTombstones.size > 0 && {
      ownTombstones: Object.fromEntries(ownTombstones),
    }),
  });
  const heldBytes = () =>
    Buffer.byteLength(
      JSON.stringify({
        withdrawn: [...withdrawnIds],
        trashing: Object.fromEntries(trashing),
        ownTombstones: Object.fromEntries(ownTombstones),
      }),
    );
  // Gives up the oldest of the kit's own tombstones until `more` bytes fit
  // beside `bytes`, and gives back the bytes then held.
  const roomFor = (bytes: number, more: number): number => {
    for (const [named, purgedAt] of ownTombstones) {
      if (bytes + more <= withdrawnBytes) break;
      ownTombstones.delete(named);
      bytes -=
        Buffer.byteLength(
          `${JSON.stringify(named)}:${JSON.stringify(purgedAt)}`,
        ) + (ownTombstones.size > 0 ? 1 : 0);
    }
    return bytes;
  };
  const noteOwn = (tombstones: readonly OwnTombstone[]) => {
    for (const { type, key, purgedAt } of tombstones) {
      const named = `${type}\n${key}`;
      ownTombstones.delete(named);
      ownTombstones.set(named, purgedAt);
    }
    roomFor(heldBytes(), 0);
  };
  let purgesLeft = purgesPerRun;
  let purgesWaiting = 0;
  // A kind's tag agreements hold while its tags and favorite are chosen as
  // they were, whatever else of the mapping changes.
  const tagChoices: Record<string, ChoiceSeen> = {};
  for (const kind of connector.types) {
    const type = kind.type.id;
    const spec = specs.get(type);
    if (spec === undefined || (kind.tags !== true && kind.favorite !== true))
      continue;
    const before = stored.tagChoices?.[type];
    // A kind that is off chooses no tags, and what was agreed of them stands.
    const seen =
      spec.off !== undefined && before !== undefined
        ? before
        : choiceSeen(spec.tags, before, applied.plan?.version ?? 0);
    tagChoices[type] = seen;
    if (spec.tags !== undefined)
      specs.set(type, { ...spec, tags: { ...spec.tags, since: seen.since } });
  }
  const tagChoicesMoved =
    Object.keys(stored.tagChoices ?? {}).length !==
      Object.keys(tagChoices).length ||
    Object.entries(tagChoices).some(
      ([type, seen]) => stored.tagChoices?.[type] !== seen,
    );
  for (const [key, message] of leftOutSaid(stored.leftOut))
    raised.set(key, message);
  const { moving, leftOut } = stored;
  const keptMapping = applied.mapping ?? stored.mapping;
  // A kind the kit stopped, not its owner: its record, its queued purges and
  // its waiting changes stand until the fault is gone.
  const faulted = new Set<string>();
  const carriedKinds: Record<string, CarriedKind> = {};
  const followsOwners = (target: string): boolean =>
    stored.watched?.includes(`${target}+owner`) === true;
  const withOwners = (type: string): Pick<CarriedKind, "owners"> => {
    const { target, mapped } = applied.plan?.kinds.get(type) ?? {};
    return target !== undefined &&
      mapped?.owner_items === true &&
      (stored.carried?.[type]?.owners === target || followsOwners(target))
      ? { owners: target }
      : {};
  };
  for (const kind of connector.types) {
    const type = kind.type.id;
    const spec = specs.get(type);
    const was = stored.carried?.[type];
    if (
      spec?.off !== undefined &&
      kindEnabled(kind, keptMapping ?? defaultMapping())
    ) {
      faulted.add(type);
      if (was !== undefined)
        carriedKinds[type] = { ...was, ...withOwners(type) };
      continue;
    }
    const key = kind.carriesFrom;
    const since = was?.key === key ? was?.since : undefined;
    carriedKinds[type] =
      spec?.twoWay === true
        ? {
            on: true,
            ...(key !== undefined && { key }),
            ...(since !== undefined && { since }),
          }
        : { on: false, ...withOwners(type) };
  }
  const keptLanded = landedAfter(
    connector,
    stored,
    applied.plan,
    applied.emptied,
  );
  const onTypes = onTypesAfter(connector, stored, applied.left, keptLanded);
  const keptLandedUnder = landedUnderAfter(
    connector,
    stored,
    applied.plan,
    applied.mapping,
    onTypes,
  );
  // Until the purges there are kept too, the state says that the kind may still
  // have rows on a type that a rewrite found empty of them, or another would
  // take the type and read those purges as its own.
  let isBehindKept = (applied.behind ?? []).length === 0;
  const onTypesYet = (): Pick<Kept, "landed" | "onTypes"> => {
    if (isBehindKept)
      return {
        ...(keptLanded !== undefined && { landed: keptLanded }),
        ...(Object.keys(onTypes).length > 0 && { onTypes }),
      };
    const landed = landedAfter(connector, stored, applied.plan, undefined);
    const yet = { ...onTypes };
    for (const [own, types] of applied.emptied ?? [])
      for (const type of types)
        yet[own] = {
          ...yet[own],
          [type]: stored.onTypes?.[own]?.[type] ?? { binned: 0 },
        };
    return {
      ...(landed !== undefined && { landed }),
      ...(Object.keys(yet).length > 0 && { onTypes: yet }),
    };
  };
  // Saved before every row on the target is settled for the new layout, that
  // layout would have a later rewrite misread the rest.
  const keptUnder = (): Pick<Kept, "landedUnder"> =>
    keptLandedUnder === undefined
      ? {}
      : {
          landedUnder: Object.fromEntries(
            Object.entries(keptLandedUnder).map(([own, by]) => [
              own,
              (carriedUnder[own]?.length ?? 0) > 1
                ? { ...by, ...stored.landedUnder?.[own] }
                : by,
            ]),
          ),
        };
  const formerOn = (type: string): (readonly [string, RowCount])[] =>
    specs.get(type)?.off === undefined
      ? Object.entries(onTypes[type] ?? {}).filter(
          ([held, count]) =>
            held !== applied.plan?.kinds.get(type)?.target && holdsRows(count),
        )
      : [];
  for (const [type, spec] of specs) {
    const former = formerOn(type);
    if (former.length > 0)
      specs.set(type, {
        ...spec,
        formerTypes: new Set(former.map(([held]) => held)),
        formerLive: former.some(
          ([held, { live }]) =>
            live !== 0 &&
            !connector.types.some(
              (kind) =>
                kind.type.id !== type && mayHold(stored, kind.type.id, held),
            ),
        ),
      });
  }
  const behinds = applied.behind ?? [];
  // The rows on the types that kinds have left, by ID, and their IDs by the link
  // that each is agreed under, or holds where none is.
  const rowsThere = new Map(
    behinds.flatMap(({ own, type, rows }) =>
      rows.map(({ item, link }) => [item.id, { own, type, link }] as const),
    ),
  );
  const agreedThere = new Map<string, string[]>();
  const agreeThere = (own: string, link: string, ids: readonly string[]) => {
    const key = `${own}\n${link}`;
    agreedThere.set(key, [...(agreedThere.get(key) ?? []), ...ids]);
  };
  for (const { own, rows } of behinds)
    for (const { item, agreed, link } of rows) {
      const by = agreed ?? link;
      if (by !== undefined) agreeThere(own, by, [item.id]);
    }
  const isWaiting = (id: string): boolean =>
    applied.plan?.map.waits(id) === true;
  const keysUnder = (
    { link }: Spec,
    one: Behind,
    row: Pick<LeftRow, "item" | "link" | "agreed">,
  ): string[] =>
    keysBehind(
      one,
      link === undefined ? [row.item.source_id] : [row.agreed, row.link],
    );
  // By a kind's own type, the keys of its rows that wait on one it has left.
  const behindKeys = new Map<string, Set<string>>();
  const specsThere = new Map<string, Spec>();
  for (const one of behinds) {
    const spec = specs.get(one.own);
    if (spec === undefined || one.rows.length === 0) continue;
    const keys = behindKeys.get(one.own) ?? new Set();
    behindKeys.set(one.own, keys);
    for (const row of one.rows)
      for (const key of keysUnder(spec, one, row)) keys.add(key);
    const there =
      one.plan &&
      specsOf(
        connector,
        env,
        narrowedBy(one.plan, given.narrowed),
        one.plan,
        store,
      ).get(one.own);
    specsThere.set(one.type, there ?? spec);
    specs.set(one.own, {
      ...spec,
      behind: keys,
      there: (id) =>
        isWaiting(id)
          ? specsThere.get(applied.plan?.map.servedAs(id) ?? "")
          : undefined,
    });
  }
  const isUnder = new Map<string, (links: readonly string[]) => boolean>();
  // As of the last read of the log that a save of the state passes.
  const leftRows = new Map<string, Record<string, LeftRows>>();
  // By a kind's own type, its rows on the type of the owner's that it's on.
  const onTargets = new Map<string, Renamed>();
  for (const kind of connector.types) {
    const own = kind.type.id;
    const planned = applied.plan?.kinds.get(own);
    const isOn = planned !== undefined && planned.off === undefined;
    const kept: Record<string, LeftRows> = {};
    for (const type of new Set([
      ...Object.keys(onTypes[own] ?? {}),
      ...behinds.filter((one) => one.own === own).map(({ type }) => type),
      ...(isOn ? [planned.target] : []),
    ])) {
      if (type === own) continue;
      // A purge made while the kind is off is never sent.
      kept[type] =
        isOn && type !== planned.target
          ? leftOf(stored, own, type)
          : (stored.leftRows?.[own]?.[type] ?? {});
    }
    leftRows.set(own, kept);
    if (isOn && planned.target !== own)
      onTargets.set(own, new Renamed(kept[planned.target]));
    isUnder.set(
      own,
      renamedAmong(
        Object.entries(kept)
          .filter(
            ([type]) =>
              type !== planned?.target &&
              !behinds.some((one) => one.own === own && one.type === type),
          )
          .map(([, left]) => left),
      ),
    );
  }
  const buried = new Buried(stored.buried);
  const keptLeft = (): Pick<Kept, "leftRows" | "buried"> => {
    const kept = [...leftRows].flatMap(([own, types]) => {
      const target = applied.plan?.kinds.get(own)?.target ?? own;
      const onTarget = onTargets.get(own);
      const { from, unproven } = types[target] ?? {};
      const held = Object.entries({
        ...types,
        ...(onTarget !== undefined && {
          [target]: {
            ...(from !== undefined && { from }),
            ...(unproven && { unproven }),
            ...onTarget.kept(),
          },
        }),
      }).filter(([, left]) => Object.keys(left).length > 0);
      return held.length > 0 ? [[own, Object.fromEntries(held)] as const] : [];
    });
    const keys = buried.kept();
    return {
      ...(kept.length > 0 && { leftRows: Object.fromEntries(kept) }),
      ...(keys !== undefined && { buried: keys }),
    };
  };
  const waitingNew = (type: string): string[] =>
    specs.get(type)?.off !== undefined
      ? (stored.heldBack?.[type] ?? [])
      : specs.get(type)?.formerLive === true
        ? [
            ...new Set([
              ...(stored.heldBack?.[type] ?? []),
              ...lane(type).rows.heldBack,
            ]),
          ].slice(0, heldBackKept)
        : [];
  const keptReturns = (): Pick<Kept, "rejoined" | "heldBack"> => {
    const back = connector.types.flatMap(({ type }) => {
      const keys = waitingNew(type.id);
      return keys.length === 0 ? [] : [[type.id, keys] as const];
    });
    return {
      ...(stored.rejoined !== undefined && { rejoined: stored.rejoined }),
      ...(back.length > 0 && { heldBack: Object.fromEntries(back) }),
    };
  };
  let acknowledged: Kept = structuredClone(stored);
  const draft = structuredClone(stored.state);
  const outbound = new Map(
    (stored.outbound ?? []).map((record) => [record.change.item.id, record]),
  );
  let activeOutbound:
    | {
        change: Change;
        operation: "change" | "remake";
        moved?: JournaledCarried;
        supersedes?: true;
      }
    | undefined;
  let outboundBusy = false;
  let outboundRetryAt = stored.outboundRetryAt;
  const checkVendorRetry = (): void => {
    if (outboundRetryAt === undefined) return;
    if (Date.parse(outboundRetryAt) > clock.now().getTime())
      throw new Unreachable(`vendor requests wait until ${outboundRetryAt}`, {
        retryAt: outboundRetryAt,
      });
    outboundRetryAt = undefined;
  };
  const recovered = new Set<string>();
  const suspendedOutbound = new Set<string>();
  // The rows out of the key's sight that the vendor may have made again.
  const remadeUnseen = new Set<string>();
  const linkSent = (kind: Spec, record: OutboundRecord): unknown => {
    const { agreement, change } = record;
    return kind.link === undefined
      ? undefined
      : (linkAnswered(kind, record) ??
          agreement?.link ??
          change.item.properties[kind.link]);
  };
  const unidentified = (kind: Spec, record: OutboundRecord): boolean =>
    record.change.kind === "created" && linkSent(kind, record) === undefined;
  // By type, the links of purges yet to be sent that their items didn't hold: no
  // tombstone in Marfa keeps the vendor's entry of one from a new row.
  const leavingBy = new Map<string, Set<string>>();
  const leavingOf = (type: string): Set<string> => {
    const links = leavingBy.get(type) ?? new Set();
    leavingBy.set(type, links);
    return links;
  };
  // An uncertain write must keep its local row until it can be recovered.
  // Reuse ownership admission so mirrors, inbound writes and connections
  // cannot replace it while another kind continues to sync.
  for (const [type, original] of [...specs]) {
    const leaving = leavingOf(type);
    specs.set(type, {
      ...original,
      suspended(item, entry, earlier) {
        const named =
          original.link && entry && linkOf(original, entry.properties);
        if (
          item === undefined &&
          [named ?? "", ...earlier].some((link) => leaving.has(link))
        )
          return true;
        return [...outbound.values()].some((one) => {
          const captured = one.change.item;
          if (captured.type !== type || !suspendedOutbound.has(captured.id))
            return false;
          if (item?.id === captured.id) return true;
          if (entry === undefined) return false;
          const link = linkSent(original, one);
          return (
            entry.source_id === captured.source_id ||
            (typeof link === "string" && earlier.includes(link)) ||
            (original.link === undefined &&
              captured.source_id !== undefined &&
              earlier.includes(captured.source_id)) ||
            (original.link !== undefined &&
              typeof link === "string" &&
              entry.properties[original.link] === link) ||
            // Any entry may be what the create made, but one the vendor and a row
            // already agree on.
            (unidentified(original, one) &&
              (item === undefined || store.get(item.id)?.link === undefined)) ||
            (item === undefined && remadeUnseen.has(captured.id))
          );
        });
      },
    });
  }
  const refusedOutbound = new Map<
    string,
    { change: Change; reason?: string; agreement?: Agreement }
  >();
  let narrowed: Promise<string[]> | undefined;
  // Every save of the state holds these, whichever scope saves its progress.
  const aside = new WaitingRows(acknowledged.waitingRows ?? []);
  const parts = partsOf(connector.connections ?? []);
  // Those the state holds already, as they now stand, for a save that moves no
  // progress or has no room for more.
  const savedWaiting = (): WaitingRow[] => {
    const saved = new Set((acknowledged.waitingRows ?? []).map(rowKey));
    return aside.list().filter((row) => saved.has(rowKey(row)));
  };
  const linkIn = (type: string, entry: Entry): string | undefined =>
    lane(type).rows.linkOf(cleaned(entry.properties));
  const rowOf = (item: Item): ((row: WaitingRow) => boolean) => {
    const link = lane(item.type).rows.linkOf(item.properties);
    return (row) =>
      row.type === item.type &&
      ((item.source === lane(item.type).spec.source &&
        row.sourceId === item.source_id) ||
        (row.link !== undefined && row.link === link));
  };
  // The rows this run handed to Marfa, the kit's own retries aside.
  const handed = new Set<string>();
  let retrying = false;
  const misplaced = new Map(Object.entries(stored.misplaced ?? {}));
  const hooks = {
    narrowed: () =>
      (narrowed ??= setup.marfa.narrower(
        new Set(
          connector.types
            .map((kind) => kind.type.id)
            .filter((type) => !setup.closed.has(type)),
        ),
        edgeTypesOf(connector.connections ?? []),
      )),
    refused: (sourceId: string, reason: string) =>
      raised.set(
        `refused:${sourceId}`,
        `the server refused ${sourceId}: ${reason}`,
      ),
    unwritten: (told: readonly Unwritten[]) => keepUnwritten(told),
    omitted: () => {
      if (activeScope !== undefined) activeScope.blocked = "row-refused";
    },
    setAside: (type: string, given: Entry, error: Refusal): boolean => {
      const refusal = {
        code: error.code,
        reason: capBytes(logger.redact(error.detail), reasonBytes),
      };
      if (retrying) {
        aside.refusedAgain(type, given.source_id, refusal);
        return true;
      }
      const kept = aside.setAside(type, given, linkIn(type, given), refusal);
      if (kept) {
        handed.add(rowKey({ type, sourceId: given.source_id }));
        return true;
      }
      if (activeScope !== undefined) activeScope.blocked = "state-oversized";
      raised.set(
        activeScope === undefined
          ? journalFull
          : `${journalFull}:${activeScope.name}`,
        `Marfa refused more rows than can be set aside at once (128 rows and 64 KiB), so ${activeScope === undefined ? "the connector" : activeScope.name} is read again from where it was until some of them land or are archived`,
      );
      return false;
    },
    note: (message: string): void => {
      logger.info(message);
    },
    remark,
    dealtWith: (type: string, entry: Entry): void => {
      aside.letGo({ type, entry, link: linkIn(type, entry) });
    },
    inboundRefused: () => {
      if (activeScope !== undefined) activeScope.blocked = "row-refused";
    },
    unresolved: () => {
      if (activeScope !== undefined)
        activeScope.blocked = "connection-unresolved";
    },
    landing: async (own: string) => {
      const target = applied.plan?.kinds.get(own)?.target ?? own;
      if (target === own || mayHold(acknowledged, own, target)) return;
      onTypes[own] = { ...onTypes[own], [target]: { binned: 0 } };
      await saveOutbound();
    },
    connectionsOfNew: (entry: Entry): Record<string, string[]> =>
      connections.ofNew(entry.connections),
    ofOtherKind: ({ id, type }: Item, of: string) => {
      misplaced.set(id, { of, on: applied.plan?.map.servedAs(id) ?? type });
    },
    condition: (key: string, message: string) => {
      raised.set(key, message);
    },
    fenced: () =>
      phase.uncertainState ||
      phase.failedPrerequisite ||
      phase.unfinishedOperations ||
      setup.fenced?.() === true,
    withdrawn: {
      of: (id: string) => {
        if (withdrawnIds.has(id)) return "trashed" as const;
        const before = trashing.get(id);
        return before === undefined ? undefined : { before };
      },
      admit: async (rows: readonly Item[]) => {
        let bytes = heldBytes();
        let notedBytes =
          Buffer.byteLength(JSON.stringify(Object.fromEntries(ownTombstones))) -
          2;
        const admitted: Item[] = [];
        let changed = false;
        let full = false;
        for (const row of rows) {
          if (purgesLeft === 0) break;
          const binned = row.state === "trashed";
          const named = binned
            ? withdrawnIds.has(row.id)
            : trashing.get(row.id) === row.updated_at;
          const cost = named
            ? 0
            : Buffer.byteLength(
                binned
                  ? `${JSON.stringify(row.id)},`
                  : `${JSON.stringify(row.id)}:${JSON.stringify(row.updated_at)},`,
              );
          if (
            bytes + cost > withdrawnBytes &&
            bytes - notedBytes + cost <= withdrawnBytes
          ) {
            const left = roomFor(bytes, cost);
            notedBytes -= bytes - left;
            bytes = left;
          }
          if (bytes + cost > withdrawnBytes) {
            full = true;
            continue;
          }
          bytes += cost;
          purgesLeft -= 1;
          admitted.push(row);
          if (named) continue;
          changed = true;
          if (binned) {
            withdrawnIds.add(row.id);
            trashing.delete(row.id);
          } else {
            withdrawnIds.delete(row.id);
            trashing.set(row.id, row.updated_at);
          }
        }
        const waiting = rows.length - admitted.length;
        if (waiting > 0) {
          purgesWaiting += waiting;
          raised.set(
            "purges-waiting",
            full
              ? `${String(purgesWaiting)} rows the vendor withdrew wait for a later run, since the state has no room to name more rows being purged; a row someone else changed or restored keeps its name there until it is purged or the vendor sends it again`
              : `${String(purgesWaiting)} rows the vendor withdrew wait for a later run, since a run purges at most ${String(purgesPerRun)}`,
          );
        }
        if (changed) await saveOutbound();
        return admitted;
      },
      sending: async (row: Item) => {
        if (trashing.get(row.id) === row.updated_at) return;
        withdrawnIds.delete(row.id);
        trashing.set(row.id, row.updated_at);
        await saveOutbound();
      },
      trashed: (id: string) => {
        withdrawnIds.add(id);
        trashing.delete(id);
      },
      unsent: (id: string) => {
        trashing.delete(id);
      },
      drop: (id: string) => {
        withdrawnIds.delete(id);
        trashing.delete(id);
      },
    },
    ownTombstones: {
      has: (type: string, key: string, purgedAt: string) => {
        const left = ownTombstones.get(`${type}\n${key}`);
        return left !== undefined && Date.parse(left) === Date.parse(purgedAt);
      },
      cleared: (type: string, keys: readonly string[]) => {
        for (const key of keys) ownTombstones.delete(`${type}\n${key}`);
      },
    },
    buriedSince: (type: string, keys: readonly string[]) =>
      buried.since(type, keys),
    buried: (type: string, key: string, since: string) => {
      buried.note(type, key, since);
    },
    renamed: (own: string, link: string) => {
      onTargets.get(own)?.set(link, true);
    },
    movedOn: (own: string, from: readonly string[], to: string) => {
      const { link } = lane(own).spec;
      for (const id of noteMovedOn(own, from, to)) {
        const agreement = store.get(id);
        if (link !== undefined && agreement?.link !== undefined)
          store.set(id, agreedUnder(agreement, link, to));
      }
    },
    leftUnder: (own: string, links: readonly string[]) =>
      isUnder.get(own)?.(links) === true,
    parts: async (host: Item) => {
      const ids = new Set<string>();
      const types = new Set<string>();
      for (const kind of connector.connections ?? []) {
        if (kind.cascade_on_delete !== "with-hosts") continue;
        // The server takes a `with-hosts` edge's source with its target.
        const wire = wireOf(kind.id);
        const [hosts, parts] = wire.inbound
          ? [kind.from_type_constraints, kind.to_type_constraints]
          : [kind.to_type_constraints, kind.from_type_constraints];
        if (hosts !== undefined && !hosts.includes(host.type)) continue;
        for (const edge of await setup.marfa.edgesInto(host.id, wire.edge)) {
          ids.add(edge.from_id);
          for (const type of parts ?? lanes.keys()) types.add(type);
        }
      }
      const parts: Item[] = [];
      for (const type of types) {
        if (ids.size === 0) break;
        const lane = lanes.get(type);
        if (lane === undefined || lane.spec.off !== undefined) continue;
        const found = await setup.marfa.lookup(type, { ids: [...ids] });
        parts.push(...found.data.filter((item) => ids.delete(item.id)));
      }
      return parts;
    },
    purged: async (purges: readonly Purged[]) => {
      const byType = new Map<string, Item[]>();
      for (const { row, parts } of purges)
        for (const one of [row, ...parts])
          byType.set(one.type, [...(byType.get(one.type) ?? []), one]);
      const left = new Map<string, OwnTombstone>();
      for (const [type, items] of byType) {
        const found = await lanes.get(type)?.rows.tombstonesOf(items);
        for (const [id, tombstone] of found ?? []) left.set(id, tombstone);
      }
      // The oldest go first when the state is full, and a part comes back
      // only once its host does, so a host's is noted after its parts'.
      noteOwn(
        purges.flatMap(({ row, parts }) =>
          [...parts, row].flatMap((one) => {
            const tombstone = left.get(one.id);
            return tombstone === undefined ? [] : [tombstone];
          }),
        ),
      );
    },
  };
  // Those the vendor knew under one of these links go by another there now.
  // Answers the rows agreed under one.
  const noteMovedOn = (
    own: string,
    from: readonly string[],
    to: string,
  ): string[] => {
    const target = applied.plan?.kinds.get(own)?.target;
    const types = leftRows.get(own) ?? {};
    for (const [type, left] of Object.entries(types))
      if (type !== target) types[type] = relinkedTo(left, from, to);
    behindKeys.get(own)?.add(to);
    const ids = from.flatMap((link) => {
      const key = `${own}\n${link}`;
      const under = agreedThere.get(key) ?? [];
      agreedThere.delete(key);
      return under;
    });
    agreeThere(own, to, ids);
    return ids;
  };
  const lanes = new Map(
    [...specs.values()].map((spec) => [
      spec.type,
      {
        spec,
        rows: new Rows(
          setup.marfa,
          spec,
          store,
          setup.signal,
          hooks,
          setup.keyId,
          ownKeys,
          ownerLinks,
        ),
      },
    ]),
  );
  for (const one of connector.retired ?? []) {
    if (
      !lanes.has(one.type) ||
      !(connector.connections ?? []).some((kind) => kind.id === one.connection)
    ) {
      throw new Error(
        `the connector retires ${one.connection} on ${one.type}, which it does not declare`,
      );
    }
  }
  for (const id of connector.symmetric ?? []) {
    const kind = connector.connections?.find((one) => one.id === id);
    const [from, to] = [kind?.from_type_constraints, kind?.to_type_constraints];
    if (
      kind?.cardinality !== "many-to-many" ||
      wireOf(id).inbound ||
      takesPosition(kind) ||
      !isDeepStrictEqual(new Set(from), new Set(to))
    )
      throw new Error(
        `the connector names ${id} as symmetric, which it does not declare as many-to-many between the same types and without a position`,
      );
  }
  for (const list of ["onePlace", "timedMoves"] as const)
    for (const id of connector[list] ?? [])
      if (connector.connections?.some((one) => one.id === id) !== true)
        throw new Error(
          `the connector names ${id} in ${list}, which it does not declare`,
        );
  const connections = new Connections(
    setup.marfa,
    new Map((connector.connections ?? []).map((kind) => [kind.id, kind])),
    lanes,
    store,
    hooks,
    setup.signal,
    new Set(
      (connector.retired ?? []).map((one) => `${one.type} ${one.connection}`),
    ),
    trigger === "schedule",
    new Set(connector.symmetric),
    new Set(connector.onePlace),
    new Set(connector.timedMoves),
  );
  const lane = (type: string): { spec: Spec; rows: Rows } => {
    const found = lanes.get(type);
    if (found === undefined) {
      throw new Error(`the connector declares no type ${type}`);
    }
    return found;
  };
  const drops: RunContext<E>["drops"] = (type, connection) => {
    const { spec } = lane(type);
    if (spec.unfit?.has(connection) === true) return true;
    if (!spec.connections.has(connection))
      throw new Error(`${type} declares no connection ${connection}`);
    const ends =
      connector.connections?.find((kind) => kind.id === connection)
        ?.to_type_constraints ?? [];
    return off(type) || (ends.length > 0 && ends.every(off));
  };
  const inLane = (
    id: string,
  ): { item: Item; spec: Spec; rows: Rows } | undefined => {
    for (const { spec, rows } of lanes.values()) {
      if (spec.off !== undefined) continue;
      const item = rows.known(id) ?? rows.waiting(id);
      if (item !== undefined) return { item, spec: forRow(spec, item), rows };
    }
    return undefined;
  };
  const asked = new Set<string>();
  const fetchRows = async (ids: Iterable<string>): Promise<void> => {
    const fresh = [...new Set(ids)].filter(
      (id) => !asked.has(id) && inLane(id) === undefined,
    );
    if (fresh.length === 0) return;
    const [first] = specs.keys();
    if (first === undefined) return;
    const found = await setup.marfa.lookup(first, { ids: fresh });
    for (const id of fresh) asked.add(id);
    for (const item of found.data) lanes.get(item.type)?.rows.adopt(item);
  };
  const currentItem = async (
    type: string,
    id: string,
  ): Promise<Item | undefined> => {
    const { data } = await setup.marfa.lookup(type, { ids: [id] });
    const item = data.find((one) => one.id === id);
    return item !== undefined && isWaiting(id)
      ? lanes.get(item.type)?.rows.underAgreed(item)
      : item;
  };
  const find = async (
    id: string,
  ): Promise<{ item: Item; spec: Spec; rows: Rows } | undefined> => {
    await fetchRows([id]);
    const found = inLane(id);
    if (found?.spec.policy !== undefined) {
      const fresh = await currentItem(found.spec.type, id);
      if (fresh?.type !== found.spec.type) return undefined;
      found.rows.adopt(fresh);
      return inLane(id);
    }
    return found;
  };
  const settlePurge = async (
    kind: Spec,
    item: Item,
    answered: Entry | undefined,
  ): Promise<void> => {
    const until = instant(answered?.changed_at);
    if (until === undefined) return;
    const link = lane(kind.type).rows.linkOf(item.properties);
    // Marfa settles none on a type that the kind has left.
    if (isWaiting(item.id)) {
      const key = kind.link === undefined ? item.source_id : link;
      if (key !== undefined) buried.note(kind.type, key, until);
      return;
    }
    if (link !== undefined) {
      if (buried.since(kind.type, [link]) !== undefined)
        buried.note(kind.type, link, until);
      await setup.marfa.settleTombstones(kind.type, { links: [link] }, until);
    }
    if (item.source === kind.source && item.source_id !== undefined) {
      await setup.marfa.settleTombstones(
        kind.type,
        { source: kind.source, source_ids: [item.source_id] },
        until,
      );
    }
  };
  const movedByKit = ({ state_writer: writer }: Item): boolean =>
    writer?.kind === "key" && ownKeys.includes(writer.id);
  const isRevived = async (item: Item): Promise<boolean> => {
    const found = await setup.marfa.item(item.id, true);
    return found !== undefined && movedByKit(found);
  };
  const fromRead = new Map<string, unknown>();
  const state: State = {
    get: (key) => draft[key],
    set: (key, value) => {
      draft[key] = value;
      fromRead.delete(key);
    },
    setFromRead: (key, value) => {
      draft[key] = value;
      fromRead.set(key, value);
    },
  };
  const log: Log = {
    info: (message) => {
      logger.info(message);
    },
    warn: (message) => {
      logger.warn(message);
    },
    condition: (key, message) => raised.set(key, message),
    unreached: ({ keys = [], prefixes = [], exceptKeys = [] }) => {
      for (const key of keys) unreachedKeys.add(key);
      unreachedBatches.push({
        prefixes: [...prefixes],
        exceptKeys: [...exceptKeys],
      });
    },
  };
  const holds = new Holds({
    connector: connector.name,
    vendor: connector.sourceName ?? connector.title ?? connector.name,
    settings: connector.settings ?? [],
    env,
    archiving: new Map(
      connector.types
        .filter((kind) => kind.holdArchives === true)
        .map((kind) => [kind.type.id, kind.type.label ?? kind.type.id]),
    ),
    stored,
    info: (message) => {
      logger.info(message);
    },
    condition: (key, message) => raised.set(key, message),
    conditionCap,
  });
  // Asked while the mapping still opens the target: once it names another,
  // Marfa answers nothing of the rows there. A count stands until something
  // changes.
  const countOnTargets = async (): Promise<void> => {
    const wrote = setup.marfa.writes !== writesBefore;
    const ended = failure === undefined && !setup.signal.aborted;
    const quiet =
      !wrote && read !== undefined && !read.resync && read.rows.size === 0;
    const on = [...(applied.plan?.kinds.values() ?? [])].filter(
      ({ off, own, target }) =>
        off === undefined &&
        target !== own &&
        !(quiet && stored.onTypes?.[own]?.[target]?.live !== undefined),
    );
    if (on.length === 0 || (!ended && !wrote)) return;
    const counts = async (state: string): Promise<Record<string, number>> => {
      const all: Record<string, number> = {};
      for (let at = 0; at < on.length; at += countedAtOnce)
        Object.assign(
          all,
          await setup.marfa.countRows(
            on.slice(at, at + countedAtOnce).map(({ target }) => target),
            connector.source,
            state,
          ),
        );
      return all;
    };
    let live: Record<string, number> | undefined;
    let binned: Record<string, number> = {};
    if (ended)
      try {
        binned = await counts("trashed");
        live = await counts("active,archived");
      } catch (error) {
        logger.info(
          `the rows on each target could not be counted: ${describe(error)}`,
        );
      }
    for (const { own, target } of on)
      onTypes[own] = {
        ...onTypes[own],
        [target]: {
          ...(live !== undefined && { live: live[target] ?? 0 }),
          binned: binned[target] ?? 0,
        },
      };
  };
  let hints: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  const secret = (value: string): void => {
    keepSecret(logger, value);
  };
  // A kind that is off writes nothing, so a connector that reads by delta
  // reads it whole once it is on again.
  const written: RunContext<E>["written"] = (type) => {
    const { spec } = lane(type);
    if (spec.off !== undefined) return [];
    const fields = spec.fields.filter((field) => !field.startsWith("@"));
    return [
      ...fields,
      ...(spec.fieldMap === undefined ? [] : [spec.fieldMap.mark]),
      ...writtenMarks(spec.tags),
      ...(stored.rejoined?.[type] === undefined
        ? []
        : [`@rejoined:${String(stored.rejoined[type])}`]),
    ];
  };
  const off = (type: string): boolean => lane(type).spec.off !== undefined;
  const accessToken: RunContext<E>["accessToken"] = async () => {
    check();
    const held = await accessTokenOf(
      setup.marfa,
      setup.connectorId,
      setup.signal,
      () => setup.clock.now(),
    );
    secret(held.token);
    return held;
  };
  const pendingOutbound: RunContext<E>["pendingOutbound"] = () =>
    [...outbound.values()]
      .filter((record) => record.rejected === undefined)
      .map((record) => ({
        ...publicIntent(record),
        ...(suspendedOutbound.has(record.change.item.id) && {
          suspended: true as const,
        }),
      }));
  const waitUntil: RunContext<E>["waitUntil"] = async (retryAt) => {
    check();
    const delay = new Unreachable("vendor rate limit", { retryAt });
    rememberVendorRetry(delay);
    phase.rootInFlight += 1;
    try {
      await unscoped(saveOutbound);
      for (;;) {
        check();
        if (acknowledged.outboundRetryAt !== outboundRetryAt) {
          await unscoped(saveOutbound);
          continue;
        }
        const left =
          outboundRetryAt === undefined
            ? 0
            : Date.parse(outboundRetryAt) - clock.now().getTime();
        if (left > 0) {
          await clock.sleep(left, setup.signal);
          continue;
        }
        const cleared = await unscoped(async () => {
          if (
            outboundRetryAt !== undefined &&
            Date.parse(outboundRetryAt) > clock.now().getTime()
          )
            return false;
          outboundRetryAt = undefined;
          await saveOutbound();
          return true;
        });
        if (cleared && outboundRetryAt === undefined) return;
      }
    } finally {
      phase.rootInFlight -= 1;
    }
  };
  const tableWriter = new Tables({
    marfa: setup.marfa,
    declared: (type) =>
      connector.types.find((kind) => kind.type.id === type)?.type,
    narrowed: (type, table) =>
      off(type) || setup.narrowed?.tables.get(type)?.includes(table) === true,
    find: async (type, key) => {
      const { spec } = lane(type);
      if (spec.off !== undefined) return undefined;
      const found = await setup.marfa.lookup(
        type,
        spec.link !== undefined
          ? { links: [key] }
          : { source: spec.source, source_ids: [key] },
      );
      return found.data.find((item) => item.type === type);
    },
    check,
    condition: (key, message) => raised.set(key, message),
  });
  const tablesIn = (
    run: <T>(work: () => Promise<T>) => Promise<T>,
  ): RunContext<E>["tables"] => ({
    put: (...args) => run(() => tableWriter.put(...args)),
    patch: (...args) => run(() => tableWriter.patch(...args)),
    remove: (...args) => run(() => tableWriter.remove(...args)),
    replace: (...args) => run(() => tableWriter.replace(...args)),
    read: (...args) => run(() => tableWriter.read(...args)),
  });
  type Unread = Pick<Item, "properties">;
  type NamesUnread = (row: Unread, link: string) => boolean;
  const unreadRows = new Map<string, NamesUnread[]>();
  const unread: RunContext<E>["unread"] = (type, which = () => true) => {
    const { spec } = lane(type);
    let names: NamesUnread;
    if (typeof which === "function") names = which;
    else {
      const keys = new Set(which);
      names = (_, link) => keys.has(link);
    }
    unreadRows.set(spec.type, [...(unreadRows.get(spec.type) ?? []), names]);
  };
  const isUnread = (type: string, row: Unread, link = ""): boolean =>
    unreadRows.get(type)?.some((names) => names(row, link)) === true;
  // What this run found at the vendor, whether or not it handed it over.
  const foundRows = new Map<string, Set<string>>();
  const stillThere: RunContext<E>["stillThere"] = (type, keys) => {
    const { spec } = lane(type);
    const found = foundRows.get(spec.type) ?? new Set();
    foundRows.set(spec.type, found);
    for (const key of keys) {
      found.add(key);
      holds.stillThere(spec.type, [key]);
    }
  };
  const archivesHeld: RunContext<E>["archivesHeld"] = (type, keys) => {
    const { spec } = lane(type);
    return new Set(keys.filter((key) => holds.archives(spec.type, key)));
  };
  const leftUnread = (type: string, id: string): boolean => {
    const { rows } = lane(type);
    const row = rows.known(id) ?? { properties: {} };
    return !rows.reached.has(id) && isUnread(type, row, store.get(id)?.link);
  };
  const unsentRows = async (): Promise<
    ReadonlyMap<string, ReadonlySet<string>>
  > => {
    const tagged = new Set([
      ...loggedTags().keys(),
      ...waitingIds.filter((id) => store.get(id)?.tags?.due === true),
    ]);
    await store.fetch(tagged);
    const ids = new Set([
      ...(await carriedNow()).filter((id) => {
        const agreement = store.get(id);
        const waits =
          agreement?.state === "trashed" && inLane(id)?.item.state === "trashed"
            ? agreement.waiting?.[stateKey]
            : agreement?.waiting;
        return waits !== undefined || refusedOutbound.has(id);
      }),
      ...waitingIds.filter((id) => holdsSent(store.get(id))),
    ]);
    const reads = await setup.marfa.taggedMany(
      [...tagged].filter((id) => !ids.has(id)),
    );
    for (const [id, now] of reads) {
      const choice = lanes.get(now.item.type)?.spec.tags;
      if (
        choice?.sends === true &&
        tagsChanged(now, choice, store.get(id)?.tags)
      )
        ids.add(id);
    }
    const links = new Map<string, Set<string>>();
    for (const id of ids) {
      const link = store.get(id)?.link;
      const found = link === undefined ? undefined : await find(id);
      if (link === undefined || found === undefined) continue;
      const { type, twoWay } = found.spec;
      if (!twoWay || lane(type).rows.reached.has(id)) continue;
      links.set(type, (links.get(type) ?? new Set()).add(link));
    }
    return links;
  };
  const waitingOf: RunContext<E>["waiting"] = (type) =>
    off(type)
      ? []
      : aside
          .list()
          .filter((row) => row.type === type)
          .map((row) => shownWaiting(row, lane(type).spec.link));
  // Each page takes its own turn, so the caller may write between two.
  const heldPagesIn =
    (
      turn: <T>(work: () => Promise<T>) => Promise<T>,
    ): RunContext<E>["heldPages"] =>
    (type, options) => ({
      async *[Symbol.asyncIterator]() {
        const pages = heldPages(type, options);
        for (;;) {
          const page = await turn(() => pages.next());
          if (page.done === true) return;
          yield page.value;
        }
      },
    });
  const context: RunContext<E> = {
    waitUntil,
    accessToken,
    pendingOutbound,
    env,
    signal: setup.signal,
    state,
    log,
    secret,
    get hints() {
      return hints;
    },
    scheduled: trigger === "schedule",
    unsent: () => unscoped(unsentRows),
    unread,
    stillThere,
    archivesHeld,
    forScope: (name) => {
      if (name.length === 0) throw new Error("a scope needs a name");
      const scope: Scope = scopes.get(name) ?? {
        name,
        ids: new Set<string>(),
      };
      scopes.set(name, scope);
      const scoped: ScopedRunContext<E> = {
        waitUntil,
        accessToken,
        pendingOutbound,
        env,
        signal: setup.signal,
        log,
        secret,
        get hints() {
          return hints;
        },
        scheduled: trigger === "schedule",
        unsent: () => serial(scope, unsentRows),
        unread,
        stillThere,
        archivesHeld,
        state: {
          get: (key) =>
            Object.hasOwn(acknowledged.state, key)
              ? structuredClone(acknowledged.state[key])
              : undefined,
          checkpoint: (key, value) =>
            serial(scope, () => checkpoint(scope, key, value)),
        },
        upsert: (type, entries, options) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () =>
                upsertRows(type, entries, {
                  refusedAlike:
                    options?.page === true
                      ? ({ message }) => (scope.refusal ??= message)
                      : undefined,
                }),
              ),
        archive: (type, keys, options) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () => archiveRows(type, keys, options)),
        purge: (type, keys) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () => purgeRows(type, keys)),
        waiting: waitingOf,
        derive: (type, keys, values, options) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () => derive(type, keys, values, options)),
        linked: (...args) => serial(scope, () => linked(...args)),
        linkedEach: (...args) => serial(scope, () => linkedEach(...args)),
        drops,
        known: (type, keys) => serial(scope, () => known(type, keys)),
        held: (type, options) => serial(scope, () => heldRows(type, options)),
        heldPages: heldPagesIn((work) => serial(scope, work)),
        inspect: (type, by) => serial(scope, () => inspect(type, by)),
        written,
        tables: tablesIn((work) => serial(scope, work)),
      };
      return scoped;
    },
    upsert: (type, entries) =>
      off(type) ? Promise.resolve() : unscoped(() => upsertRows(type, entries)),
    archive: (type, keys, options) =>
      off(type)
        ? Promise.resolve()
        : unscoped(() => archiveRows(type, keys, options)),
    purge: (type, keys) =>
      off(type) ? Promise.resolve() : unscoped(() => purgeRows(type, keys)),
    waiting: waitingOf,
    derive: (type, keys, values, options) =>
      off(type)
        ? Promise.resolve()
        : unscoped(() => derive(type, keys, values, options)),
    linked: (...args) => unscoped(() => linked(...args)),
    linkedEach: (...args) => unscoped(() => linkedEach(...args)),
    drops,
    known: (type, keys) => unscoped(() => known(type, keys)),
    held: (type, options) => unscoped(() => heldRows(type, options)),
    heldPages: heldPagesIn(unscoped),
    inspect: (type, by) => unscoped(() => inspect(type, by)),
    written,
    tables: tablesIn(unscoped),
  };
  // A kind that holds its archives keeps them until the run has read the
  // vendor, and an entry the vendor sends again is not among them.
  const sentArchived = new Map<string, Set<string>>();
  const upsertRows = (
    type: string,
    entries: readonly Entry[],
    how: Parameters<Rows["upsert"]>[1] = {},
  ) => {
    const { rows, spec } = lane(type);
    if (!retrying)
      for (const entry of entries)
        for (const row of aside.replacedBy(type, entry, linkIn(type, entry)))
          handed.add(rowKey(row));
    if (spec.archived !== undefined || holds.holdsArchives(type)) {
      const archived = sentArchived.get(type) ?? new Set<string>();
      sentArchived.set(type, archived);
      const sent: string[] = [];
      for (const entry of entries) {
        const key =
          spec.link === undefined
            ? entry.source_id
            : rows.linkOf(cleaned(entry.properties));
        if (key === undefined) continue;
        sent.push(key);
        if (spec.archived?.(entry.properties) === true) archived.add(key);
        else archived.delete(key);
      }
      holds.sent(type, sent);
    }
    return rows.upsert(entries, how);
  };
  const derive: RunContext<E>["derive"] = async (
    type,
    keys,
    values,
    options,
  ) => {
    // Spared the limit's refusal: a run does not fail for a derived field, such
    // as a thumbnail, that the connector makes again.
    await setup.marfa.spare(() =>
      lane(type).rows.derive(keys, values, options?.when),
    );
    aside.derive(type, keys, values, options?.when);
  };
  // A vendor that no longer holds a row is done with it, whether or not it ever
  // reached Marfa. One this run read as archived is still the vendor's.
  const letGoOfKeys = (
    type: string,
    named: readonly string[],
    along: ReadonlySet<string> = parts.archived,
  ): void => {
    const { rows } = lane(type);
    const keys = new Set(
      named.filter(
        (key) =>
          rows.archivable?.has(key) !== false &&
          sentArchived.get(type)?.has(key) !== true,
      ),
    );
    // One that waited may have reached Marfa another way since it was looked up.
    rows.askAgain(
      aside
        .list()
        .filter((row) => row.type === type && keys.has(keyOf(row)))
        .map(keyOf),
    );
    aside.letGo({ type, keys, parts: along });
  };
  // What a person put in the bin or purged, which the connector is not told of
  // for a kind it only reads.
  const letGoOfBinned = async (): Promise<void> => {
    for (const type of new Set(aside.list().map((row) => row.type))) {
      const rows = aside.list().filter((row) => row.type === type);
      const purged = new Set(
        await lane(type).rows.purgedOf(
          rows.flatMap(({ entry }) => entry ?? []),
        ),
      );
      aside.letGo({
        type,
        keys: new Set(
          rows.filter(({ sourceId }) => purged.has(sourceId)).map(keyOf),
        ),
        parts: parts.binned,
      });
    }
    const whole = new Set<string>();
    const asked = new Map<string, Set<string>>();
    const ask = (type: string, key: string): void => {
      asked.set(type, (asked.get(type) ?? new Set()).add(key));
    };
    for (const row of aside.list()) {
      if (row.entry === undefined) ask(row.type, keyOf(row));
      else whole.add(rowKey({ type: row.type, sourceId: keyOf(row) }));
      for (const [id, hosts] of Object.entries(row.entry?.connections ?? {}))
        if (parts.binned.has(id))
          for (const host of hosts) ask(host.type, host.id);
    }
    for (const [type, keys] of asked) {
      if (!lanes.has(type) || off(type)) continue;
      const { trashed, purged } = await lane(type).rows.binned([...keys]);
      aside.letGo({
        type,
        // The vendor changed one that still waits whole since its purge.
        keys: new Set([
          ...trashed,
          ...purged.filter(
            (key) => !whole.has(rowKey({ type, sourceId: key })),
          ),
        ]),
        parts: parts.binned,
      });
    }
  };
  // An entry that leaves a field out says the vendor holds none.
  const wholeAgain = async (
    type: string,
    rows: readonly WaitingRow[],
  ): Promise<Entry[]> => {
    const values = await lane(type).rows.valuesOf(
      rows.filter(({ carried }) => carried !== undefined).map(keyOf),
    );
    return rows.flatMap((row) => {
      const { entry, carried = [] } = row;
      if (entry === undefined) return [];
      const held = values.get(keyOf(row));
      const properties: Record<string, unknown> = { ...entry.properties };
      for (const field of carried) properties[field] = held?.[field];
      return { ...entry, properties };
    });
  };
  // Run once the vendor is read, so what it says now goes before what waits. A
  // run for deliveries retries only what they named: it cannot tell whether the
  // vendor deleted the rest.
  const retryWaiting = async (): Promise<void> => {
    aside.letGo({ off: (type) => !specs.has(type) || off(type) });
    await letGoOfBinned();
    const again = new Map<string, WaitingRow[]>();
    for (const row of aside.list())
      if (
        row.entry !== undefined &&
        !handed.has(rowKey(row)) &&
        lane(row.type).rows.archivable?.has(keyOf(row)) !== false &&
        !holds.archives(row.type, keyOf(row)) &&
        !hangsFrom(row, parts.archived, (host) =>
          holds.archives(host.type, host.id),
        )
      )
        again.set(row.type, [...(again.get(row.type) ?? []), row]);
    retrying = true;
    try {
      for (const [type, rows] of again) {
        const { reached } = lane(type).rows;
        const read = new Set(reached);
        const entries = await wholeAgain(type, rows);
        await upsertRows(type, entries, {
          again: new Map(
            rows.map(({ sourceId, carried = [] }) => [sourceId, carried]),
          ),
        });
        const still = new Set(waitingOf(type).map(({ key }) => key));
        const archived = [...(sentArchived.get(type) ?? [])].filter(
          (key) =>
            !still.has(key) &&
            entries.some(
              (entry) => (linkIn(type, entry) ?? entry.source_id) === key,
            ),
        );
        if (archived.length > 0) await lane(type).rows.archive(archived);
        // The vendor may have changed the row since it said what is retried.
        for (const id of reached) if (!read.has(id)) reached.delete(id);
      }
    } finally {
      retrying = false;
    }
  };
  // A kind that holds its archives counts every one this run reports among the
  // rows a run for deliveries may archive. What goes to `archive` at once is an
  // archive the vendor keeps itself, or a key that run did not read, which it
  // refuses.
  const archiveRows = async (
    type: string,
    keys: readonly string[],
    options?: ArchiveOptions,
  ) => {
    const { rows } = lane(type);
    if (!holds.holdsArchives(type) || options?.confirmed === true) {
      letGoOfKeys(type, keys);
      return rows.archive(keys);
    }
    const named = [...new Set(keys)];
    const covered = named.filter(
      (key) =>
        (rows.archivable === undefined || rows.archivable.has(key)) &&
        sentArchived.get(type)?.has(key) !== true,
    );
    const coveredSet = new Set(covered);
    const now = named.filter((key) => !coveredSet.has(key));
    // One that never reached Marfa is not counted or kept, so nothing else
    // would settle it. The rest wait with their archives.
    const waits = new Set(waitingOf(type).map(({ key }) => key));
    const asked = covered.filter((key) => waits.has(key));
    if (asked.length > 0) {
      rows.askAgain(asked);
      const { found } = await rows.named(asked);
      letGoOfKeys(
        type,
        asked.filter((key) => !found.has(key)),
      );
    }
    holds.gather(type, covered);
    if (now.length > 0) await rows.archive(now);
  };
  // A kind that holds its archives counts its purges with them once the run
  // has read the vendor; a run for deliveries purges only what it read.
  const purgeRows = async (type: string, keys: readonly string[]) => {
    const { rows } = lane(type);
    letGoOfKeys(type, keys, parts.binned);
    if (!holds.holdsArchives(type)) return rows.purge(keys);
    const named = [...new Set(keys)];
    const unread = named.filter(
      (key) => rows.archivable !== undefined && !rows.archivable.has(key),
    );
    if (unread.length > 0) await rows.purge(unread);
    holds.purge(
      type,
      named.filter((key) => !unread.includes(key)),
    );
  };
  const inspect: RunContext<E>["inspect"] = async (type, by) => {
    const { rows, spec } = lane(type);
    if (spec.off !== undefined) return { items: [], tombstones: [] };
    const found = await setup.marfa.lookup(
      type,
      "links" in by ? by : { source: spec.source, source_ids: by.source_ids },
    );
    return structuredClone({
      items: await rows.answered(found.data),
      tombstones: found.tombstones,
    });
  };
  const known: RunContext<E>["known"] = async (type, keys) => {
    const { rows, spec } = lane(type);
    if (spec.off !== undefined) return new Set<string>();
    const { found } = await rows.named(keys);
    const told = await rows.told([...found.values()]);
    return new Set(
      [...found].filter(([, row]) => told.has(row.id)).map(([key]) => key),
    );
  };
  const linkedEach: RunContext<E>["linkedEach"] = async (
    type,
    connection,
    targets,
    options,
  ) => {
    const { rows } = lane(type);
    if (drops(type, connection) || off(targets.type)) return undefined;
    const refused = waitingOf(type);
    const answer = new Map<string, HeldRows>(
      targets.ids.map((id) => [
        id,
        {
          rows: [],
          waiting: refused.filter((row) =>
            row.connections?.[connection]?.some(
              (one) => one.type === targets.type && one.id === id,
            ),
          ),
        },
      ]),
    );
    const { found: held } = await lane(targets.type).rows.named([
      ...answer.keys(),
    ]);
    if (held.size === 0) return answer;
    const keyOf = new Map([...held].map(([key, row]) => [row.id, key]));
    const found = await setup.marfa.connectedTo(
      type,
      wireOf(connection).edge,
      [...keyOf.keys()],
      wireOf(connection).inbound,
      options?.state,
    );
    const every = [...found.values()].flat();
    const told =
      options?.rows === "all"
        ? new Set(every.map((row) => row.id))
        : await rows.told(every);
    const shown = new Map(
      (await rows.answered(every)).map((row) => [row.id, row]),
    );
    for (const [targetRow, connected] of found) {
      const key = keyOf.get(targetRow);
      if (key === undefined) continue;
      for (const row of connected) {
        if (!told.has(row.id) || row.type !== type) continue;
        const named =
          rows.connecting.get(row.id)?.connections[connection] ??
          answeredConnections.get(row.id)?.[connection];
        if (
          named !== undefined &&
          !named.some((one) => one.type === targets.type && one.id === key)
        )
          continue;
        rows.adopt(row);
        answer.get(key)?.rows.push(structuredClone(shown.get(row.id) ?? row));
      }
    }
    return answer;
  };
  const linked: RunContext<E>["linked"] = async (
    type,
    connection,
    target,
    options,
  ) =>
    (
      await linkedEach(
        type,
        connection,
        { type: target.type, ids: [target.id] },
        options,
      )
    )?.get(target.id);
  const members: PreflightContext<E>["members"] = async (
    connection,
    target,
  ) => {
    if (!connector.connections?.some((kind) => kind.id === connection))
      throw new Error(`the connector declares no connection ${connection}`);
    if (
      [...lanes.values()].some(
        ({ spec }) => spec.unfit?.has(connection) === true,
      )
    )
      return undefined;
    if (off(target.type)) return undefined;
    const host = (await lane(target.type).rows.named([target.id])).found.get(
      target.id,
    );
    if (host === undefined) return [];
    const wire = wireOf(connection);
    const edges = wire.inbound
      ? ((
          await setup.marfa.edgesFrom(
            host.type,
            [host.id],
            new Set([wire.edge]),
          )
        ).get(host.id)?.edges ?? [])
      : await setup.marfa.edgesInto(host.id, wire.edge);
    const placed = new Map(
      edges.map((edge) => [
        wire.inbound ? edge.to_id : edge.from_id,
        positionOn(edge),
      ]),
    );
    const rows = await setup.marfa.taggedMany([...placed.keys()]);
    return [...rows.values()]
      .filter(({ item }) => item.state === "active")
      .map(({ item }) => ({
        item: structuredClone(item),
        position: placed.get(item.id) ?? null,
      }));
  };
  let connectorSources: Promise<ReadonlySet<string> | "unlisted"> | undefined;
  const sourcesConnectorsHold = () =>
    (connectorSources ??= setup.marfa.connectorSources(
      setup.plugin ?? connector.name,
      setup.signal,
    ));
  const connectorHoldsRow = (
    spec: Spec,
    rows: Rows,
    connectors: ReadonlySet<string> | "unlisted",
    row: Item,
  ): boolean => {
    const linked =
      spec.link === undefined || rows.linkOf(row.properties) !== undefined;
    if (!linked) return false;
    if (row.source === spec.source) return true;
    // No list, or the list names this source: it is not known to be the owner's.
    if (connectors === "unlisted" || connectors.has(row.source)) return false;
    // An owner's item on a mapped type counts only where the kind syncs it.
    if (!ownersItem(spec, row)) return true;
    return spec.ownerItems?.sync === true;
  };
  // Whether a row of the type carries its link, or is one the connector wrote.
  const isHeld = (type: string, row: Item, state: "any" | "active") => {
    const { rows, spec } = lane(type);
    return spec.link === undefined ||
      (state === "any" && row.source === spec.source)
      ? row.source === spec.source
      : rows.linkOf(row.properties) !== undefined;
  };
  const listHeld = async (
    type: string,
    options: Parameters<RunContext<E>["held"]>[1],
    most?: number,
    scope: "type" | "connector" = "type",
  ) => {
    const { rows, spec } = lane(type);
    if (spec.off !== undefined) return [];
    const state = options?.state ?? "active";
    const connectors =
      scope === "connector" ? await sourcesConnectorsHold() : undefined;
    // An owner's item is a source no connector holds. A row of another source
    // on the kind's own type stays this connector's. `held` keeps every
    // linked row of the type.
    const connectorHolds = (row: Item): boolean =>
      connectors === undefined
        ? false
        : connectorHoldsRow(spec, rows, connectors, row);
    const wanted = (row: Item) =>
      row.type === type &&
      (spec.ownerItems?.sync === true || !ownersItem(spec, row)) &&
      (state === "any" || row.state === "active") &&
      (scope === "connector"
        ? connectorHolds(row)
        : options?.includeUnlinked === true || isHeld(type, row, state));
    const owned = (row: Item) =>
      spec.otherKind?.(row) === undefined &&
      (forRow(spec, row).owned !== false || !ownersItem(spec, row));
    const found = await setup.marfa.ownRows(
      type,
      state,
      options?.edges === true,
      most === undefined
        ? undefined
        : { most, counts: (row) => wanted(row) && owned(row) },
    );
    const listed = found.filter(wanted);
    // Every row is indexed before any is answered, so an owner's item whose
    // link a row of the connector holds is found whatever the listing order.
    await store.fetch(
      listed.filter((row) => ownersItem(spec, row)).map(({ id }) => id),
    );
    for (const row of listed) {
      // The rows index holds the row as a write reads it, without edges.
      const bare = { ...row };
      delete bare.edges;
      rows.adopt(bare);
    }
    return listed.filter(owned).map((row) => structuredClone(row));
  };
  const heldRows: RunContext<E>["held"] = async (type, options) => ({
    rows: await lane(type).rows.answered(
      await listHeld(type, options, options?.most),
    ),
    waiting: waitingOf(type),
  });
  const heldPages = async function* (
    type: string,
    {
      fields,
      state = "active",
      edges = false,
    }: Parameters<RunContext<E>["heldPages"]>[1],
  ): AsyncGenerator<Item[]> {
    const { rows, spec } = lane(type);
    if (spec.off !== undefined) return;
    for await (const page of setup.marfa.rowPages(type, state, edges)) {
      const held = page.filter(
        (row) =>
          row.type === type &&
          // Whose link an owner's item holds is known only with every row read.
          !ownersItem(spec, row) &&
          isHeld(type, row, state) &&
          spec.otherKind?.(row) === undefined,
      );
      if (held.length > 0) yield rows.shown(held, fields);
    }
  };
  // The rows the connector was handed since more was marked as sent of them.
  const vendorAsked = new Set<string>();
  const alikeLinkOf = (id: string): string | undefined => {
    const record = outbound.get(id);
    const agreement =
      store.get(id) ??
      (record?.confirmationAgreement &&
        agreementIn(record.confirmationAgreement));
    if (agreement !== undefined)
      return isAlike(agreement) ? agreement.alike : undefined;
    const kept = linksHere.get(id) ?? store.purgedLinks.get(id);
    const { link, isAlike: wasAlike } = keptLink(kept ?? "");
    return wasAlike ? link : undefined;
  };
  const leftByLikeness = (id: string, link: string): string =>
    `the item${quoted(link)} at the vendor isn't deleted with ${id}, since the connector linked the two only by what they hold, so it may be one that you made there. If you don't want it, delete it there`;
  const callChange = (change: Change) => {
    if (connector.onChange === undefined)
      throw new Error("no outbound handler");
    const { id } = change.item;
    const alike =
      change.kind === "trashed" || change.kind === "purged"
        ? alikeLinkOf(id)
        : undefined;
    if (alike !== undefined) throw new Declined(leftByLikeness(id, alike));
    vendorAsked.add(change.item.id);
    return connector.onChange(change, watchContext);
  };
  const callRemake = async (change: Change) => {
    if (connector.remake === undefined) throw new Error("no remake handler");
    vendorAsked.add(change.item.id);
    const answer = await connector.remake(change, watchContext);
    if (answer === "gone" && change.withAnother !== true)
      throw new Error("remake answers gone only for a change withAnother");
    return answer;
  };
  // Persistence can yield to a new choice or to a change of row policy.
  const verifyStatus = async (change: Change): Promise<void> => {
    const spec = lane(change.item.type).spec;
    const field = spec.outboundStatusField;
    const { laterRefused } = lane(change.item.type).rows;
    if (
      field === undefined ||
      change.kind === "created" ||
      laterRefused.get(change.item.id)?.values.has(field) === true ||
      store.get(change.item.id)?.newer?.properties[field] !== undefined ||
      !(
        change.changed.has(field) ||
        (change.kind === "restored" &&
          typeof change.item.properties[field] === "string")
      )
    )
      return;
    const live = await currentItem(change.item.type, change.item.id);
    if (
      live?.type !== change.item.type ||
      live.state !== change.item.state ||
      !permitsStatus(forRow(spec, live), live, field) ||
      literalOf(live.properties, field) !==
        literalOf(change.item.properties, field)
    )
      throw new Unreachable(
        `the status of ${change.item.id} changed while preparing the write; its current choice will be checked again`,
      );
  };
  const holdIfMoved = (
    { changed, item, kind, made }: Change,
    now: Entry,
    sends: Iterable<string> = changed,
  ): void => {
    const compared = [...sends].filter((field) => changed.has(field));
    // Of a create left unfinished nothing is agreed, so what it made there
    // would read as the vendor's change.
    if (kind === "created" || made !== undefined || compared.length === 0)
      return;
    const { rows } = lane(item.type);
    rows.agreeDates(now, item);
    const moved = rows.movedIn(now, item, compared).map(namedField);
    if (moved.length > 0)
      throw new Moved(
        `the change made in Marfa to ${item.id} waits, since the vendor changed ${moved.join(", ")} as well and the two could not be settled in this run; the next run settles them`,
        now,
        compared,
      );
  };
  // Once a create is answered, what each try sent says nothing more.
  const settledCreate = ({ kind }: Change, agreement: Agreement): Agreement =>
    kind === "created" ? withoutTries(agreement) : agreement;
  const settleFound = (
    { item, kind }: Change,
    now: Entry,
    starts: Readonly<Record<string, string>> = {},
  ): never => {
    const { id, type } = item;
    const { rows, spec } = lane(type);
    const isRemake = activeOutbound?.operation === "remake";
    if (kind !== "created" && !isRemake)
      throw new Error("settleFound is called only for a create or a remake");
    if (isRemake && outbound.has(id))
      throw new Error("a journaled remake is acknowledged, never settled");
    if (spec.link !== undefined && store.get(id)?.link === undefined)
      throw new Error("settleFound is called only once the row is linked");
    // What a remake is of was agreed before.
    if (!isRemake) {
      // What a journaled create sent, its journal says.
      const before = outbound.has(id) ? store.get(id) : sentBefore.get(id);
      rows.agreeFound(id, now, starts, before);
      const agreement = store.get(id);
      if (agreement !== undefined)
        store.set(id, connections.unknownAtVendor(spec, agreement));
      sentBefore.delete(id);
    }
    unanswered.settle(id);
    throw new Moved(
      `the vendor already has ${id} from a create that got no answer, and what changed since could not be settled in this run; the next run settles it`,
      now,
      spec.fields,
    );
  };
  const unkeptText = (id: string, named: readonly string[]): string =>
    `the vendor changed ${named.map(namedField).join(", ")} of ${id} just before it went to the bin, and Marfa has no room to keep that for a restore, so the item stays at the vendor. To delete it, restore it, let a run bring the change to Marfa, and delete it again`;
  interface News {
    readonly named: readonly string[];
    // The row's agreement with it, or none where that has no room for it.
    readonly kept: Agreement | undefined;
  }
  const withoutMove = (agreement: Agreement): Agreement => {
    const { movedOn, ...newer } = agreement.newer ?? { properties: {} };
    if (movedOn === undefined) return agreement;
    const next = { ...agreement, newer };
    if (Object.keys({ ...newer.properties, ...newer.connections }).length === 0)
      Reflect.deleteProperty(next, "newer");
    return next;
  };
  // Without `theirs`, and then `movedOn`, where it has no room for that beside what
  // a restore adds.
  const withRoom = (agreement: Agreement): Agreement | undefined => {
    const next = { ...agreement };
    if (!fits(next, restoreBytes)) Reflect.deleteProperty(next, "theirs");
    return [next, withoutMove(next)].find(
      (one) =>
        Buffer.byteLength(JSON.stringify([one.beforeTrash, one.newer])) <=
          beforeTrashBytes && fits(one, restoreBytes),
    );
  };
  // What an entry holds that is newer than what the two sides agreed on the row:
  // nothing, what a restore is to have of it, or more than the row has room for.
  // Whichever reading brings it, this alone decides whether a delete may go.
  const newsOf = async (
    { item, spec, rows }: { item: Item; spec: Spec; rows: Rows },
    agreement: Agreement,
    entry: Entry,
  ): Promise<News> => {
    const { source_id } = entry;
    const isBehind = rows.isBehind(agreement, item, entry);
    const now = isBehind
      ? { source_id, properties: {}, keep: spec.fields }
      : entry;
    const { newer } = agreement;
    const properties = rows.newerOf(item, agreement, now);
    const movedOn = isBehind
      ? newer?.movedOn
      : rows.movedOnIn(item, agreement, now);
    const connected = {
      ...without(
        newer?.connections,
        new Set(Object.keys(now.connections ?? {})),
      ),
      ...(await connections.newerOf(item, spec, agreement, now.connections)),
    };
    const { named: tagged, tags = agreement.tags } =
      spec.tags === undefined
        ? { named: [] }
        : newerTags(spec.tags, agreement.tags, now);
    const named = [
      ...Object.keys(properties),
      ...tagged,
      ...Object.keys(connected),
    ];
    const changedAt =
      now.changed_at ??
      (isDeepStrictEqual(properties, newer?.properties)
        ? newer?.changed_at
        : undefined);
    const kept: Agreement = {
      ...agreement,
      ...((named.length > 0 ||
        movedOn !== undefined ||
        newer !== undefined) && {
        newer: {
          properties,
          ...(changedAt !== undefined && { changed_at: changedAt }),
          ...(movedOn !== undefined && { movedOn }),
          ...(Object.keys(connected).length > 0 && { connections: connected }),
        },
      }),
      ...(tags !== undefined && { tags }),
    };
    const roomy =
      named.length === 0 && movedOn === undefined ? kept : withRoom(kept);
    return {
      named,
      kept: roomy ?? (named.length === 0 ? withoutMove(kept) : undefined),
    };
  };
  // The trashes whose delete would take what the vendor changed and a restore
  // couldn't bring back.
  const unkept = new Set<string>();
  const keepUnwritten = async (told: readonly Unwritten[]): Promise<void> => {
    await connections.know(told.map(({ given }) => given));
    const noted: string[] = [];
    for (const { row, given, isTold, isKept } of told) {
      const { id } = row;
      const found = inLane(id);
      const agreement = store.get(id);
      if (found === undefined || agreement === undefined) continue;
      const news = await newsOf(found, agreement, given);
      if (!isKept) {
        if (isTold || !isDeepStrictEqual(news.kept, agreement))
          store.set(id, {
            ...agreement,
            missed: (stored.rejoined?.[found.spec.type] ?? 0) + 1,
          });
        continue;
      }
      const kept = news.kept ?? { ...agreement, newer: { properties: {} } };
      const isCascaded = agreement.stateBy === "cascade";
      if (
        !isDeepStrictEqual(kept, agreement) ||
        (isTold && agreement.doubted !== true)
      ) {
        store.set(id, {
          ...(isCascaded ? kept : stateEdited(kept, row)),
          doubted: true,
        });
        noted.push(id);
      }
      if (news.kept !== undefined) continue;
      hooks.inboundRefused();
      found.rows.held += 1;
      const over = (isCascaded ? row.trashed_with : undefined) ?? id;
      unkept.add(over);
      const change = await trashOf(over);
      if (change !== undefined)
        refuse(over, change, new Refused(unkeptText(id, news.named)));
    }
    await store.keep(noted, check);
  };
  // Settles with the vendor's item what `holdIfMoved` found, as a read of it
  // would, and answers whether the rest of the row's change may go.
  const settleCompared = async (
    item: Item,
    { now, compared }: Moved,
  ): Promise<boolean> => {
    const { rows } = lane(item.type);
    const settled = await rows.settleCompared(now, item.id, compared);
    if (settled.length > 0) {
      aside.told(rowOf(item), {
        change: { kind: "updated", item, changed: new Set() },
        answer: {
          source_id: now.source_id,
          properties: Object.fromEntries(
            settled.map((field) => [field, now.properties[field]]),
          ),
          ...(now.keep !== undefined && { keep: now.keep }),
          ...(now.changed_at !== undefined && { changed_at: now.changed_at }),
        },
        linkOf: (type, { properties }) => lane(type).rows.linkOf(properties),
      });
      await saveWaiting();
    }
    return !rows.awaitingCopy.has(item.id);
  };
  // One object for preflight and every outbound callback, since a connector
  // keys what preflight approved by it.
  let preflighting = false;
  // The trashes preflight was shown, by row, as each row stands in Marfa now.
  const offered = new Map<string, Item>();
  const offeredPurges = new Set<string>();
  const confirming = new Map<string, ConfirmedDelete>();
  let sendingConfirmed = false;
  const watchContext: PreflightContext<E> = {
    env,
    signal: setup.signal,
    state,
    waitUntil,
    accessToken,
    linked,
    drops,
    placementOf: async (item) => {
      check();
      const spec = lanes.get(item.type)?.spec;
      await store.fetch([item.id]);
      const agreement = store.get(item.id);
      return (
        spec &&
        agreement &&
        (await connections.placementOf(item, spec, agreement))
      );
    },
    members,
    inspect,
    written,
    outbound: {
      get: (id) => {
        const record = outbound.get(id);
        return record === undefined ? undefined : publicIntent(record);
      },
      pending: () =>
        [...outbound.values()]
          .filter(
            ({ acknowledged, rejected }) =>
              !acknowledged && rejected === undefined,
          )
          .map(publicIntent),
      save: async (change, intent) => {
        check();
        if (
          activeOutbound === undefined ||
          digest(captureChange(change)) !==
            digest(captureChange(activeOutbound.change))
        )
          throw new Error("outbound intent must capture the active change");
        if (outboundBusy)
          throw new Error("outbound journal operations must be awaited");
        const agreement = store.get(change.item.id);
        const content = checkedJson({
          change: captureChange(activeOutbound.change),
          request: intent.request,
          baseline: intent.baseline,
          operation: activeOutbound.operation,
          ...(agreement !== undefined && {
            agreement: withoutKept(agreement),
          }),
          ...(activeOutbound.moved !== undefined && {
            moved: activeOutbound.moved,
          }),
        }) as Omit<
          OutboundRecord,
          | "token"
          | "acknowledged"
          | "answer"
          | "confirmationAgreement"
          | "rejected"
        >;
        const token = outboundToken(content);
        const held = outbound.get(change.item.id);
        if (held !== undefined) {
          if (held.token !== token)
            throw new Error("a pending outbound intent cannot be replaced");
          return publicIntent(held);
        }
        const record: OutboundRecord = {
          ...content,
          token,
          acknowledged: false,
        };
        keepRecord(record);
        await saveOutbound();
        await verifyStatus(change);
        return publicIntent(record);
      },
      advance: async (id, token, intent) => {
        check();
        const held = outbound.get(id);
        if (
          activeOutbound?.change.item.id !== id ||
          outboundBusy ||
          held?.token !== token ||
          held.acknowledged
        )
          throw new Error("advance requires the active unacknowledged intent");
        const content = checkedJson({
          change: held.change,
          operation: held.operation,
          ...(held.agreement !== undefined && { agreement: held.agreement }),
          ...(held.moved !== undefined && { moved: held.moved }),
          request: intent.request,
          baseline: intent.baseline,
        }) as Omit<
          OutboundRecord,
          | "token"
          | "acknowledged"
          | "answer"
          | "confirmationAgreement"
          | "rejected"
          | "requestNotApplied"
        >;
        // A step a trash takes over a create or remake keeps that write's
        // own, which the row's restore hands back; a purged row is never
        // restored, so its step keeps none.
        const original =
          activeOutbound.supersedes === true &&
          activeOutbound.change.kind === "trashed" &&
          making(held)
            ? (held.original ?? {
                token: held.token,
                request: held.request,
                baseline: held.baseline,
                ...(held.requestNotApplied === true && {
                  requestNotApplied: true as const,
                }),
              })
            : undefined;
        const record: OutboundRecord = {
          ...content,
          token: outboundToken(content),
          acknowledged: false,
          advanced: true,
          ...(original !== undefined && { original }),
        };
        keepRecord(record);
        await saveOutbound();
        if (!making(held)) await verifyStatus(activeOutbound.change);
        return publicIntent(record);
      },
      prepareRetry: async (id, token) => {
        check();
        const held = outbound.get(id);
        if (
          activeOutbound?.change.item.id !== id ||
          outboundBusy ||
          held?.token !== token ||
          held.acknowledged ||
          held.requestNotApplied !== true
        )
          throw new Error(
            "retry requires the active intent and known-no-apply evidence",
          );
        const next = { ...held };
        Reflect.deleteProperty(next, "requestNotApplied");
        outbound.set(id, next);
        await saveOutbound();
        if (!making(held)) await verifyStatus(activeOutbound.change);
      },
      acknowledge: async (id, token, answer) => {
        check();
        if (activeOutbound?.change.item.id !== id || outboundBusy)
          throw new Error(
            "outbound acknowledgment must belong to the active change and be awaited",
          );
        const held = outbound.get(id);
        if (held?.token !== token)
          throw new Error("outbound intent token does not match");
        let entry = answer === undefined ? undefined : keptEntry(answer);
        const field = lane(held.change.item.type).spec.outboundStatusField;
        if (
          entry !== undefined &&
          field !== undefined &&
          answer?.properties[field] === null
        )
          entry = {
            ...entry,
            properties: { ...entry.properties, [field]: null },
          };
        if (held.acknowledged) {
          if (digest(held.answer ?? null) !== digest(entry ?? null))
            throw new Error("outbound acknowledgment cannot be replaced");
          return;
        }
        const confirmationAgreement = store.get(id);
        const next: OutboundRecord = {
          ...held,
          acknowledged: true,
          ...(entry !== undefined && { answer: entry }),
          ...(confirmationAgreement !== undefined && {
            confirmationAgreement: structuredClone(
              withoutKept(confirmationAgreement),
            ),
          }),
          ...(activeOutbound.supersedes === true && {
            superseding: captureChange(activeOutbound.change),
          }),
        };
        // An answer settles a refusal; a saved record never holds both.
        Reflect.deleteProperty(next, "rejected");
        outbound.set(id, next);
        await saveOutbound();
      },
    },
    log,
    remark,
    secret,
    setLink: async (item, value, foundBy) => {
      const { rows, spec } = lane(item.type);
      const waits = isWaiting(item.id);
      const holder =
        // No lookup finds a row that waits by the link that it's agreed under.
        agreedThere
          .get(`${item.type}\n${value}`)
          ?.find((id) => id !== item.id) ??
        (waits
          ? await rows.holderBeside(item.id, value)
          : await rows.sharerOf(item.id, value));
      if (holder !== undefined)
        throw new LinkTaken(
          `the link${quoted(value)} is already carried by ${holder}, so it is not written onto ${item.id}`,
        );
      if (waits) await linkWaiting(item, value, foundBy);
      else await rows.setLink(item, value, foundBy);
      const agreement = store.get(item.id);
      if (
        agreement !== undefined &&
        activeOutbound?.change.item.id === item.id &&
        (activeOutbound.operation === "remake" ||
          activeOutbound.change.kind === "created")
      )
        store.set(
          item.id,
          connections.unknownAtVendor(forRow(spec, item), agreement),
        );
    },
    holdIfMoved,
    settleFound,
    isRevived,
    keepBeforeTrash: async (item, value, now) => {
      check();
      if (activeOutbound === undefined)
        throw new Error(
          "keepBeforeTrash is called only while a change is sent",
        );
      if (outboundBusy)
        throw new Error("outbound journal operations must be awaited");
      const { kind } = activeOutbound.change;
      outboundBusy = true;
      try {
        const { id } = item;
        await store.fetch([id]);
        const agreement = store.get(id);
        if (agreement === undefined) {
          if (now === undefined) return false;
          throw new Refused(
            `nothing is agreed on ${id} yet, so what the vendor changed of it isn't known, and the item stays at the vendor. To delete it, restore it, let a run bring it to Marfa, and delete it again`,
          );
        }
        const { beforeTrash } = agreement;
        const given =
          typeof value === "function"
            ? value(structuredClone(beforeTrash))
            : value;
        if (given === undefined && now === undefined) return true;
        const wanted =
          given === undefined ? undefined : (checkedJson(given) as JsonValue);
        const trashing = agreement.state !== "trashed";
        if (trashing && kind !== "trashed") return false;
        if (trashing && agreement.waiting?.[stateKey] === undefined)
          throw new Unreachable(
            `${id} went to the bin after this run read Marfa, so the trash waits for the next run`,
          );
        const found = now && (await find(id));
        const bare = { ...agreement };
        Reflect.deleteProperty(bare, "beforeTrash");
        const { named, kept } =
          now === undefined || found === undefined
            ? { named: [], kept: bare }
            : await newsOf(found, bare, now);
        const beside = (one: JsonValue | undefined): Agreement | undefined =>
          kept && { ...kept, ...(one !== undefined && { beforeTrash: one }) };
        const roomFor = (one: JsonValue | undefined): Agreement | undefined => {
          const next = beside(one);
          return next && withRoom(next);
        };
        const full = wanted === undefined ? undefined : roomFor(wanted);
        const next =
          full ??
          (named.length === 0 ? beside(beforeTrash) : roomFor(beforeTrash));
        if (next === undefined) throw new Refused(unkeptText(id, named));
        // Sent next, so it may land unanswered.
        const saved = { ...next, ...(trashing && { doubted: true as const }) };
        if (!isDeepStrictEqual(saved, agreement)) store.set(id, saved);
        if ((await store.flush([id], check)).has(id)) {
          store.set(id, agreement);
          if (named.length === 0) return false;
          throw new Unreachable(
            `Marfa kept nothing of what the vendor changed of ${id}, so its trash waits for the next run`,
          );
        }
        return wanted === undefined || full !== undefined;
      } finally {
        outboundBusy = false;
      }
    },
    changedSince: async (item, now) => {
      check();
      await store.fetch([item.id]);
      const found = await find(item.id);
      const agreement = store.get(item.id);
      if (found === undefined) return [];
      return agreement === undefined
        ? Object.keys(now.properties)
        : (await newsOf(found, agreement, now)).named;
    },
    holdDeletes: (batch) => {
      if (!preflighting)
        throw new Error("holdDeletes is called only from preflight");
      holds.holdDeletes(batch);
    },
    confirmDeletes: (batch) => {
      if (!preflighting)
        throw new Error("confirmDeletes is called only from preflight");
      for (const one of batch.deletes) {
        const { item, type } = one;
        if (!offered.has(item) && !offeredPurges.has(item))
          throw new Error(
            `confirmDeletes names ${item}, which is not among the trashes or purges of this run`,
          );
        if (confirming.has(item))
          throw new Error(`confirmDeletes names ${item} twice`);
        if (specs.get(type)?.link === undefined)
          throw new Error(
            `confirmDeletes needs the type of what ${item} takes to be one the connector declares with a link, not ${type}`,
          );
        confirming.set(item, one);
      }
      holds.confirmDeletes(
        {
          ...batch,
          deletes: batch.deletes.filter(({ item }) => offered.has(item)),
        },
        (item) => offered.get(item)?.trashed_at ?? null,
      );
    },
  };

  let read: LogRead | undefined;
  // The kinds whose rows joined the read of the log, which held no change made
  // before they were followed.
  const joined = new Set<string>();
  let waitingIds: string[] = [];
  // The rows the run carries changes to, once the log is read.
  let carrying: readonly string[] = [];
  let pushed = 0;
  let own = 0;
  let collected: Collected | undefined;
  const whole = trigger === "schedule";
  const noEndpoint = "no-endpoint";
  const deletesWaiting = "deletes-waiting";
  // Conditions a run for deliveries found no longer true.
  const found = new Set<string>();
  const bookkeeping = async <T>(
    key: string,
    message: string,
    step: () => Promise<T>,
    always = false,
  ): Promise<T | undefined> => {
    if (!whole && !always) return step();
    try {
      return await step();
    } catch (error) {
      if (setup.signal.aborted) throw error;
      raised.set(key, `${message}: ${describe(error)}`);
      return undefined;
    }
  };
  const starting = (spec: Spec): boolean =>
    begins(
      spec.twoWay,
      stored.carried?.[spec.type],
      carriedKinds[spec.type]?.key,
    );
  const keepsProperties = (kind: Spec): boolean =>
    kind.policy !== undefined || connector.preflight !== undefined;
  const linkOn = (record: OutboundRecord): string | undefined => {
    const { kind, item } = record.change;
    return kind === "purged"
      ? lane(item.type).rows.linkOf(item.properties)
      : agreedIn(record)?.link;
  };
  const purgeOn = (record: OutboundRecord): Purge => {
    const { change, purged: { link, refused, checked, held } = {} } = record;
    const item: Item = { ...change.item, state: "trashed" };
    const spec = specs.get(item.type);
    return {
      ...(spec === undefined
        ? item
        : purgeOf(
            item,
            spec.link,
            link === undefined ? linkOn(record) : (link ?? undefined),
            change.kind === "purged" || keepsProperties(spec),
          )),
      ...(refused !== undefined && { refused }),
      ...(held === true && { held }),
      // Once journaled, the delete may have been sent.
      ...((checked === true ||
        change.kind === "purged" ||
        making(record) ||
        deleting(record)) && { checked: true as const }),
    };
  };
  const purged = new Map<string, Purge>(
    [
      ...(stored.outbound ?? [])
        .filter(({ purged }) => purged !== undefined)
        .map(purgeOn),
      ...(stored.purges ?? []),
    ].map((purge) => [purge.id, purge]),
  );
  const purgedBeforehand = new Set(purged.keys());
  // The purges that this run read, sent or not.
  const readHere = new Set<string>();
  // The rows among them that held a link other than the agreed one.
  const relinkedPurged = new Map<string, Relinked["rows"][string]>();
  // By the purged item's ID, each link that this run found Marfa holding.
  const linksHere = new Map<string, string>();
  // Those among them that no log this run read shows the purge of.
  const left = new Set<string>();
  // The purges of a person's that this run read of items that don't sync now.
  const notCarried = new Set<string>();
  let isLogPassed = false;
  // The items whose journaled change the vendor answered, out of the key's sight.
  const answeredUnseen = new Set<string>();
  // The purge of a journaled row waits on its record, which outlives a kind
  // mapped elsewhere and what the log drops.
  const withPurge = (record: OutboundRecord): OutboundRecord => {
    const { purged: mark, ...rest } = record;
    const { id, type } = record.change.item;
    const purge = purged.get(id);
    if (purge === undefined) return rest;
    let link = mark?.link;
    if (specs.has(type)) {
      const goesBy = lane(type).rows.linkOf(purge.properties);
      link = goesBy === linkOn(record) ? undefined : (goesBy ?? null);
    }
    const { refused, checked, held } = purge;
    return {
      ...rest,
      purged: {
        ...(link !== undefined && { link }),
        ...(refused !== undefined && { refused }),
        ...(checked === true && { checked }),
        ...(held === true && { held }),
      },
    };
  };
  const turnedOff = (type: string): boolean =>
    specs.get(type)?.twoWay === false && !faulted.has(type);
  let letGo = 0;
  for (const { id, type, refused } of [...purged.values()]) {
    if (!turnedOff(type) || refused?.journaled || outbound.has(id)) continue;
    purged.delete(id);
    letGo += 1;
  }
  // Kept as they are until this run has read them from the log again.
  let unreadPurges = (stored.loggedPurges ?? []).filter((group) => {
    const { type, at, refused } = group;
    if (!turnedOff(type) || refused?.journaled) return true;
    letGo += unpackPositions(at).length;
    return false;
  });
  if (letGo > 0)
    raised.set(
      "purges-let-go",
      `${String(letGo)} ${letGo === 1 ? "purge" : "purges"} made before ${letGo === 1 ? "its kind was" : "their kinds were"} turned off ${letGo === 1 ? "is" : "are"} not sent, so the vendor still holds ${letGo === 1 ? "that row" : "those rows"}`,
    );
  // Kept as they are, too, until a run has a delete to send.
  let unreadPurgedWith = Object.entries(stored.purgedWith ?? {}).filter(
    ([type]) => !turnedOff(type),
  );
  const purgedWith = new Map<string, PurgedWith>();
  const keptPurgedWith = (): Pick<Kept, "purgedWith"> => {
    const positions = new Map(
      unreadPurgedWith.map(([type, at]) => [type, unpackPositions(at)]),
    );
    for (const { type, position, host } of purgedWith.values()) {
      if (
        !purged.has(host) &&
        store.get(host)?.waiting?.[stateKey] === undefined
      )
        continue;
      positions.set(type, [...(positions.get(type) ?? []), position]);
    }
    if (positions.size === 0) return {};
    return {
      purgedWith: Object.fromEntries(
        [...positions].map(([type, at]) => [
          type,
          packPositions([...new Set(at)]),
        ]),
      ),
    };
  };
  let roomForPurges = 0;
  const withPurges = (others: Kept): Kept => {
    const rest: Kept = {
      ...others,
      ...keptPurgedWith(),
      ...(outbound.size > 0 && {
        outbound: [...outbound.values()].map(withPurge),
      }),
    };
    roomForPurges = purgeRoom(stateBytes(rest));
    const { purges, loggedPurges = [] } = keptPurges(
      [...purged.values()].filter(({ id }) => !outbound.has(id)),
      {
        free: roomForPurges,
        linkField: (type) => specs.get(type)?.link,
      },
    );
    return {
      ...rest,
      ...(purges !== undefined && { purges }),
      ...(unreadPurges.length + loggedPurges.length > 0 && {
        loggedPurges: [...unreadPurges, ...loggedPurges],
      }),
    };
  };
  const relinked = new Map(
    Object.entries(stored.relinked?.rows ?? {}).filter(
      ([, { type }]) =>
        connector.onChange !== undefined &&
        specs.has(type) &&
        specs.get(type)?.off === undefined,
    ),
  );
  const relinkedBefore = new Map(relinked);
  // Journaled purges of rows that lost the link they go by.
  const relinkedPurges = new Map<string, { type: string; link: string }>();
  const keptCarrying = (): Pick<Kept, "carrying" | "moving"> => {
    const carrying =
      applied.plan && carryingKept(structuredClone(carriedUnder), applied.plan);
    return {
      ...(carrying !== undefined && { carrying }),
      ...(moving !== undefined && { moving }),
    };
  };
  // The links that Marfa may still hold of purges that need nothing more.
  const settledLinks = (): string[] =>
    [...new Set([...linksHere.keys(), ...store.purgedLinks.keys()])].filter(
      (id) =>
        !purged.has(id) &&
        !outbound.has(id) &&
        (readHere.has(id) ||
          purgedBeforehand.has(id) ||
          left.has(id) ||
          uncleared.has(keyHash("", id))),
    );
  const hasPassed = ({ cursor, linked }: Pick<Kept, LogKeys>): boolean =>
    linked !== undefined && cursor === read?.cursor;
  // A purged row's agreed link stays until no run reads the purge again.
  const keptRelinked = (
    progress: Pick<Kept, LogKeys>,
  ): Pick<Kept, "relinked"> => {
    const rows = [...relinked, ...(hasPassed(progress) ? [] : relinkedPurged)];
    return rows.length > 0
      ? { relinked: { rows: Object.fromEntries(rows) } }
      : {};
  };
  // Marfa replaces the state whole, so every save of the run lists it here.
  const stateToKeep = (
    {
      waitingRows,
      ...progress
    }: Pick<Kept, "state" | "conditions" | LogKeys> & {
      readonly waitingRows: readonly WaitingRow[];
    },
    { saysLeftOut }: { saysLeftOut: boolean },
  ): { kept: Kept; linksGivenUp: number } => {
    const unsaid = saysLeftOut ? dropped.kept() : undefined;
    const rest = withPurges({
      ...(statusWriters?.length && { statusWriters }),
      ...holds.kept(deleteTaken),
      ...(ownKeys.length > 0 && { ownKeys }),
      ...keptWithdrawn(),
      ...keptUnanswered(),
      ...(purgesFrom.size > 0 && {
        purgesFrom: Object.fromEntries(purgesFrom),
      }),
      ...(outboundRetryAt !== undefined && { outboundRetryAt }),
      ...(waitingRows.length > 0 && { waitingRows: [...waitingRows] }),
      ...progress,
      ...(keptMapping !== undefined && { mapping: keptMapping }),
      ...onTypesYet(),
      ...keptUnder(),
      ...keptReturns(),
      ...keptLeft(),
      ...(Object.keys(tagChoices).length > 0 && { tagChoices }),
      ...(restored !== undefined && {
        restored: {
          ...withoutDropped(restored),
          ...(unsaid !== undefined && { dropped: unsaid }),
        },
      }),
      ...(acknowledged.carried !== undefined && {
        carried: acknowledged.carried,
      }),
      ...keptRelinked(progress),
    });
    const isPassed = hasPassed(rest);
    const settled = isPassed ? settledLinks() : [];
    const unclearedNow = isPassed
      ? settled.length > 0
        ? packed(settled.map((id) => keyHash("", id)))
        : undefined
      : stored.uncleared;
    const roomless = [
      ...new Set([
        ...(isPassed ? [] : (stored.unkept ?? [])),
        ...store.oversized.keys(),
      ]),
    ].slice(0, mostUnkept);
    Object.assign(rest, {
      ...(unclearedNow !== undefined && { uncleared: unclearedNow }),
      ...(roomless.length > 0 && { unkept: roomless }),
      ...(earlier !== undefined && rest.linked === undefined && { earlier }),
    });
    const links = ownerLinks.kept(stateBytes(rest));
    const kept: Kept = {
      ...rest,
      ...(links.ownerLinks !== undefined && { ownerLinks: links.ownerLinks }),
      ...keptCarrying(),
      ...(leftOut !== undefined && saysLeftOut && { leftOut }),
      ...(misplaced.size > 0 && {
        misplaced: Object.fromEntries([...misplaced].slice(0, mostMisplaced)),
      }),
    };
    return { kept, linksGivenUp: links.givenUp };
  };
  const followed = (): Pick<Kept, LogKeys> => ({
    ...(acknowledged.cursor !== undefined && { cursor: acknowledged.cursor }),
    ...(acknowledged.watched !== undefined && {
      watched: acknowledged.watched,
    }),
    ...(acknowledged.instance !== undefined && {
      instance: acknowledged.instance,
    }),
    ...(acknowledged.linked !== undefined && { linked: acknowledged.linked }),
  });
  const passed = (cursor: string): Pick<Kept, LogKeys> => ({
    cursor,
    watched,
    instance: setup.instance,
    linked: [...new Set([...(stored.linked ?? []), ...watched])],
  });
  const envelope = (
    vendorState: Record<string, unknown>,
    waitingRows: readonly WaitingRow[],
  ): Kept =>
    stateToKeep(
      {
        waitingRows,
        state: vendorState,
        conditions: lossesFirst([
          ...[
            ...Object.entries(acknowledged.conditions),
            ...[...raised].map(
              ([key, message]) =>
                [
                  logger.redact(key),
                  cap(logger.redact(message), conditionCap),
                ] as const,
            ),
          ]
            .reduce(
              (map, [key, message]) => map.set(key, message),
              new Map<string, string>(),
            )
            .entries(),
        ]),
        ...followed(),
      },
      { saysLeftOut: true },
    ).kept;
  const saveOutbound = async (): Promise<string> => {
    check();
    if (outboundBusy)
      throw new Error("outbound journal operations must be awaited");
    outboundBusy = true;
    try {
      const snapshot = envelope(acknowledged.state, savedWaiting());
      const at = await store.save(snapshot);
      check();
      acknowledged = structuredClone(snapshot);
      return at;
    } catch (error) {
      phase.uncertainState = true;
      throw error;
    } finally {
      outboundBusy = false;
    }
  };
  let noRoom: NoRoom | undefined;
  // Past the state's limit no run could save, and each would fail. The answer
  // to a trash holds its item and agreement once more, so it needs room for
  // that too.
  const keepRecord = (record: OutboundRecord): void => {
    const { id } = record.change.item;
    const before = outbound.get(id);
    const kind = activeOutbound?.change.kind;
    const sizeOf = (one: OutboundRecord): number =>
      Buffer.byteLength(JSON.stringify(one));
    if (
      (kind === "trashed" || kind === "purged") &&
      (before === undefined || sizeOf(record) > sizeOf(before))
    ) {
      const { agreement, change } = record;
      outbound.set(
        id,
        kind === "purged"
          ? record
          : {
              ...record,
              answer: change.item as Entry,
              ...(agreement !== undefined && {
                confirmationAgreement: agreement,
              }),
            },
      );
      const kept = envelope(acknowledged.state, savedWaiting());
      if (stateBytes(fittedState(kept)) > stateCap) {
        if (before === undefined) outbound.delete(id);
        else outbound.set(id, before);
        noRoom = new NoRoom(id);
        throw noRoom;
      }
    }
    outbound.set(id, record);
  };
  // An earlier run sent each and got no answer, so it may have landed, whatever
  // a later try is told.
  const uncertain = new Set(
    [...outbound.values()]
      .filter((one) => !one.acknowledged && one.requestNotApplied !== true)
      .map(({ token }) => token),
  );
  const rememberVendorRetry = (error: Unreachable, itemId?: string): void => {
    if (error.retryAt === undefined) return;
    if (
      outboundRetryAt === undefined ||
      Date.parse(error.retryAt) > Date.parse(outboundRetryAt)
    )
      outboundRetryAt = error.retryAt;
    if (error.requestNotApplied === true && itemId !== undefined) {
      const held = outbound.get(itemId);
      if (
        held !== undefined &&
        !held.acknowledged &&
        !uncertain.has(held.token)
      )
        outbound.set(itemId, { ...held, requestNotApplied: true });
    }
  };
  const keepVendorRetry = async (
    error: unknown,
    itemId?: string,
  ): Promise<void> => {
    if (!(error instanceof Unreachable) || error.retryAt === undefined) return;
    rememberVendorRetry(error, itemId);
    await saveOutbound();
  };
  // Saved before what was agreed is, since a run that stops between the two would
  // write what waited over what it carried.
  const toldVendor = async (
    change: Change,
    operation: "change" | "remake",
    answer?: Entry,
  ): Promise<void> => {
    const { item, kind } = change;
    const { rows, spec } = lane(item.type);
    if (operation === "remake" || kind === "trashed" || kind === "purged") {
      const key =
        spec.link === undefined
          ? item.source_id
          : (store.get(item.id)?.link ?? rows.linkOf(item.properties));
      if (key !== undefined)
        aside.letGo({
          type: item.type,
          keys: new Set([key]),
          parts: operation === "remake" ? new Set() : parts.binned,
        });
    } else
      aside.told(rowOf(item), {
        change,
        answer,
        linkOf: (type, { properties }) => lane(type).rows.linkOf(properties),
      });
    await saveWaiting();
  };
  const saveWaiting = async (): Promise<void> => {
    if (
      JSON.stringify(savedWaiting()) !==
      JSON.stringify(acknowledged.waitingRows ?? [])
    )
      await saveOutbound();
  };
  // Asked of every change as it goes, whichever path it came by. A purge has no
  // agreement to ask, and is only ever kept with a link that was vouched for.
  const goesByAgreed = ({ kind, item }: Change): boolean => {
    const link = linkNamed(item);
    return (
      kind === "purged" ||
      link === undefined ||
      link === store.get(item.id)?.link ||
      link === agreedIn(outbound.get(item.id))?.link
    );
  };
  // Marfa lets go of a purged item's link once an item of its ID is there again,
  // and a later purge of that keeps one only where the two sides agreed it.
  const checkStillPurged = async ({ id, type }: Item): Promise<void> => {
    const isHeld = purged.get(id)?.held === true;
    const here = isHeld ? (await store.purgedAmong([id])).get(id) : undefined;
    if (here !== undefined && keptLink(here).of === type) return;
    if ((await setup.marfa.raw.item(id, true)) !== undefined)
      throw new ItemBack();
    if (isHeld) throw new Unvouched();
  };
  // Whether this run sent a delete the vendor took, or may have taken.
  let deleteSent = false;
  let deleteTaken = false;
  // The creates of this run whose answer is the item as they made it.
  const asMade = new Set<string>();
  const invoke = async <T>(
    given: Change,
    operation: "change" | "remake",
    callback: (change: Change) => Promise<T>,
    moved?: JournaledCarried,
    supersedes = false,
    prepare?: (change: Change) => Promise<Change>,
  ): Promise<T> => {
    check();
    checkVendorRetry();
    const change = prepare === undefined ? given : await prepare(given);
    if (!goesByAgreed(change))
      throw new Unreachable(
        `${change.item.id} holds a link the vendor didn't agree, so nothing of it is sent`,
      );
    if (change.kind === "purged") await checkStillPurged(change.item);
    const deletes = change.kind === "trashed" || change.kind === "purged";
    const from = clock.now().toISOString();
    const record = outbound.get(change.item.id);
    // One that the vendor put off made nothing, but one before it may have.
    const isAgain =
      record !== undefined && tookNone(record)
        ? store.get(change.item.id)?.begun !== undefined
        : change.attempted !== undefined || record !== undefined;
    const noteTry = (isLost: boolean): void => {
      const agreement = store.get(change.item.id);
      if (change.kind === "created" && agreement !== undefined)
        store.set(
          change.item.id,
          withTry(agreement, {
            from,
            to: clock.now().toISOString(),
            ...(isLost && { lost: true }),
          }),
        );
    };
    activeOutbound = {
      change: structuredClone(change),
      operation,
      ...(moved !== undefined && { moved }),
      ...(supersedes && { supersedes: true as const }),
    };
    try {
      if (!outbound.has(change.item.id)) await verifyStatus(change);
      const result = await callback(change).catch((error: unknown) => {
        // What the vendor made is another row's, and would be on every run.
        const makes = operation === "remake" || change.kind === "created";
        throw makes && error instanceof LinkTaken
          ? new Refused(error.message)
          : error;
      });
      checkDurability();
      if (outboundBusy || phase.rootInFlight > 0) {
        phase.unfinishedOperations = true;
        throw new Error("outbound journal operations were not awaited");
      }
      const pending = outbound.get(change.item.id);
      // One left unsettled under a trash or purge waits, named by the replay.
      if (pending !== undefined && !pending.acknowledged && !supersedes)
        throw new Error("outbound success requires a durable acknowledgment");
      const given = result as Entry | undefined;
      const answer = pending === undefined ? given : pending.answer;
      // A later try can find the item, and somebody can have changed that since.
      if (answer === undefined) noteTry(false);
      else if (
        change.kind === "created" &&
        (answer.changed_at === undefined
          ? !isAgain
          : isSince(answer.changed_at, from))
      )
        asMade.add(change.item.id);
      if (operation === "change" || result !== false)
        await toldVendor(change, operation, answer ?? given);
      if (deletes) deleteSent = deleteTaken = true;
      return result;
    } catch (error) {
      if (noRoom !== undefined) throw noRoom;
      if (!saysNotTaken(error)) noteTry(true);
      const held = outbound.get(change.item.id);
      const isOpen = held !== undefined && !held.acknowledged;
      // A refused trash leaves the create it overtook unrefused.
      if (
        error instanceof Refused &&
        change.kind !== "purged" &&
        !supersedes &&
        isOpen
      ) {
        // The agreement keeps a trash's refusal, and many whole records would
        // fill the state.
        if (change.kind === "trashed") outbound.delete(change.item.id);
        else
          outbound.set(change.item.id, {
            ...held,
            rejected: capBytes(logger.redact(error.message), reasonBytes),
          });
        await saveOutbound();
      }
      if (deletes && isOpen && error instanceof Unreachable) deleteSent = true;
      await keepVendorRetry(error, change.item.id);
      throw error;
    } finally {
      activeOutbound = undefined;
      noRoom = undefined;
    }
  };
  const commitReplay = async (sending: Change): Promise<boolean> => {
    const { id } = sending.item;
    const held = outbound.get(id);
    const next = recaptured(held, sending);
    if (held === undefined || next === undefined) return false;
    if (uncertain.has(held.token)) uncertain.add(next.token);
    outbound.set(id, next);
    await saveOutbound();
    return true;
  };
  const movedSince = (record: OutboundRecord): JournaledCarried | undefined =>
    record.moved &&
    connections.agreedAfter(
      record.agreement?.connections,
      record.moved,
      store.get(record.change.item.id)?.connections,
    );
  const withoutSentOf = (
    agreement: Agreement,
    moved: JournaledCarried | undefined,
  ): Agreement =>
    Object.entries(moved?.connections ?? {}).reduce(
      (left, [type, journaled]) => {
        const { added, removed, moved } = readConnected(journaled);
        const rows = [...added, ...removed, ...moved.map(({ item }) => item)];
        return withoutSentEdges(left, type, new Set(rows.map((row) => row.id)));
      },
      agreement,
    );
  // The fields that the mapping has moved since the write was journaled.
  const remappedSince = (
    { agreement: sentOn }: OutboundRecord,
    { carriedAs }: Pick<Agreement, "carriedAs"> = {},
  ): readonly string[] =>
    carriedAs?.id === sentOn?.carriedAs?.id ? [] : (carriedAs?.fields ?? []);
  // The journal keeps what these hold, so they need no save of their own.
  const markJournaled = (record: OutboundRecord): void => {
    const { change, moved: connected } = record;
    const { id, properties } = change.item;
    const agreement = store.get(id);
    if (agreement === undefined) return;
    // The item holds none of these.
    const remapped = remappedSince(record, agreement);
    const { favorite } = change;
    const tags = remapped.includes(tagsKey) ? undefined : change.tags;
    const sent = change.changed.filter((field) => !remapped.includes(field));
    store.set(id, {
      ...withSentEdges(
        withSent(
          agreement,
          sentValues(lane(change.item.type).spec, sent, properties),
        ),
        sentOf(connected),
      ),
      ...((tags !== undefined || favorite !== undefined) && {
        tags: {
          epoch: "",
          ...agreement.tags,
          sent: withSentTags(agreement.tags?.sent, {
            ...(tags ?? { added: [], removed: [] }),
            ...(favorite !== undefined && { favorite }),
          }),
        },
      }),
    });
  };
  // A run that stopped first can have left the marks of what the vendor never took.
  const unmarkJournaled = ({ change, moved }: OutboundRecord): void => {
    const agreement = store.get(change.item.id);
    if (agreement === undefined || !holdsSent(agreement)) return;
    store.set(
      change.item.id,
      withoutSentOf(withoutSent(agreement, new Set(change.changed)), moved),
    );
  };
  const journaled = ({ change }: OutboundRecord): Change =>
    restoreChange(change, store.get(change.item.id)?.beforeTrash);
  // The vendor took what Marfa has no room to agree on, as it was sent before
  // that was known. What was last kept stands, where it names the vendor's item.
  const standsAsKept = (id: string): boolean => {
    const link = store.get(id)?.link;
    const kept = store.revert(id);
    return link === undefined || [kept?.link, kept?.linking].includes(link);
  };
  const finishOutbound = async (id: string): Promise<void> => {
    if (!outbound.has(id)) return;
    check();
    try {
      // Only the record then says what the vendor made, or took, of the item.
      if (
        (await store.flush([id], check)).has(id) &&
        (store.skipped.has(id) || !standsAsKept(id))
      ) {
        suspendedOutbound.add(id);
        return;
      }
    } catch (error) {
      phase.failedPrerequisite = true;
      throw error;
    }
    outbound.delete(id);
    await saveOutbound();
  };
  // A change to the tags alone sends no field, so a field its answer holds
  // other than as agreed is one the vendor changed as it took the tags.
  const tagAnswer = async (item: Item, answered: Entry): Promise<void> => {
    const agreement = store.get(item.id);
    if (agreement === undefined || item.state === "trashed") return;
    const { spec, rows } = lane(item.type);
    const answer = withHeldTags(answered, item, spec);
    const { changed_at: changedAt } = answer;
    if (changedAt !== undefined)
      store.set(item.id, { ...agreement, changedAt });
    rows.adopt(item);
    await rows.adoptAnswer({
      id: item.id,
      answered: answer,
      sent: new Set(),
      captured: item,
    });
  };
  const refusalStands = (change: Change): boolean => {
    const held = refusedOutbound.get(change.item.id);
    if (held === undefined) return false;
    const refused = held.change;
    const status = lane(change.item.type).spec.outboundStatusField;
    // The refused item can hold the value of an edit that wasn't sent with it.
    const isCovered = [...change.changed].every(
      (field) =>
        refused.changed.has(field) ||
        (field === status && change.statusAsAgreed === true),
    );
    if (!isCovered) return false;
    const changed = new Set([...refused.changed, ...change.changed]);
    const current = { ...change, kind: refused.kind, changed };
    Reflect.deleteProperty(current, "was");
    if (refused.was !== undefined) Object.assign(current, { was: refused.was });
    // A confirmed create may now be an update; its link alone is no new edit.
    return (
      tried(current, store.get(change.item.id)) ===
      tried({ ...refused, changed }, held.agreement)
    );
  };
  const releaseRefused = async (change: Change): Promise<boolean> => {
    const held = refusedOutbound.get(change.item.id);
    if (held === undefined) return true;
    if (refusalStands(change)) {
      refusedOf(change.item.id, held.change.kind, held.reason);
      return false;
    }
    await finishOutbound(change.item.id);
    refusedOutbound.delete(change.item.id);
    return true;
  };
  const overlaps = (scope: Scope): boolean =>
    [...scope.ids].some((id) => {
      const ownership = owners.get(id);
      return (
        ownership !== undefined &&
        (ownership.size !== 1 || !ownership.has(scope))
      );
    });
  const blocked = (scope: Scope): CheckpointResult | undefined =>
    scope.blocked === undefined
      ? undefined
      : {
          committed: false,
          reason: scope.blocked,
          ...(scope.refusal !== undefined && { refusal: scope.refusal }),
        };
  const checkpointed = new Set<string>();
  const checkpoint = async (
    scope: Scope,
    key: string,
    value: unknown,
  ): Promise<CheckpointResult> => {
    if (!phase.reading || hints !== undefined)
      throw new Error("checkpoint requires an active full vendor read");
    if (loaded === undefined)
      throw new Error("checkpoint requires acknowledged loaded state");
    checkLimit();
    const candidate = jsonValue(value);
    const vendorState = { ...acknowledged.state, [key]: candidate };
    const fitsState = (): boolean =>
      Buffer.byteLength(
        JSON.stringify({
          ...fittedState(envelope(vendorState, aside.list())),
          conditions: undefined,
        }),
      ) <=
      512 * 1024;
    if (!fitsState()) return { committed: false, reason: "state-oversized" };
    const refusal = blocked(scope);
    if (refusal !== undefined) return refusal;
    if (overlaps(scope)) return { committed: false, reason: "scope-overlap" };
    check();
    const named = new Map<string, Record<string, readonly Target[]>>();
    const incoming = new Map<string, Entry>();
    const captured: {
      rows: Rows;
      id: string;
      entry: Entry;
    }[] = [];
    for (const { rows } of lanes.values()) {
      for (const [id, entry] of rows.connecting) {
        if (!scope.ids.has(id)) continue;
        named.set(id, entry.connections);
        incoming.set(id, entry);
        captured.push({ rows, id, entry });
      }
    }
    await connections.connect(named, [], incoming, await carriedNow(), {
      checkpoint: true,
    });
    const connectionRefusal = blocked(scope);
    if (connectionRefusal !== undefined) return connectionRefusal;
    if (overlaps(scope)) return { committed: false, reason: "scope-overlap" };
    if (!fitsState()) return { committed: false, reason: "state-oversized" };
    await store.flush([...scope.ids], check);
    for (const { rows, id, entry } of captured) {
      if (rows.connecting.get(id) !== entry) continue;
      rows.connecting.delete(id);
      checkpointed.add(id);
    }
    check();
    if (!fitsState()) return { committed: false, reason: "state-oversized" };
    const kept = jsonValue(envelope(vendorState, aside.list())) as Kept;
    try {
      await store.save(kept);
    } catch (error) {
      // A definite 4xx refusal applied no state. Every other failure may have
      // committed it, so no old envelope may be sent after an uncertain answer.
      if (!(
        error instanceof Refusal &&
        error.status !== undefined &&
        error.status >= 400 &&
        error.status < 500
      )) {
        phase.uncertainState = true;
      }
      throw error;
    }
    acknowledged = structuredClone(kept);
    Object.defineProperty(draft, key, {
      value: structuredClone(candidate),
      writable: true,
      enumerable: true,
      configurable: true,
    });
    for (const id of scope.ids) {
      const ownership = owners.get(id);
      ownership?.delete(scope);
      if (ownership?.size === 0) owners.delete(id);
    }
    scope.ids.clear();
    roomProven.add(logger.redact(`${journalFull}:${scope.name}`));
    return { committed: true };
  };

  // The link that a row on a type its kind has left holds, or the one that is
  // kept as given to it since.
  const heldThere = (id: string): string | undefined => {
    const { own, type, link } = rowsThere.get(id) ?? {};
    if (own === undefined || type === undefined || link === undefined)
      return undefined;
    return leftRows.get(own)?.[type]?.knownAs?.[link] ?? link;
  };
  // A row holding a link other than the agreed one, until its put-back, keeps
  // the agreed one here, which its purge would otherwise lose with the
  // agreement; so does a binned row. A row whose create got no link back keeps
  // that none was agreed, so its purge carries no link a person may have typed.
  // So does a copy, whose purge would carry its original's.
  const keepAgreedLink = (kind: Spec, item: Item, agreement: Agreement) => {
    const own = isWaiting(item.id)
      ? heldThere(item.id)
      : lane(kind.type).rows.linkOf(item.properties);
    const copied =
      agreement.copy === true &&
      applied.plan?.map.holdsLink(kind.type) === true;
    if (
      !copied &&
      (kind.link === undefined ||
        own === agreement.link ||
        (agreement.link === undefined && agreement.attempted === undefined))
    ) {
      relinked.delete(item.id);
      return;
    }
    if (!relinked.has(item.id) && relinked.size >= relinkedCap) {
      raised.set(
        "relinked-full",
        `more than ${String(relinkedCap)} rows carry a link other than the one agreed, so the agreed link of ${item.id} isn't kept, and a change made to another item that holds that link can reach the vendor's item`,
      );
      return;
    }
    relinked.set(item.id, {
      ...(agreement.link !== undefined && { link: agreement.link }),
      type: kind.type,
    });
  };
  const linkNamed = (item: Item): string | undefined =>
    lane(item.type).rows.linkOf(item.properties);
  // Whether a row that lost its agreed link still goes by it at the vendor. One
  // whose trash the vendor took does not: the item there now is another row's.
  const goesByLost = (id: string, link: string | undefined): boolean => {
    const agreement = store.get(id);
    return (
      link !== undefined &&
      agreement?.link === link &&
      (agreement.state !== "trashed" ||
        agreement.stateBy === "cascade" ||
        agreement.waiting?.[stateKey] !== undefined)
    );
  };
  const claimBefore = (
    type: string,
    link: string | undefined,
    id: string,
  ): string | undefined =>
    [...relinkedBefore].find(
      ([other, row]) =>
        other !== id &&
        row.type === type &&
        row.link === link &&
        goesByLost(other, link),
    )?.[0];
  // Each row that lost its agreed link, and the item that holds it. Nothing is
  // sent for either.
  const linkTaken = new Map<string, string>();
  const sharesLink = (id: string): boolean =>
    linkTaken.has(id) || [...linkTaken.values()].includes(id);
  const findTaken = async (): Promise<void> => {
    for (const id of linkTaken.keys()) raised.delete(`link-taken:${id}`);
    linkTaken.clear();
    const lost = [...relinked, ...relinkedPurges].flatMap(
      ([id, { type, link }]) =>
        link !== undefined &&
        specs.get(type)?.twoWay === true &&
        (purged.has(id) || goesByLost(id, link))
          ? [{ id, type, link }]
          : [],
    );
    for (const type of new Set(lost.map((one) => one.type))) {
      const named = lost.filter((one) => one.type === type);
      const { spec, rows } = lane(type);
      const { data } = await setup.marfa.lookup(type, {
        links: named.map(({ link }) => link),
        fresh: "all",
      });
      // Where the link is a plain property, a row out of the bin gets it back
      // beside the owner's item.
      const plain = applied.plan?.map.holdsLink(type) === true;
      for (const { id, link } of named) {
        const holder = data.find(
          (row) =>
            row.id !== id &&
            rows.linkOf(row.properties) === link &&
            !(
              plain &&
              ownersItem(spec, row) &&
              inLane(id)?.item.state !== "trashed"
            ),
        )?.id;
        if (holder === undefined) continue;
        if (purged.has(id)) {
          await dropPurge(id, holder);
          continue;
        }
        linkTaken.set(id, holder);
        raised.set(
          `link-taken:${id}`,
          `${id} and ${holder} both go by the ${spec.link ?? "link"}${quoted(link)}, which ${holder} holds now, so no change made in Marfa to either is sent. To keep it for the first, clear it from the second or delete the second permanently; to leave it to the second, delete the first permanently`,
        );
      }
    }
  };
  const readLoggedPurges = async (): Promise<void> => {
    const left: LoggedPurges[] = [];
    let lost = 0;
    let remapped = 0;
    for (const group of unreadPurges) {
      const { type, refused, checked, held, links } = group;
      if (specs.get(type)?.twoWay !== true) {
        left.push(group);
        continue;
      }
      const positions = unpackPositions(group.at);
      const { items, after } = await new Watch(
        setup.marfa,
        [type],
        undefined,
        setup.signal,
      ).purgesAt(positions);
      const { spec, rows } = lane(type);
      for (const position of positions) {
        const item = items.get(position);
        const named = links?.[String(position)];
        const own = item && rows.linkOf(item.properties);
        if (item === undefined || (named === undefined && own === undefined)) {
          // Held in the log, but not as the kind is mapped now.
          if (after !== undefined && position > after) remapped += 1;
          else lost += 1;
          continue;
        }
        const kind = forRow(spec, item);
        purged.set(item.id, {
          ...purgeOf(
            item,
            kind.link,
            named === undefined ? own : (named ?? undefined),
            keepsProperties(kind),
          ),
          logged: { position, ...(named !== undefined && { link: named }) },
          ...(refused !== undefined && { refused }),
          ...(checked === true && { checked }),
          ...(held === true && { held }),
        });
        purgedBeforehand.add(item.id);
      }
    }
    unreadPurges = left;
    if (lost > 0) raised.set("purges-unread", unreadIn(lost));
    if (remapped > 0)
      raised.set(
        "purges-let-go:mapped",
        `${String(remapped)} ${remapped === 1 ? "purge" : "purges"} that waited ${remapped === 1 ? "is" : "are"} not sent, since ${remapped === 1 ? "its" : "their"} kind was mapped elsewhere first, so the vendor may still hold ${remapped === 1 ? "that row" : "those rows"}`,
      );
  };
  // The last versions of purged items that the main read of the log doesn't show.
  const lastOfUnfollowed = new Map<string, Item>();
  // The link that a purged item held, as far as a condition can show it.
  const shownLinkOf = (id: string): string | undefined => {
    const { type, properties }: Pick<Item, "type" | "properties"> = read?.rows
      .get(id)
      ?.frames.at(-1)?.item ??
      lastOfUnfollowed.get(id) ??
      purged.get(id) ?? { type: "", properties: {} };
    const spec = specs.get(type);
    const link = spec && linkOf(spec, properties);
    return link && shownLink(link);
  };
  const unvouchedPurges = new Map<string, string | undefined>();
  const sayUnvouched = (ids: readonly string[]): void => {
    for (const id of ids) unvouchedPurges.set(id, shownLinkOf(id));
    const why = "since nothing shows which link the connector agreed for";
    if (unvouchedPurges.size > givenUpNamed) {
      for (const id of unvouchedPurges.keys())
        raised.delete(`purge-unvouched:${id}`);
      raised.set(
        "purges-unvouched",
        `${String(unvouchedPurges.size)} purges are not carried, ${why} each. If the vendor still has them, delete them there: ${someOf([...unvouchedPurges].map(([id, link]) => link ?? id))}`,
      );
      return;
    }
    for (const [id, link] of unvouchedPurges)
      raised.set(
        `purge-unvouched:${id}`,
        `the purge of ${id} is not carried, ${why} it. If the vendor still has it, delete it there${link === undefined ? "" : `: the item held ${link}, which is not known to be the vendor's`}`,
      );
  };
  const atVendor = (ids: readonly string[]): string =>
    someOf(
      ids.map((id) => {
        const kept = linksHere.get(id) ?? store.purgedLinks.get(id);
        return (
          (kept === undefined
            ? shownLinkOf(id)
            : shownLink(keptLink(kept).link)) ?? id
        );
      }),
    );
  const sayKept = (
    key: "removed" | "before",
    ids: readonly string[],
    why: string,
  ): void => {
    if (ids.length === 0) return;
    const one = ids.length === 1;
    raised.set(
      `purges-let-go:${key}`,
      `nothing is deleted at the vendor for ${String(ids.length)} ${one ? "item" : "items"} ${why}. The vendor may still hold ${one ? "it" : "them"}; if ${one ? "it is" : "they are"} no longer wanted, delete ${one ? "it" : "them"} there: ${atVendor(ids)}`,
    );
  };
  // Marfa answers the link of one that was purged. It answers the same for one
  // that never held a link as for one on a type that is closed to the key.
  const saySkipped = async (skipped: readonly string[]): Promise<void> => {
    const gone = await store.purgedAmong(skipped).catch(() => new Map());
    const ids = skipped.filter((id) => !gone.has(id));
    const plugin = setup.plugin ?? connector.name;
    const way = (named: readonly string[]): string => {
      const isMade = named.some((id) => {
        const record = outbound.get(id);
        return (
          record?.change.kind === "created" || record?.operation === "remake"
        );
      });
      return `If still in Marfa, ${named.length === 1 ? "it is" : "each is"} on a type closed to the connector: map its kind back onto it, or run \`marfa plugins mapping rewrite ${plugin}\`${isMade ? `. ${copiedLater}` : ""}`;
    };
    if (ids.length > givenUpNamed)
      raised.set(
        "agreements-skipped",
        `Marfa kept nothing agreed for ${String(ids.length)} items, so they don't sync: ${someOf(ids)}. ${way(ids)}`,
      );
    else
      for (const id of ids)
        raised.set(
          `agreement-skipped:${id}`,
          `Marfa kept nothing of what was agreed for ${id}, so it doesn't sync. ${way([id])}`,
        );
  };
  const settlesPending = (id: string): boolean => {
    const pending = outbound.get(id);
    return making(pending) || deleting(pending);
  };
  // An unanswered trash stands for its row's newest one, which says what went
  // with the row.
  const trashedAgain = async (
    record: OutboundRecord,
    last: Item | undefined,
  ): Promise<OutboundRecord> => {
    const { item } = record.change;
    if (
      !deleting(record) ||
      last === undefined ||
      last.trashed_at === item.trashed_at
    )
      return record;
    await commitReplay({
      ...journaled(record),
      item: { ...item, trashed_at: last.trashed_at },
    });
    return outbound.get(item.id) ?? record;
  };
  const sayLeftUnread = (own: string, type: string): void => {
    raised.set(
      `left-unread:${type}`,
      `the log no longer holds what happened to the rows of ${own} on ${type} since the connector last read it, so a row purged there meanwhile could not be seen, and the vendor keeps it`,
    );
  };
  // Once the purges it shows are kept, so a run that stops first reads them again.
  const noteBehind = (behind: Behind, notSent: string[]): void => {
    const { own, type, rows, purgedCopies, kept, lost } = behind;
    const { spec } = lane(own);
    if (lost) sayLeftUnread(own, type);
    notSent.push(...purgedCopies);
    const now = clock.now().toISOString();
    for (const [id, { frames }] of behind.purged) {
      const last = frames.at(-1)?.item;
      if (last === undefined) continue;
      const purge = purged.get(id);
      const keys = keysUnder(spec, behind, {
        item: last,
        link: keyUnder(spec, last),
        agreed: purge && linkNamed(purge),
      });
      // Not since before the trash, or before a run last saw it in the bin.
      for (const key of keys)
        buried.note(own, key, last.trashed_at ?? last.updated_at);
    }
    for (const row of rows) {
      const { item, agreed } = row;
      if (item.state === "trashed")
        for (const key of keysUnder(spec, behind, row))
          buried.note(own, key, now);
      if (spec.link === undefined || (row.link ?? agreed) === undefined)
        continue;
      const agreement = store.get(item.id);
      if (agreed !== undefined && agreement !== undefined)
        keepAgreedLink(spec, item, agreement);
    }
    leftRows.set(own, { ...leftRows.get(own), [type]: kept });
  };
  // Marfa's tombstone names the natural key that a row was made with, and the
  // entries of an item that got another ID since don't.
  const noteRenamedPurges = async (
    links: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ): Promise<void> => {
    for (const [own, byKey] of links) {
      const { tombstones } = await setup.marfa.lookup(own, {
        source: lane(own).spec.source,
        source_ids: [...byKey.keys()],
      });
      for (const { key, settled_at: since } of tombstones) {
        const link = byKey.get(key);
        if (link !== undefined) buried.note(own, link, since);
      }
    }
  };
  // What the next run can't ask of the rows on a type that the kind then leaves.
  const noteOnTargets = (): void => {
    for (const [own, renamed] of onTargets) {
      const { rows } = lane(own);
      for (const { purged: gone, frames } of read?.rows.values() ?? []) {
        const last = frames.at(-1)?.item;
        if (!gone || last?.type !== own) continue;
        const link = rows.linkOf(last.properties);
        if (link !== undefined) renamed.set(link, false);
      }
    }
  };
  // The main read of the log does not follow a kind that is off, and Marfa keeps
  // the type it was mapped onto from the key until it is on again.
  const purgesFrom = new Map(Object.entries(stored.purgesFrom ?? {}));
  const keepUnfollowedPurges = async (removed: string[]): Promise<void> => {
    const unsettled = new Set(
      [...outbound.values()]
        .filter(
          (record) => making(record) || deleting(record) || changing(record),
        )
        .map((record) => record.change.item.type),
    );
    for (const own of purgesFrom.keys())
      if (!unsettled.has(own)) purgesFrom.delete(own);
    for (const own of unsettled) {
      const off = specs.get(own)?.off !== undefined;
      const from = purgesFrom.get(own) ?? (off ? stored.cursor : undefined);
      if (from === undefined || !specs.has(own)) continue;
      const target = applied.plan?.kinds.get(own)?.target ?? own;
      let withheld = false;
      for (const type of off ? new Set([target, own]) : [own]) {
        let logged: LogRead;
        try {
          logged = await new Watch(
            setup.marfa,
            [type],
            from,
            setup.signal,
          ).read();
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          // The type its owner mapped it onto may be gone from Marfa, and its
          // rows with it.
          if (error.code === "unknown_type") continue;
          if (error.code !== "type_not_permitted") throw error;
          withheld = true;
          continue;
        }
        // The cursor would pass a purge this read did not reach.
        if (logged.incomplete !== undefined) throw new Error(logged.incomplete);
        for (const [id, { frames, purged: gone }] of logged.rows) {
          const record = outbound.get(id);
          const last = frames.at(-1)?.item;
          if (!gone || record === undefined || purged.has(id)) continue;
          if (last?.state !== "trashed") {
            if (!tookNone(record)) removed.push(id);
            if (last !== undefined) lastOfUnfollowed.set(id, last);
            await finishOutbound(id);
          } else if (settles(record, last))
            purged.set(id, purgeOn(await trashedAgain(record, last)));
          else if (making(record) || deleting(record) || changing(record))
            await finishOutbound(id);
        }
      }
      if (withheld) purgesFrom.set(own, from);
      else purgesFrom.delete(own);
    }
  };
  // Those whose link another row names too, asked of Marfa in batches.
  const linksShared = async (
    named: Iterable<Pick<PurgedWith, "type" | "item" | "link">>,
  ): Promise<ReadonlySet<string>> => {
    const byType = new Map<string, { item: Item; link: string }[]>();
    for (const { type, item, link } of named) {
      const held = byType.get(type);
      if (held === undefined) byType.set(type, [{ item, link }]);
      else held.push({ item, link });
    }
    const shared = new Set<string>();
    for (const [type, items] of byType) {
      const { spec, rows } = lane(type);
      const sharers = await rows.linkSharers(items);
      for (const { item, link } of items) {
        const owner = sharers.get(item.id);
        if (owner === undefined) continue;
        shared.add(item.id);
        if (!ownersItem(spec, item))
          raised.set(
            `purge-owner-link:${item.id}`,
            `the purge of ${item.id} is not carried, since ${owner}, one of the owner's items, also names the link${quoted(link)}; the vendor's item is kept and ${owner} syncs with it`,
          );
      }
    }
    return shared;
  };
  // Answers whether any was dropped.
  const dropShared = async (purges: readonly Item[]): Promise<boolean> => {
    const shared = await linksShared(
      purges.flatMap((item) => {
        const link = lane(item.type).rows.linkOf(item.properties);
        return link === undefined ? [] : [{ type: item.type, item, link }];
      }),
    );
    for (const id of shared) {
      purged.delete(id);
      await finishOutbound(id);
    }
    return shared.size > 0;
  };
  // A purge kept while its kind was off could not be asked about then.
  const dropSharedPurges = async (): Promise<void> => {
    await dropShared(
      [...purged.values()].filter(
        ({ id, type }) =>
          outbound.get(id)?.acknowledged === false &&
          specs.get(type)?.twoWay === true,
      ),
    );
  };
  // By the time the run began, so none falls due after preflight was shown what
  // the run sends.
  const waitsRefused = (purge: Purge | undefined): boolean =>
    purge?.refused !== undefined &&
    startedAt.getTime() - Date.parse(purge.refused.at) < purgeAgainMs;
  // Marked though the vendor was not read, since a delete this run sends may
  // bring their items back. A run that sent none takes the mark off again.
  const unproven = new Set<string>();
  const unmarkUnproven = (): void => {
    if (deleteSent) return;
    for (const id of unproven) {
      const purge = purged.get(id);
      if (purge === undefined) continue;
      const unchecked = { ...purge };
      Reflect.deleteProperty(unchecked, "checked");
      purged.set(id, unchecked);
    }
  };
  // Whether the connector could send changes of the kind, though it doesn't now.
  const mayCarry = (own: string): boolean =>
    connector.onChange !== undefined &&
    connector.types.find(({ type }) => type.id === own)?.direction !== "in";
  // Not one of a kind whose changes aren't sent now, which Marfa keeps until they
  // are, nor one whose purge a later run may still read, on a type its kind left.
  const sayLeft = (
    listed: ReadonlyMap<string, PurgedLink>,
    isWhole: boolean,
  ): void => {
    const unread: string[] = [];
    const cameWith: string[] = [];
    for (const [id, { link, restored_at: restoredAt }] of listed) {
      const { of } = keptLink(link);
      const spec = specs.get(of);
      if (
        !isWhole ||
        spec === undefined ||
        spec.off !== undefined ||
        readHere.has(id) ||
        purgedBeforehand.has(id) ||
        outbound.has(id) ||
        (!spec.twoWay && mayCarry(of)) ||
        formerOn(of).length > 0 ||
        unreadPurges.some(({ type }) => type === of)
      )
        continue;
      left.add(id);
      if (!spec.twoWay || uncleared.has(keyHash("", id))) continue;
      (restoredAt === null ? unread : cameWith).push(id);
    }
    const say = (key: string, ids: readonly string[], why: string): void => {
      const one = ids.length === 1;
      if (ids.length > 0)
        raised.set(
          key,
          `${String(ids.length)} ${one ? "item" : "items"} deleted permanently in Marfa ${one ? "is" : "are"} not deleted at the vendor, since ${why}. The vendor may still hold ${one ? "it" : "them"}; if ${one ? "it is" : "they are"} no longer wanted, delete ${one ? "it" : "them"} there: ${atVendor(ids)}`,
        );
    };
    say(
      "purges-left",
      unread,
      "that was done while the connector didn't send such a change, or Marfa's log doesn't show it to the connector",
    );
    say("purges-left:restored", cameWith, `that was done before ${backup}`);
  };
  // The state names each by then, so a run that stops before it's done, or gets
  // no answer, leaves the next one to clear them without a word.
  const clearLinks = async (): Promise<void> => {
    try {
      await store.clearPurged(settledLinks());
    } catch (error) {
      logger.warn(
        `the links of items deleted permanently could not be cleared, so the next run clears them: ${describe(error)}`,
      );
    }
  };
  const cameBack: string[] = [];
  const stayWith: string[] = [];
  const someOf = (ids: readonly string[]): string => {
    const more = ids.length - givenUpNamed;
    return `${ids.slice(0, givenUpNamed).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
  };
  const letGoOf = (purge: string, back: string): void => {
    purged.delete(purge);
    cameBack.push(back);
    for (const { host, item } of purgedWith.values())
      if (host === purge) stayWith.push(item.id);
    const one = cameBack.length === 1;
    raised.set(
      "purges-let-go:returned",
      `${String(cameBack.length)} ${one ? "purge is" : "purges are"} not sent, since ${one ? "its item is" : "their items are"} live in Marfa after the purge, changed at the vendor, restored from a backup or taken on by another row that holds the link: ${someOf(cameBack)}; to delete ${one ? "it" : "them"} at the vendor too, purge ${one ? "it" : "them"} again${stayWith.length > 0 ? `. What was purged with ${one ? "it" : "them"} may stay at the vendor too: ${someOf(stayWith)}` : ""}`,
    );
  };
  const dropPurge = async (id: string, back: string): Promise<void> => {
    letGoOf(id, back);
    refusedOutbound.delete(id);
    await finishOutbound(id);
  };
  const dropUnvouched = async (id: string): Promise<void> => {
    sayUnvouched([id]);
    purged.delete(id);
    refusedOutbound.delete(id);
    await finishOutbound(id);
  };
  // A restore from a backup gives the item its ID again.
  const letGoOfRestored = (id: string): void => {
    const record = outbound.get(id);
    if (!purged.has(id) || record?.acknowledged === true) return;
    letGoOf(id, id);
    if (record?.change.kind !== "purged") return;
    outbound.delete(id);
    const agreement = store.get(id);
    // The vendor may have deleted it all the same, so `remake` asks.
    if (agreement?.state === "active")
      store.set(id, { ...agreement, state: "trashed", doubted: true });
  };
  const isUnproven = (type: string, purge: Purge, link: string): boolean =>
    hints !== undefined || isUnread(type, purge, link);
  // Goes once the vendor is read and before this run deletes anything there.
  const checkPurges = async (): Promise<void> => {
    const byType = new Map<string, { purge: Purge; link: string }[]>();
    for (const purge of purged.values()) {
      const { type, checked } = purge;
      const spec = specs.get(type);
      if (checked === true || spec === undefined || !forRow(spec, purge).twoWay)
        continue;
      // Not sent before the next run, by when its item may be back.
      if (recovered.has(purge.id)) continue;
      const link = lane(type).rows.linkOf(purge.properties);
      if (link === undefined) continue;
      if (waitsRefused(purge) && isUnproven(type, purge, link)) continue;
      const due = byType.get(type);
      if (due === undefined) byType.set(type, [{ purge, link }]);
      else due.push({ purge, link });
    }
    let changed = false;
    for (const [type, due] of byType) {
      const { spec, rows } = lane(type);
      const { data } = await setup.marfa.lookup(type, {
        links: due.map(({ link }) => link),
        fresh: "all",
      });
      const back = new Map<string | undefined, string>(
        aside
          .list()
          .filter((row) => row.type === type && row.entry !== undefined)
          .map((row) => [row.link, row.sourceId]),
      );
      for (const row of data)
        if (row.state !== "trashed" && !ownersItem(spec, row))
          back.set(rows.linkOf(row.properties), row.id);
      for (const { purge, link } of due) {
        const { id } = purge;
        const row = back.get(link);
        if (row !== undefined) {
          letGoOf(id, row);
          outbound.delete(id);
          refusedOutbound.delete(id);
        } else {
          if (isUnproven(type, purge, link)) unproven.add(id);
          purged.set(id, { ...purge, checked: true });
        }
        changed = true;
      }
    }
    if (changed) await saveOutbound();
  };
  // Notes the purge of a row that another row's trash took.
  const notePurgedWith = (
    type: string,
    item: Item,
    link: string,
    position: number,
  ): void => {
    const { trashed_with: host, trashed_at: at } = item;
    if (typeof host === "string" && typeof at === "string")
      purgedWith.set(item.id, { type, item, position, host, at, link });
  };
  const dropSharedPurgedWith = async (): Promise<void> => {
    for (const id of await linksShared(purgedWith.values()))
      purgedWith.delete(id);
  };
  const shownWith = new Map<string, readonly PurgedWith[]>();
  const readPurgedWith = async (): Promise<void> => {
    const left: typeof unreadPurgedWith = [];
    for (const [type, packed] of unreadPurgedWith) {
      if (specs.get(type)?.twoWay !== true) {
        left.push([type, packed]);
        continue;
      }
      const { items } = await new Watch(
        setup.marfa,
        [type],
        undefined,
        setup.signal,
      ).purgesAt(unpackPositions(packed));
      for (const [position, item] of items) {
        const link = lane(type).rows.linkOf(item.properties);
        if (link !== undefined) notePurgedWith(type, item, link, position);
      }
    }
    unreadPurgedWith = left;
  };
  // The rows that a change with no answer takes something out of.
  const leaving = new Map<string, Unreachable>();
  const leaves = (
    id: string,
    moved: Pick<Carried, "agreed"> | undefined,
    error: Unreachable,
  ): void => {
    const agreement = store.get(id);
    if (agreement === undefined || moved === undefined) return;
    for (const target of connections.leftBy(agreement, moved))
      leaving.set(target, error);
  };
  // Of a remake, which may find the item where it was before its trash.
  const remadeIn = ({
    item,
    connections: handed = {},
  }: Change): Pick<Carried, "agreed"> => ({
    agreed: Object.fromEntries(
      connections
        .typesFrom(item.type)
        .map((type) => [type, (handed[type]?.added ?? []).map(({ id }) => id)]),
    ),
  });
  // The change that takes something out of this row, or out of one that went to
  // the bin with it: the vendor's delete would take that too.
  const leavingFrom = async (id: string): Promise<Unreachable | undefined> => {
    // Even where nothing leaves, so the state drops those whose delete landed.
    await readPurgedWith();
    if (leaving.size === 0) return undefined;
    await fetchRows(leaving.keys());
    const hostOf = (target: string): string | undefined =>
      inLane(target)?.item.trashed_with ?? purgedWith.get(target)?.host;
    return [...leaving].find(
      ([target]) => target === id || hostOf(target) === id,
    )?.[1];
  };
  const withPurgedWith = (changes: Iterable<Change>): Change[] => {
    const byHost = new Map<string, PurgedWith[]>();
    for (const one of purgedWith.values()) {
      const held = byHost.get(one.host);
      if (held === undefined) byHost.set(one.host, [one]);
      else held.push(one);
    }
    return structuredClone(
      [...changes].map((change) => {
        const { id, trashed_at } = change.item;
        // What an earlier trash of the row took did not go with this one.
        const taken = (byHost.get(id) ?? []).filter(
          ({ at }) => Date.parse(at) >= Date.parse(trashed_at ?? ""),
        );
        if (taken.length === 0) return change;
        shownWith.set(id, taken);
        return { ...change, purgedWith: taken.map(({ link }) => link) };
      }),
    );
  };
  // Whether the links preflight was shown as purged with the row are still no
  // owner's item's. This can take many requests, so it goes before the last look
  // at what is deleted: a person can change Marfa during it.
  const purgedWithStands = async (id: string): Promise<boolean> =>
    (await linksShared(shownWith.get(id) ?? [])).size === 0;
  const trashedAsShown = (id: string, live: Item | undefined): boolean =>
    live?.state === "trashed" &&
    (connector.preflight === undefined ||
      (offered.has(id) && offered.get(id)?.trashed_at === live.trashed_at));
  const unagreedOf = (
    kind: Spec,
    item: Item,
    agreement: Agreement,
  ): ReadonlySet<string> | undefined => {
    const off = changedInMarfa(
      agreement,
      kind.fields.filter(
        (field) => mirrors(kind, field, item.properties) && field !== kind.link,
      ),
      item.properties,
    );
    return off.length === 0 ? undefined : new Set(off);
  };
  // Read before the log, so a change made meanwhile is a frame the settled
  // agreement differs from.
  const noteOwnWord = (id: string, word: string | null | undefined): void => {
    if (word !== undefined)
      logger.info(
        `the vendor is not told of the status ${word ?? "none"} on ${id}`,
      );
  };
  const fromBeforeOf = new Map<string, number>();
  const sayFromBefore = (type: string, more: number): void => {
    const rows = (fromBeforeOf.get(type) ?? 0) + more;
    fromBeforeOf.set(type, rows);
    if (rows > 0)
      raised.set(
        `from-before:${type}`,
        `${String(rows)} ${rows === 1 ? "row" : "rows"} of ${type} ${rows === 1 ? "holds a change" : "hold changes"} from before its changes were sent, so ${rows === 1 ? "it stays" : "they stay"} in Marfa only; a change made from now on is sent`,
      );
  };
  const settleKind = async (
    spec: Spec,
  ): Promise<ReadonlyMap<string, TaggedRow>> => {
    const listed = new Map(
      (await setup.marfa.taggedRows(spec.type))
        .filter(({ item }) => item.type === spec.type)
        .map((row) => [row.item.id, row] as const),
    );
    if (!beganRestored(spec.type)) await settleRows(spec, listed);
    return listed;
  };
  // Such a kind settles once the log is read, which says what was done here.
  const beganRestored = (type: string): boolean => {
    const since = carriedKinds[type]?.since;
    return since !== undefined && since === restored?.at;
  };
  // Its owner's items didn't sync as the kind was last on.
  const isChosenAnew = ({ type, ownerItems }: Spec): boolean => {
    const target = applied.plan?.map.out(type) ?? type;
    return (
      ownerItems?.sync === true &&
      stored.watched !== undefined &&
      !followsOwners(target) &&
      stored.carried?.[type]?.owners !== target
    );
  };
  // What the owner turns on brings each of their items along, whenever the kind
  // began, but for one that may have waited in a backup to be made at the vendor.
  const begunFor = (spec: Spec, item: Item): CarriedKind | undefined => {
    const begun = carriedKinds[spec.type];
    if (
      !ownersItem(spec, item) ||
      !(beganRestored(spec.type) || isChosenAnew(spec))
    )
      return begun;
    return restored !== undefined &&
      (restored.owners?.includes(
        `${applied.plan?.map.out(spec.type) ?? spec.type}+owner`,
      ) === true ||
        createsWaited?.has(keyHash("", item.id)) === true)
      ? { on: true, since: restored.at }
      : undefined;
  };
  const isChangedSince = (
    kind: Spec,
    item: Item,
    begun: CarriedKind | undefined,
  ): boolean =>
    begun?.since === undefined ||
    sinceRestore.isChanged(kind, item, begun.since);
  const isBinnedSince = (item: Item, begun: CarriedKind | undefined): boolean =>
    begun?.since === undefined || sinceRestore.isBinned(item, begun.since);
  const sayDropped = (): void => {
    for (const [key, message] of dropped.conditions()) raised.set(key, message);
  };
  // A bulk read leaves out the bin, so nothing shows the tags of those.
  const tagsUnread = new Set<string>();
  const rejoinRestored = (
    type: string,
    item: Item,
    agreement: Agreement | undefined,
  ): boolean => {
    const until = agreement?.missed ?? 0;
    if (item.state === "trashed" || until <= (stored.rejoined?.[type] ?? 0))
      return false;
    stored.rejoined = { ...stored.rejoined, [type]: until };
    return true;
  };
  const settleRows = async (
    spec: Spec,
    listed: ReadonlyMap<string, TaggedRow>,
    log?: LogRead,
    isReadable = true,
  ): Promise<void> => {
    const { rows } = lane(spec.type);
    await rows.vetOwners([...listed.values()].map(({ item }) => item));
    await store.fetch(listed.keys());
    // A kind that begins later than the restore settles before the log is read.
    await sinceRestore.know(
      [...listed].flatMap(([id, { item }]) => {
        const held = store.get(id);
        const isLinked =
          (held?.link ?? rows.linkOf(item.properties)) !== undefined;
        return held?.copy === true || !isLinked ? [id] : [];
      }),
    );
    const begun = carriedKinds[spec.type];
    const edges = await connections.edgesOf(
      [...listed.keys()].filter((id) =>
        Object.keys(store.get(id)?.connections ?? {}).some(
          (type) => !connections.mirrored(spec, type),
        ),
      ),
    );
    const since = begun?.since;
    const isRestored = beganRestored(spec.type);
    if (isRestored && edges.size > 0) {
      const { edges: later, incomplete } = await logAfter(
        [spec.type],
        read?.cursor,
      ).read();
      if (incomplete !== undefined) throw new Error(incomplete);
      sinceRestore.noteEdges(later);
    }
    let savesFirst = false;
    let differing = 0;
    for (const [id, row] of listed) {
      const { item } = row;
      const kind = forRow(spec, item);
      const link = rows.linkOf(item.properties);
      const held = store.get(id);
      const isUnsettled = held?.settled === unsettled;
      // Another instance's try of a create or remake is not finished here.
      const attempted = isUnsettled ? undefined : held?.attempted;
      if (kind.owned === false) continue;
      if (held?.copy === true) {
        if (
          kind.copies?.create !== false &&
          attempted === undefined &&
          !isChangedSince(kind, item, begun)
        ) {
          if (isRestored && held.waiting?.[createKey] !== undefined)
            dropped.note("made", spec.type, id);
          store.set(id, {
            vendor: {},
            marfa: sideOf(watchedFields(kind), item.properties),
            state: agreedState(item.state),
            copy: true,
          });
        }
        continue;
      }
      if (outbound.get(id)?.rejected !== undefined) outbound.delete(id);
      if (
        kind.link !== undefined &&
        link === undefined &&
        held?.link === undefined &&
        attempted === undefined
      ) {
        if (isChangedSince(kind, item, begunFor(spec, item))) {
          if (isUnsettled) store.set(id, withoutMark(held));
          continue;
        }
        if (held !== undefined) store.clear(id);
        if (item.state === "active") differing += 1;
        continue;
      }
      // A create sent and not answered finishes with the row as it stands,
      // where no journal holds what was sent.
      if (
        attempted !== undefined &&
        item.state === "active" &&
        !outbound.has(id)
      )
        continue;
      // Nothing agreed is settled too, unless the kind's first agreement would
      // then take the vendor's value over the row's.
      if (held === undefined && kind.firstAgreement !== undefined) continue;
      const connected = edges.get(id)?.edges;
      let next =
        held === undefined
          ? {
              vendor: {},
              marfa: {},
              state: agreedState(item.state),
            }
          : vouch(kind, item, agreeWritten(held, [item]));
      if (connected !== undefined)
        next = connections.agreeWritten(id, next, [], connected);
      if (next.settled === undefined || next.settled !== begun?.since) {
        const standing = await connections.standing(
          item,
          kind,
          next,
          connected ?? [],
        );
        const stood: StoodAt = {
          ...(log === undefined || since === undefined
            ? asItStands
            : {
                ...(await stoodAt(kind, item, next, since, log)),
                ...(held?.settled === settledPartly(since) && {
                  state: held.state,
                }),
                connections: standingAt(
                  {
                    drawn: (edge) => sinceRestore.isDrawn(id, edge, since),
                    moved: (edge) => sinceRestore.isMoved(id, edge, since),
                  },
                  standing,
                  next,
                  connected ?? [],
                  sinceRestore.shown(id)?.edges ?? log.edges.get(id) ?? [],
                ),
              }),
          ...(!isReadable && { fieldsUnread: true }),
        };
        const settled = settleRow(
          kind,
          row,
          next,
          standing,
          (key, message) => raised.set(key, message),
          stood,
          isRestored ? "backup" : "kind",
        );
        const isUnread = stood.fieldsUnread === true || tagsUnread.has(id);
        if (isUnsettled) Reflect.deleteProperty(settled.next, "attempted");
        if (isUnsettled && !isUnread) settled.next = withoutMark(settled.next);
        if (settled.differs && held !== undefined) {
          differing += 1;
          if (isRestored)
            dropped.note(
              settled.next.state === "trashed" &&
                next.state !== "trashed" &&
                chosenTrash(item)
                ? "binned"
                : "changed",
              spec.type,
              id,
            );
        }
        next = settled.next;
        // It is by the backup's clock, and no frame from before it is read here.
        if (isRestored) Reflect.deleteProperty(next, "stateAt");
        const { properties, connections: near } = held?.newer ?? {};
        const kept = Object.keys({ ...properties, ...near });
        if (isRestored && kept.length > 0 && next.state !== "trashed")
          dropped.note(
            "kept",
            spec.type,
            id,
            `${id}: ${kept.map(namedField).join(", ")}`,
          );
        // Nothing says what the vendor changed under a trash that is never sent.
        if (
          held !== undefined &&
          held.state !== "trashed" &&
          next.state === "trashed" &&
          chosenTrash(item)
        )
          next.missed ??= (stored.rejoined?.[spec.type] ?? 0) + 1;
        noteOwnWord(id, ownWord(kind, item, next));
        // Left out where it doesn't fit: an item whose agreement is too large to
        // save doesn't sync, and a row with no mark is at most settled twice.
        const marked =
          begun?.since === undefined
            ? next
            : {
                ...next,
                settled: isUnread ? settledPartly(begun.since) : begun.since,
              };
        if (fits(marked)) next = marked;
        if (rejoinRestored(spec.type, item, held)) savesFirst = true;
        store.set(id, next);
      }
      if (link !== next.link) keepAgreedLink(kind, item, next);
    }
    // Kept first, since once a row is settled nothing else says what it held.
    if (dropped.size > droppedKept) {
      droppedKept = dropped.size;
      sayDropped();
      savesFirst = true;
    }
    if (savesFirst) await saveOutbound();
    await store.flush([...listed.keys()], check);
    if (!isRestored) sayFromBefore(spec.type, differing);
  };
  // Before what somebody did to a row here since then.
  const stoodAt = async (
    kind: Spec,
    item: Item,
    agreement: Agreement,
    since: string,
    log: LogRead,
  ): Promise<StoodAt> => {
    const shown = sinceRestore.shown(item.id);
    const fields = watchedFields(kind).filter(
      (field) => !mirrors(kind, field, item.properties),
    );
    // The log of a type that the kind has left can reach back to before the kind
    // last began, and none here to before a restore.
    const isBefore = (at: string): boolean =>
      since !== restored?.at && !laterThan(at, since);
    const state = stateBefore(
      item.state,
      agreement.state,
      (shown ?? log.rows.get(item.id))?.frames.filter(
        (frame) => !isBefore(frame.item.updated_at),
      ) ?? [],
      sinceRestore.isBinned(item, since),
    );
    const tagged =
      log.tags.get(item.id)?.findLast(({ raw }) => isBefore(raw.updated_at)) ??
      (since === restored?.at ? shown?.before : undefined);
    return {
      fields: sinceRestore.isChanged(kind, item, since)
        ? writtenSince(kind, fields, await writtenTo(kind, item, since))
        : asItStands.fields,
      ...(item.state === "trashed" &&
        changedInMarfa(agreement, fields, item.properties).length > 0 && {
          fieldsUnread: true,
        }),
      ...(state !== undefined && { state }),
      ...(tagged !== undefined && { tagged }),
      tagsWritten:
        tagsUnread.has(item.id) ||
        (tagged === undefined && log.tagged.has(item.id)),
    };
  };
  const writtenTo = async (
    kind: Spec,
    item: Item,
    since: string,
  ): Promise<Written[]> => {
    const { raw } = setup.marfa;
    const live = await raw.item(item.id, true);
    if (live === undefined) return [];
    const declared = connector.types.find(({ type }) => type.id === kind.type);
    const views = new Map<string, Former | undefined>();
    const written: Written[] = [];
    for (const one of [...(await raw.versions(item.id)), live]) {
      const { version, type, properties, writer } = one;
      if (version > item.version) break;
      const isOn = type === applied.plan?.map.servedAs(item.id);
      if (!isOn && declared !== undefined && !views.has(type))
        views.set(type, await formerReading(given, stored, declared, type));
      written.push({
        properties: isOn
          ? applied.plan.map.view(item.id, properties)
          : (views.get(type)?.read(properties) ?? properties),
        byKit: writer?.kind === "key" && ownKeys.includes(writer.id),
        isReplaced:
          one !== live && sinceRestore.isReplaced(item.id, one, since),
      });
    }
    return written;
  };
  // Every row that this run settles, or reads as new or purged.
  const knowSinceRestore = async (
    settledKinds: ReadonlyMap<string, ReadonlyMap<string, TaggedRow>>,
    log: LogRead,
  ): Promise<void> => {
    if (restored === undefined) return;
    sinceRestore.forget();
    await sinceRestore.know([
      ...[...settledKinds].flatMap(([type, rows]) =>
        beganRestored(type) ? [...rows.keys()] : [],
      ),
      ...behinds.flatMap(({ own, rows }) =>
        rows.flatMap(({ item, isUnsettled }) =>
          settledKinds.has(own) || isUnsettled ? [item.id] : [],
        ),
      ),
      ...unsettledIn().map(({ id }) => id),
      ...[...log.rows].flatMap(([id, seen]) =>
        seen.purged || store.get(id) === undefined ? [id] : [],
      ),
    ]);
  };
  // A row on a type that its kind has left is settled there, as any other of the
  // kind.
  const settleWaiting = async (
    settledKinds: ReadonlyMap<string, unknown>,
    edges: LogRead["edges"],
  ): Promise<void> => {
    for (const { own, type, plan, rows, log } of behinds) {
      const { spec } = lane(own);
      const begins = settledKinds.has(own);
      const items = new Map(
        rows.flatMap(({ item, isUnsettled }) =>
          begins || isUnsettled ? [[item.id, item]] : [],
        ),
      );
      if (!spec.twoWay || items.size === 0) continue;
      const listed = new Map(
        (await given.marfa.taggedRows(type)).flatMap((row) => {
          const { id } = row.raw;
          const item = items.get(id);
          return item === undefined || store.get(id) === undefined
            ? []
            : [[id, { ...row, item }]];
        }),
      );
      await settleRows(spec, listed, { ...log, edges }, plan !== undefined);
    }
  };
  // One in the bin is settled once it's out, but for a trash that isn't to be sent.
  // Settled again there, one made since would no longer wait.
  const unsettledIn = (): Item[] =>
    [...store.agreements()].flatMap(([id, agreement]) => {
      const { item, spec } = inLane(id) ?? {};
      const isDue =
        agreement.settled === unsettled
          ? item?.state !== "trashed" || agreement.state !== "trashed"
          : isSettledPartly(agreement) && item?.state !== "trashed";
      return item !== undefined &&
        spec?.twoWay === true &&
        isDue &&
        !isWaiting(id)
        ? [item]
        : [];
    });
  // Each other row that no run has settled, as this one reads it.
  const settleUnsettled = async (
    logOf: (type: string) => LogRead,
    settledKinds: ReadonlyMap<string, ReadonlyMap<string, TaggedRow>>,
  ): Promise<void> => {
    const byType = new Map<string, Map<string, TaggedRow>>();
    const take = (row: TaggedRow): void => {
      const { id } = row.item;
      const log = logOf(row.item.type);
      const seen = log.rows.get(id);
      const item = seen?.frames.at(-1)?.item ?? row.item;
      if (seen?.purged === true || item.type !== row.item.type) return;
      const shown = log.tags.get(id)?.at(-1);
      const rows = byType.get(item.type) ?? new Map<string, TaggedRow>();
      rows.set(id, { ...row, ...shown, item });
      byType.set(item.type, rows);
    };
    for (const [type, rows] of settledKinds)
      if (beganRestored(type)) for (const row of rows.values()) take(row);
    const others = unsettledIn().filter(
      ({ id, type }) => byType.get(type)?.has(id) !== true,
    );
    const tagged = await setup.marfa.taggedMany(others.map(({ id }) => id));
    for (const item of others) {
      const row = tagged.get(item.id);
      if (row !== undefined) take(row);
      else if (
        item.state !== "trashed" ||
        !isBinnedSince(item, carriedKinds[item.type])
      ) {
        tagsUnread.add(item.id);
        take({ item, raw: item, tags: [] });
      }
    }
    for (const [type, rows] of byType)
      await settleRows(lane(type).spec, rows, logOf(type));
  };
  // Read before the log, as `settleKind` reads its rows.
  const settleCarrying = async (
    spec: Spec,
    of: readonly Carrying[],
  ): Promise<void> => {
    const last = of.at(-1);
    if (last === undefined) return;
    const listed = (await setup.marfa.taggedRows(spec.type)).filter(
      ({ item }) => item.type === spec.type,
    );
    const { rows } = lane(spec.type);
    await rows.vetOwners(listed.map(({ item }) => item));
    await store.fetch(listed.map(({ item }) => item.id));
    // A mapping that left the link out kept it in the agreement alone, and the
    // vendor's entry finds a row by the row's own.
    const unwritten = new Map(
      listed.flatMap(({ item, raw }): [string, string][] => {
        const agreement = store.get(item.id);
        return agreement?.link === undefined ||
          spec.link === undefined ||
          item.state === "trashed" ||
          rows.linkOf(item.properties) === agreement.link ||
          placeIn(
            placesBefore(agreement, of, raw.type, spec.type),
            spec.link,
          ) !== undefined
          ? []
          : [[item.id, agreement.link]];
      }),
    );
    if (unwritten.size > 0) await rows.named([...unwritten.values()]);
    for (const { item, raw } of listed) {
      check();
      const kind = forRow(spec, item);
      const link = unwritten.get(item.id);
      if (link !== undefined && kind.owned !== false) {
        let taken = (await rows.holderBeside(item.id, link)) !== undefined;
        if (!taken)
          try {
            await rows.setLink(item, link, "id");
          } catch (error) {
            if (!(error instanceof LinkTaken)) throw error;
            taken = true;
          }
        const agreed = store.get(item.id);
        if (taken && kind.link !== undefined && agreed !== undefined) {
          keepAgreedLink(kind, item, agreed);
          store.set(item.id, {
            ...agreed,
            waiting: { ...agreed.waiting, [kind.link]: item.updated_at },
          });
        }
      }
      const agreed = store.get(item.id);
      // A create sends the row as it stands, but what one with no answer made holds
      // what the row held under the mapping of then.
      if (
        agreed === undefined ||
        kind.owned === false ||
        (kind.link !== undefined &&
          agreed.link === undefined &&
          !awaitsLink(agreed) &&
          outbound.get(item.id)?.change.kind !== "created") ||
        agreed.carriedAs?.id === last.id
      )
        continue;
      const before = placesBefore(agreed, of, raw.type, spec.type);
      const agreement = agreeWritten(agreed, [
        {
          version: raw.version,
          properties: ownFields(raw, kind.fields, before),
        },
      ]);
      const written = writtenIn(kind, agreement, before);
      const fresh = freshOn(
        kind,
        raw.properties,
        agreement,
        before,
        placesOn(last, raw.type),
      );
      const unsent = { ...agreement.unsent };
      for (const field of [...fresh.quiet, ...fresh.byHand]) {
        const place = placeIn(before, field);
        if (
          place !== undefined &&
          field !== tagsKey &&
          kind.twoWay &&
          !mirrors(kind, field, item.properties) &&
          agreement.byHand?.includes(field) !== true &&
          (awaitsLink(agreement)
            ? agreement.sent !== undefined &&
              !wasSentAs(agreement, field, markOf(raw.properties, place)) &&
              !isUnfilled(agreement, field, markOf(raw.properties, place))
            : markOf(raw.properties, place) !== written(place))
        )
          unsent[field] = { mark: markOf(raw.properties, place), place };
      }
      store.set(
        item.id,
        settleFields(
          kind,
          item,
          raw.properties,
          { ...agreement, unsent },
          fresh,
          last.id,
          (key, message) => raised.set(key, message),
        ),
      );
    }
    await store.flush(
      listed.map(({ item }) => item.id),
      check,
    );
  };
  // A row made by hand before its kind was carried has nothing agreed, and no
  // frame of its own says its tags changed.
  const taggedSince = async (
    settled: ReadonlyMap<string, ReadonlyMap<string, TaggedRow>>,
  ): Promise<string[]> => {
    const named = [...(read?.tagged ?? [])]
      .filter(
        ([id, type]) =>
          carriedKinds[type]?.since !== undefined &&
          specs.get(type)?.twoWay === true &&
          specs.get(type)?.tags?.sends === true &&
          !outbound.has(id),
      )
      .map(([id]) => id);
    await store.fetch(named);
    const changed: string[] = [];
    for (const [id, now] of await setup.marfa.taggedMany(
      named.filter((id) => store.get(id) === undefined),
    )) {
      const { item } = now;
      const { spec, rows } = lane(item.type);
      const kind = forRow(spec, item);
      const choice = kind.tags;
      const before = settled.get(item.type)?.get(id);
      if (
        !kind.twoWay ||
        kind.link === undefined ||
        choice === undefined ||
        item.state !== "active" ||
        rows.linkOf(item.properties) !== undefined ||
        (before !== undefined &&
          mark(carriedTags(before, choice)) ===
            mark(carriedTags(now, choice)) &&
          before.tags.includes(favoriteTag) === now.tags.includes(favoriteTag))
      )
        continue;
      rows.adopt(item);
      store.set(id, {
        vendor: {},
        marfa: {},
        state: "active",
        waiting: { [createKey]: item.updated_at },
      });
      changed.push(id);
    }
    return changed;
  };
  // What a row that stands as agreed adds to the count of the kit's own writes, or
  // nothing where the run may have something to do with it.
  const ownIn = (row: TaggedRow): number | undefined => {
    const { item } = row;
    const agreement = store.get(item.id);
    const { spec: on, rows } = lane(item.type);
    const spec = specFor(on, item.id);
    const kind = forRow(spec, item);
    const link = rows.linkOf(item.properties);
    if (
      spec.otherKind?.(item) !== undefined ||
      (link !== undefined && ownersItem(spec, item))
    )
      return undefined;
    if (agreement === undefined) return kind.twoWay ? undefined : 0;
    if (
      isListed(agreement) ||
      agreement.writing !== undefined ||
      (kind.twoWay &&
        (agreement.settled === unsettled || isSettledPartly(agreement)))
    )
      return undefined;
    if (kind.link !== undefined && link !== agreement.link) return undefined;
    const edits = readEdits(
      spec,
      { frames: [{ item }], purged: false },
      item,
      agreement,
      { vouch, settled: false },
    );
    return !isDeepStrictEqual(edits.next, agreement) ||
      (on.tags !== undefined && !tagsStand(row, on.tags, agreement.tags))
      ? undefined
      : edits.own;
  };
  let keptBytes = 0;
  // Reads every row of the type into the log's read, as if the log had named it,
  // less those that stand as agreed, which would not all fit in memory.
  const compareWhole = async (
    log: LogRead,
    type: string,
    listings: EdgeListings,
  ): Promise<void> => {
    const { tags } = lane(type).spec;
    for await (const page of setup.marfa.taggedPages(
      type,
      tags !== undefined,
    )) {
      const rows = page.filter(({ item }) => item.type === type);
      const ids = rows.map(({ item }) => item.id);
      const unread = new Set(ids.filter((id) => !store.isRead(id)));
      await store.fetch(ids);
      const quiet = new Map<string, number>();
      for (const row of rows) {
        const { id } = row.item;
        if (purged.has(id) || log.rows.has(id)) continue;
        const count = ownIn(row);
        if (count !== undefined) quiet.set(id, count);
      }
      const unchanged = await connections.unchanged(
        type,
        ids.filter((id) => quiet.has(id) && store.get(id) !== undefined),
        listings,
      );
      for (const { item } of rows) {
        const { id } = item;
        const agreement = store.get(id);
        const count = quiet.get(id);
        if (
          count !== undefined &&
          (agreement === undefined || unchanged.has(id))
        ) {
          own += count;
          if (keptBytes < knownBytes) {
            keptBytes += JSON.stringify([item, agreement]).length;
            lane(type).rows.adopt(item);
          } else if (unread.has(id)) store.release(id);
          continue;
        }
        const seen = log.rows.get(id);
        log.rows.set(id, {
          ...seen,
          frames: [...(seen?.frames ?? []), { item }],
          purged: false,
        });
        if (!log.connected.has(id) && (connector.connections?.length ?? 0) > 0)
          log.connected.set(id, item.updated_at);
      }
    }
  };
  let recorded = false;
  // The rows the log named that nothing was agreed for.
  const unagreed = new Set<string>();

  const withoutWaiting = (agreement: Agreement): Agreement => {
    const next = { ...agreement };
    Reflect.deleteProperty(next, "waiting");
    return next;
  };
  // A move the kit made on the vendor's word is agreed though the run that made
  // it ended before it saved that. One that came with another row's move waits
  // for `remake`, whoever moved it. Answers the rows agreed.
  const agreeOwnMoves = async (ids: Iterable<string>): Promise<string[]> => {
    const moved = [...ids].filter((id) => {
      const agreement = store.get(id);
      return (
        agreement?.waiting?.[stateKey] !== undefined &&
        agreement.stateBy !== "cascade"
      );
    });
    // The kit names each row it bins in its state first.
    const binned = moved.filter(
      (id) => withdrawnIds.has(id) || trashing.has(id),
    );
    const agreed: string[] = [];
    for (const item of await setup.marfa.withWriters(
      moved.filter((id) => !binned.includes(id)),
      binned,
    )) {
      const agreement = store.get(item.id);
      if (agreement === undefined || !movedByKit(item)) continue;
      const waiting = { ...agreement.waiting };
      Reflect.deleteProperty(waiting, stateKey);
      const next: Agreement = {
        ...withoutWaiting(
          item.state === "trashed" ? agreement : outOfBin(agreement),
        ),
        state: agreedState(item.state),
        ...(Object.keys(waiting).length > 0 && { waiting }),
      };
      for (const key of [
        "doubted",
        "stateBy",
        "stateAt",
        ...(carriable(waiting)
          ? []
          : (["refused", "declined", "made"] as const)),
      ] as const)
        Reflect.deleteProperty(next, key);
      if (item.state !== "active") {
        next.stateBy = "vendor";
        next.stateAt = item.updated_at;
      }
      store.set(item.id, next);
      agreed.push(item.id);
    }
    return agreed;
  };
  // A row's link and read-only fields put back; its mirrored connections and
  // waiting marks are left for `putBack` to finish across every row at once.
  const putBackFields = async (
    id: string,
  ): Promise<
    | {
        id: string;
        kind: Spec;
        current: Item;
        agreement: Agreement;
        back: readonly string[];
        connecting: boolean;
        settles: boolean;
      }
    | undefined
  > => {
    const agreement = store.get(id);
    const found = await find(id);
    if (agreement !== undefined && found?.item.state === "trashed") {
      keepAgreedLink(found.spec, found.item, agreement);
    }
    if (
      agreement?.waiting === undefined ||
      agreement.copy === true ||
      found === undefined ||
      isWaiting(id) ||
      found.spec.owned === false ||
      found.item.state === "trashed"
    ) {
      return undefined;
    }
    const { spec: kind, rows } = found;
    let current = found.item;
    if (linkTaken.has(id)) return undefined;
    if (
      agreement.link !== undefined &&
      rows.linkOf(current.properties) !== agreement.link
    ) {
      try {
        await rows.setLink(current, agreement.link, "id");
      } catch (error) {
        if (!(error instanceof LinkTaken)) throw error;
        linkTaken.set(id, id);
        const lost = `the ${kind.link ?? "link"} of ${id} was changed in Marfa and cannot be put back`;
        const free =
          "To put it back, clear it from that item or delete that item permanently";
        let said = `${lost}: ${error.message}. ${free}`;
        if (error.unnamed !== undefined) {
          const find = `${lost}, because another item holds it. ${free}. To find that item, `;
          said = `${find}run \`marfa items lookup --type ${applied.plan?.map.servedAs(id) ?? current.type} ${shellWord(`--link=${error.unnamed}`)}\``;
          // A condition past its cap is cut, and a cut command reads as whole.
          if (
            holdsAddress(error.unnamed) ||
            logger.redact(said).length > conditionCap
          ) {
            said = `${find}look it up by the link that ${id} held before${quoted(error.unnamed)}`;
          }
        }
        raised.set(`link-taken:${id}`, said);
        keepAgreedLink(kind, current, agreement);
        return undefined;
      }
      current = rows.known(id) ?? current;
      keepAgreedLink(kind, current, agreement);
      raised.set(...linkPutBack(kind.link ?? "link", id));
    }
    const stale = changedInMarfa(
      agreement,
      kind.fields.filter(
        (field) =>
          mirrors(kind, field, current.properties) && field !== kind.link,
      ),
      current.properties,
    );
    const back = stale.length === 0 ? [] : await rows.putBack(id, stale, true);
    if (back.length > 0) {
      raised.set(`put-back:${id}`, putBackText(id, back));
    }
    const types = connections.typesFrom(kind.type);
    const mirrored = types.filter((type) => connections.mirrored(kind, type));
    // A create's mirrored connections place it, so they are not put back.
    const told = !kind.twoWay || agreement.link !== undefined;
    return {
      id,
      kind,
      current,
      agreement,
      back,
      connecting:
        mirrored.length > 0 &&
        told &&
        agreement.waiting[connectionsKey] !== undefined,
      settles: told && mirrored.length === types.length,
    };
  };
  const putBack = async (ids: Iterable<string>): Promise<void> => {
    const rows = [];
    let left = [...ids];
    // A link put back may free the one another row waits for.
    for (;;) {
      const before = relinked.size;
      for (const id of left) {
        const row = await putBackFields(id);
        if (row !== undefined) rows.push(row);
      }
      if (linkTaken.size === 0 || relinked.size >= before) break;
      left = [...linkTaken.keys()];
      await findTaken();
    }
    const connecting = rows.filter((row) => row.connecting);
    if (connecting.length > 0) {
      const edges = await connections.edgesOf(connecting.map((row) => row.id));
      const agreed = await connections.putBack(
        connecting.map(({ id, kind, current, agreement }) => ({
          item: current,
          spec: kind,
          agreement: store.get(id) ?? agreement,
          edges: edges.get(id)?.edges ?? [],
        })),
      );
      for (const [id, agreement] of agreed) store.set(id, agreement);
    }
    for (const { id, kind, agreement, back, settles } of rows) {
      const waiting = { ...store.get(id)?.waiting };
      for (const field of [
        ...back,
        ...(kind.link === undefined ? [] : [kind.link]),
        ...(settles ? [connectionsKey] : []),
      ]) {
        Reflect.deleteProperty(waiting, field);
      }
      const now = withoutWaiting(store.get(id) ?? agreement);
      if (!carriable(waiting)) {
        Reflect.deleteProperty(now, "refused");
        Reflect.deleteProperty(now, "declined");
        Reflect.deleteProperty(now, "made");
      }
      store.set(id, {
        ...now,
        ...(Object.keys(waiting).length > 0 && { waiting }),
      });
    }
  };
  const linksOf = async (
    ids: Iterable<string>,
    named: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  ): Promise<Map<string, Set<string>>> => {
    const links = new Map(
      [...named].map(([type, values]) => [type, new Set(values)]),
    );
    for (const id of ids) {
      const link = store.get(id)?.link;
      const found = link === undefined ? undefined : await find(id);
      if (link === undefined || found === undefined) continue;
      const values = links.get(found.spec.type) ?? new Set<string>();
      values.add(link);
      links.set(found.spec.type, values);
    }
    return links;
  };
  const withWaiting = async (
    named: ReadonlyMap<string, ReadonlySet<string>>,
    ids: ReadonlySet<string>,
  ): Promise<ReadonlyMap<string, ReadonlySet<string>> | undefined> => {
    if (ids.size > wholeAbove) return undefined;
    const merged = await linksOf(ids, named);
    for (const [type, values] of merged) {
      lane(type).rows.archivable = values;
    }
    for (const { spec, rows } of lanes.values()) {
      rows.archivable ??= merged.get(spec.type) ?? new Set();
    }
    return merged;
  };
  const heldBack = (id: string): void => {
    raised.set(
      `create-held:${id}`,
      `${id} is not sent to the vendor until the vendor has each row its read-only connections name`,
    );
  };
  // From what is known as the run ends: a create is settled once its item is
  // linked or its agreement names no try of it, and one in the journal is the
  // journal's to name.
  const sayUnanswered = (): void => {
    const known = (id: string): boolean =>
      [...lanes.values()].some(({ rows }) => rows.known(id) !== undefined);
    if (unansweredRead) {
      for (const id of unanswered.ids) {
        const agreement = store.get(id);
        if (
          outbound.has(id) ||
          read?.rows.get(id)?.purged === true ||
          (known(id) &&
            (agreement?.attempted === undefined ||
              agreement.link !== undefined))
        )
          unanswered.settle(id);
      }
      unanswered.expire(clock.now(), known);
    }
    const waits = [...waiting.values()];
    for (const [key, message] of unanswered.conditions(
      (id) =>
        raised.has(`unreachable:${id}`) || waits.some(({ ids }) => ids.has(id)),
    ))
      raised.set(key, message);
    for (const key of Object.keys(acknowledged.conditions))
      if (saysUnanswered(key) && !raised.has(key)) found.add(key);
  };
  // From what is known as the run ends, since the vendor may have sent one.
  const sayUnagreed = (): void => {
    const waits = [...new Set([...unagreed, ...waitingIds])].filter((id) => {
      const agreement = store.get(id);
      if (agreement === undefined) return unagreed.has(id);
      const row = inLane(id);
      return (
        row?.spec.twoWay === true &&
        unpaired(row.spec, row.item, agreement) &&
        agreement.attempted === undefined &&
        (unagreed.has(id) ||
          carriable(agreement.waiting) ||
          agreement.tags?.due === true)
      );
    });
    if (waits.length === 0) return;
    const one = waits.length === 1;
    raised.set(
      "unagreed",
      `${String(waits.length)} ${one ? "row has" : "rows have"} nothing agreed with the vendor yet, so nothing is carried for ${one ? "it" : "them"} until the vendor next sends ${one ? "it" : "them"}, and for one in the bin, until it is restored first: ${someOf(waits)}`,
    );
  };
  // From what is known as the run ends, since the vendor may have replaced one.
  const sayUnsent = (): void => {
    const said: { id: string; text: string; fields: string[] }[] = [];
    const own = new Map<Spec, Map<string, string | null>>();
    const sendsAgain = (id: string, field: string, { mark }: Unsent) => {
      const change = outbound.get(id)?.change;
      return (
        change?.changed.includes(field) === true &&
        unsentMark(lane(change.item.type).spec, change.item, field) === mark
      );
    };
    for (const [id, agreement] of store.agreements()) {
      const row = inLane(id);
      if (row?.spec.twoWay !== true || isWaiting(id)) continue;
      const { item, spec } = row;
      const unsent = unsentEdits(spec, item, agreement);
      const next = { ...agreement, unsent };
      if (!isDeepStrictEqual(unsent, agreement.unsent ?? {}))
        store.set(id, next);
      if (item.state === "trashed") continue;
      const status = statusOf(spec);
      const word = ownWord(spec, item, next);
      if (word !== undefined && status !== undefined) {
        const kind = lane(spec.type).spec;
        own.set(
          kind,
          (own.get(kind) ?? new Map<string, string | null>()).set(id, word),
        );
        if (unsent[status]?.mark !== agreement.unsent?.[status]?.mark)
          noteOwnWord(id, word);
      }
      const standing = Object.fromEntries(
        Object.entries(unsent).filter(
          ([field, edit]) =>
            (word === undefined || field !== status) &&
            next.waiting?.[field] === undefined &&
            !sendsAgain(id, field, edit) &&
            isUnsent(spec, item, next, field, edit),
        ),
      );
      const fields = Object.keys(standing);
      if (fields.length > 0)
        said.push({ id, text: unsentText(id, standing), fields });
    }
    for (const [kind, rows] of own)
      raised.set(
        `mapping-status-back:${kind.fieldMap?.label ?? kind.type}`,
        ownWordsText(kind, rows),
      );
    if (said.length <= givenUpNamed)
      for (const { id, text } of said) raised.set(`edit-left:${id}`, text);
    else
      raised.set(
        "edits-left",
        `${String(said.length)} rows each hold a change made in Marfa that is not sent: ${someOf(said.map(({ id, fields }) => `${fields.join(", ")} on ${id}`))}; to send one, change it to another value in Marfa`,
      );
  };
  const linkedAs = (kind: Spec, item: Item, link: string | undefined): Item => {
    if (
      kind.link === undefined ||
      lane(kind.type).rows.linkOf(item.properties) === link
    )
      return item;
    const properties = { ...item.properties };
    if (link === undefined) Reflect.deleteProperty(properties, kind.link);
    else properties[kind.link] = link;
    return { ...item, properties };
  };
  // A row a person relinked that could not be put back, being in the bin or
  // its link taken, is carried by the link the two sides agreed.
  const byAgreedLink = (kind: Spec, item: Item, agreement: Agreement): Item =>
    agreement.link === undefined ? item : linkedAs(kind, item, agreement.link);
  const declinedMessage = (
    message: string,
    fields: readonly string[],
    landed: readonly string[],
    waits: readonly string[],
    copy?: string,
  ): string => {
    const named = [
      ...fields.map(namedField),
      ...landed.map((type) => `the ${type} connections`),
    ];
    const parts = [message];
    if (copy !== undefined)
      parts.push(
        `what the person changed is kept in Marfa as the conflicted copy ${copy}`,
      );
    if (named.length > 0)
      parts.push(
        `${named.join(", ")} ${named.length === 1 && fields.length === 1 ? "was" : "were"} put back`,
      );
    if (waits.length > 0)
      parts.push(
        `the put-back of ${waits.map((type) => `the ${type} connections`).join(", ")} is waiting`,
      );
    return parts.join("; ");
  };
  // Undoes a declined change's connections, one write per type where Marfa
  // allows, and keeps them waiting while the row's edges differ from what was
  // agreed.
  const undoDeclined = async (
    item: Item,
    undo: Undo,
  ): Promise<{ landed: string[]; waits: string[] }> => {
    const edgesNow = async () =>
      (await connections.edgesOf([item.id])).get(item.id)?.edges ?? [];
    const { landed, waits } = await connections.putBackDeclined(
      item,
      undo,
      await edgesNow(),
    );
    const after = store.get(item.id);
    if (
      after !== undefined &&
      waits.length === 0 &&
      !(await connections.differ(item, after, await edgesNow()))
    ) {
      const next: Agreement = { ...after };
      const waiting = { ...after.waiting };
      Reflect.deleteProperty(waiting, connectionsKey);
      Reflect.deleteProperty(next, "waiting");
      if (Object.keys(waiting).length > 0) next.waiting = waiting;
      store.set(item.id, next);
    }
    return { landed, waits };
  };
  // The agreement keeps the marks of what the two sides agreed, so the vendor's
  // next change to a field finds the person's edit unagreed. A restore or
  // archive is settled, as the vendor has nothing of it to take. One since a
  // change that is sent again still waits.
  const leave = (
    item: Item,
    changed: readonly string[],
    carried: Item,
  ): void => {
    const agreement = store.get(item.id);
    if (agreement === undefined) return;
    const noted = noteEdited(
      agreement,
      changed,
      item.properties,
      item.updated_at,
    );
    const waiting = { ...agreement.waiting, ...noted.waiting };
    const next: Agreement = {
      ...agreement,
      waiting,
      edited: { ...agreement.edited, ...noted.edited },
    };
    Reflect.deleteProperty(next, "declined");
    // A trash that nobody chose isn't the vendor's to take, so its marks stay.
    const state = unchosenTrash(item)
      ? agreement.state
      : agreedState(carried.state);
    if (state !== agreement.state) {
      next.state = state;
      for (const key of ["stateBy", "stateAt", "delivered"] as const)
        Reflect.deleteProperty(next, key);
      if (state === agreedState(item.state))
        Reflect.deleteProperty(waiting, stateKey);
    }
    store.set(item.id, next);
  };
  const decline = async (
    kind: Spec,
    item: Item,
    changed: readonly string[],
    change: Change,
    error: Declined,
    moved?: JournaledCarried,
  ): Promise<void> => {
    if (
      error.leave &&
      (change.kind === "updated" ||
        change.kind === "restored" ||
        change.kind === "archived") &&
      change.made === undefined
    ) {
      leave(item, changed, change.item);
      return;
    }
    const rows = lane(kind.type).rows;
    const keeping: CopyKept | undefined = error.keepCopy ? {} : undefined;
    // Neither a create nor the first change after one whose answer was lost
    // was ever agreed, so none of its fields has a value to go back to.
    const unagreed = change.kind === "created" || change.made !== undefined;
    const back =
      changed.length === 0 ||
      item.state === "trashed" ||
      unagreed ||
      isWaiting(item.id)
        ? []
        : await rows.putBack(item.id, changed, false, keeping);
    if (keeping?.refused !== undefined) {
      refuse(
        item.id,
        change,
        new Refused(
          `${error.message}; the person's version could not be kept as a conflicted copy, so nothing was put back (${keeping.refused})`,
        ),
      );
      return;
    }
    const undo = moved === undefined ? {} : undoOf(moved);
    const { landed, waits } =
      Object.keys(undo).length === 0
        ? { landed: [], waits: [] }
        : await undoDeclined(item, undo);
    raised.set(
      `declined:${item.id}`,
      declinedMessage(error.message, back, landed, waits, keeping?.copy),
    );
    const agreement = store.get(item.id);
    if (agreement === undefined) return;
    const waiting = { ...agreement.waiting };
    const edited = { ...agreement.edited };
    for (const key of [...back, stateKey, createKey]) {
      Reflect.deleteProperty(waiting, key);
    }
    // An unagreed change stays waiting under a mark of it, so its condition
    // stands each run and it is sent again only once it differs.
    // A create with no field values has none to wait under, so it waits as
    // the create it is.
    if (unagreed) {
      const noted = noteEdited(
        agreement,
        changed,
        item.properties,
        item.updated_at,
      );
      Object.assign(waiting, noted.waiting);
      Object.assign(edited, noted.edited);
      if (change.kind === "created" && !carriable(waiting))
        waiting[createKey] ??= item.updated_at;
    }
    let next: Agreement = {
      ...withoutWaiting(agreement),
      state: agreedState(item.state),
      edited,
    };
    Reflect.deleteProperty(next, "attempted");
    Reflect.deleteProperty(next, "declined");
    Reflect.deleteProperty(next, "delivered");
    if (change.kind === "trashed") next.missed ??= 0;
    if (Object.keys(waiting).length > 0) next.waiting = waiting;
    next = statusUnsent(
      kind.fieldMap,
      agreement,
      next,
      (rows.known(item.id) ?? item).properties,
    );
    const marked = unagreed
      ? withRefusal(
          next,
          sending(change),
          logger.redact(error.message),
          "declined",
        )
      : undefined;
    store.set(item.id, marked ?? next);
  };
  // The key writes no link on a row that waits, so what is agreed alone holds the
  // one that the vendor gave its item, until a move writes it.
  const linkWaiting = async (
    item: Item,
    value: string,
    foundBy: FoundBy,
  ): Promise<void> => {
    const kind = forRow(lane(item.type).spec, item);
    await store.fetch([item.id]);
    const agreement = store.get(item.id);
    if (kind.owned === false || agreement?.link === undefined)
      throw new Error("row ownership changed before linking");
    // Before the agreement: one under a link that the state doesn't name would
    // read as a person's change of the row's own.
    noteMovedOn(item.type, [agreement.link], value);
    await saveOutbound();
    store.set(
      item.id,
      vouch(kind, linkedAs(kind, item, value), {
        ...agreement,
        linking: value,
        ...alikeBy(foundBy, value, agreement),
      }),
    );
    if ((await store.flush([item.id])).has(item.id))
      throw new Unreachable(notKept(item.id));
  };
  interface Planned {
    readonly kind: Spec;
    readonly current: Item;
    readonly changeKind: ChangeKind;
    readonly unlinked: boolean;
    readonly skip?: undefined;
  }
  // The link `setLink` kept before it wrote, where the row holds it: the
  // connector's own, agreed as `setLink` would have, however the run that
  // wrote it ended.
  const vouch = (kind: Spec, item: Item, agreement: Agreement): Agreement => {
    const { attempted, linking } = agreement;
    if (
      linking === undefined ||
      kind.link === undefined ||
      lane(kind.type).rows.linkOf(item.properties) !== linking
    )
      return agreement;
    const marked = mark(linking);
    const next: Agreement = {
      ...agreement,
      vendor: { ...agreement.vendor, [kind.link]: marked },
      marfa: { ...agreement.marfa, [kind.link]: marked },
      link: agreedLink(linking),
    };
    Reflect.deleteProperty(next, "linking");
    Reflect.deleteProperty(next, "attempted");
    Reflect.deleteProperty(next, "copy");
    if (attempted === undefined) return next;
    if (agreement.link === undefined)
      return connections.unknownAtVendor(kind, { ...next, made: attempted });
    // A remake's object is live at the vendor.
    for (const key of ["stateBy", "stateAt", "doubted", "delivered"] as const)
      Reflect.deleteProperty(next, key);
    return connections.unknownAtVendor(kind, { ...next, state: "active" });
  };
  // Settling marks Marfa's side of a row whose create is still unanswered, so a
  // create the vendor never took has to unsay it. A field with the vendor's own
  // mark was agreed, and stays.
  const withoutFields = (
    { link }: Pick<Spec, "link">,
    agreement: Agreement,
  ): Agreement => ({
    ...agreement,
    marfa: Object.fromEntries(
      Object.entries(agreement.marfa).filter(
        ([field]) => field === link || agreement.vendor[field] !== undefined,
      ),
    ),
  });
  const planOf = (
    spec: Spec,
    item: Item,
    agreement: Agreement,
  ):
    | { readonly skip: "foreign" }
    | {
        readonly skip: "cascade" | "cascaded" | "untold" | "held" | "waits";
        readonly kind: Spec;
      }
    | Planned => {
    const kind = forRow(spec, item);
    if (kind.owned === false) return { skip: "foreign" };
    if (connector.onChange === undefined || !kind.twoWay)
      return { skip: "foreign" };
    const holdsUnagreed = unpaired(kind, item, agreement);
    if (holdsUnagreed && agreement.attempted === undefined)
      return { skip: "foreign" };
    // What changed before a trash nobody chose waits for the row's restore.
    if (agreement.stateBy === "cascade") return { skip: "cascade", kind };
    if (item.state === "trashed" && unchosenTrash(item))
      return { skip: "cascaded", kind };
    // A link on a row whose create sent got none back, that `setLink` did not
    // keep as its own, is not the connector's to use: nothing is carried by
    // it, and it is left alone, whoever put it there.
    if (holdsUnagreed && item.state !== "trashed")
      return { skip: "held", kind };
    // A trash of a row whose create sent got no link back carries no link
    // the row holds since, which a person may have typed.
    const unlinked = kind.link !== undefined && agreement.link === undefined;
    if (
      unlinked &&
      item.state === "trashed" &&
      agreement.attempted === undefined
    )
      return { skip: "untold", kind };
    const current = unlinked
      ? linkedAs(kind, item, undefined)
      : byAgreedLink(kind, item, agreement);
    // A trash of a row whose create got no link back may still find it made.
    const changeKind: ChangeKind = unlinked
      ? current.state === "trashed"
        ? "trashed"
        : "created"
      : current.state !== agreement.state || isBinnedAgain(agreement, item)
        ? current.state === "trashed"
          ? "trashed"
          : current.state === "archived"
            ? "archived"
            : "restored"
        : "updated";
    // The rest is settled with the vendor once the row moves.
    if (isWaiting(item.id) && (unlinked || changeKind === "updated"))
      return { skip: "waits", kind };
    return { kind, current, changeKind, unlinked };
  };
  // The tags and favorite a create or remake makes the row with: the vendor
  // holds none of them yet, so each goes, where the choice sends them.
  const madeWith = async (
    kind: Spec,
    id: string,
  ): Promise<Pick<Change, "tags" | "favorite">> => {
    const choice = kind.off === undefined ? kind.tags : undefined;
    if (choice?.sends !== true) return {};
    const tagged = await setup.marfa.tagged(id);
    if (tagged === undefined) return {};
    const tags = carriedTags(tagged, choice);
    return {
      ...(tags.length > 0 && { tags: { added: tags, removed: [] } }),
      ...(choice.favorite && { favorite: tagged.tags.includes(favoriteTag) }),
    };
  };
  // A connection of a row in the bin waits for its restore.
  const carriesConnections = (
    { kind, current, changeKind }: Planned,
    { waiting }: Agreement,
  ): boolean =>
    current.state !== "trashed" &&
    kind.connections.size > 0 &&
    (changeKind === "created" || waiting?.[connectionsKey] !== undefined);
  // The rows of which `sendsOf` found no connection to send, so that `carry` asks
  // nothing of each. The next run reads a change since from the log.
  const unmoved = new Map<string, { agreement: Agreement; moved: Carried }>();
  const movedOf = async (
    planned: Planned,
    agreement: Agreement,
  ): Promise<Carried | undefined> => {
    const { kind, current, changeKind } = planned;
    if (isWaiting(current.id)) return undefined;
    const known = unmoved.get(current.id);
    if (known?.agreement === agreement) return known.moved;
    return carriesConnections(planned, agreement)
      ? connections.changes(
          current,
          kind,
          agreement,
          (await connections.edgesOf([current.id])).get(current.id)?.edges ??
            [],
          changeKind === "created",
        )
      : undefined;
  };
  const changeOf = async (
    { kind, current, changeKind, unlinked }: Planned,
    agreement: Agreement,
    changed: readonly string[],
    moved: Carried | undefined,
  ): Promise<Change> => {
    const attempted = unlinked ? agreement.attempted : undefined;
    // A run that died after the link landed on the row, before the agreement
    // kept it, left the first send's time as `attempted` alone.
    const made = unlinked
      ? undefined
      : (agreement.made ??
        (agreement.link === undefined ? agreement.attempted : undefined));
    const change: Change = {
      kind: changeKind,
      item: current,
      changed: new Set(changed),
      ...(attempted !== undefined && { attempted }),
      ...(made !== undefined && { made }),
      ...(changeKind === "restored" &&
        (agreement.state === "trashed" || agreement.state === "archived") && {
          was: agreement.state,
        }),
      ...(changeKind === "trashed" &&
        agreement.delivered !== undefined && { delivered: true }),
      ...(agreement.beforeTrash !== undefined && {
        beforeTrash: agreement.beforeTrash,
      }),
      ...(moved !== undefined &&
        Object.keys(moved.connections).length > 0 && {
          connections: moved.connections,
        }),
      ...(agreement.refused !== undefined && {
        refused: agreement.refused.change,
      }),
      ...(changeKind === "created" && (await madeWith(kind, current.id))),
    };
    const unagreed = unagreedOf(kind, current, agreement);
    if (unagreed !== undefined) Object.assign(change, { unagreed });
    const placement = await connections.placementOf(current, kind, agreement);
    if (placement !== undefined) Object.assign(change, { placement });
    return change.kind === "restored" ||
      kind.fieldMap?.plainStatus === true ||
      (kind.fieldMap !== undefined &&
        kind.fieldMap.statusField() === undefined &&
        kind.outboundStatusField !== undefined)
      ? replayedStatus(kind, change, current, agreement, false)
      : change;
  };
  // Found by the agreement's marks in Marfa's history, newest first, so the
  // base survives a restart and a declined change never becomes it. The
  // vendor's mark goes first, from before it changed the field, since Marfa's
  // differs where the vendor never held the row's value.
  const withAgreed = async (
    kind: Spec,
    agreement: Agreement,
    change: Change,
  ): Promise<Change> => {
    if (
      kind.agreedBase !== true ||
      change.kind === "created" ||
      change.made !== undefined
    )
      return change;
    // Marfa shows no versions of an item in the bin, so a trash has no base to
    // give. An `agreed` without the field still says that it overtook an edit,
    // whose value a connector would otherwise keep as the agreed one.
    const fields =
      change.kind === "trashed"
        ? changedInMarfa(agreement, kind.merges ?? [], change.item.properties)
        : [...change.changed];
    if (fields.length === 0) return change;
    const agreed: Record<string, JsonValue> = {};
    const wanted = new Map<string, string[]>();
    for (const field of fields) {
      const vendor = agreement.moved?.[field] ?? agreement.vendor[field] ?? "";
      const marfa = agreement.marfa[field] ?? "";
      if (vendor === "") agreed[field] = null;
      else wanted.set(field, marfa === "" ? [vendor] : [vendor, marfa]);
    }
    if (wanted.size === 0 || change.kind === "trashed")
      return { ...change, agreed };
    const versions = (await setup.marfa.versions(change.item.id)).reverse();
    for (const [field, marks] of wanted) {
      for (const marked of marks) {
        const found = versions.find(
          (version) =>
            Object.hasOwn(version.properties, field) &&
            mark(version.properties[field]) === marked,
        );
        if (found === undefined) continue;
        agreed[field] = found.properties[field] as JsonValue;
        break;
      }
    }
    return { ...change, agreed };
  };
  // The trash `carry` would send for a row this run, none where its refusal
  // stands. Reads the row from the run's batched lookup of rows the log and
  // waiting agreements name: a row only a refusal names is not read, and one
  // trashed since waits for the next preflight.
  const trashOf = async (id: string): Promise<Change | undefined> => {
    const agreement = store.get(id);
    if (agreement === undefined) return undefined;
    if (agreement.waiting === undefined && !refusedOutbound.has(id))
      return undefined;
    if (inLane(id)?.item.state !== "trashed") return undefined;
    const found = await find(id);
    if (found === undefined) return undefined;
    const settled = vouch(
      forRow(found.spec, found.item),
      found.item,
      agreement,
    );
    const plan = planOf(found.spec, found.item, settled);
    if (plan.skip !== undefined || plan.changeKind !== "trashed")
      return undefined;
    if (sharesLink(id)) return undefined;
    const change = await changeOf(plan, settled, [], undefined);
    if (refusalStands(change) || agreement.refused?.change === sending(change))
      return undefined;
    return change;
  };
  // The row with what the vendor held of it before its trash that the row can't
  // take: a field that its mapping has since left out, or a value Marfa refuses.
  const withNewer = (kind: Spec, item: Item, { newer }: Agreement): Item => {
    const properties = { ...item.properties };
    for (const [field, value] of Object.entries(newer?.properties ?? {}))
      stampStatus(kind.fieldMap, properties, field, value);
    return { ...item, properties };
  };
  // What of a row's changes may go to the vendor. A handler may take a field it
  // was not sent from the row, such as an event's start beside its end, so a
  // field left behind holds the vendor's later value there.
  const sendable = (
    kind: Spec,
    item: Item,
    agreed: Agreement,
  ): ReturnType<typeof changesOf> & { item: Item; behind: string[] } => {
    // An edit of what the vendor has in its bin goes with the restore.
    if (item.state === "trashed" || isWaiting(item.id))
      return { item, changed: [], agreement: agreed, behind: [] };
    const { changed, agreement } = changesOf(kind, item, agreed);
    const refused = lane(item.type).rows.laterRefused.get(item.id)?.values;
    const later = new Set([
      ...Object.keys(agreed.newer?.properties ?? {}),
      ...(refused?.keys() ?? []),
    ]);
    if (later.size === 0) return { item, changed, agreement, behind: [] };
    const whole = withNewer(kind, item, agreed);
    for (const [field, value] of refused ?? [])
      if (value === undefined) Reflect.deleteProperty(whole.properties, field);
      else whole.properties[field] = value;
    return {
      item: whole,
      changed: changed.filter((field) => !later.has(field)),
      agreement,
      behind: changed.filter((field) => later.has(field)),
    };
  };
  interface Sending {
    readonly id: string;
    readonly values: Readonly<Record<string, SentValue>>;
    readonly edges: Readonly<Record<string, EdgeWrite>>;
    // It takes the row's item into the vendor's bin, or out of it.
    readonly bins: boolean;
  }
  const movesBin = (item: Item, { state }: Agreement): boolean =>
    (item.state === "trashed") !== (state === "trashed");
  // What the row holds at a try of a create, an empty field too: only that tells
  // what a try with no answer made from what somebody changed there since.
  const heldAtTry = (
    kind: Spec,
    agreement: Agreement,
    { properties }: Item,
  ): Record<string, SentValue> => {
    const fields = watchedFields(kind).filter(
      (field) =>
        field !== kind.link &&
        !mirrors(kind, field, properties) &&
        !isUnfilled(agreement, field, markOf(properties, field)),
    );
    return sentValues(kind, fields, properties);
  };
  // Sent from where it is now, one that a person set since the mapping moved it is
  // as any other.
  const withFilled = (agreement: Agreement, { properties }: Item): Agreement =>
    agreement.carriedAs?.unheard === undefined
      ? agreement
      : {
          ...agreement,
          carriedAs: {
            ...agreement.carriedAs,
            unheard: agreement.carriedAs.unheard.filter(
              (field) => markOf(properties, field) === "",
            ),
          },
        };
  // Each row's agreement from before this run marked more of it as sent.
  const sentBefore = new Map<string, Agreement>();
  // Keeps what is about to be sent of these rows, in one request, so the next
  // run knows an answer that was lost. Answers the rows that must not be sent.
  const keepSent = async (
    sends: Iterable<Sending>,
  ): Promise<ReadonlySet<string>> => {
    const keeping: string[] = [];
    for (const { id, values, edges, bins } of sends) {
      const agreement = store.get(id);
      if (agreement === undefined) continue;
      const marked = withSentEdges(withSent(agreement, values), edges);
      const next: Agreement =
        bins && marked.doubted !== true ? { ...marked, doubted: true } : marked;
      if (next === agreement) {
        // Doubted by this run's read, which nothing has saved.
        if (bins) keeping.push(id);
        continue;
      }
      // What came of a change sent before in this run stands.
      if (vendorAsked.delete(id) || !sentBefore.has(id))
        sentBefore.set(id, agreement);
      store.set(id, next);
      keeping.push(id);
    }
    return store.keep(keeping, check);
  };
  const saysNotTaken = (error: unknown): boolean =>
    error instanceof Refused ||
    error instanceof Declined ||
    error instanceof Moved ||
    (error instanceof Unreachable && error.requestNotApplied === true);
  // The vendor took none of it, so a value of it there is the vendor's own.
  const unmarkSent = (id: string): void => {
    const agreement = store.get(id);
    const before = sentBefore.get(id);
    if (agreement === undefined || before === undefined) return;
    const next = withSentAs(agreement, before);
    if (before.doubted !== true) Reflect.deleteProperty(next, "doubted");
    // Without one, a later try can't tell that this sent nothing from an agreement
    // that doesn't say what was sent.
    if (awaitsLink(next) && before.attempted === undefined) next.sent ??= {};
    // It made the item all the same, with what connections isn't known.
    if (next.link !== before.link && agreement.edges !== undefined)
      next.edges = agreement.edges;
    store.set(id, next);
    // A field settled before the rest is sent leaves other marks behind.
    sentBefore.delete(id);
  };
  const unmarkUnsent = (): void => {
    for (const id of sentBefore.keys())
      if (!vendorAsked.has(id)) unmarkSent(id);
  };
  // A run that read only some of the rows says nothing of the others.
  const unseen = (type: string, id: string): boolean =>
    !lane(type).rows.reached.has(id) &&
    (hints !== undefined || leftUnread(type, id));
  // An edit of one could replace what the vendor changed there since.
  const waitsUnseen = (type: string, id: string): boolean =>
    unseen(type, id) &&
    (hints !== undefined || lane(type).spec.comparesBeforeWrite !== true);
  // The vendor took nothing of what a read that could show it says nothing of.
  // An unanswered create can keep a connector from reading anything.
  const letGoOfUntaken = (): void => {
    if (
      [...outbound.values()].some(
        (one) => making(one) && one.rejected === undefined,
      )
    )
      return;
    for (const id of waitingIds) {
      const agreement = store.get(id);
      const type = inLane(id)?.item.type;
      if (
        agreement === undefined ||
        type === undefined ||
        !holdsSent(agreement) ||
        unseen(type, id)
      )
        continue;
      if (lane(type).rows.reached.has(id)) {
        // No entry names one that the mapping dropped.
        const kept = connections.typesFrom(type);
        for (const dropped of Object.keys(agreement.edges?.sent ?? {}))
          if (!kept.includes(dropped))
            store.set(
              id,
              withoutSentEdges(store.get(id) ?? agreement, dropped),
            );
      } else if (
        // Of an item with no link yet, no read can tell.
        agreement.link !== undefined &&
        foundRows.get(type)?.has(agreement.link) !== true
      )
        store.set(id, withSentAs(agreement));
    }
  };
  // Replayed already, or a delete that waits for its place or the owner.
  const carriedApart = (id: string): boolean =>
    recovered.has(id) || (holds.asksFor(id) && !sendingConfirmed);
  // What `carry` is to send of each row, but for one whose refusal may stand.
  const sendsOf = async (ids: Iterable<string>): Promise<Sending[]> => {
    const moving: Parameters<Connections["changesOf"]>[0][number][] = [];
    const sends = [...ids].flatMap((id): Omit<Sending, "edges">[] => {
      const agreement = store.get(id);
      const found = inLane(id);
      if (
        carriedApart(id) ||
        agreement === undefined ||
        found === undefined ||
        agreement.refused !== undefined
      )
        return [];
      const { type } = found.item;
      const plan = planOf(lane(type).spec, found.item, agreement);
      if (plan.skip !== undefined || plan.changeKind === "created") return [];
      const bins = movesBin(plan.current, agreement);
      if (plan.changeKind === "trashed") return [{ id, values: {}, bins }];
      if (isWaiting(id)) return [{ id, values: {}, bins }];
      if (waitsUnseen(type, id)) return [];
      const { item, changed } = sendable(plan.kind, plan.current, agreement);
      if (carriesConnections(plan, agreement))
        moving.push({ item, spec: plan.kind, agreement });
      const values = sentValues(plan.kind, changed, item.properties);
      return [{ id, values, bins }];
    });
    const moved =
      moving.length === 0 ? undefined : await connections.changesOf(moving);
    for (const { item, agreement } of moving) {
      const found = moved?.get(item.id);
      if (
        found?.deferred === false &&
        Object.keys(found.connections).length === 0
      )
        unmoved.set(item.id, { agreement, moved: found });
    }
    const edges = new Map(
      moving.map(({ item: { id } }) => [id, sentOf(moved?.get(id))]),
    );
    return sends.map((one) => ({ ...one, edges: edges.get(one.id) ?? {} }));
  };
  const saidBehind = (item: Item, fields: readonly string[]): void => {
    const named = fields.map(namedField).join(", ");
    const { laterRefused, refusedFor } = lane(item.type).rows;
    const why = laterRefused.get(item.id)?.why ?? refusedFor.get(item.id) ?? "";
    raised.set(
      `conflict-held:${item.id}`,
      `the change made in Marfa to ${named} on ${item.id} is not sent, since the vendor changed ${fields.length === 1 ? "it" : "them"} later and Marfa refuses the vendor's change. To send yours, edit ${named} again in Marfa; to take the vendor's, correct what Marfa refuses, at the vendor or in the item's type. Marfa's reason: ${why}`,
    );
  };
  // Whether the change `carry` would send for a row this run is one the vendor
  // refused or declined that still stands, built as `carry` builds it.
  const refusedStill = async (id: string): Promise<boolean> => {
    const stored = store.get(id);
    if (
      stored === undefined ||
      (stored.refused === undefined &&
        stored.declined === undefined &&
        !refusedOutbound.has(id))
    )
      return false;
    const found = await find(id);
    if (found === undefined) return false;
    const vouched = vouch(forRow(found.spec, found.item), found.item, stored);
    const plan = planOf(found.spec, found.item, vouched);
    if (plan.skip !== undefined) return false;
    const { kind, changeKind } = plan;
    const agreement =
      changeKind === "created" ? withoutFields(kind, vouched) : vouched;
    const { item: current, changed } =
      changeKind === "trashed"
        ? { item: plan.current, changed: [] }
        : sendable(kind, plan.current, agreement);
    const change = await changeOf(
      { ...plan, current },
      agreement,
      changed,
      await movedOf({ ...plan, current }, agreement),
    );
    const marked = sending(change);
    return (
      refusalStands(change) ||
      refusedAsIs(agreement, change) ||
      agreement.declined?.change === marked
    );
  };
  // The rows this run carries a change of, less those whose refusal stands.
  const carriedNow = async (): Promise<string[]> => {
    const sent: string[] = [];
    for (const id of carrying) if (!(await refusedStill(id))) sent.push(id);
    return sent;
  };
  const replayHeld = (record: OutboundRecord): string | undefined =>
    heldFromReplay(record, specs.get(record.change.item.type), connector);
  // The purge as `onChange` sees it, with when the unanswered write was first
  // sent.
  const purgeChange = (purge: Purge): Change => {
    const item: Item = { ...purge };
    Reflect.deleteProperty(item, "refused");
    Reflect.deleteProperty(item, "logged");
    Reflect.deleteProperty(item, "checked");
    Reflect.deleteProperty(item, "held");
    const record = outbound.get(purge.id);
    const attempted = making(record) ? record?.agreement?.attempted : undefined;
    return {
      kind: "purged",
      item,
      changed: new Set(),
      ...(attempted !== undefined && { attempted }),
    };
  };
  const givenUp: string[] = [];
  const giveUp = (id: string, count: number, said: string): void => {
    givenUp.push(id);
    if (givenUp.length <= givenUpNamed) {
      raised.set(
        `purge-given-up:${id}`,
        `the purge of ${id} was refused ${String(count)} times, so it is given up and the vendor may still hold the row: ${said}`,
      );
      return;
    }
    const named = givenUp.slice(0, givenUpNamed);
    for (const one of named) {
      raised.delete(`purge-given-up:${one}`);
      Reflect.deleteProperty(acknowledged.conditions, `purge-given-up:${one}`);
    }
    raised.set(
      "purges-given-up",
      `${String(givenUp.length)} purges were each refused ${String(purgeRefusalLimit)} times, so they are given up and the vendor may still hold those rows: ${named.join(", ")} and ${String(givenUp.length - givenUpNamed)} more`,
    );
  };
  const sentEarlier = new Set(
    (stored.outbound ?? [])
      .filter((record) => record.change.kind === "purged" || deleting(record))
      .map(({ change }) => change.item.id),
  );
  // A refusal answers a purge this run first journaled, so its intent goes and
  // its room is free: asked again, it is journaled again. It does not say that
  // an earlier try never landed, so an intent an earlier run sent waits with
  // the purge until it is given up, and so does a create or remake the purge
  // overtook.
  const refusedPurge = async (item: Item, error: Refused): Promise<void> => {
    const { id } = item;
    const held = purged.get(id);
    const count =
      (held?.refused === undefined ? 0 : (held.refused.count ?? 1)) + 1;
    const said = logger.redact(error.message);
    const over = count >= purgeRefusalLimit;
    if (over) {
      purged.delete(id);
      giveUp(id, count, said);
    } else {
      purgeRefusedOf(id, said);
      purged.set(id, {
        ...item,
        ...(held?.logged !== undefined && { logged: held.logged }),
        ...(held?.checked === true && { checked: true }),
        ...(held?.held === true && { held: true }),
        refused: {
          at: clock.now().toISOString(),
          reason: capBytes(said, reasonBytes),
          count,
          ...(outbound.has(id) && { journaled: true }),
        },
      });
    }
    if (over || !(making(outbound.get(id)) || sentEarlier.has(id)))
      await finishOutbound(id);
  };
  // Whether the journaled purges, or trashes, leave no room for one more. Purges
  // refused since they were sent count only once the whole state is short of
  // room, and those no run replays, as of a kind turned off, hold nothing back.
  const journaledFill = (kind: "purged" | "trashed"): boolean => {
    const open = [...outbound.values()].filter(
      (record) =>
        record.change.kind === kind &&
        !record.acknowledged &&
        replayHeld(record) === undefined,
    );
    const unanswered = open.filter(
      ({ change }) => purged.get(change.item.id)?.refused === undefined,
    );
    return (
      (open.length > 0 && roomForPurges <= 0) ||
      Buffer.byteLength(JSON.stringify(unanswered)) > unansweredBytes
    );
  };
  // A person's trash as `onChange` sees it, with when the unanswered create or
  // remake was first sent.
  const trashOver = async (
    record: OutboundRecord,
    live: Item,
  ): Promise<Change> => {
    const kind = forRow(lane(live.type).spec, live);
    const sentWith = agreedIn(record);
    const agreement = store.get(live.id) ??
      sentWith ?? { vendor: {}, marfa: {}, state: "active" };
    // A remake's first try is dropped from the agreement once its row
    // leaves active, so the journal's copy names it.
    const attempted = agreement.attempted ?? sentWith?.attempted;
    return changeOf(
      {
        kind,
        // By the link its journal agreed: the row's own may be one a person
        // typed.
        current: linkedAs(kind, live, sentWith?.link),
        changeKind: "trashed",
        unlinked: true,
      },
      attempted === undefined ? agreement : { ...agreement, attempted },
      [],
      undefined,
    );
  };
  // The agreement of a row whose kind was settled while the write was under way.
  const settledMeanwhile = (record: OutboundRecord): Agreement | undefined => {
    const held = store.get(record.change.item.id);
    return held?.settled === record.agreement?.settled ? undefined : held;
  };
  // The condition that says how the item gets back from a type that its kind has
  // left. Marfa shows the key none on a closed one, but keeps the link of each
  // that was purged.
  const movedBy = (record: OutboundRecord): string | undefined => {
    const { id, type: own } = record.change.item;
    const name = connector.types.find(({ type }) => type.id === own)?.name;
    if (
      name === undefined ||
      agreedIn(record)?.link === undefined ||
      linksHere.has(id) ||
      formerOn(own).length === 0
    )
      return undefined;
    const asked = applied.waiting?.find(({ rewrite }) =>
      rewrite.kinds.includes(name),
    );
    return asked === undefined
      ? `mapping-former:${name}`
      : rewriteKey(asked.rewrite);
  };
  const overtaken = async (
    record: OutboundRecord,
    live: Item | undefined,
  ): Promise<Change | string | undefined> => {
    const over = overtaking(record, live, purged.get(record.change.item.id));
    if (over === undefined) return undefined;
    if (over.by === "purge") return purgeChange(over.purge);
    return over.by === "trash" ? trashOver(record, over.row) : over.reason;
  };
  const madeAgain = async (
    record: OutboundRecord,
    live: Item | undefined,
  ): Promise<void> => {
    const back = givenBack(record, live);
    if (back === undefined) return;
    outbound.set(record.change.item.id, back);
    await saveOutbound();
  };
  const outcomeOf = (
    record: OutboundRecord,
    change: Change,
    live: Item | undefined,
    overtook: boolean,
    edges: readonly Edge[] = [],
  ): ReplayOutcome => {
    const { id, type } = change.item;
    const agreement = store.get(id);
    return replayOutcome(record, change, live, {
      declared: specs.get(type),
      overtook,
      sharesLink: sharesLink(id),
      refused: refusedOutbound.has(id),
      purgeWaits: waitsRefused(purged.get(id)),
      refusedAsIs: agreement !== undefined && refusedAsIs(agreement, change),
      agreement,
      edges,
    });
  };
  // The copies the originals' agreements name, read as loaded: the log's read
  // of a row may drop `copying` from an original that no longer waits, and the
  // copy is still to be held.
  const copyingOf = (ids: Iterable<string>): Map<string, string> => {
    const named = new Map<string, string>();
    for (const id of ids) {
      const copying = store.get(id)?.copying;
      if (copying !== undefined) named.set(id, copying.id);
    }
    return named;
  };
  // A run lost after Marfa wrote a declined edit's copy and before the copy's
  // agreement was saved leaves only the original's `copying` to know it by,
  // and that goes once the original is carried; so it is held before any row
  // is. Answers the copies that now wait to be looked at.
  const keptCopies = async (
    copying: ReadonlyMap<string, string>,
  ): Promise<string[]> => {
    const named = new Set<string>();
    for (const [id, copy] of copying) {
      const kind = inLane(id)?.spec;
      if (kind?.copies?.create === false && kind.link !== undefined)
        named.add(copy);
    }
    if (named.size === 0) return [];
    await store.fetch([...named]);
    await fetchRows(named);
    const waits: string[] = [];
    for (const id of named) {
      const had = store.get(id);
      if (had?.copy === true) continue;
      if (had !== undefined) {
        store.set(id, { ...had, copy: true });
        continue;
      }
      // A copy not yet written is held by the declined edit's next try.
      const copy = inLane(id)?.item;
      if (copy === undefined) continue;
      store.set(
        id,
        copy.state === "active"
          ? {
              vendor: {},
              marfa: {},
              state: "active",
              waiting: { [createKey]: copy.updated_at },
              copy: true,
            }
          : { vendor: {}, marfa: {}, state: "trashed", copy: true },
      );
      if (copy.state === "active") waits.push(id);
    }
    return waits;
  };
  // A conflicted copy is Marfa's record of an edit that lost to another
  // writer's, not a new item: left for a person to resolve, unlinked and
  // waiting, so every run looks again and removing its tag carries it, unless
  // the kind never creates one, which keeps it as a copy once seen. Its
  // original is not named, since a connector's key cannot read the derived-from
  // edge. A row gone since is left, and one whose create was sent is never
  // asked.
  const leftInMarfa = async (
    kind: Spec,
    item: Item,
    agreement: Agreement,
  ): Promise<boolean> => {
    const tags = await setup.marfa.tags(item.id);
    if (tags === undefined) return true;
    const never = kind.copies?.create === false;
    const tagged = tags.includes(conflictedCopyTag);
    if (!tagged && !(never && agreement.copy === true)) return false;
    if (never && agreement.copy !== true)
      store.set(item.id, { ...agreement, copy: true });
    raised.set(
      `conflicted-copy:${item.id}`,
      kind.copies?.condition?.(item) ??
        `${item.id} ${tagged ? `is tagged ${conflictedCopyTag}, which Marfa gives the copy it writes when two edits collide` : "was kept as a conflicted copy"}, so it is not created at the vendor: keep what you want from it in the original and put it in the bin${never ? "" : ", or remove the tag to have it created as a new item"}`,
    );
    return true;
  };
  // Which of the rows that hold one link is the vendor's item, where the kind
  // lands on a type that holds the link as a plain property. The rest are
  // copies of it. A copy has its original's source and no `source_id`, as Marfa
  // writes each (`versions/copy-source`, `versions/copy-no-key`). A row agreed
  // under another link is neither: a person typed this one, and it is put back.
  const partCopies = (
    map: TypeMap,
    held: readonly Item[],
  ): { item: Item | undefined; copies: Item[] } => {
    const ranks = new Map<Item, number>();
    for (const row of held) {
      const link = map.linkBy(row);
      const { link: had, linking } = store.get(row.id) ?? {};
      const agreed = had === link || linking === link;
      if (had !== undefined && !agreed) continue;
      ranks.set(
        row,
        typeof row.source_id === "string"
          ? 0
          : (agreed ? 1 : 3) + (map.isTagged(row.id) ? 1 : 0),
      );
    }
    const [first] = [...ranks].sort(
      ([one, rank], [other, against]) =>
        rank - against || (madeBefore(one, other) ? -1 : 1),
    );
    // Tagged and never agreed, so its item is gone.
    const item = first === undefined || first[1] === 4 ? undefined : first[0];
    const copies = [...ranks].flatMap(([row, rank]) =>
      row.id !== item?.id &&
      rank > 0 &&
      (map.isTagged(row.id) || row.source === connector.source)
        ? [row]
        : [],
    );
    return { item, copies };
  };
  // Nothing is agreed with the vendor for a copy, whatever an earlier run took
  // it for, unless a create of its own was sent.
  const holdCopies = async (
    map: TypeMap,
    copies: readonly Item[],
  ): Promise<void> => {
    await store.fetch(copies.map(({ id }) => id));
    await sinceRestore.know(
      copies.flatMap(({ id }) => (store.get(id)?.copy === true ? [] : [id])),
    );
    for (const row of copies) {
      const { id } = row;
      const had = store.get(id);
      map.copies.set(id, had?.linking);
      const item = map.apart(row);
      const kind = forRow(lane(item.type).spec, item);
      if (kind.owned === false) continue;
      const sent =
        making(outbound.get(id)) ||
        (had?.attempted !== undefined && had.link === undefined);
      if (had?.copy !== true && !sent) {
        outbound.delete(id);
        if (had !== undefined) store.clear(id);
        const isLeft = !isChangedSince(kind, item, begunFor(kind, item));
        if (isLeft && item.state === "active" && beganRestored(kind.type))
          dropped.note("made", kind.type, id);
        if (kind.twoWay)
          store.set(id, {
            vendor: {},
            marfa: {},
            state: item.state === "trashed" ? "trashed" : "active",
            ...(item.state !== "trashed" &&
              !isLeft && {
                waiting: {
                  [createKey]: had?.waiting?.[createKey] ?? item.updated_at,
                },
              }),
            copy: true,
          });
      } else if (had !== undefined) store.set(id, { ...had, copy: true });
      const agreement = store.get(id);
      if (agreement !== undefined) keepAgreedLink(kind, item, agreement);
    }
  };
  const siftCopies = async (
    map: TypeMap,
    rows: readonly Item[],
  ): Promise<void> => {
    const sharing = new Map<string, Item[]>();
    for (const row of rows) {
      const link = map.linkBy(row);
      if (link === undefined) continue;
      const key = JSON.stringify([row.type, row.source, link]);
      sharing.set(key, [...(sharing.get(key) ?? []), row]);
    }
    const unsure = [...sharing.values()].filter(
      (held) => held.length > 1 || held.some(({ id }) => map.isTagged(id)),
    );
    if (unsure.length === 0) return;
    await store.fetch(unsure.flat().map(({ id }) => id));
    await holdCopies(
      map,
      unsure.flatMap((held) => partCopies(map, held).copies),
    );
  };
  // Before any row is read, since a row's view shows its link or not.
  const knowCopies = async (): Promise<void> => {
    const map = applied.plan?.map;
    const holding = [...specs.values()].filter(
      ({ off, type }) => off === undefined && map?.holdsLink(type) === true,
    );
    if (map === undefined || holding.length === 0) return;
    map.sift = (rows) => siftCopies(map, rows);
    const listed = await store.waiting(setup.signal);
    await store.fetch(listed);
    for (const id of listed) {
      const agreement = store.get(id);
      if (agreement?.copy === true)
        map.copies.set(id, agreement.linking ?? agreement.link);
    }
    for (const { type } of holding) {
      const tagged = (await setup.marfa.taggedCopies(type)).filter(
        ({ source_id: key }) => typeof key !== "string",
      );
      await store.fetch(tagged.map(({ id }) => id));
      // One agreed under its link is a copy only where another row holds it.
      const links = tagged.flatMap((row) => {
        const link = map.linkBy(row);
        return link !== undefined && store.get(row.id)?.link === link
          ? [link]
          : [];
      });
      if (links.length > 0) await setup.marfa.lookup(type, { links });
      await siftCopies(map, tagged);
    }
  };
  // The log shows a copy with its original's link, and may name rows no run has
  // judged. Each is judged beside the others under its link.
  const partLoggedCopies = async (logged: Map<string, Seen>): Promise<void> => {
    const map = applied.plan?.map;
    if (map?.sift === undefined) return;
    const unsure: Item[] = [];
    for (const [id, { frames, purged }] of logged) {
      const last = frames.at(-1)?.item;
      const link = last === undefined ? undefined : map.linkBy(last);
      if (
        last === undefined ||
        link === undefined ||
        typeof last.source_id === "string"
      )
        continue;
      if (purged) {
        // Its agreement went with it. A link that changed may be its own, so
        // its purge is left to be named.
        const known = relinked.get(id);
        if (
          (map.born.has(id) ||
            (map.isTagged(id) &&
              known !== undefined &&
              known.link === undefined)) &&
          frames.every(({ item }) => map.linkBy(item) === link)
        )
          map.copies.set(id, undefined);
        continue;
      }
      if (
        map.isTagged(id) ||
        (last.source === connector.source &&
          (last.state === "trashed" || store.get(id)?.link !== link))
      )
        unsure.push(last);
    }
    for (const type of new Set(unsure.map((row) => row.type))) {
      const rows = unsure.filter((row) => row.type === type);
      const { data } = await setup.marfa.lookup(type, {
        links: rows.flatMap((row) => map.linkBy(row) ?? []),
      });
      const found = new Set(data.map(({ id }) => id));
      await siftCopies(map, [
        ...data,
        ...rows.filter(({ id }) => !found.has(id)),
      ]);
    }
    for (const [id, seen] of logged)
      if (map.copies.has(id)) logged.set(id, partFrames(map, seen));
  };
  // A purge takes the row's agreement and may come after its tag was removed,
  // so what says that a purged row was a copy is the item still standing under
  // its link. A row made since it went to the bin says nothing: the vendor's
  // item, not deleted yet, came back as that row.
  // Answers those that it named.
  const dropCopiesPurges = async (
    logged: Map<string, Seen>,
    unsent: readonly Item[],
  ): Promise<ReadonlySet<string>> => {
    const named = new Set<string>();
    const map = applied.plan?.map;
    if (map?.sift === undefined) return named;
    const unsure = [...purged.values(), ...unsent].filter(
      (purge) =>
        map.linkBy(purge) !== undefined &&
        purge.source === connector.source &&
        specs.get(purge.type)?.off === undefined &&
        !making(outbound.get(purge.id)) &&
        outbound.get(purge.id)?.acknowledged !== true,
    );
    for (const type of new Set(unsure.map((purge) => purge.type))) {
      const purges = unsure.filter((purge) => purge.type === type);
      const { data } = await setup.marfa.lookup(type, {
        links: purges.flatMap((purge) => map.linkBy(purge) ?? []),
      });
      await store.fetch(data.map(({ id }) => id));
      for (const purge of purges) {
        const { id } = purge;
        const link = map.linkBy(purge);
        const binned = Date.parse(purge.trashed_at ?? purge.updated_at);
        const standing = data.filter(
          (row) =>
            row.source === connector.source &&
            map.linkBy(row) === link &&
            Date.parse(row.created_at) < binned,
        );
        const { item, copies } = partCopies(map, [purge, ...standing]);
        await holdCopies(
          map,
          copies.filter((copy) => copy !== purge),
        );
        if (item === undefined || item === purge) continue;
        named.add(id);
        purged.delete(id);
        outbound.delete(id);
        refusedOutbound.delete(id);
        map.copies.set(id, undefined);
        const seen = logged.get(id);
        if (seen !== undefined) logged.set(id, partFrames(map, seen));
        raised.set(
          `purge-of-copy:${id}`,
          `the purge of ${id} is not carried, since ${item.id} is the vendor's item under the link${quoted(link)} that both held, so the vendor keeps it`,
        );
      }
    }
    return named;
  };
  const loggedTags = (): Map<string, Spec> => {
    const logged = new Map<string, Spec>();
    const settling = (type: string | undefined): Spec | undefined => {
      const spec = type === undefined ? undefined : specs.get(type);
      return spec?.tags === undefined || spec.off !== undefined
        ? undefined
        : spec;
    };
    for (const [id, type] of read?.tagged ?? []) {
      const spec = settling(type);
      if (spec !== undefined) logged.set(id, spec);
    }
    for (const [id, seen] of read?.rows ?? []) {
      const spec = settling(seen.frames.at(-1)?.item.type);
      if (
        spec !== undefined &&
        !seen.purged &&
        (typeof spec.tags?.tags === "object" ||
          read?.resync === true ||
          joined.has(spec.type))
      )
        logged.set(id, spec);
    }
    return logged;
  };
  // The log names a change to a row's tags once, so each is due before the
  // cursor passes it. Settling one that was settled already sends nothing.
  const keepTagsDue = async (): Promise<void> => {
    const logged = loggedTags();
    await store.fetch(logged.keys());
    for (const id of logged.keys()) {
      const agreement = store.get(id);
      if (agreement !== undefined)
        store.set(
          id,
          withTagsDue(id, agreement, (key, message) =>
            raised.set(key, message),
          ),
        );
    }
  };
  // Keeps on the instance everything read from the log, and moves the cursor
  // past it with the next save of the state.
  const passLog = async (cursor: string | undefined): Promise<void> => {
    await keepTagsDue();
    try {
      await store.flush(undefined, check);
    } catch (error) {
      phase.failedPrerequisite = true;
      throw error;
    }
    acknowledged = {
      ...acknowledged,
      ...(cursor !== undefined && passed(cursor)),
      carried: carriedKinds,
    };
  };
  // Last, once every field write has landed: each row the vendor sent this
  // run, and each whose tags were written in Marfa since the last.
  const settleTags = async (): Promise<void> => {
    const due = new Map<string, DueTags>();
    // Whether the log may have missed a tag change in Marfa: a resync or a
    // part read, or tags kept in a property.
    const marfaChanged = (id: string, spec: Spec): boolean =>
      read === undefined ||
      read.resync ||
      joined.has(spec.type) ||
      read.incomplete !== undefined ||
      read.tagged.has(id) ||
      (typeof spec.tags?.tags === "object" && read.rows.has(id));
    for (const { spec, rows } of lanes.values()) {
      const choice = spec.tags;
      if (choice === undefined || spec.off !== undefined) continue;
      for (const [id, entry] of rows.tagged) {
        const vendor = vendorTagsOf(entry, choice);
        due.set(id, {
          spec,
          entry,
          ...(vendor !== undefined && { vendor }),
          quiet: !marfaChanged(id, spec),
        });
      }
    }
    for (const [id, spec] of loggedTags())
      if (!due.has(id)) due.set(id, { spec, quiet: false });
    for (const id of waitingIds)
      if (!due.has(id) && store.get(id)?.tags?.due === true)
        due.set(id, { quiet: false });
    // The log names a change to tags once, so a row whose write waits stays due.
    for (const id of suspendedOutbound) due.delete(id);
    if (due.size === 0) return;
    await store.fetch([...due.keys()]);
    await tagSync().settleAll(due);
  };
  // A vendor can take no tags of what it has yet to bring back.
  const movesFirst = (id: string): boolean => {
    const agreement = store.get(id);
    return (
      agreement?.waiting?.[stateKey] !== undefined &&
      agreement.refused === undefined
    );
  };
  const tagSync = (sends = true): TagSync =>
    new TagSync({
      marfa: setup.marfa,
      store,
      keep: (ids) => store.keep(ids, check),
      condition: (key, message) => raised.set(key, message),
      check: () => {
        if (setup.fenced?.() === true || setup.signal.aborted)
          throw new Stopped();
      },
      spec: (type) => specs.get(type),
      owns: (spec, item, entry) => forRow(spec, item, entry).owned !== false,
      carries: (spec, item, entry) =>
        connector.onChange === undefined || !forRow(spec, item, entry).twoWay
          ? "never"
          : !sends ||
              outbound.has(item.id) ||
              movesFirst(item.id) ||
              sharesLink(item.id) ||
              (spec.comparesBeforeWrite !== true &&
                leftUnread(spec.type, item.id)) ||
              !isTold(spec, item, store.get(item.id))
            ? "later"
            : "yes",
      send: async (change) => {
        const vendor = { asked: false };
        try {
          const answer = await invoke(change, "change", () => {
            vendor.asked = true;
            return callChange(change);
          });
          if (answer !== undefined) await tagAnswer(change.item, answer);
          await finishOutbound(change.item.id);
          return { taken: true, answer };
        } catch (error) {
          if (error instanceof Unreachable) {
            unreached(change, error);
            return {
              taken: false,
              why:
                vendor.asked && error.requestNotApplied !== true
                  ? "unanswered"
                  : "unsent",
            };
          }
          if (error instanceof Declined && error.leave)
            return { taken: false, why: "unsent" };
          if (error instanceof Declined)
            return {
              taken: false,
              why: "declined",
              message: `the vendor declined the change to the tags of ${change.item.id}: ${logger.redact(error.message)}`,
              keepCopy: error.keepCopy,
            };
          if (error instanceof Refused)
            return {
              taken: false,
              why: "refused",
              message: `the change to the tags of ${change.item.id} was not taken, so it is not sent again while it stands: ${logger.redact(error.message)}`,
            };
          throw error;
        }
      },
      keepCopy: async (item, content) => {
        const keeping: CopyKept = {};
        await lane(item.type).rows.keepCopyAs(item, content, keeping);
        return keeping.copy === undefined
          ? { refused: keeping.refused ?? "the row's agreement is unknown" }
          : { copy: keeping.copy };
      },
    });
  // Gives each row out of the bin what the vendor changed of it before its trash,
  // as a read of it would have. Answers those that wait for a later run.
  const takeNewer = async (
    ids: Iterable<string>,
  ): Promise<ReadonlySet<string>> => {
    const behind = new Set<string>();
    const tagged = new Map<string, DueTags>();
    for (const id of ids) {
      const { newer, state, tags } = store.get(id) ?? {};
      const isTagged = state === "trashed" && tags?.seen !== undefined;
      if (recovered.has(id) || isWaiting(id) || !(newer || isTagged)) continue;
      const found = await find(id);
      if (!found?.spec.twoWay || found.item.state === "trashed") continue;
      if (isTagged) tagged.set(id, { quiet: false });
      if (newer === undefined) continue;
      if (!(await found.rows.takeNewer(id))) {
        behind.add(id);
        const named = Object.keys(newer.properties).map(namedField).join(", ");
        const what =
          named === ""
            ? "the vendor took it on to another occurrence just before its trash, and that"
            : `what the vendor changed of it just before its trash, ${named},`;
        raised.set(
          `restore-waits:${id}`,
          `the restore of ${id} waits for the next run, since ${what} could not be written to it in this one`,
        );
      }
      if (newer.connections === undefined) continue;
      const waits = await connections.takeNewer(id, newer);
      const isBehind = Object.keys(waits).length > 0;
      if (isBehind) behind.add(id);
      const now = store.get(id);
      if (now !== undefined)
        store.set(id, {
          ...now,
          newer: {
            properties: now.newer?.properties ?? {},
            ...(isBehind && {
              ...(newer.changed_at !== undefined && {
                changed_at: newer.changed_at,
              }),
              connections: waits,
              sought: true,
            }),
          },
        });
    }
    if (tagged.size > 0) await tagSync(false).settleAll(tagged);
    return behind;
  };
  const waitsToBeRead = (id: string): Unreachable =>
    new Unreachable(
      `a change of what ${id} is connected to waits for a run that reads it from the vendor`,
    );
  const answers = new Map<
    string,
    { kind: Spec; item: Item; answered: Entry }
  >();
  const trashesUnsent = { behind: 0, roomless: 0 };
  const trashUnsent = (why: keyof typeof trashesUnsent): void => {
    trashesUnsent[why] += 1;
    raised.set("trashes-unsent", unsentOf(["trash", "trashes"], trashesUnsent));
  };
  // Whether Marfa has room for what is agreed once the vendor takes a change.
  const hasRoomOnceSent = (
    { fields, link }: Spec,
    { id, properties }: Item,
    agreement: Agreement,
    changed: readonly string[],
    moved: Carried | undefined,
  ): boolean => {
    if (store.oversized.has(id)) return false;
    const isMade = agreement.link === undefined && link !== undefined;
    const sent = marksOf(isMade ? fields : changed, properties);
    const next: Agreement = {
      ...settledConnections(withoutWaiting(agreement), moved),
      vendor: { ...agreement.vendor, ...sent },
      marfa: { ...agreement.marfa, ...sent },
      ...(isMade && { link: agreedLink("x".repeat(linkRoom)) }),
    };
    if (store.hasRoomFor(id, next)) return true;
    store.oversized.set(id, "person");
    return false;
  };
  const carry = async (
    item: Item,
    agreement: Agreement,
    again = false,
  ): Promise<"unplaced" | undefined> => {
    if (carriedApart(item.id)) return;
    if (setup.fenced?.() === true || setup.signal.aborted) throw new Stopped();
    const { spec, rows } = lane(item.type);
    if (spec.policy !== undefined || refusedOutbound.has(item.id)) {
      const fresh = await currentItem(item.type, item.id);
      if (fresh?.type !== item.type) return;
      rows.adopt(fresh);
      item = fresh;
    }
    const agreed = vouch(forRow(spec, item), item, agreement);
    if (agreed !== agreement) {
      agreement = agreed;
      store.set(item.id, agreement);
    }
    const plan = planOf(spec, item, agreement);
    if (plan.skip === "foreign") return;
    const { kind } = plan;
    keepAgreedLink(kind, item, agreement);
    if (plan.skip === "held") {
      const field = kind.link ?? "link";
      raised.set(
        `held-link:${item.id}`,
        agreement.linking === undefined
          ? `the ${field} of ${item.id} came after a create at the vendor got no answer, and where it came from is unknown, so nothing is carried to the vendor by it and the connector leaves it alone`
          : `the ${field} of ${item.id} was typed over the one the connector wrote after a create at the vendor got no answer, so nothing is carried to the vendor by it and the row's own link is kept`,
      );
    }
    if (plan.skip === "cascaded") {
      // Taken after the log was read, whose frame will say the same, or shown
      // there by a Marfa that could not say so.
      const waiting = { ...agreement.waiting };
      Reflect.deleteProperty(waiting, stateKey);
      const next: Agreement = {
        ...agreement,
        // A trash of its own that the vendor took is what its restore answers.
        ...(agreement.state !== "trashed" && {
          state: "trashed",
          stateBy: "cascade",
          stateAt: item.updated_at,
        }),
        waiting,
      };
      if (Object.keys(waiting).length === 0)
        Reflect.deleteProperty(next, "waiting");
      store.set(item.id, next);
    }
    // A copy the kind never creates stays known as one while it is in the bin.
    if (plan.skip === "untold")
      if (agreement.copy === true)
        store.set(item.id, {
          vendor: {},
          marfa: {},
          state: "trashed",
          copy: true,
        });
      else store.clear(item.id);
    if (plan.skip !== undefined || sharesLink(item.id)) return;
    const { changeKind, unlinked } = plan;
    let { current } = plan;
    if (changeKind === "created") agreement = withoutFields(kind, agreement);
    if (
      changeKind === "created" &&
      agreement.attempted === undefined &&
      !outbound.has(current.id) &&
      (await leftInMarfa(kind, current, agreement))
    )
      return;
    let changed: string[] = [];
    let behind: string[] = [];
    if (changeKind !== "trashed") {
      const changes = sendable(kind, current, agreement);
      ({ item: current, changed, behind } = changes);
      if (behind.length > 0) saidBehind(current, behind);
      if (changes.agreement !== agreement) {
        agreement = changes.agreement;
        store.set(current.id, agreement);
      }
    }
    const planned: Planned = { kind, current, changeKind, unlinked };
    const moved = await movedOf(planned, agreement);
    if (changeKind === "created" && moved?.unplaced === true) {
      return "unplaced";
    }
    const connected = Object.keys(moved?.connections ?? {}).length > 0;
    if (changeKind === "updated" && changed.length === 0 && !connected) {
      if (
        !(await releaseRefused({
          kind: changeKind,
          item: current,
          changed: new Set(),
        }))
      )
        return;
      const left = Object.fromEntries(
        Object.entries(agreement.waiting ?? {}).filter(
          ([key]) =>
            key === connectKey ||
            mirrors(kind, key, current.properties) ||
            behind.includes(key) ||
            // When an edit in the bin was made settles it with the vendor's later.
            (current.state === "trashed" && key !== stateKey),
        ),
      );
      if (agreement.edges?.sent !== undefined)
        leaves(current.id, moved, waitsToBeRead(current.id));
      const next = withoutWaiting(agreement);
      if (behind.length === 0)
        for (const key of ["refused", "declined", "made"] as const)
          Reflect.deleteProperty(next, key);
      if (Object.keys(left).length > 0) next.waiting = left;
      store.set(current.id, settledConnections(next, moved));
      return;
    }
    if (
      changeKind !== "trashed" &&
      !hasRoomOnceSent(kind, current, agreement, changed, moved)
    )
      return;
    const change = await changeOf(planned, agreement, changed, moved);
    const waits =
      changeKind !== "created" &&
      (changed.length > 0 || connected) &&
      waitsUnseen(kind.type, current.id);
    // One whose refusal no longer stands keeps it until the edit is sent.
    if (waits && refusedOutbound.has(current.id) && !refusalStands(change))
      return;
    if (!(await releaseRefused(change))) return;
    if (refusedBefore(current.id, agreement, change)) return;
    if (changeKind === "trashed" && unkept.has(current.id)) return;
    if (declinedBefore(current.id, agreement, change)) return;
    if (waits) {
      leaves(current.id, moved, waitsToBeRead(current.id));
      return;
    }
    const edges = sentOf(moved);
    // The save for all of them holds these, but where the row changed since.
    const keeps = async (): Promise<boolean> => {
      const values = sentValues(kind, changed, current.properties);
      const bins = movesBin(current, agreement);
      const sends = [{ id: current.id, values, edges, bins }];
      return !(await keepSent(sends)).has(current.id);
    };
    if (
      changeKind !== "created" &&
      changeKind !== "trashed" &&
      !(await keeps())
    )
      return;
    if (changeKind === "created") {
      // Kept before the vendor is asked, so a run that dies between its
      // answer and the link says so to the next.
      // The first try's time: a later one's would miss what the first made.
      sentBefore.set(current.id, agreement);
      store.set(current.id, {
        ...withSentEdges(
          withFilled(
            withSent(agreement, heldAtTry(kind, agreement, current)),
            current,
          ),
          edges,
        ),
        attempted: agreement.attempted ?? clock.now().toISOString(),
      });
      if ((await store.flush([current.id])).has(current.id)) return;
    }
    if (changeKind === "trashed") {
      const unanswered = await leavingFrom(current.id);
      if (unanswered !== undefined) {
        unreached(change, unanswered);
        return;
      }
      if (!outbound.has(current.id) && journaledFill("trashed")) {
        trashUnsent("behind");
        return;
      }
      if (!(await purgedWithStands(current.id)) || !(await keeps())) return;
      const fresh = await currentItem(kind.type, current.id);
      if (fresh?.type !== kind.type) return;
      rows.adopt(fresh);
      // Preparation can yield while a person restores, adopts, or edits it.
      // Keep the observation waiting rather than send an obsolete trash.
      if (
        !trashedAsShown(current.id, fresh) ||
        fresh.version !== current.version ||
        !forRow(spec, fresh).twoWay
      )
        return;
    }
    let answered: Entry | undefined;
    const send = async (sent: Change): Promise<Entry | undefined> => {
      if (
        changeKind === "created" &&
        unanswered.note(
          current.id,
          clock.now().toISOString(),
          agreement.attempted !== undefined && agreement.refused === undefined,
        )
      )
        await saveOutbound();
      return await callChange(sent);
    };
    try {
      answered = await invoke(change, "change", send, moved, false, (sent) =>
        withAgreed(kind, agreement, sent),
      );
      unanswered.settle(current.id);
    } catch (error) {
      if (error instanceof NoRoom) {
        trashUnsent("roomless");
        return;
      }
      if (saysNotTaken(error)) {
        unanswered.notTaken(current.id);
        unmarkSent(current.id);
      }
      if (settingsRefused(error)) unmarkSent(current.id);
      if (error instanceof Declined) {
        // The vendor holds none of a create's connections: they stay as
        // drawn, and are carried with the create once the row changes.
        await decline(
          kind,
          current,
          changed,
          change,
          error,
          connected && changeKind !== "created" ? moved : undefined,
        );
        return;
      }
      // Once only: a vendor that changes the item at every look would hold the
      // run for good.
      if (error instanceof Moved && !again) {
        if (!(await settleCompared(current, error))) return;
        const row = rows.known(current.id);
        const left = store.get(current.id);
        if (row !== undefined && left !== undefined)
          return carry(row, left, true);
      }
      if (error instanceof Unreachable) {
        if (
          store.get(current.id)?.link !== undefined &&
          !outbound.has(current.id)
        )
          agreeTaken(current.id, moved, error.connections);
        leaves(current.id, moved, error);
        unreached(change, error);
        return;
      }
      if (error instanceof Refused) {
        refuse(current.id, change, error);
        return;
      }
      throw error;
    }
    const intent = outbound.get(current.id);
    if (intent !== undefined) {
      await completeIntent(intent);
      return;
    }
    const tried = store.get(current.id);
    if (tried !== undefined)
      store.set(current.id, settledCreate(change, tried));
    settle(kind, current, changeKind, changed, answered, moved);
    if (answered !== undefined)
      answers.set(current.id, { kind, item: current, answered });
    if (changeKind === "created") {
      const made = store.get(current.id);
      if (made !== undefined)
        store.set(
          current.id,
          madeAgreement(current.id, made, change, answered),
        );
    }
    // A carried field keeps its value over the answer's.
    if (answered !== undefined && current.state !== "trashed") {
      await rows.adoptAnswer({
        id: current.id,
        answered,
        sent: new Set(changed),
        captured: current,
      });
    }
    await finishOutbound(current.id);
  };
  // The rows under these links with a change the vendor has not settled, which
  // may be moving out of what a delete takes. Read again from Marfa, since a
  // person may have changed one after this run read the log.
  const unsettledUnder = async (
    type: string,
    links: ReadonlySet<string>,
  ): Promise<string[]> => {
    const ids = await store.holding(
      ({ link }) => link !== undefined && links.has(link),
      setup.signal,
    );
    const unsettled: string[] = [];
    for (const [id, { item, edges }] of await connections.edgesOf(ids)) {
      const agreement = store.get(id);
      // One in the bin is going too.
      if (
        item.type !== type ||
        item.state === "trashed" ||
        agreement === undefined
      )
        continue;
      const kind = forRow(lane(type).spec, item);
      const { next } = observe(
        kind,
        { frames: [{ item }], purged: false },
        agreement,
      );
      if (
        outbound.has(id) ||
        ((kind.twoWay || kind.off !== undefined) && carriable(next.waiting)) ||
        (kind.twoWay && (await connections.differ(item, agreement, edges)))
      )
        unsettled.push(id);
    }
    return unsettled;
  };
  const deletesWait = (
    waiting: (item: string) => boolean,
    reason: Pick<DeletesWaiting, "why" | "blocked">,
  ): void => {
    const unread = [...outbound.values()].flatMap((record) => {
      const { id, type } = record.change.item;
      const spec = specs.get(type);
      return waiting(id) &&
        holds.asksFor(id) &&
        spec !== undefined &&
        unidentified(spec, record)
        ? [type]
        : [];
    });
    holds.deletesWait(waiting, { ...reason, unread: [...new Set(unread)] });
  };
  // `keep` holds Marfa's side as the agreement has it, and moves the vendor's.
  const settledConnections = (
    agreement: Agreement,
    moved: JournaledCarried | undefined,
    keep = false,
  ): Agreement => {
    if (moved === undefined) return agreement;
    const targets = keep ? agreement.connections : moved.agreed;
    let next: Agreement = { ...agreement, connections: { ...targets } };
    for (const type of Object.keys(agreement.apart ?? {})) {
      const vendor = new Set(vendorConnections(agreement, type));
      for (const { id } of moved.connections[type]?.added ?? []) vendor.add(id);
      for (const { id } of moved.connections[type]?.removed ?? [])
        vendor.delete(id);
      next = withConnections(next, type, targets?.[type] ?? [], vendor);
    }
    for (const [type, journaled] of Object.entries(moved.connections)) {
      const carried = readConnected(journaled);
      if (
        carried.added.length > 0 ||
        carried.removed.length > 0 ||
        carried.moved.length > 0
      )
        next = connections.replaced(next, type, carried);
      const place = (target: string, position: number | null): void => {
        const marfa = keep
          ? (agreedPosition(agreement, type, target)?.marfa ?? null)
          : position;
        next = withPosition(next, type, target, marfa, position);
      };
      for (const { id, position } of carried.added) place(id, position);
      for (const { item, position } of carried.moved) place(item.id, position);
      for (const { id } of carried.removed) place(id, null);
    }
    next = withoutSentOf(next, moved);
    if (moved.deferred || next.edges?.sent !== undefined) {
      next.waiting = {
        ...next.waiting,
        [connectionsKey]: clock.now().toISOString(),
      };
    }
    return next;
  };
  // Agrees what the vendor took of a change's connections before the rest
  // could not be sent, by those it holds `now`.
  const agreeTaken = (
    id: string,
    moved: Carried | undefined,
    now: Entry["connections"] = {},
  ): void => {
    const agreement = store.get(id);
    if (agreement === undefined || moved === undefined) return;
    const agreed = { ...agreement.connections };
    const taken: Carried["connections"] = {};
    for (const [type, { added, removed }] of Object.entries(
      moved.connections,
    )) {
      const named = now[type];
      if (named === undefined) continue;
      const isNamed = (row: Item): boolean => {
        const key = lane(row.type).rows.linkOf(row.properties) ?? row.source_id;
        return named.some(({ type: of, id }) => of === row.type && id === key);
      };
      const took = {
        added: added.filter(isNamed),
        removed: removed.filter((row) => !isNamed(row)),
        moved: [],
      };
      const own = new Set(agreed[type]);
      for (const row of took.removed) own.delete(row.id);
      for (const row of took.added) own.add(row.id);
      agreed[type] = [...own].sort();
      taken[type] = took;
    }
    store.set(
      id,
      settledConnections(agreement, {
        connections: taken,
        agreed,
        deferred: false,
        unplaced: false,
      }),
    );
  };
  const answeredConnections = new Map<
    string,
    Readonly<Record<string, readonly Target[]>>
  >();
  const answeredBack = async (): Promise<void> => {
    if (answeredConnections.size === 0) return;
    const answers = new Map(answeredConnections);
    answeredConnections.clear();
    await connections.connect(answers, [], new Map(), await carriedNow());
  };
  const settle = (
    kind: Spec,
    item: Item,
    changeKind: ChangeKind,
    changed: readonly string[],
    answered: Entry | undefined,
    moved: JournaledCarried | undefined,
    capturedBase?: Agreement,
  ): void => {
    pushed += 1;
    if (
      answered?.connections !== undefined &&
      item.state !== "trashed" &&
      !isWaiting(item.id)
    ) {
      if (moved !== undefined) {
        connections.tookOut(item.id, moved);
        if (!moved.deferred)
          connections.sayStays(item.id, moved, answered.connections);
      }
      answeredConnections.set(
        item.id,
        Object.fromEntries(
          Object.entries(answered.connections).filter(([type]) =>
            kind.connections.has(type),
          ),
        ),
      );
    }
    const base = capturedBase ?? store.get(item.id);
    const creates = changeKind === "created";
    const isStart = creates && asMade.has(item.id);
    const field = kind.fieldMap?.statusField() ?? kind.statusField;
    // A vendor makes a row live; a state beside the create is carried next.
    const later = creates && item.state !== "active";
    const state = later ? "active" : agreedState(item.state);
    // The vendor holds nothing of an item whose trash it answers with the link
    // alone, so all that a later read states of it is news.
    const isGone =
      answered !== undefined &&
      (answered.keep ?? []).length === 0 &&
      Object.keys(answered.properties).every((one) => one === kind.link);
    let next = carried({
      fields: kind.fields,
      observe: (field) => kind.observed?.has(field) === true,
      agreement: base,
      properties: item.properties,
      state,
      changed,
      answered:
        answered !== undefined && state === "trashed" && !isGone
          ? lane(kind.type).rows.narrowed(answered, true)
          : answered,
      ...(isStart && {
        unfilled: kind.fields.filter(
          (one) =>
            one !== kind.link &&
            one !== field &&
            !changed.includes(one) &&
            kind.observed?.has(one) !== true &&
            markOf(item.properties, one) === "",
        ),
      }),
      coarsely: (properties) => finerOf(kind, { properties }, answered),
      occurrences: kind.occurrences,
    });
    const begun = creates
      ? !isStart && store.get(item.id)?.begun
      : changeKind === "trashed" && base?.begun;
    if (begun) next.begun = begun;
    const previous =
      creates && field !== undefined
        ? pairedAsMade(kind.fieldMap, field, item)
        : base?.paired;
    if (previous !== undefined) next.paired = { ...previous };
    const taken = answered === undefined ? undefined : item.trashed_at;
    const delivered = changeKind === "trashed" ? taken : base?.delivered;
    if (
      kind.revive === "delivered" &&
      next.state === "trashed" &&
      typeof delivered === "string"
    )
      next.delivered = delivered;
    if (field !== undefined && previous !== undefined) {
      // Answers are partial. Only a reported word or clear is an observation.
      const observation = answered?.properties[field];
      if (
        state === "trashed" &&
        observation !== undefined &&
        answered?.keep?.includes(field) !== true
      )
        next.trashWord = mark(observation);
      const word =
        typeof observation === "string" &&
        (kind.fieldMap?.declaresOwn(observation) ??
          kind.statusWords?.has(observation) ??
          true)
          ? observation
          : undefined;
      if (changed.includes(field)) {
        const sent = literalOf(item.properties, field);
        const vendor = observation === null ? null : (word ?? previous.vendor);
        next.paired = {
          type: previous.type,
          row: sent,
          base: sent,
          ...(observation === undefined && { sent }),
          ...(vendor !== undefined && { vendor }),
        };
      }
      if (
        answered !== undefined &&
        (observation === undefined ||
          (!changed.includes(field) && item.state !== "trashed"))
      ) {
        // Adoption compares the reported value with the agreement before the
        // answer, which after a trash holds the word the trash gave, one the
        // row never took: the row's own is the one from before it.
        const before = item.state === "trashed" ? base : outOfBin(base);
        const known = (changed.includes(field) ? next.marfa : before?.vendor)?.[
          field
        ];
        if (known === undefined) Reflect.deleteProperty(next.vendor, field);
        else next.vendor[field] = known;
      }
      if (
        isStart &&
        !changed.includes(field) &&
        answered !== undefined &&
        word !== undefined
      )
        next = startedOn(
          { ...next, paired: previous },
          field,
          word,
          (kind.fieldMap?.entry(answered).entry ?? answered).properties,
        );
    }
    // Until the row is linked, the vendor may still hold what a create made.
    if (
      base?.attempted !== undefined &&
      next.link === undefined &&
      lane(kind.type).rows.linkOf(item.properties) === undefined
    ) {
      next.attempted = base.attempted;
    }
    if (
      base?.stateBy !== undefined &&
      next.state === base.state &&
      !(base.stateBy === "cascade" && next.state !== "trashed")
    ) {
      next.stateBy = base.stateBy;
      if (base.stateAt !== undefined) next.stateAt = base.stateAt;
    }
    const waiting: Record<string, string> = {};
    const edited: Record<string, string> = {};
    let leftOut = false;
    if (later) waiting[stateKey] = item.updated_at;
    const pending = base?.waiting?.[connectKey];
    if (pending !== undefined) waiting[connectKey] = pending;
    const connecting = base?.waiting?.[connectionsKey];
    if (moved === undefined && connecting !== undefined) {
      waiting[connectionsKey] = connecting;
    }
    if (item.state !== "trashed") {
      for (const field of changedInMarfa(next, kind.fields, item.properties)) {
        const since = base?.waiting?.[field];
        if (base === undefined || since === undefined) continue;
        waiting[field] = since;
        if (mirrors(kind, field, item.properties)) continue;
        // An edit left out of the change: the next read must still find the
        // vendor's value changed, and later than the edit.
        leftOut = true;
        const last = base.edited?.[field];
        if (last !== undefined) edited[field] = last;
      }
    } else
      // When an edit was made settles it with the vendor's later at the restore.
      for (const field of Object.keys(
        store.get(item.id)?.newer?.properties ?? {},
      )) {
        const [since, last] = [base?.waiting?.[field], base?.edited?.[field]];
        if (since === undefined || last === undefined) continue;
        waiting[field] = since;
        edited[field] = last;
      }
    store.set(
      item.id,
      settledConnections(
        {
          ...next,
          ...connectionsIn(base),
          ...(base?.file !== undefined && { file: base.file }),
          ...(Object.keys(waiting).length > 0 && { waiting, edited }),
          ...(leftOut &&
            base?.copying !== undefined && { copying: base.copying }),
        },
        moved,
      ),
    );
    // That none was agreed holds only while the first try is kept.
    if (
      next.attempted === undefined &&
      relinked.has(item.id) &&
      relinked.get(item.id)?.link === undefined
    )
      relinked.delete(item.id);
  };

  // What is agreed of the status of an item that the vendor made again by this. No
  // read says it of one that waits on another type.
  const withoutStatusOf = (
    { fieldMap, startWords = new Set() }: Spec,
    { changed }: Change,
    status: string | undefined,
    agreement: Agreement,
    before: Agreement | undefined,
    { id, properties }: Item,
  ): Agreement => {
    // The answer to the trash gave it as a change, so said again it is no start.
    const isGiven =
      before?.trashWord !== undefined &&
      before.trashWord !==
        mark(before.paired && lastVendorWord(before.paired)) &&
      [...startWords].some((word) => mark(word) === before.trashWord);
    return status === undefined ||
      changed.has(status) ||
      before?.newer?.properties[status] !== undefined ||
      isGiven ||
      isWaiting(id)
      ? agreement
      : madeWithout(fieldMap, agreement, status, properties);
  };
  // Of what an item was connected to, one made again is known to hold only what it
  // was handed. The vendor can bring back the rest, which a read tells.
  const connectedAsHanded = (
    agreement: Agreement,
    before: Agreement["connections"] = {},
    handed: Change["connections"] = {},
  ): Agreement => {
    const held: Record<string, string[]> = {};
    let next = agreement;
    for (const [type, targets] of Object.entries(before)) {
      const isHanded = (target: string): boolean =>
        handed[type]?.added.some(({ id }) => id === target) === true;
      held[type] = targets.filter(isHanded);
      const added = targets.filter((target) => !isHanded(target));
      if (added.length > 0)
        next = withSentEdges(next, { [type]: { added, removed: [] } });
    }
    return { ...next, connections: held };
  };
  const madeAgreement = (
    id: string,
    next: Agreement,
    change: Change,
    answer: Entry | undefined,
  ): Agreement => {
    const kind = forRow(lane(change.item.type).spec, change.item);
    const choice = kind.off === undefined ? kind.tags : undefined;
    if (!choice?.sends) return next;
    if (change.tags === undefined && change.favorite === undefined) return next;
    const agreed = { ...next };
    Reflect.deleteProperty(agreed, "tags");
    return (
      fitTags(id, agreed, remadeTags(choice, change, answer), (key, message) =>
        raised.set(key, message),
      ) ?? agreed
    );
  };
  // Marfa answers no item that is on a type closed to the key, nor one that is
  // purged. Only the journal then says what the vendor made or took of it, so it
  // stays until a run reads the purge or can keep what was agreed.
  const isUnseen = ({ change, agreement }: OutboundRecord): boolean => {
    const { id, updated_at: updatedAt } = change.item;
    if (
      readHere.has(id) ||
      purged.has(id) ||
      isForgotten(agreement?.attempted ?? updatedAt, clock.now())
    )
      return false;
    suspendedOutbound.add(id);
    answeredUnseen.add(id);
    return true;
  };
  const completeIntent = async (record: OutboundRecord): Promise<void> => {
    const change = restoreChange(record.superseding ?? record.change);
    const id = change.item.id;
    const { spec, rows } = lane(change.item.type);
    // Also where a trash or purge overtook the create, whose row has no link.
    unanswered.settle(id);
    await toldVendor(
      change,
      record.superseding === undefined ? record.operation : "change",
      record.answer,
    );
    const kind = forRow(spec, change.item);
    const meanwhile = settledMeanwhile(record);
    const before = store.get(id);
    // The write moved the vendor's side alone: Marfa's stays as it was settled.
    const keepSettled = (): void => {
      const agreed = store.get(id);
      if (meanwhile === undefined || agreed === undefined) return;
      const { link } = agreed;
      const next: Agreement = {
        ...settledConnections(meanwhile, record.moved, true),
        vendor: agreed.vendor,
        ...(agreed.paired !== undefined &&
          meanwhile.paired !== undefined && {
            paired: {
              ...agreed.paired,
              row: meanwhile.paired.row,
              ...(meanwhile.paired.base !== undefined && {
                base: meanwhile.paired.base,
              }),
            },
          }),
        ...(link !== undefined &&
          kind.link !== undefined && {
            link,
            marfa: { ...meanwhile.marfa, [kind.link]: mark(link) },
          }),
      };
      for (const key of ["attempted", "linking"] as const)
        if (agreed[key] === undefined) Reflect.deleteProperty(next, key);
      store.set(id, next);
    };
    if (change.kind === "purged") {
      await settlePurge(kind, change.item, record.answer);
      purged.delete(id);
      pushed += 1;
    } else if (record.superseding !== undefined) {
      const live = await currentItem(change.item.type, id);
      if (live !== undefined) {
        rows.adopt(live);
        settle(kind, change.item, "trashed", [], record.answer, undefined);
        keepSettled();
        // Restored while the vendor was asked: the restore waits to carry.
        const agreed = store.get(id);
        if (agreed !== undefined && live.state !== agreed.state)
          store.set(id, stateEdited(agreed, live));
      } else if (isUnseen(record)) return;
      else await settlePurge(kind, change.item, record.answer);
    } else {
      let live = await currentItem(change.item.type, id);
      if (live !== undefined) {
        rows.adopt(live);
        // The create's link is confirmed separately from the captured values.
        const linked =
          (record.confirmationAgreement &&
            agreementIn(record.confirmationAgreement).link) ??
          store.get(id)?.link;
        const sent =
          record.operation === "remake"
            ? new Set(
                watchedFields(kind).filter(
                  (field) =>
                    !mirrors(kind, field, change.item.properties) &&
                    before?.newer?.properties[field] === undefined &&
                    (field !== kind.outboundStatusField ||
                      change.changed.has(field)),
                ),
              )
            : change.changed;
        const status = kind.fieldMap?.statusField() ?? kind.statusField;
        let base: Agreement = {
          ...asAgreedSince(
            { vendor: {}, marfa: {}, state: "active", ...agreedIn(record) },
            before,
            sent,
            {
              status: status !== undefined && sent.has(status),
              connections: record.operation === "remake",
            },
          ),
          ...(linked !== undefined && { link: linked }),
        };
        if (kind.link !== undefined && linked !== undefined) {
          base.vendor = { ...base.vendor, [kind.link]: mark(linked) };
          base.marfa = { ...base.marfa, [kind.link]: mark(linked) };
        }
        const edges =
          kind.connections.size > 0 &&
          (recovered.has(id) || record.operation === "remake")
            ? ((await connections.edgesOf([id])).get(id)?.edges ?? [])
            : undefined;
        if (edges !== undefined && record.operation === "remake") {
          // The vendor may hold each connection the remake was handed, so one
          // that left the row since is still to be removed there.
          const handed = Object.fromEntries(
            Object.entries(change.connections ?? {}).map(
              ([type, { added }]) => [type, added.map((row) => row.id)],
            ),
          );
          const left = await connections.removed(live, kind, handed, edges);
          base = connectedAsHanded(base, base.connections, change.connections);
          const agreed = { ...base.connections };
          for (const [type, ids] of Object.entries(left))
            if (ids.length > 0)
              agreed[type] = [...new Set([...(agreed[type] ?? []), ...ids])];
          base = { ...base, connections: agreed };
        }
        if (record.operation === "remake")
          base = withoutStatusOf(kind, change, status, base, before, live);
        settle(
          kind,
          change.item,
          change.kind,
          [...sent],
          record.answer,
          movedSince(record),
          base,
        );
        keepSettled();
        let answered = store.get(id);
        const word = kind.outboundStatusField;
        const words =
          word !== undefined &&
          (change.kind === "created" || record.operation === "remake")
            ? (before?.sent?.[word] ?? [])
            : [];
        // Its journaled status can be newer than the request, so a read tells
        // which of those marked as sent the vendor took.
        if (answered !== undefined && word !== undefined && words.length > 1)
          store.set(
            id,
            (answered = {
              ...answered,
              sent: { ...answered.sent, [word]: words },
            }),
          );
        const remapped = remappedSince(record, before);
        if (answered !== undefined && remapped.length > 0) {
          // The write sent what it held, though the vendor may hold another since.
          const unsent = Object.entries(answered.unsent ?? {}).filter(
            ([field, edit]) =>
              !sent.has(field) ||
              edit.mark !== unsentMark(kind, change.item, field),
          );
          store.set(id, {
            ...keepCarrying(before, answered, status),
            unsent: Object.fromEntries(unsent),
          });
        }
        if (record.answer !== undefined && live.state !== "trashed") {
          await rows.adoptAnswer({
            id,
            answered: record.answer,
            sent,
            captured: change.item,
          });
          live = rows.known(id) ?? live;
        }
        const agreed = store.get(id);
        if (agreed === undefined)
          throw new Error("outbound settlement has no agreement");
        const { waiting, edited } = noteWaiting(
          // The write's own row does not hold an edit made since. The log says when
          // that was, as linking the row moved its own time.
          {
            ...agreed,
            waiting: {
              ...base.waiting,
              ...agreed.waiting,
              ...before?.waiting,
            },
            edited: { ...base.edited, ...agreed.edited, ...before?.edited },
          },
          watchedFields(kind),
          live.properties,
          live.updated_at,
        );
        if (live.state !== agreed.state) {
          waiting[stateKey] = live.updated_at;
          edited[stateKey] = live.state;
        }
        for (const key of [connectKey, connectionsKey]) {
          const since = agreed.waiting?.[key];
          if (since !== undefined) waiting[key] = since;
        }
        // The log was compared with what was agreed before the write, so it
        // marks no connection changed since the write was sent.
        if (
          edges !== undefined &&
          (await connections.differ(live, agreed, edges))
        )
          waiting[connectionsKey] ??= live.updated_at;
        const settled: Agreement = {
          ...agreed,
          ...(Object.keys(waiting).length > 0 && { waiting, edited }),
        };
        store.set(
          id,
          meanwhile === undefined &&
            !remapped.includes(tagsKey) &&
            (record.operation === "remake" || change.kind === "created")
            ? madeAgreement(id, settled, change, record.answer)
            : settled,
        );
      } else if (isUnseen(record)) return;
      else await settlePurge(kind, change.item, record.answer);
    }
    await finishOutbound(id);
    refusedOutbound.delete(id);
  };
  const settling: Settling = {
    whole,
    active: (type, most, among) =>
      unscoped(async () => {
        const { rows, spec } = lane(type);
        if (spec.off !== undefined) return undefined;
        // An owner's item that syncs is owned by what the whole listing holds.
        const bound = spec.ownerItems?.sync === true ? undefined : most;
        const found = await listHeld(
          type,
          { state: "active" },
          bound,
          "connector",
        );
        const keyOf = (row: Item): string | undefined => {
          const key =
            spec.link === undefined
              ? row.source_id
              : rows.linkOf(row.properties);
          return typeof key === "string" ? key : undefined;
        };
        const keys = new Set(
          found.flatMap((row) => {
            const key = keyOf(row);
            return key === undefined ? [] : [key];
          }),
        );
        const complete = bound === undefined || found.length < bound;
        // The short listing can miss a batch key that sorts later, and it
        // never proves a key belongs to another connector. Look the batch up.
        if (!complete && among !== undefined && among.length > 0) {
          const connectors = await sourcesConnectorsHold();
          const looked = await setup.marfa.lookup(
            type,
            spec.link === undefined
              ? { source: spec.source, source_ids: among }
              : { links: [...among] },
          );
          for (const row of looked.data) {
            if (
              row.type !== type ||
              row.state !== "active" ||
              !connectorHoldsRow(spec, rows, connectors, row)
            )
              continue;
            const key = keyOf(row);
            if (key !== undefined) keys.add(key);
          }
        }
        return { keys, total: found.length, complete };
      }),
    save: async () => {
      await unscoped(saveOutbound);
    },
    write: (type, keys) =>
      unscoped(() => {
        letGoOfKeys(type, keys);
        return lane(type).rows.archive(keys);
      }),
    purge: (type, keys) => unscoped(() => lane(type).rows.purge(keys)),
  };

  try {
    if (loaded === undefined) throw failure;
    // Kept before any tag agreement is made under a changed choice, and before
    // the log is read, so a run that then fails still says which kinds are off
    // and which types a rewrite moved rows to.
    // A kind that begins is kept as off until its rows are settled.
    const keepCarried = (): void => {
      acknowledged = {
        ...acknowledged,
        carried: Object.fromEntries(
          Object.entries(carriedKinds).map(([type, record]) => {
            const spec = specs.get(type);
            return [
              type,
              spec !== undefined && starting(spec)
                ? { ...record, on: false, ...withOwners(type) }
                : stored.carried?.[type]?.owners === undefined
                  ? record
                  : { ...record, ...withOwners(type) },
            ];
          }),
        ),
      };
    };
    keepCarried();
    const beginning = [...specs.values()].filter(starting);
    if (
      tagChoicesMoved ||
      applied.emptied !== undefined ||
      !isDeepStrictEqual(keptLandedUnder, stored.landedUnder) ||
      Object.entries(carriedKinds).some(
        ([type, { on }]) => !on && stored.carried?.[type]?.on === true,
      )
    )
      await unscoped(saveOutbound);
    await knowCopies();
    // A batch of archives an earlier run released and a stop cut short is
    // finished before this run writes anything else.
    await holds.finish(settling);
    // Settled though the vendor has asked the connector to wait: what a person
    // does in that wait is theirs to have sent.
    const anew = beginning.flatMap(({ type }) => {
      const record = carriedKinds[type];
      return record === undefined || record.since !== undefined ? [] : [record];
    });
    if (anew.length > 0) {
      const since = await unscoped(saveOutbound);
      for (const record of anew) record.since = since;
      keepCarried();
      await unscoped(saveOutbound);
    }
    const unsettled = [...specs.values()].filter(
      ({ type, off }) =>
        off === undefined && (carriedUnder[type]?.length ?? 0) > 1,
    );
    if (unsettled.length > 0) {
      // Kept first, so an agreement never names one that no state holds, and
      // only the last once every row is settled for it.
      await unscoped(saveOutbound);
      for (const spec of unsettled) {
        const of = carriedUnder[spec.type] ?? [];
        await settleCarrying(spec, of);
        carriedUnder[spec.type] = of.slice(-1);
      }
      await unscoped(saveOutbound);
    }
    const settledKinds = new Map<string, ReadonlyMap<string, TaggedRow>>();
    for (const spec of beginning)
      settledKinds.set(spec.type, await settleKind(spec));
    checkVendorRetry();
    const inbound = connector.inbound;
    if (inbound !== undefined) {
      collected = await bookkeeping(
        "deliveries-unread",
        "the waiting deliveries could not be read, so this run read the vendor whole without them",
        () =>
          collect(
            setup.marfa,
            setup.connectorId,
            inbound,
            env,
            setup.signal,
            clock,
          ),
      );
      if (!whole && collected?.hints !== undefined) {
        const named = [...collected.hints];
        for (const [type] of named.filter(([type]) => !specs.has(type))) {
          raised.set(
            `undeclared-hint:${type}`,
            `a delivery named ${type}, which the connector does not declare, so it was not fetched`,
          );
        }
        hints = new Map(named.filter(([type]) => specs.has(type)));
      }
      const rejected = collected?.rejected ?? 0;
      if (rejected > 0) {
        raised.set(
          "rejected",
          `${String(rejected)} ${rejected === 1 ? "delivery" : "deliveries"} failed the signature check and ${rejected === 1 ? "was" : "were"} marked rejected; the secret the sender signs with may not be the one this connector holds`,
        );
      }
      const unreadable = collected?.unreadable ?? 0;
      if (unreadable > 0) {
        raised.set(
          "unreadable",
          `${String(unreadable)} verified ${unreadable === 1 ? "delivery" : "deliveries"} could not be read for what changed, so the vendor was read whole for ${unreadable === 1 ? "it" : "them"}`,
        );
      }
      const unfetched = collected?.unfetched ?? 0;
      if (unfetched > 0) {
        raised.set(
          "unfetched",
          `${String(unfetched)} ${unfetched === 1 ? "delivery's body" : "deliveries' bodies"} could not be fetched, so ${unfetched === 1 ? "it waits" : "they wait"} for a later run`,
        );
      }
      const unverified = collected?.unverified ?? 0;
      if (unverified > 0) {
        raised.set(
          "unverified",
          `${String(unverified)} ${unverified === 1 ? "delivery's signature check" : "deliveries' signature checks"} ran past ten seconds, so ${unverified === 1 ? "it waits" : "they wait"} for a later run`,
        );
      }
      // A run for deliveries clears nothing, so a condition kept by a run
      // that found no endpoint would stand for good once one is made.
      const endpointsWanted =
        whole ||
        (Object.hasOwn(acknowledged.conditions, noEndpoint) &&
          (collected?.fresh.length ?? 0) > 0);
      const endpoints = endpointsWanted
        ? await bookkeeping(
            "endpoints-unread",
            "the inbound endpoints could not be read, so whether one is live is not known",
            () => setup.marfa.endpoints(setup.connectorId),
            true,
          )
        : undefined;
      const live = endpoints?.some((endpoint) => endpoint.retired_at === null);
      if (live === true) found.add(noEndpoint);
      if (live === false) {
        raised.set(
          noEndpoint,
          `no inbound endpoint is live, so nothing reaches this connector but its schedule; make one with \`marfa connectors endpoints create ${setup.connectorId}\``,
        );
      }
    }
    if (
      !whole &&
      connector.inbound === undefined &&
      connector.readsOnCarry !== true
    )
      hints = new Map();
    const unfollowed = (type: string): boolean =>
      stored.watched?.includes(type) === false;
    const readAs = (type: string): readonly string[] =>
      applied.plan?.map.reads(type) ?? [type];
    const { cursor } = stored;
    if (
      stored.savedAt !== undefined &&
      watched.some((type) => stored.linked?.includes(type) !== true)
    )
      await store.giveLinks(async (ids) => {
        const [spec] = specs.keys();
        const found = new Map<string, string>();
        for (let at = 0; spec !== undefined && at < ids.length; at += 500) {
          const page = ids.slice(at, at + 500);
          const { data } = await setup.marfa.lookup(spec, { ids: page });
          for (const { id, type } of data) found.set(id, type);
        }
        return found;
      }, setup.signal);
    // Before the log is read, so a link whose purge the log doesn't show is one
    // that it no longer holds, and not one made since.
    const listed = new Map<string, PurgedLink>();
    for await (const one of setup.marfa.purgedLinks(
      setup.connectorId,
      setup.signal,
    )) {
      listed.set(one.item_id, one);
      linksHere.set(one.item_id, one.link);
    }
    const logged = await logAfter(watching, cursor).read();
    if (logged.resync) {
      const listings: EdgeListings = new Map();
      for (const type of watching) await compareWhole(logged, type, listings);
    }
    read = logged;
    connections.readTo = read.cursor;
    if (read.resync && cursor !== undefined) {
      raised.set(
        "resync",
        "the log no longer holds the cursor, so every row of the connector's types was compared with what was last agreed; a row purged meanwhile could not be seen, so its purge is not sent and the vendor keeps it",
      );
    }
    const purgedInLog = new Set(
      [...read.rows].flatMap(([id, seen]) => {
        const type =
          applied.plan?.map.servedAs(id) ?? seen.frames.at(-1)?.item.type;
        return seen.purged && type !== undefined && !unfollowed(type)
          ? [id]
          : [];
      }),
    );
    // Read from where the kind left a type that it's back on, since the cursor
    // passed what a person purged there meanwhile.
    const missed = new Map<string, Seen>();
    for (const [own, { target, off }] of applied.plan?.kinds ?? []) {
      const from = leftRows.get(own)?.[target]?.from;
      if (off !== undefined || from === undefined) continue;
      const back = await RowsBehind.read(
        given.marfa,
        target,
        leftRows.get(own)?.[target],
        from,
        setup.signal,
      );
      const { purged: gone, lost } = back.read(
        connector.source,
        (item) => setup.marfa.seen(item),
        specs.get(own)?.link,
      );
      if (lost) sayLeftUnread(own, target);
      for (const [id, seen] of gone) missed.set(id, seen);
    }
    // What was done since the first run here to the rows of a kind that the kit
    // had stopped, which the cursor has passed.
    const passedBy = new Map<string, LogRead>();
    for (const type of settledKinds.keys()) {
      if (!beganRestored(type) || cursor === restoreEnd) continue;
      const log = await logAfter([type], restoreEnd).read();
      if (log.incomplete !== undefined) throw new Error(log.incomplete);
      passedBy.set(type, log);
      if (log.resync) {
        sayLeftUnread(type, type);
        for (const item of await setup.marfa.ownRows(type))
          if (item.type === type)
            log.rows.set(item.id, { frames: [{ item }], purged: false });
      }
      for (const [id, seen] of log.rows) {
        const last = seen.frames.at(-1)?.item;
        if (!seen.purged || last === undefined) continue;
        missed.set(id, seen);
      }
    }
    // A kind with a type that the cursor did not follow, such as one moved to
    // another target, is compared whole with what was agreed. The others' changes
    // are still read from where the cursor stood.
    if (cursor !== undefined && !read.resync)
      for (const { type, ownerItems } of specs.values()) {
        const ownersAnew =
          ownerItems?.sync === true &&
          unfollowed(`${applied.plan?.map.out(type) ?? type}+owner`);
        if (
          !watching.includes(type) ||
          !(ownersAnew || readAs(type).some(unfollowed))
        )
          continue;
        joined.add(type);
        const begun = ownersAnew ? undefined : settledKinds.get(type);
        const known = (id: string): boolean => read?.rows.has(id) === true;
        // Listed after the log was read, so it shows each row as it stands, where
        // the rows of a kind that begins were listed before.
        if (begun === undefined) await compareWhole(read, type, new Map());
        for (const { item } of begun?.values() ?? []) {
          if (!known(item.id))
            read.rows.set(item.id, { frames: [{ item }], purged: false });
          if (
            !read.connected.has(item.id) &&
            connections.typesFrom(type).length > 0
          )
            read.connected.set(item.id, item.updated_at);
        }
        if (begun !== undefined && !beganRestored(type)) continue;
        for (const [id, row] of relinked)
          if (row.type === type && !known(id) && !rowsThere.has(id))
            relinked.delete(id);
      }
    if (read.incomplete !== undefined) {
      logger.warn(`${read.incomplete}; the rest of the log is read next run`);
    }
    if (twoWay && read.incomplete !== undefined)
      throw new Error(
        "outbound mutations are blocked because the complete watch inventory is unavailable",
      );
    if (read.resync && read.incomplete === undefined) {
      // Every row of the connector's types was read, and each that holds another
      // link than the agreed one is in hand: one not among them was purged unseen,
      // or holds the agreed one again. Each still relinked is found again below.
      for (const id of relinked.keys()) {
        if (!read.rows.has(id) && !rowsThere.has(id)) relinked.delete(id);
      }
    }
    for (const [id, seen] of missed) read.rows.set(id, seen);
    const movedOn = new Map<string, LeftRows["knownAs"]>();
    for (const { own, purged: gone, rows, knownAs } of behinds) {
      const { spec } = lane(own);
      for (const id of gone.keys()) movedOn.set(id, knownAs);
      const standing = new Map(
        rows.flatMap(({ item }) =>
          item.state === "trashed" ? [] : [[keyUnder(spec, item), item.id]],
        ),
      );
      for (const [id, seen] of gone) {
        const last = seen.frames.at(-1)?.item;
        const key = last && keyUnder(spec, last);
        const other = key && standing.get(key);
        if (other) letGoOf(id, other);
        else read.rows.set(id, seen);
      }
    }
    for (const { own, rows } of behinds)
      for (const { item } of rows) lane(own).rows.adopt(item);
    await readLoggedPurges();
    waitingIds = (await store.waiting(setup.signal)).filter(
      (id) => !isWaiting(id),
    );
    await store.fetch([
      ...read.rows.keys(),
      ...read.connected.keys(),
      ...waitingIds,
      ...outbound.keys(),
      ...rowsThere.keys(),
      ...misplaced.keys(),
      ...(stored.unkept ?? []),
    ]);
    await partLoggedCopies(read.rows);
    const connected = new Map(read.connected);
    const left = await connections.leftBehind(read.updated);
    for (const [id, since] of left) {
      if (!connected.has(id)) connected.set(id, since);
    }
    for (const record of outbound.values()) {
      const change = journaled(record);
      const agreement = agreedIn(record);
      if (record.rejected !== undefined)
        refusedOutbound.set(change.item.id, {
          change,
          reason: record.rejected,
          ...(agreement !== undefined && { agreement }),
        });
    }
    await fetchRows([
      ...connected.keys(),
      ...[...read.rows].filter(([, seen]) => !seen.purged).map(([id]) => id),
      ...waitingIds,
      ...misplaced.keys(),
      ...(stored.unkept ?? []),
    ]);
    for (const [id, { of, on, unseen }] of misplaced) {
      const row = inLane(id)?.item;
      const seen = read.rows.get(id);
      const isOver =
        seen?.purged === true ||
        (row === undefined
          ? (read.resync &&
              watching.some((type) => readAs(type).includes(on))) ||
            applied.plan?.kinds.get(of)?.target === on ||
            (unseen !== undefined && isForgotten(unseen, clock.now()))
          : specs.get(row.type)?.otherKind?.(row) === undefined);
      if (isOver) misplaced.delete(id);
      else if (row === undefined)
        misplaced.set(id, {
          of,
          on,
          unseen: unseen ?? clock.now().toISOString(),
        });
      else misplaced.set(id, { of, on });
    }
    const log = read;
    await knowSinceRestore(settledKinds, log);
    await settleWaiting(settledKinds, log.edges);
    await settleUnsettled((type) => passedBy.get(type) ?? log, settledKinds);
    for (const { own, rows } of behinds)
      for (const { item, seen } of rows) {
        const agreement = store.get(item.id);
        // A save of what is agreed would pass for the time of an edit's.
        if (
          lane(own).spec.twoWay &&
          agreement?.link !== undefined &&
          (agreement.state !== agreedState(item.state) ||
            agreement.waiting?.[stateKey] !== undefined)
        )
          read.rows.set(item.id, {
            ...seen,
            frames: [...seen.frames, { item }],
          });
      }
    for (const id of waitingIds) {
      const agreement = store.get(id);
      const row = inLane(id);
      if (agreement === undefined || row === undefined) continue;
      const again = statusAgain(row.spec, row.item, agreement);
      if (again !== agreement) store.set(id, again);
    }
    await store.fetch(unanswered.ids);
    await fetchRows(unanswered.ids);
    unansweredRead = true;
    for (const id of stored.unkept ?? []) {
      const item = inLane(id)?.item;
      const seen = read.rows.get(id);
      if (item === undefined || seen?.purged === true) continue;
      read.rows.set(id, {
        ...seen,
        frames: [...(seen?.frames ?? []), { item }],
        purged: false,
      });
      if (!connected.has(id)) connected.set(id, item.updated_at);
    }
    const order = new Set<string>();
    // What was agreed of the rows whose remake a stopped run left.
    const remade = new Map<string, Record<string, string[]>>();
    const copying = copyingOf([
      ...read.rows.keys(),
      ...read.connected.keys(),
      ...waitingIds,
    ]);
    const byType = new Map<string, Item[]>();
    for (const seen of read.rows.values()) {
      const last = seen.frames.at(-1)?.item;
      if (last === undefined) continue;
      const items = byType.get(last.type);
      if (items === undefined) byType.set(last.type, [last]);
      else items.push(last);
    }
    for (const [type, items] of byType) await lane(type).rows.vetOwners(items);
    // The purges of what was in the bin, or gone, as its kind began.
    const purgedBefore = new Set<string>();
    // The purges whose link nothing vouches for.
    const unvouched = new Set<string>();
    const notSent: string[] = [];
    const removed: string[] = [];
    const binnedBefore: string[] = [];
    // By a kind's own type, the link of each purged row whose item got another ID,
    // by the natural key that the row was made with.
    const renamedPurges = new Map<string, Map<string, string>>();
    // The kit's own purges, of what the vendor withdrew, carry nothing back.
    const ownPurges = new Set(
      [...read.rows]
        .filter(
          ([id, seen]) =>
            seen.purged && (withdrawnIds.has(id) || trashing.has(id)),
        )
        .map(([id]) => id),
    );
    for (const id of ownPurges) {
      withdrawnIds.delete(id);
      trashing.delete(id);
    }
    const linkInJournal = (
      kind: Spec,
      record: OutboundRecord | undefined,
    ): string | undefined =>
      record?.change.item.type === kind.type &&
      (record.acknowledged || changing(record))
        ? (linkAnswered(kind, record) ?? agreedIn(record)?.link)
        : undefined;
    // What it was agreed under, as far as it's known, and whether Marfa holds it.
    const agreedLink = (
      kind: Spec,
      seen: Seen,
      last: Item,
    ): { agreed: string | undefined; isHeld: boolean } => {
      const { id } = last;
      const here = store.purgedLinks.get(id);
      if (here !== undefined) {
        const { of, link } = keptLink(here);
        // The service gave an item that waited on a type the kind left another
        // ID, which its agreement there doesn't hold.
        const now = movedOn.get(id)?.[link] ?? link;
        return of === kind.type
          ? { agreed: now, isHeld: true }
          : { agreed: undefined, isHeld: false };
      }
      const agreed =
        earlierLinks?.linkOf(kind, seen, last, {
          relinked: relinked.get(id) ?? relinkedPurged.get(id),
          isFollowed:
            purgedInLog.has(id) &&
            !missed.has(id) &&
            stored.misplaced?.[id] === undefined,
        }) ?? linkInJournal(kind, outbound.get(id));
      return { agreed, isHeld: false };
    };
    const shared = await linksShared(
      [...read.rows].flatMap(([id, { frames, purged: gone }]) => {
        const item = frames.at(-1)?.item;
        if (!gone || item === undefined || ownPurges.has(id) || purged.has(id))
          return [];
        const { spec } = lane(item.type);
        const seen = { frames, purged: gone };
        const link =
          agreedLink(forRow(spec, item), seen, item).agreed ??
          linkOf(spec, item.properties);
        // `dropSharedPurges` asks for one that settles, by its own link.
        const asks = settlesPending(id)
          ? ownersItem(spec, item)
          : forRow(spec, item).owned !== false;
        return link !== undefined && asks
          ? [{ type: item.type, item, link }]
          : [];
      }),
    );
    await store.fetch([...relinked.keys()]);
    let rereads = false;
    for (const [id, { frames, purged: gone }] of read.rows) {
      const agreement = store.get(id);
      const type = frames.at(-1)?.item.type;
      if (gone || type === undefined || agreement?.writing === undefined)
        continue;
      const { marks, lost = [] } = agreement.writing;
      const seen = agreeWritten(
        agreement,
        frames.map(({ item }) => item),
      );
      // A status has its own record of the write, gone once that landed.
      const said = lost.filter((field) =>
        Object.hasOwn(marks, field)
          ? !Object.hasOwn(seen.writing?.marks ?? {}, field)
          : agreement.statusWrite === undefined,
      );
      if (said.length > 0) lane(type).rows.sayLost(id, said);
      Reflect.deleteProperty(seen, "writing");
      store.set(id, seen);
    }
    for (const id of waitingIds) {
      const agreement = store.get(id);
      const type = inLane(id)?.item.type;
      if (agreement?.unsaid === undefined || type === undefined) continue;
      const { kept, doubted, lost, replaced } = agreement.unsaid;
      if (kept !== undefined) lane(type).rows.sayKept(id, kept);
      if (doubted !== undefined) lane(type).rows.sayDoubted(id, doubted);
      if (lost !== undefined) lane(type).rows.sayLost(id, lost);
      if (replaced !== undefined) lane(type).rows.sayReplaced(id, replaced);
      connections.sayMoved(id, agreement.unsaid);
    }
    // A log that no longer says leaves it to what the row holds now.
    if (!read.resync)
      for (const id of waitingIds) {
        const agreement = store.get(id);
        const choice = inLane(id)?.spec.tags;
        if (agreement?.tags?.writing === undefined || choice === undefined)
          continue;
        const shown = read.tags.get(id) ?? [];
        store.set(id, {
          ...agreement,
          tags: agreeWrittenTags(agreement.tags, choice, shown),
        });
      }
    for (const record of outbound.values())
      if (tookNone(record)) unmarkJournaled(record);
      else if (record.rejected === undefined) markJournaled(record);
    for (const [id, seen] of read.rows) {
      if (ownPurges.has(id)) continue;
      const last = seen.frames.at(-1)?.item;
      if (last === undefined) continue;
      if (!seen.purged) letGoOfRestored(id);
      const { rows, ...on } = lane(last.type);
      const spec = specFor(on.spec, id);
      const kind = forRow(spec, last);
      const pending = outbound.get(id);
      // The purge settles what is unanswered, though its kind stopped syncing.
      const settling = seen.purged && (settlesPending(id) || changing(pending));
      let agreement = store.get(id);
      if (kind.owned === false && !settling) {
        if (seen.purged) {
          unvouched.add(id);
          if (
            !unchosenTrash(last) &&
            (ownersItem(spec, last) || spec.otherKind?.(last) !== undefined)
          )
            notCarried.add(id);
        }
        continue;
      }
      // Of two rows agreed under one link, the one that gives it up is new,
      // also where it had another: what is agreed says nothing of that one.
      if (
        !seen.purged &&
        kind.twoWay &&
        pending === undefined &&
        agreement?.link !== undefined &&
        rows.linkOf(last.properties) !== agreement.link &&
        claimBefore(last.type, agreement.link, id) !== undefined
      ) {
        store.clear(id);
        relinked.delete(id);
        agreement = undefined;
      }
      if (seen.purged) {
        const agreed = agreedLink(kind, seen, last);
        const named = agreed.agreed ?? rows.linkOf(last.properties);
        if (
          named !== undefined &&
          last.source_id !== undefined &&
          onTargets.get(last.type)?.has(named) === true
        )
          renamedPurges.set(
            last.type,
            new Map(renamedPurges.get(last.type)).set(last.source_id, named),
          );
        const other = relinked.get(id);
        if (other !== undefined) relinkedPurged.set(id, other);
        relinked.delete(id);
        // A run that went no further read it before and settled its link, unless
        // the item came back since and was purged under another.
        const known = purged.get(id);
        if (known !== undefined) {
          if (
            !agreed.isHeld ||
            agreed.agreed === rows.linkOf(known.properties)
          ) {
            if (known.logged === undefined)
              purged.set(id, placedInLog(kind, known, seen));
            continue;
          }
          purged.delete(id);
        }
        const { ownersLink, letsGo, found } = readPurge(spec, seen, last, {
          pending,
          shared: shared.has(id),
          ...agreed,
          isBinnedBefore: !isBinnedSince(last, carriedKinds[last.type]),
          notesTaken:
            connector.preflight !== undefined ||
            connector.connections !== undefined,
          keepsProperties: keepsProperties(kind),
        });
        if (ownersLink !== undefined) ownerLinks.add(spec.type, ownersLink);
        const own = rows.linkOf(last.properties);
        if (agreed.agreed === undefined || agreed.agreed !== own)
          unvouched.add(id);
        const mayBeThere =
          (agreed.agreed ?? own) !== undefined ||
          (pending !== undefined && !tookNone(pending));
        if (found?.is === "overtaking" && pending !== undefined) {
          // Settles the unanswered write it overtakes, by the link its journal
          // agreed: the row's own may be one a person typed. It is kept while
          // its kind is off, since nothing else would settle that write.
          const purge = purgeOn(await trashedAgain(pending, last));
          purged.set(id, purge);
          const link = linkNamed(purge);
          // Sent again before the vendor is read, so asked about before that.
          if (link !== undefined && link !== rows.linkOf(last.properties))
            relinkedPurges.set(id, { type: last.type, link });
        } else if (found?.is === "from before") {
          purgedBefore.add(id);
          if (kind.twoWay && mayBeThere) binnedBefore.push(id);
        } else if (found?.is === "removed") {
          unvouched.add(id);
          if (mayBeThere) removed.push(id);
        }
        if (found?.is === "with another")
          notePurgedWith(last.type, last, found.link, found.position);
        else if (found?.is === "unvouched") notSent.push(id);
        else if (found?.is === "purge" && alikeLinkOf(id) !== undefined) {
          unvouched.add(id);
          raised.set(`declined:${id}`, leftByLikeness(id, found.link));
        } else if (found?.is === "purge") {
          purged.set(id, found.purge);
          if (found.link !== rows.linkOf(last.properties))
            relinkedPurges.set(id, { type: last.type, link: found.link });
        }
        if (!kind.twoWay && found === undefined && !unchosenTrash(last))
          notCarried.add(id);
        // Once the purge is kept, since it may go by what the journal alone says.
        if (letsGo === true) {
          refusedOutbound.delete(id);
          await finishOutbound(id);
        }
        continue;
      }
      if (agreement === undefined) {
        const made = readUnagreed(spec, seen, last, {
          inMarfa: rows.known(id) !== undefined,
          setAside: () => aside.list().some(rowOf(last)),
          isFromBefore: !isChangedSince(kind, last, begunFor(spec, last)),
        });
        if (made === "unagreed") unagreed.add(id);
        else if (made === "from before") {
          if (
            beganRestored(last.type) ||
            (ownersItem(spec, last) && isChosenAnew(on.spec))
          )
            dropped.note("made", last.type, id);
        } else if (made !== undefined) {
          store.set(id, made);
          order.add(id);
        }
        continue;
      }
      const edits = readEdits(spec, seen, last, agreement, {
        vouch,
        settled: settledKinds.has(last.type),
      });
      if (edits.remade !== undefined) {
        remade.set(id, edits.remade.connections);
        connected.set(id, edits.remade.at);
      }
      // Kept before the cursor passes the frames, so a put-back that fails
      // later in the run loses nothing a purge needs.
      if (connector.onChange !== undefined)
        keepAgreedLink(kind, last, edits.agreed);
      own += edits.own;
      if (unpaired(kind, last, edits.next)) unagreed.add(id);
      store.set(id, edits.next);
      if (carriable(edits.next.waiting)) order.add(id);
      if (rejoinRestored(kind.type, last, agreement)) rereads = true;
    }
    // Kept first: once the restore is settled, nothing says that the row missed it.
    if (rereads) await saveOutbound();
    sayDropped();
    for (const one of behinds) noteBehind(one, notSent);
    await noteRenamedPurges(renamedPurges);
    isBehindKept = true;
    for (const [own, { target, off }] of applied.plan?.kinds ?? []) {
      const kept = leftRows.get(own);
      const onTarget = kept?.[target];
      // This run followed no type of a kind that it stopped.
      if (off !== undefined && onTarget?.unproven === true) continue;
      if (kept !== undefined && onTarget !== undefined)
        kept[target] = withoutPlace(onTarget);
    }
    const copies = await dropCopiesPurges(
      read.rows,
      notSent.flatMap((id) => read?.rows.get(id)?.frames.at(-1)?.item ?? []),
    );
    sayUnvouched(notSent.filter((id) => !copies.has(id)));
    await keepUnfollowedPurges(removed);
    sayKept(
      "removed",
      removed,
      "removed from Marfa without being in the bin, as when an app's data is removed",
    );
    sayKept(
      "before",
      binnedBefore,
      "in the bin before this Marfa was restored, or before the connector sent changes of their kind",
    );
    await dropSharedPurges();
    for (const purge of [...purged.values()]) {
      const { id, type } = purge;
      if (!specs.has(type) || outbound.get(id)?.acknowledged === true) continue;
      const claim = claimBefore(type, linkNamed(purge), id);
      if (claim !== undefined) await dropPurge(id, claim);
    }
    await findTaken();
    for (const [id, seen] of read.rows) {
      if (seen.purged && !notCarried.has(id)) readHere.add(id);
    }
    sayLeft(listed, read.incomplete === undefined);
    // What a stopped run was about to write is settled by the edges, whatever
    // the log shows.
    for (const id of waitingIds) {
      const item = inLane(id)?.item;
      if (item === undefined || connected.has(id)) continue;
      if (store.get(id)?.edges?.writing !== undefined)
        connected.set(id, item.updated_at);
    }
    // Not the connector's to carry: a row nothing was agreed for, or one whose
    // connections are what was agreed, as the kit's own writes leave them.
    const edges = await connections.edgesOf(
      [...connected.keys()].filter((id) => store.get(id) !== undefined),
    );
    for (const [id, found] of edges) {
      const agreed = store.get(id);
      let agreement = agreed;
      if (agreement === undefined) continue;
      if (agreement.edges?.writing !== undefined)
        agreement = connections.agreeWritten(
          id,
          agreement,
          read.edges.get(id) ?? [],
          found.edges,
        );
      const before = remade.get(id);
      if (before !== undefined) {
        const removed = await connections.removed(
          found.item,
          lane(found.item.type).spec,
          before,
          found.edges,
        );
        agreement = {
          ...agreement,
          connections: { ...agreement.connections, ...removed },
        };
      }
      if (agreement !== agreed) store.set(id, agreement);
    }
    await connections.settleEnds(edges);
    for (const [id, since] of connected) {
      const agreement = store.get(id);
      if (agreement === undefined) continue;
      const found = edges.get(id);
      if (
        found !== undefined &&
        forRow(lane(found.item.type).spec, found.item).owned === false
      )
        continue;
      if (
        found !== undefined &&
        !(await connections.differ(found.item, agreement, found.edges))
      ) {
        continue;
      }
      store.set(id, {
        ...agreement,
        waiting: {
          [connectionsKey]: since,
          ...agreement.waiting,
        },
      });
      order.add(id);
    }
    // No frame names a row a move left, and once the row the move reached
    // is carried it agrees with the move, so a replay would not look for the
    // row again: its mark is kept before anything is carried.
    const leaving = [...left.keys()].filter(
      (id) => store.get(id)?.waiting?.[connectionsKey] !== undefined,
    );
    if (leaving.length > 0) {
      try {
        await store.flush(leaving, check);
      } catch (error) {
        phase.failedPrerequisite = true;
        throw error;
      }
    }
    for (const id of waitingIds) {
      if (carriable(store.get(id)?.waiting)) order.add(id);
    }
    for (const id of await agreeOwnMoves(order))
      if (!carriable(store.get(id)?.waiting)) order.delete(id);
    carrying = [...order];
    for (const id of await keptCopies(copying)) order.add(id);
    for (const id of await taggedSince(settledKinds)) order.add(id);
    // Kept before anything that may fail, so the next run reads each purge from
    // now on in the log, and does not settle again what a person changes from
    // now on. The tags are read again there.
    if (settledKinds.size > 0 || (twoWay && (read.resync || joined.size > 0)))
      await passLog(read.cursor);
    if (settledKinds.size > 0) await saveOutbound();
    // Everything the log named is noted; the cursor passes it once the final
    // flush keeps that on the instance.
    if (connector.preflight !== undefined) {
      const inventory = new Map<string, Change>();
      // One refused before its kind was turned off is not sent until it is on
      // again, and may be in the log only, so no batch counts it.
      for (const purge of purged.values())
        if (
          !waitsRefused(purge) &&
          (outbound.has(purge.id) || !turnedOff(purge.type))
        )
          inventory.set(purge.id, purgeChange(purge));
      for (const [id, seen] of read.rows) {
        const item = seen.frames.at(-1)?.item;
        if (
          seen.purged &&
          item !== undefined &&
          !trashedByMarfa(item) &&
          !purged.has(id) &&
          !ownPurges.has(id) &&
          !purgedBefore.has(id) &&
          !unvouched.has(id)
        )
          inventory.set(item.id, { kind: "purged", item, changed: new Set() });
      }
      for (const { change } of outbound.values())
        if (
          change.kind === "purged" &&
          !waitsRefused(purged.get(change.item.id))
        )
          inventory.set(change.item.id, restoreChange(change));
      const isPurged = (id: string): boolean =>
        inventory.has(id) || purged.has(id);
      const trashes = new Map<string, Change>();
      // Journaled trashes the replay would send, and the trashes that
      // overtake an unanswered create or remake: not refused, since a refused
      // change is carried again, nor answered, since only settling remains.
      const replayed = [...outbound.values()].filter(
        (record) =>
          (record.change.kind === "trashed" || making(record)) &&
          record.rejected === undefined &&
          !record.acknowledged &&
          !isPurged(record.change.item.id) &&
          replayHeld(record) === undefined,
      );
      const live = new Map<string, Item>();
      for (const type of new Set(replayed.map((r) => r.change.item.type))) {
        const ids = replayed
          .filter((record) => record.change.item.type === type)
          .map((record) => record.change.item.id);
        for (const one of (await setup.marfa.lookup(type, { ids })).data)
          live.set(one.id, one);
      }
      for (const record of replayed) {
        const { id } = record.change.item;
        const found = live.get(id);
        let over = making(record)
          ? await overtaken(record, found)
          : journaled(record);
        if (over === undefined) await madeAgain(record, found);
        if (typeof over !== "object" || over.kind !== "trashed") continue;
        const overtook = making(record);
        if (outcomeOf(record, over, found, overtook).does !== "sent") continue;
        if (!overtook) over = journaled(await trashedAgain(record, found));
        trashes.set(id, over);
        offered.set(id, found ?? over.item);
      }
      // A journaled change is replayed, not carried, unless it was refused
      // and its replay is not held.
      const carried = [
        ...new Set([...order, ...refusedOutbound.keys()]),
      ].filter((id) => {
        if (isPurged(id)) return false;
        const record = outbound.get(id);
        return (
          record === undefined ||
          (record.rejected !== undefined && replayHeld(record) === undefined)
        );
      });
      for (const id of carried) {
        const trash = await trashOf(id);
        if (trash === undefined) continue;
        trashes.set(id, trash);
        offered.set(id, trash.item);
      }
      for (const id of inventory.keys()) offeredPurges.add(id);
      if (inventory.size + trashes.size > 0) {
        await readPurgedWith();
        await dropSharedPurgedWith();
      }
      check();
      const sent = (changes: ReadonlyMap<string, Change>): Change[] =>
        [...changes]
          .filter(([id]) => alikeLinkOf(id) === undefined)
          .map(([, change]) => change);
      preflighting = true;
      try {
        await connector.preflight(
          {
            purges: withPurgedWith(sent(inventory)),
            trashes: withPurgedWith(sent(trashes)),
          },
          watchContext,
        );
      } catch (error) {
        await keepVendorRetry(error);
        throw error;
      } finally {
        preflighting = false;
      }
      check();
      holds.preflighted(
        [...inventory.keys(), ...trashes.keys()].some(
          (id) => !confirming.has(id),
        ),
      );
      found.add(deletesWaiting);
      deletesWait(() => true, {
        why: "It goes once every other change of the run has.",
      });
    }
    // Before anything is sent, so no later run reads a purge this run settled
    // from the log and sends it again.
    if (twoWay || purged.size > 0) await passLog(read.cursor);
    // Let go with the condition that says so, in the one save below. What the
    // vendor already answered is settled instead.
    const unconfirmed = [...confirming.values()].filter(({ item }) => {
      const record = outbound.get(item);
      return (
        offeredPurges.has(item) &&
        record?.acknowledged !== true &&
        (purged.has(item) || record?.change.kind === "purged")
      );
    });
    for (const { item } of unconfirmed) {
      purged.delete(item);
      outbound.delete(item);
      refusedOutbound.delete(item);
    }
    holds.purgesUnconfirmed(unconfirmed);
    if (purged.size > 0 || connector.preflight !== undefined)
      await saveOutbound();
    recorded = true;
    // A replay the vendor declines is declined as any change is, and its
    // intent let go: nothing is sent again until the row changes again.
    const declineReplay = async (
      record: OutboundRecord,
      change: Change,
      live: Item | undefined,
      own: boolean,
      error: Declined,
    ): Promise<void> => {
      const id = change.item.id;
      if (change.kind === "purged") {
        raised.set(`declined:${id}`, error.message);
        purged.delete(id);
      } else {
        const item = live ?? change.item;
        const { spec, rows } = lane(item.type);
        if (live !== undefined) rows.adopt(live);
        await decline(
          forRow(spec, item),
          item,
          [...change.changed],
          change,
          error,
          own && change.kind !== "created" && record.operation !== "remake"
            ? record.moved
            : undefined,
        );
      }
      await finishOutbound(id);
    };
    // What was journaled no longer stands for the row, so it's carried as it is.
    const carryAgain = (row: Item): void => {
      lane(row.type).rows.adopt(row);
      recovered.delete(row.id);
      order.add(row.id);
    };
    const replay = async (
      record: OutboundRecord,
      looked?: { readonly stands: boolean; readonly live: Item },
    ): Promise<void> => {
      const captured = journaled(record);
      const id = captured.item.id;
      recovered.add(id);
      const suspend = (reason: string): void => {
        suspendedOutbound.add(id);
        raised.set(
          `outbound-pending:${id}`,
          `the pending write for ${id} is retained without replay because ${reason}`,
        );
      };
      const held = replayHeld(record);
      if (held !== undefined) {
        suspend(held);
        return;
      }
      const stands =
        record.acknowledged || (looked?.stands ?? (await purgedWithStands(id)));
      const live = record.acknowledged
        ? undefined
        : (looked?.live ?? (await currentItem(captured.item.type, id)));
      const over = record.acknowledged
        ? undefined
        : await overtaken(record, live);
      if (typeof over === "string") {
        suspend(over);
        return;
      }
      if (
        over === undefined &&
        (live?.type !== captured.item.type ||
          (isWaiting(id) &&
            (captured.kind === "created" || captured.kind === "updated"))) &&
        captured.kind !== "trashed" &&
        captured.kind !== "purged" &&
        !record.acknowledged &&
        record.rejected === undefined
      ) {
        // Its trash settles what the edit left, which can't be sent again there.
        if (isWaiting(id) && live?.state === "trashed" && changing(record)) {
          await finishOutbound(id);
          carryAgain(live);
          return;
        }
        const sentAt = record.agreement?.attempted ?? captured.item.updated_at;
        if (tookNone(record) || isForgotten(sentAt, clock.now())) {
          await finishOutbound(id);
          return;
        }
        if (record.operation === "remake") remadeUnseen.add(id);
        suspend(
          outOfSight(
            captured.kind === "created" ? "create" : record.operation,
            movedBy(record),
          ),
        );
        return;
      }
      if (over === undefined) await madeAgain(record, live);
      const change = over ?? captured;
      const edges =
        record.acknowledged || change.connections === undefined
          ? undefined
          : (await connections.edgesOf([id])).get(id)?.edges;
      const outcome = outcomeOf(
        record,
        change,
        live,
        over !== undefined,
        edges,
      );
      if (outcome.does === "waits") {
        suspend(outcome.reason);
        return;
      }
      if (outcome.does === "carried" || outcome.does === "replaced") {
        if (outcome.does === "replaced") await finishOutbound(id);
        if (live?.type === captured.item.type) carryAgain(live);
        else if (purged.has(id)) recovered.delete(id);
        return;
      }
      if (outcome.does === "asked later") {
        purgeRefusedOf(id, purged.get(id)?.refused?.reason);
        return;
      }
      const agreement = store.get(id);
      if (outcome.does === "refused") {
        refusedOf(id, change.kind, agreement?.refused?.reason);
        return;
      }
      try {
        if (!record.acknowledged) {
          if (outcome.does === "restored") {
            const { row } = outcome;
            const held = agreement ?? agreedIn(record);
            const { trashed_at: delivered } = captured.item;
            const mayHaveLanded =
              !tookNone(record) && journaledDelete(record)?.version !== null;
            if (held !== undefined)
              store.set(id, {
                ...restoredOver(held, row, read?.rows.get(id)?.frames ?? []),
                ...(mayHaveLanded &&
                  lane(row.type).spec.revive === "delivered" &&
                  typeof delivered === "string" && { delivered }),
              });
            await finishOutbound(id);
            carryAgain(row);
            return;
          }
          if (change.kind === "purged" && (await dropShared([change.item])))
            return;
          // Making the trash that overtook a create reads what is above it.
          const last =
            over?.kind === "trashed"
              ? await currentItem(over.item.type, id)
              : live;
          if (
            !stands ||
            (change.kind === "trashed" &&
              (!trashedAsShown(id, last) || last?.version !== live?.version))
          ) {
            suspend("preflight has not seen it as it stands now");
            return;
          }
          if (over !== undefined) {
            await invoke(
              over,
              "change",
              () => callChange(over),
              undefined,
              true,
            );
            if (outbound.get(id)?.acknowledged !== true) {
              suspend(
                `onChange did not acknowledge it under the ${over.kind === "purged" ? "purge" : "trash"} that overtook it`,
              );
              return;
            }
          } else {
            const remake = record.operation === "remake";
            let sending = change;
            if (
              live !== undefined &&
              change.kind !== "trashed" &&
              change.kind !== "purged" &&
              settledMeanwhile(record) === undefined
            ) {
              const { type } = change.item;
              const { spec } = lane(type);
              const base = store.get(id) ??
                agreedIn(record) ?? { vendor: {}, marfa: {}, state: "active" };
              let current = live;
              for (let attempt = 0; ; attempt += 1) {
                const reason = whyUnproven(change, current, specs.get(type));
                if (reason !== undefined || current.state !== live.state) {
                  suspend(reason ?? "the row changed state during replay");
                  break;
                }
                const kind = forRow(spec, current);
                const status = kind.outboundStatusField;
                // The connector sends again what it kept, so an edit made since
                // goes after it, and a word that it couldn't carry still can't.
                if (
                  change.kind !== "created" ||
                  status === undefined ||
                  change.changed.has(status)
                )
                  sending = replayedStatus(
                    kind,
                    change,
                    making(record) && !isReopened(kind, change.item, current)
                      ? change.item
                      : withNewer(kind, current, base),
                    base,
                    remake,
                  );
                if (!(await commitReplay(sending))) break;
                if (attempt > 0) {
                  suspend("the status changed again while saving the retry");
                  break;
                }
                const fresh = await currentItem(type, id);
                if (fresh === undefined) {
                  suspend("the row is no longer available");
                  break;
                }
                current = fresh;
              }
              if (suspendedOutbound.has(id)) return;
            }
            const unsent = store.get(id);
            if (unsent !== undefined) sentBefore.set(id, unsent);
            if (
              unsent !== undefined &&
              live !== undefined &&
              change.kind === "created"
            )
              store.set(
                id,
                withTried(
                  unsent,
                  heldAtTry(forRow(lane(live.type).spec, live), unsent, live),
                ),
              );
            markJournaled(outbound.get(id) ?? record);
            if (remake)
              await invoke(sending, "remake", () => callRemake(sending));
            else
              await invoke(
                sending,
                "change",
                () => callChange(sending),
                record.moved,
              );
          }
        }
      } catch (error) {
        check();
        if (error instanceof ItemBack) {
          suspend("its item is in Marfa again");
          return;
        }
        if (error instanceof Unvouched) {
          await dropUnvouched(id);
          return;
        }
        if (error instanceof Moved && record.operation === "change") {
          // While it is journaled, no read settles the row.
          await finishOutbound(id);
          recovered.delete(id);
          order.add(id);
          return;
        }
        if (error instanceof Unreachable) {
          if (outbound.get(id)?.requestNotApplied === true) unmarkSent(id);
          leaves(
            id,
            record.operation === "remake"
              ? remadeIn(change)
              : movedSince(record),
            error,
          );
          unreached(change, error);
          return;
        }
        if (
          over === undefined &&
          change.kind === "created" &&
          agreement !== undefined &&
          (error instanceof Refused || error instanceof Declined)
        ) {
          const { spec } = lane(change.item.type);
          store.set(id, withoutFields(spec, store.get(id) ?? agreement));
        }
        if (error instanceof Refused && change.kind === "purged") {
          await refusedPurge(change.item, error);
          return;
        }
        if (error instanceof Refused) refuse(id, change, error);
        if (error instanceof Declined) {
          await declineReplay(record, change, live, over === undefined, error);
          return;
        }
        if (error instanceof Refused) {
          if (outbound.has(id))
            raised.set(`outbound-pending:${id}`, error.message);
          return;
        }
        throw error;
      }
      const confirmed = outbound.get(id);
      if (confirmed === undefined)
        throw new Error("pending outbound intent disappeared");
      await completeIntent(confirmed);
      // Its item was purged since the vendor made this for it.
      if (purged.has(id) && confirmed.change.kind === "created")
        recovered.delete(id);
    };
    for (const record of [...outbound.values()]) {
      const { id } = record.change.item;
      if (holds.asksFor(id)) {
        recovered.add(id);
        suspendedOutbound.add(id);
      } else await replay(record);
    }
    await putBack(order);
    if (hints !== undefined) hints = await withWaiting(hints, order);

    const done = new Set<string>();
    if (twoWay) {
      type Outcome = "made" | "kept" | "gone" | "waits";
      const outcomes = new Map<string, Outcome>();
      const offerRemake = async (
        kind: Spec,
        item: Item,
        agreement: Agreement,
        cascade: boolean,
      ): Promise<Outcome> => {
        const id = item.id;
        if (setup.fenced?.() === true || setup.signal.aborted) {
          throw new Stopped();
        }
        if (sharesLink(id)) return "waits";
        const placing = new Set(
          connections
            .typesFrom(kind.type)
            .filter((type) => connections.mirrored(kind, type)),
        );
        const placed =
          kind.connections.size === 0
            ? undefined
            : await connections.changes(
                item,
                kind,
                agreement,
                (await connections.edgesOf([id])).get(id)?.edges ?? [],
                true,
              );
        const handed = placed?.connections ?? {};
        const untaken = Object.keys(agreement.newer?.properties ?? {});
        const edited = changedInMarfa(
          agreement,
          watchedFields(kind).filter(
            (field) =>
              !untaken.includes(field) &&
              !mirrors(kind, field, item.properties),
          ),
          item.properties,
        );
        const handedTags = await madeWith(kind, id);
        const whole = withNewer(kind, item, agreement);
        const change = replayedStatus(
          kind,
          {
            kind: "restored",
            item: whole,
            changed: new Set(edited),
            ...(Object.keys(handed).length > 0 && { connections: handed }),
            ...(cascade
              ? {
                  was: "trashed" as const,
                  ...(agreement.restoredWith === true && {
                    withAnother: true as const,
                  }),
                }
              : agreement.state !== "active" && { was: agreement.state }),
            ...(agreement.beforeTrash !== undefined && {
              beforeTrash: agreement.beforeTrash,
            }),
            ...(agreement.attempted !== undefined && {
              attempted: agreement.attempted,
            }),
            ...(agreement.refused !== undefined && {
              refused: agreement.refused.change,
            }),
            ...handedTags,
          },
          whole,
          agreement,
          true,
        );
        const unagreed = unagreedOf(kind, item, agreement);
        if (unagreed !== undefined) Object.assign(change, { unagreed });
        const placement = await connections.placementOf(item, kind, agreement);
        if (placement !== undefined) Object.assign(change, { placement });
        if (placed?.unplaced === true) {
          heldBack(id);
          return "waits";
        }
        if (!hasRoomOnceSent(kind, item, agreement, edited, placed))
          return "waits";
        if (!(await releaseRefused(change))) return "waits";
        if (refusedBefore(id, agreement, change)) return "waits";
        sentBefore.set(id, agreement);
        store.set(id, {
          ...withSentEdges(agreement, sentOf({ connections: handed })),
          attempted: agreement.attempted ?? clock.now().toISOString(),
          ...(!cascade &&
            movesBin(item, agreement) && { doubted: true as const }),
        });
        if ((await store.flush([id])).has(id)) return "waits";
        let remade: boolean | "gone";
        try {
          remade = await invoke(change, "remake", () => callRemake(change));
        } catch (error) {
          if (saysNotTaken(error)) unmarkSent(id);
          if (error instanceof Declined) {
            await decline(kind, item, [...change.changed], change, error);
            // Back from another row's trash, a declined remake only returns it.
            if (cascade) returned(id, false);
          } else if (error instanceof Unreachable) {
            leaves(id, remadeIn(change), error);
            unreached(change, error);
          } else if (error instanceof Refused) refuse(id, change, error);
          else throw error;
          return "waits";
        }
        const pending = outbound.get(id);
        if (pending !== undefined) {
          await completeIntent(pending);
          return "made";
        }
        // It may have brought the item back, which a refused restore leaves so.
        sentBefore.delete(id);
        if (remade !== true) {
          const kept = withSentAs(store.get(id) ?? agreement, agreement);
          Reflect.deleteProperty(kept, "attempted");
          store.set(id, kept);
          if (remade === "gone") {
            if (!(await lane(item.type).rows.archiveGone(item))) return "waits";
          } else if (cascade) {
            // Not carried as a restore: the vendor never had its trash.
            returned(id);
          }
          await finishOutbound(id);
          return remade === "gone" ? "gone" : "kept";
        }
        pushed += 1;
        // What was sent, never the server's answer, which can hold a
        // person's edit made meanwhile.
        const linked = store.get(id)?.link;
        const side = sideOf(kind.fields, {
          ...item.properties,
          ...(kind.link !== undefined &&
            linked !== undefined && { [kind.link]: linked }),
        });
        const status = kind.outboundStatusField;
        const vendor = { ...side };
        const unstated = withoutStatusOf(
          kind,
          change,
          status,
          agreement,
          agreement,
          item,
        );
        let paired = unstated.paired;
        if (
          status !== undefined &&
          paired !== undefined &&
          !untaken.includes(status)
        ) {
          if (change.changed.has(status)) {
            const literal = literalOf(change.item.properties, status);
            paired = {
              ...paired,
              row: literal,
              base: literal,
              ...(change.statusAsAgreed !== true && { sent: literal }),
            };
            Reflect.deleteProperty(paired, "choice");
          } else {
            const prior = unstated.vendor[status];
            if (prior === undefined) Reflect.deleteProperty(vendor, status);
            else vendor[status] = prior;
          }
        }
        const { edges: sentEdges } = connectedAsHanded(
          store.get(id) ?? agreement,
          without(agreement.connections, placing),
          handed,
        );
        // The row holds none of these yet, so the next read brings each to it.
        const later = new Set(untaken);
        const beside = (all: Readonly<Record<string, string>> = {}) =>
          Object.fromEntries(
            Object.entries(all).filter(([field]) => later.has(field)),
          );
        const next: Agreement = {
          vendor: { ...without(vendor, later), ...beside(agreement.vendor) },
          marfa: { ...without(side, later), ...beside(agreement.marfa) },
          ...(paired !== undefined && { paired }),
          state: "active",
          ...(linked !== undefined && { link: linked }),
          ...(agreement.file !== undefined && { file: agreement.file }),
          ...(sentEdges !== undefined && { edges: sentEdges }),
          edited: beside(agreement.edited),
          waiting: {
            ...beside(agreement.waiting),
            ...(kind.connections.size > 0 && {
              [connectionsKey]: clock.now().toISOString(),
            }),
          },
          ...(kind.connections.size > 0 && {
            // A two-way type handed to the remake is carried again after
            // the read, since a remake answers nothing of where it put it.
            connections: Object.fromEntries(
              [...kind.connections].map((type) => [
                type,
                placing.has(type) ? (placed?.agreed[type] ?? []) : [],
              ]),
            ),
          }),
        };
        if (Object.keys(next.waiting ?? {}).length === 0)
          Reflect.deleteProperty(next, "waiting");
        store.set(id, madeAgreement(id, next, change, undefined));
        await finishOutbound(id);
        return "made";
      };
      // One the vendor changed meanwhile is then carried as a restore of its own.
      const returned = (id: string, carries = true): void => {
        const agreement = store.get(id);
        if (agreement === undefined) return;
        const asks = carries && agreement.doubted === true;
        const back: Agreement = {
          ...agreement,
          state: asks ? "trashed" : "active",
        };
        Reflect.deleteProperty(back, "stateBy");
        Reflect.deleteProperty(back, "stateAt");
        if (!asks) {
          const waiting = { ...agreement.waiting };
          Reflect.deleteProperty(waiting, stateKey);
          Reflect.deleteProperty(back, "waiting");
          if (Object.keys(waiting).length > 0) back.waiting = waiting;
        }
        store.set(id, back);
      };
      // Rows out of the bin that are yet to take what the vendor changed of them
      // before their trash. Made again now, they would be without it.
      const behind = await takeNewer(order);
      for (const id of behind) {
        outcomes.set(id, "waits");
        done.add(id);
      }
      // Rows back from another row's trash, offered after the rows above
      // them, since the vendor's own cascade may have deleted them too.
      const cascaded: string[] = [];
      const creating = new Set<string>();
      // An untold or restored-but-vendor-lost row is made there before
      // the vendor is read, so failing before it links makes no twin.
      const unplaced: string[] = [];
      for (const id of order) {
        if (recovered.has(id) || behind.has(id)) continue;
        const agreement = store.get(id);
        const found = await find(id);
        if (agreement === undefined || found === undefined) continue;
        const { spec: kind } = found;
        if (!kind.twoWay) continue;
        const item = byAgreedLink(kind, found.item, agreement);
        if (
          agreement.waiting?.[createKey] !== undefined &&
          (!refusedOutbound.has(id) || agreement.link === undefined)
        ) {
          // Out of another row's trash before the vendor had it: made after
          // the rows above it, under their new links.
          if (agreement.stateBy === "cascade" && item.state !== "trashed") {
            cascaded.push(id);
            creating.add(id);
            continue;
          }
          if ((await carry(item, agreement)) === "unplaced") unplaced.push(id);
          done.add(id);
          continue;
        }
        const told = kind.link === undefined || agreement.link !== undefined;
        if (agreement.stateBy === "cascade" && item.state !== "trashed") {
          if (
            connector.remake !== undefined &&
            told &&
            item.state === "active" &&
            forRow(kind, item).twoWay
          )
            cascaded.push(id);
          else returned(id);
          continue;
        }
        const restored =
          told && item.state === "active" && agreement.state !== "active";
        if (connector.remake !== undefined && restored) {
          const outcome = await offerRemake(kind, item, agreement, false);
          outcomes.set(id, outcome);
          if (outcome !== "kept") done.add(id);
        }
      }
      // A row above waits while its remake or create is unanswered, from
      // this run or a journaled one, or its own state change is not carried.
      const aboveWaits = (over: string): boolean => {
        const outcome = outcomes.get(over);
        if (outcome !== undefined) return outcome === "waits";
        if (outbound.has(over)) return true;
        const agreement = store.get(over);
        if (agreement === undefined) return false;
        if (agreement.waiting?.[createKey] !== undefined) return true;
        return (
          agreement.waiting?.[stateKey] !== undefined &&
          (agreement.state !== "active" || agreement.stateBy === "cascade")
        );
      };
      if (cascaded.length > 0) {
        const above = await connections.above(cascaded);
        const waiting = new Set(cascaded);
        // Rows above first; a cycle, which no cascade makes, goes in order.
        while (waiting.size > 0) {
          const ready = [...waiting].filter(
            (id) =>
              ![...(above.get(id) ?? [])].some((over) => waiting.has(over)),
          );
          for (const id of ready.length > 0 ? ready : [...waiting]) {
            waiting.delete(id);
            if ([...(above.get(id) ?? [])].some(aboveWaits)) {
              outcomes.set(id, "waits");
              done.add(id);
              continue;
            }
            if (creating.has(id)) {
              returned(id);
              const agreement = store.get(id);
              const found = await find(id);
              done.add(id);
              if (agreement === undefined || found === undefined) continue;
              if ((await carry(found.item, agreement)) === "unplaced")
                unplaced.push(id);
              outcomes.set(
                id,
                store.get(id)?.waiting?.[createKey] === undefined
                  ? "made"
                  : "waits",
              );
              continue;
            }
            const agreement = store.get(id);
            const found = await find(id);
            if (agreement === undefined || found === undefined) continue;
            const item = byAgreedLink(found.spec, found.item, agreement);
            const outcome = await offerRemake(
              found.spec,
              item,
              agreement,
              true,
            );
            outcomes.set(id, outcome);
            if (outcome !== "kept") done.add(id);
          }
        }
      }
      // Again while any lands, for a create naming a row made after it.
      let held = unplaced;
      for (let progress = true; progress && held.length > 0;) {
        const still: string[] = [];
        for (const id of held) {
          const agreement = store.get(id);
          const found = await find(id);
          if (agreement === undefined || found === undefined) continue;
          if ((await carry(found.item, agreement)) === "unplaced") {
            still.push(id);
          }
        }
        progress = still.length < held.length;
        held = still;
      }
      for (const id of held) heldBack(id);
    }
    // Watch observations and completed early carries must be durable before
    // a scoped reader can safely rescan their rows. Ownership leaves only on
    // ACK.
    try {
      check();
      await store.flush(undefined, check);
      check();
    } catch (error) {
      phase.failedPrerequisite = true;
      throw error;
    }
    checkVendorRetry();
    for (const { type, logged } of purged.values())
      if (typeof logged?.link === "string") leavingOf(type).add(logged.link);
    phase.reading = true;
    try {
      await connector.run(context);
    } catch (error) {
      await keepVendorRetry(error);
      throw error;
    } finally {
      phase.reading = false;
      phase.unfinishedOperations = phase.mutating || phase.rootInFlight > 0;
    }
    check();
    if (!phase.unfinishedOperations) await unscoped(retryWaiting);
    // Counted once the run has read what it reads; a run that stops before
    // writes none of them.
    if (!phase.unfinishedOperations) await holds.settle(settling);
    // Once the vendor's rows are written, so a target made this run is found.
    // An answer from before the run gives way, type by type, to the
    // vendor's entry since.
    const named = new Map(answeredConnections);
    const incoming = new Map<string, Entry>();
    for (const { rows } of lanes.values()) {
      for (const [id, entry] of rows.connecting) {
        named.set(id, { ...named.get(id), ...entry.connections });
        incoming.set(id, entry);
      }
    }
    answeredConnections.clear();
    await connections.connect(
      named,
      [...waitingIds, ...checkpointed].filter(
        (id) => store.get(id)?.waiting?.[connectKey] !== undefined,
      ),
      incoming,
      await carriedNow(),
    );
    if (twoWay) {
      letGoOfUntaken();
      await checkPurges();
      const awaitingCopy = new Set<string>();
      for (const { rows } of lanes.values()) {
        for (const id of rows.marked) order.add(id);
        for (const id of rows.awaitingCopy) awaitingCopy.add(id);
      }
      const unsent = { behind: 0, roomless: 0 };
      const carryPurge = async (purge: Purge): Promise<void> => {
        if (recovered.has(purge.id)) return;
        const change = purgeChange(purge);
        const { item } = change;
        const spec = specs.get(item.type);
        if (spec !== undefined && !forRow(spec, item).twoWay) {
          raised.set(
            `purge-pending:${item.id}`,
            spec.off !== undefined
              ? `the purge of ${item.id} is retained while ${spec.off}`
              : ownersItem(spec, item)
                ? `the purge of ${item.id}, one of the owner's items, is retained while the owner's items of its kind do not sync`
                : `the purge of ${item.id} is retained while the policy of its kind does not own it`,
          );
          return;
        }
        if (setup.fenced?.() === true || setup.signal.aborted) {
          throw new Stopped();
        }
        if (waitsRefused(purge)) {
          purgeRefusedOf(item.id, purge.refused?.reason);
          return;
        }
        if (!specs.has(item.type)) {
          raised.set(
            `purge-undeclared:${item.id}`,
            `the purge of ${item.id} is not carried, since the connector no longer declares ${item.type}`,
          );
          return;
        }
        const unanswered = await leavingFrom(item.id);
        if (unanswered !== undefined) {
          unreached(change, unanswered);
          return;
        }
        if (unsent.behind > 0 || journaledFill("purged")) {
          unsent.behind += 1;
          return;
        }
        // The refusal answered the row's edit or trash, whose record holds the
        // purge until it is sent.
        if (refusedOutbound.delete(item.id)) await finishOutbound(item.id);
        if (!(await purgedWithStands(item.id)) || (await dropShared([item])))
          return;
        let answered: Entry | undefined;
        try {
          answered = await invoke(change, "change", () => callChange(change));
        } catch (error) {
          if (error instanceof Declined) {
            raised.set(`declined:${item.id}`, error.message);
            purged.delete(item.id);
          } else if (error instanceof ItemBack)
            await dropPurge(item.id, item.id);
          else if (error instanceof Unvouched) await dropUnvouched(item.id);
          else if (error instanceof NoRoom) unsent.roomless += 1;
          else if (error instanceof Unreachable) unreached(change, error);
          else if (error instanceof Refused) await refusedPurge(item, error);
          else throw error;
          return;
        }
        const intent = outbound.get(item.id);
        if (intent !== undefined) {
          await completeIntent(intent);
          return;
        }
        pushed += 1;
        await settlePurge(lane(item.type).spec, item, answered);
        purged.delete(item.id);
        await saveOutbound();
      };
      // A vendor's delete can take what is in the thing deleted, so what a
      // person moved out of it goes first. The rest go in the order they were
      // changed in, a trash or purge where its row went to the bin: an edit may
      // need something deleted before it.
      const isMoved = (id: string): boolean =>
        !purged.has(id) &&
        inLane(id)?.item.state !== "trashed" &&
        store.get(id)?.waiting?.[connectionsKey] !== undefined;
      const placeOf = (id: string): number =>
        read?.rows.get(id)?.changed ??
        (purged.has(id) ? 0 : Number.MAX_SAFE_INTEGER);
      const due = [...new Set([...purged.keys(), ...order])].filter(
        (id) => purged.has(id) || (!done.has(id) && !awaitingCopy.has(id)),
      );
      await keepSent(await sendsOf(due));
      for (const id of [
        ...due.filter(isMoved),
        ...due
          .filter((id) => !isMoved(id))
          .sort((one, other) => placeOf(one) - placeOf(other)),
      ]) {
        const purge = purged.get(id);
        if (purge !== undefined) {
          await carryPurge(purge);
          continue;
        }
        const agreement = store.get(id);
        const found = await find(id);
        if (
          agreement === undefined ||
          found === undefined ||
          (agreement.waiting === undefined && !refusedOutbound.has(id))
        )
          continue;
        if ((await carry(found.item, agreement)) === "unplaced") heldBack(id);
      }
      await answeredBack();
      if (unsent.behind + unsent.roomless > 0)
        raised.set("purges-unsent", unsentOf(["purge", "purges"], unsent));
      for (const { type } of unreadPurges)
        raised.set(
          `purges-pending:${type}`,
          `purges of ${type} wait in Marfa's log ${specs.has(type) ? `while ${specs.get(type)?.off ?? "its kind is not carried"}` : "and are not carried, since the connector no longer declares it"}`,
        );
    }
    unmarkUnsent();
    await settleTags();
    // After every other change, since one of them may move a thing out of what
    // a confirmed delete takes with it.
    sendingConfirmed = true;
    const unsent = new Set<string>();
    const blocked = new Set<string>();
    let untaken = false;
    const confirmed = holds.confirmedDeletes();
    await keepSent(await sendsOf(confirmed.map(({ item }) => item)));
    for (const { item: id, takes, type } of confirmed) {
      const binned = offered.get(id);
      if (binned === undefined) continue;
      const unsettled = await unsettledUnder(type, new Set(takes));
      if (unsettled.length > 0) {
        unsent.add(id);
        for (const one of unsettled) blocked.add(one);
        continue;
      }
      check();
      const record = outbound.get(id);
      const stands = record === undefined || (await purgedWithStands(id));
      // A row restored since, or restored and trashed again, is the next run's.
      const now = await currentItem(binned.type, id);
      if (now?.state !== "trashed" || now.trashed_at !== binned.trashed_at)
        continue;
      recovered.delete(id);
      suspendedOutbound.delete(id);
      if (record !== undefined) await replay(record, { stands, live: now });
      const agreement = store.get(id);
      const row = await find(id);
      if (!recovered.has(id) && agreement !== undefined && row !== undefined)
        await carry(row.item, agreement);
      const left = store.get(id);
      const pending = outbound.get(id);
      if (
        pending === undefined
          ? carriable(left?.waiting) &&
            left?.refused === undefined &&
            left?.declined === undefined
          : pending.rejected === undefined
      ) {
        unsent.add(id);
        untaken = true;
      }
    }
    if (confirmed.length > 0) {
      raised.delete(deletesWaiting);
      deletesWait((item) => unsent.has(item), {
        ...(untaken && { why: "The vendor has not taken it." }),
        blocked: [...blocked],
      });
    }
    unmarkUnproven();
    checkLimit();
  } catch (error) {
    failure = error;
    if (
      !phase.unfinishedOperations &&
      !phase.uncertainState &&
      !phase.failedPrerequisite &&
      !(error instanceof Stopped) &&
      setup.fenced?.() !== true
    ) {
      try {
        await answeredBack();
      } catch {
        // The run has failed already; the vendor's next entry settles it.
      }
    }
  }
  let flushed = true;
  const fenced = setup.fenced?.() === true;
  try {
    // Another process may hold what this run read; the next run reads it again.
    checkDurability();
    if (fenced) throw new Error("the hold was lost, so nothing more is kept");
    unmarkUnsent();
    store.said();
    if (recorded) {
      sayUnsent();
      noteOnTargets();
    }
    await store.flush();
    if (failure !== undefined && recorded) {
      await keepTagsDue();
      await store.flush();
    }
  } catch (error) {
    flushed = false;
    failure ??= error;
    logger.warn(
      `what the two sides agreed on could not be kept: ${describe(error)}`,
    );
  }
  // One is of a row purged while the vendor answered, whose change there is the
  // connector's own.
  try {
    for (const id of store.skipped) {
      const sent = answers.get(id);
      if (sent !== undefined)
        await settlePurge(sent.kind, sent.item, sent.answered);
    }
  } catch (unsettled) {
    logger.warn(
      `what was sent for a row purged meanwhile could not be settled: ${describe(unsettled)}`,
    );
  }
  isLogPassed = recorded && flushed && read?.cursor !== undefined;
  connections.sayRefused();
  sayWaiting(
    applied.waiting ?? [],
    (id) => store.get(id)?.state === "trashed",
    (key, message) => raised.set(key, message),
  );
  sayUnanswered();
  sayUnagreed();

  const all = [...lanes.values()].map(({ rows }) => rows);
  const seeded = all.reduce((sum, rows) => sum + rows.seeded, 0);
  const held = all.reduce((sum, rows) => sum + rows.held, 0);
  for (const [id, whose] of store.oversized) {
    const has = (inLane(id)?.spec.connections.size ?? 0) > 0;
    const less = has ? "fewer connections" : "less";
    raised.set(
      `oversized:${id}`,
      `${roomlessText(id, whose)}, since Marfa keeps at most 16 KiB of what the two sides agreed for one item${has ? ", and an item has room for about 400 connections" : ""}. It syncs again once the item has ${less} ${whose === "person" ? "in Marfa" : "at the vendor"}`,
    );
  }
  const skipped = [...new Set([...store.skipped, ...answeredUnseen])];
  if (skipped.length > 0 && !fenced) await saySkipped(skipped);
  for (const [scope, { message, ids }] of waiting) {
    raised.set(
      `unreachable-in:${scope}`,
      `${String(ids.size)} ${ids.size === 1 ? "change waits" : "changes wait"}: ${message}`,
    );
  }
  const ownersCopies = all.reduce((sum, rows) => sum + rows.ownersCopies, 0);
  if (ownersCopies > 0) {
    raised.set(
      "owner-items-copies",
      `${String(ownersCopies)} ${ownersCopies === 1 ? "entry is the vendor's copy" : "entries are the vendor's copies"} of the owner's items that Marfa no longer gives this connector, purged or no longer synced, so ${ownersCopies === 1 ? "it is" : "they are"} not written`,
    );
  }
  const unsynced = [...misplaced].flatMap(([id, { of }]) => {
    const kind = connector.types.find(({ type }) => type.id === of);
    return kind === undefined || off(of)
      ? []
      : [[id, kind.name ?? of] as const];
  });
  if (unsynced.length > givenUpNamed)
    raised.set(
      "other-kinds",
      `${unsynced.length < mostMisplaced ? "" : "At least "}${String(Math.min(unsynced.length, mostMisplaced))} items don't sync, since the vendor holds each as an item of one kind and it isn't on the type that the kind is mapped onto. Each syncs again once it is there: ${someOf(unsynced.map(([id, kind]) => `${id} (${kind})`))}`,
    );
  else
    for (const [id, kind] of unsynced)
      raised.set(
        `other-kind:${id}`,
        `${id} doesn't sync, since the vendor holds it as an item of the kind ${kind} and it isn't on the type that ${kind} is mapped onto. It syncs again once it is there`,
      );
  const remembered = all.reduce((sum, rows) => sum + rows.remembered, 0);
  if (remembered > 0) {
    raised.set(
      "remembered",
      `${String(remembered)} ${remembered === 1 ? "entry names a row" : "entries name rows"} purged in Marfa${all.some((rows) => rows.maybeBinned) ? ", or last seen in the bin on a type that its kind has left," : ""} and unchanged at the vendor since, so ${remembered === 1 ? "it is" : "they are"} not written back`,
    );
  }
  if (seeded > 0) {
    raised.set(
      "seeded",
      `${String(seeded)} ${seeded === 1 ? "row" : "rows"} with nothing agreed took the vendor's values where they differed, and nothing was carried back for ${seeded === 1 ? "it" : "them"}`,
    );
  }
  if (failure === undefined && held > 0) {
    raised.set(
      "held",
      "the state is held, so the next run reads the vendor again: a write did not land",
    );
  }
  await countOnTargets();
  for (const { name, type } of connector.types) {
    const former = formerOn(type.id);
    const back = off(type.id) ? [] : waitingNew(type.id);
    if (name !== undefined && back.length > 0)
      raised.set(
        `mapping-former-new:${name}`,
        `new entries of the kind ${name} wait until a rewrite, since the service moved each and its row may be among those that an earlier mapping put on another type: ${back.slice(0, heldBackSaid).join(", ")}${back.length > heldBackSaid ? ` and ${String(back.length - heldBackSaid)} more` : ""}`,
      );
    if (
      name !== undefined &&
      former.length > 0 &&
      applied.unmoved?.has(type.id) !== true
    )
      raised.set(
        `mapping-former:${name}`,
        saysFormer(
          name,
          setup.plugin ?? connector.name,
          applied.plan?.kinds.get(type.id)?.target ?? type.id,
          former,
        ),
      );
  }
  let waitingRows = aside.list();
  // A full journal stands until its scope commits, whether or not this run
  // reached the scope.
  for (const [key, message] of Object.entries(acknowledged.conditions)) {
    if (
      key.startsWith(`${journalFull}:`) &&
      !roomProven.has(key) &&
      !raised.has(key)
    )
      raised.set(key, message);
  }
  if (!whole && setup.unfinished === true)
    raised.set(
      "read-unfinished",
      "the last scheduled run did not finish, so Marfa may lack rows that the vendor holds until the next scheduled run reads the vendor again",
    );
  let landed = failure === undefined && held === 0;
  const close = () =>
    stateToKeep(
      {
        waitingRows,
        state: landed
          ? draft
          : { ...acknowledged.state, ...Object.fromEntries(fromRead) },
        conditions: {},
        ...(isLogPassed && read?.cursor !== undefined
          ? passed(read.cursor)
          : followed()),
      },
      { saysLeftOut: failure !== undefined },
    );
  let closing = close();
  if (
    waitingRows.length > 0 &&
    stateBytes(fittedState(closing.kept)) > stateCap
  ) {
    waitingRows = savedWaiting();
    landed = false;
    closing = close();
    raised.set(
      journalFull,
      "the state has no room for the rows Marfa refused, so the vendor is read again from where it was until some of them land or are archived",
    );
  }
  for (const { type, sourceId, code, reason, entry } of waitingRows)
    raised.set(
      `refused:${sourceId}`,
      `the server refused ${type} ${sourceId}: ${code}, ${reason}; it waits, and ${entry === undefined ? "could not be kept whole, so it lands only once the connector sends it again" : "is sent again on each run"}`,
    );
  if (closing.linksGivenUp > 0) {
    raised.set(
      "owner-links-given-up",
      `${String(closing.linksGivenUp)} of the oldest links of the owner's items were given up, since the state has room for no more: the vendor's copies of those items may be written as this connector's rows`,
    );
  }
  // Kept redacted, key and message, since the conditions are kept on the
  // instance as they stand.
  const redacted = new Map(
    [...raised].map(([key, message]) => [
      logger.redact(key),
      cap(logger.redact(message), conditionCap),
    ]),
  );
  const skippedKeys = new Set(
    [...unreachedKeys].map((key) => logger.redact(key)),
  );
  const skippedBatches = unreachedBatches.map(({ prefixes, exceptKeys }) => ({
    prefixes: prefixes.map((prefix) => logger.redact(prefix)),
    exceptKeys: new Set(exceptKeys.map((key) => logger.redact(key))),
  }));
  // Only a finished scheduled run that reached its check can find one gone. The
  // newly raised go first, then the rest in the order kept, which puts those
  // the last report had no room for ahead of those it carried.
  const clears = failure === undefined && whole;
  const standing = new Map(
    [...redacted].filter(
      ([key]) => !Object.hasOwn(acknowledged.conditions, key),
    ),
  );
  const cleared = new Map<string, string>();
  for (const [key, message] of Object.entries(acknowledged.conditions)) {
    const now = redacted.get(key);
    if (now !== undefined) standing.set(key, now);
    else if (
      (clears || found.has(key)) &&
      !skippedKeys.has(key) &&
      !skippedBatches.some(
        ({ prefixes, exceptKeys }) =>
          !exceptKeys.has(key) &&
          prefixes.some((prefix) => key.startsWith(prefix)),
      )
    )
      cleared.set(key, message);
    else standing.set(key, message);
  }
  for (const message of standing.values()) logger.warn(message);

  const marking = failure === undefined && !setup.signal.aborted;
  // A delivery is processed once its run ends without error; a write it
  // held is re-read by the next scheduled run's full read, so it need not wait.
  const taken = collected?.fresh ?? [];
  const tallied = (processed: number): string =>
    tally(
      sumOf(all.map((rows) => rows.counts)),
      twoWay ? { pushed, own } : undefined,
      connector.inbound === undefined
        ? undefined
        : {
            processed,
            rejected: collected?.rejected ?? 0,
            duplicate: collected?.duplicate ?? 0,
          },
    );
  // Fitted to the most the deliveries can count, so the report holds them
  // however many are marked.
  const fitted = () => fitting(tallied(marking ? taken.length : 0), standing);
  let shown = fitted();
  const keep = async (): Promise<boolean> => {
    try {
      await store.save({
        ...closing.kept,
        conditions: lossesFirst([
          ...[...standing].filter(([key]) => !shown.has(key)),
          ...[...standing].filter(([key]) => shown.has(key)),
        ]),
      });
      return true;
    } catch (error) {
      failure ??= new Error(
        `the connector's state could not be kept, so the next run starts from the state last kept: ${describe(error)}`,
        { cause: error },
      );
      return false;
    }
  };
  let saved = false;
  // A state that could not be read is not written over with nothing.
  if (
    loaded !== undefined &&
    !fenced &&
    !phase.uncertainState &&
    !phase.failedPrerequisite &&
    !phase.unfinishedOperations
  )
    saved = await keep();
  if (saved && isLogPassed) await clearLinks();
  // Not before the run has kept the tombstones of all that the vendor sends.
  if (saved && whole && failure === undefined) {
    const uncleared = new Map<string, string>();
    for (const one of applied.finished ?? []) {
      const why = await clearRewrite(
        given.marfa,
        setup.plugin ?? connector.name,
        one,
        logger,
      );
      if (why !== undefined)
        uncleared.set(
          rewriteKey(one.rewrite),
          cap(logger.redact(why), conditionCap),
        );
    }
    if (uncleared.size > 0) {
      for (const [key, message] of uncleared) {
        logger.warn(message);
        standing.set(key, message);
        cleared.delete(key);
      }
      shown = fitted();
      await keep();
    }
  }
  if (saved) {
    for (const message of cleared.values()) {
      logger.info(
        `cleared: ${message} (this run reached its check and did not find it again)`,
      );
    }
  }

  let processed = 0;
  if (failure === undefined && marking) {
    try {
      for (let at = 0; at < taken.length; at += marksPerRequest) {
        const marks = taken.slice(at, at + marksPerRequest);
        await setup.marfa.handled(setup.connectorId, marks, "processed");
        processed += marks.length;
      }
    } catch (error) {
      logger.warn(
        `the deliveries could not be marked processed, and are taken again by a later run: ${describe(error)}`,
      );
    }
  }
  const settled =
    processed === taken.length &&
    (collected?.unfetched ?? 0) === 0 &&
    (collected?.unverified ?? 0) === 0;
  const finishedAt = clock.now();
  const counts = tallied(processed);
  // The contract knows only succeeded and failed; a stop is neither.
  const stopped = failure !== undefined && setup.stopping?.() === true;
  let reportAgain: RunResult["reportAgain"];
  if (stopped) {
    logger.info(
      `run stopped before it finished, so it is not reported: ${counts}`,
    );
  } else {
    if (failure === undefined) {
      logger.info(`run succeeded: ${counts}`);
    } else {
      logger.error(`run failed: ${describe(failure)}; ${counts}`);
    }
    const body: RunReport = {
      outcome: failure === undefined ? "succeeded" : "failed",
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      summary: cap(
        logger.redact(withRemarks(summarize(counts, standing, shown), remarks)),
      ),
      ...(setup.requested !== undefined && {
        run_requested_at: setup.requested,
      }),
      ...(failure !== undefined && {
        error: cap(logger.redact(describe(failure))),
      }),
    };
    const report = async (): Promise<boolean> => {
      try {
        await setup.marfa.report(setup.connectorId, body);
      } catch (error) {
        logger.warn(`the run could not be reported: ${describe(error)}`);
        return limited(error);
      }
      return false;
    };
    if (await report())
      reportAgain = async () => {
        await report();
      };
  }
  return {
    succeeded: failure === undefined,
    cause: failure === undefined ? undefined : causeOf(failure),
    retryAfterMs:
      outboundRetryAt !== undefined
        ? Math.max(0, Date.parse(outboundRetryAt) - clock.now().getTime())
        : failure === undefined
          ? undefined
          : retryAfterOf(failure),
    limited: limited(failure),
    ...(reportAgain !== undefined && { reportAgain }),
    settled,
    moved: given.marfa.writes > writesBefore || pushed > 0,
    cursor: isLogPassed && saved ? read?.cursor : acknowledged.cursor,
    ...(failure !== undefined && !stopped && { failure }),
  };
}

export async function waitingInMarfa<E extends SettingsDeclaration>(
  given: RunSetup<E>,
  cursor: string | undefined,
): Promise<{ waiting: boolean; cursor: string | undefined }> {
  const plan = given.mapped?.plan;
  const setup: RunSetup<E> =
    plan === undefined
      ? given
      : {
          ...given,
          marfa: given.marfa.withTypes(plan.map),
          narrowed: narrowedBy(plan, given.narrowed),
        };
  const store = new Store(setup.marfa, setup.connectorId, setup.process);
  const specs = specsOf(
    setup.connector,
    setup.values,
    setup.narrowed,
    plan,
    store,
  );
  // It would write to the agreements of the run that planned the kinds.
  if (plan !== undefined) plan.map.sift = undefined;
  const read = await new Watch(
    setup.marfa,
    [...specs.values()]
      .filter((spec) => spec.off === undefined)
      .map((spec) => spec.type),
    cursor,
    setup.signal,
    endsOf(setup.connector.connections ?? []),
  ).read();
  if (read.resync) return { waiting: true, cursor };
  // A tag written in Marfa goes to the vendor, which only a run does.
  if (
    setup.connector.onChange !== undefined &&
    [...read.tagged.values()].some((type) => {
      const spec = specs.get(type);
      return spec?.tags?.sends === true && spec.twoWay;
    })
  )
    return { waiting: true, cursor: read.cursor };
  if (read.rows.size === 0 && read.connected.size === 0) {
    return { waiting: false, cursor: read.cursor };
  }
  await store.fetch([...read.rows.keys(), ...read.connected.keys()]);
  const waiting = [...read.rows].some(([id, seen]) => {
    const last = seen.frames.at(-1)?.item;
    const declared = last === undefined ? undefined : specs.get(last.type);
    if (last === undefined || declared === undefined) return false;
    const spec = forRow(declared, last);
    if (spec.owned === false) return false;
    const link =
      spec.link === undefined ? undefined : last.properties[spec.link];
    const linked = typeof link === "string" && link !== "";
    if (seen.purged) {
      if (
        !spec.twoWay ||
        (plan?.map.born.has(id) === true && plan.map.holdsLink(last.type))
      )
        return false;
      return !unchosenTrash(last) && linked;
    }
    const agreement = store.get(id);
    // A linked row with nothing agreed is one that a run made before it failed:
    // only the next read of the vendor settles it.
    if (agreement === undefined)
      return spec.twoWay && last.state === "active" && !linked;
    return carriable(observe(spec, seen, agreement).next.waiting);
  });
  if (
    waiting ||
    mayHaveLeft(setup.connector.connections ?? [], read.updated, (id) =>
      store.get(id),
    ).size > 0
  ) {
    return { waiting: true, cursor: read.cursor };
  }
  if (read.connected.size === 0) return { waiting: false, cursor: read.cursor };
  const [first] = specs.keys();
  const connected =
    first === undefined
      ? new Map<string, { item: Item; edges: Edge[] }>()
      : await readEdges(
          setup.marfa,
          first,
          [...read.connected.keys()].filter(
            (id) => store.get(id) !== undefined,
          ),
          setup.connector.connections ?? [],
        );
  // A purge's never counts.
  const kinds = new Map(
    (setup.connector.connections ?? []).map((kind) => [kind.id, kind]),
  );
  const added: [string, string][] = [];
  const removed: string[] = [];
  let moved = false;
  for (const { item, edges } of connected.values()) {
    const declared = specs.get(item.type);
    const spec = declared === undefined ? undefined : forRow(declared, item);
    if (spec?.twoWay !== true) continue;
    const agreement = store.get(item.id);
    const agreed = agreement?.connections ?? {};
    for (const type of spec.connections) {
      const list = agreed[type];
      if (list === undefined || agreement === undefined) continue;
      const was = new Set(list);
      const ofType = edges.filter((edge) => edge.edge_type === type);
      const now = new Set(ofType.map((edge) => edge.to_id));
      for (const target of now)
        if (!was.has(target)) added.push([type, target]);
      for (const target of was) if (!now.has(target)) removed.push(target);
      moved ||= ofType.some((edge) => {
        const position = agreedPosition(agreement, type, edge.to_id);
        return (
          was.has(edge.to_id) &&
          position !== undefined &&
          positionOn(edge) !== position.marfa
        );
      });
    }
  }
  if (moved) return { waiting: true, cursor: read.cursor };
  const named = [
    ...new Set([...added.map(([, target]) => target), ...removed]),
  ];
  const rows =
    first === undefined || named.length === 0
      ? new Map<string, Item>()
      : new Map(
          (await setup.marfa.lookup(first, { ids: named })).data.map((row) => [
            row.id,
            row,
          ]),
        );
  const changed =
    added.some(([type, target]) => {
      const row = rows.get(target);
      return (
        row !== undefined &&
        kinds.get(type)?.to_type_constraints?.includes(row.type) === true
      );
    }) || removed.some((target) => rows.has(target));
  return { waiting: changed, cursor: read.cursor };
}
