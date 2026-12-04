import { isDeepStrictEqual } from "node:util";
import {
  agreedState,
  carried,
  changedInMarfa,
  held,
  laterThan,
  mark,
  noteWaiting,
  occurredKey,
  sideOf,
  stateKey,
  unreadKey,
  type Agreement,
} from "./agreement.js";
import type {
  PendingInbound,
  InboundRetryCapability,
  CheckpointResult,
  ScopedRunContext,
  Change,
  ChangeKind,
  Connector,
  Entry,
  Kind,
  SettingsDeclaration,
  SettingValues,
  Item,
  Log,
  RunContext,
  State,
  PreflightContext,
  Target,
} from "./define.js";
import {
  Connections,
  connectionsKey,
  mayHaveLeft,
  readEdges,
  undoOf,
  type Carried,
  type Undo,
} from "./connections.js";
import { collect, type Collected } from "./inbound.js";
import { cap, keepSecret, reportCap, type Logger } from "./log.js";
import {
  Refusal,
  causeOf,
  retryAfterOf,
  conflictedCopyTag,
  type Cause,
  type Edge,
  type Marfa,
  type Version,
} from "./marfa.js";
import {
  carriable,
  forRow,
  mirrors,
  putBackText,
  watchedFields,
  cascaded,
  connectKey,
  Declined,
  LinkTaken,
  Refused,
  Rows,
  Stopped,
  Unreachable,
  type Counts,
  type Spec,
} from "./rows.js";
import { cleaned, instant } from "./values.js";
import { Holds, type Settling } from "./holds.js";
import { statusHistory } from "./status-history.js";
import { finishStatusReturn, type StatusReturn } from "./status-return.js";
import {
  narrowStatus,
  statusBeforeMove,
  rememberMove,
  statusLiteralKey,
  literalOf,
  statusMove,
} from "./status.js";
import type { Narrowed } from "./own-types.js";
import {
  defaultMapping,
  namedField,
  narrowedBy,
  planKinds,
  readOnlyTargets,
  type FieldMap,
  type KindMapping,
  type KindPlan,
  type Mapping,
  type Plan,
} from "./mapping.js";
import { readOnlyTypesOf } from "./read-only-types.js";
import type { Clock } from "./runtime.js";
import {
  AgreementBlocked,
  type Kept,
  capBytes,
  reasonBytes,
  Store,
  withRefusal,
  purgeBytes,
  purgeOf,
  purgeRefusalLimit,
  type Purge,
} from "./store.js";
import {
  digest,
  identityKey,
  intentOf,
  fitsJournal,
  type UpsertAttempt,
} from "./inbound-retry.js";
import { edgeTypesOf, endsOf, wireOf } from "./shipped.js";
import { Tables } from "./tables.js";
import { Watch, type LogRead, type Seen } from "./watch.js";
import {
  choiceSeen,
  type ChoiceSeen,
  tagChoiceOf,
  TagSync,
  type DueTags,
  vendorTagsOf,
  writtenMarks,
  type TagChoice,
  carriedTags,
  favoriteTag,
  fitTags,
  remadeTags,
} from "./tags.js";
import { checkedJson, intentOf as checkedEntry } from "./inbound-retry.js";
import {
  captureChange,
  restoreChange,
  publicIntent,
  outboundToken,
  type OutboundRecord,
} from "./outbound.js";

export interface RunSetup<E extends SettingsDeclaration> {
  connector: Connector<E>;
  /** The settings, as Marfa held them at the start of the run. */
  values: SettingValues<E>;
  marfa: Marfa;
  connectorId: string;
  keyId: string;
  keyCreatedAt: string;
  process: string;
  logger: Logger;
  clock: Clock;
  signal: AbortSignal;
  fenced?: () => boolean;
  /** Whether the process was told to stop, which leaves a run unreported. */
  stopping?: () => boolean;
  /** The fields the server's types lack and the key may not add, which
   *  every run writes without. */
  narrowed?: Narrowed | undefined;
  /** The plugin whose connector this is, whose mapping the run reads. */
  plugin?: string;
  /** What every run of the process shares of the mapping. */
  mapped?: Mapped;
  /** The run request this run read at its start, which its report names. */
  requested?: string | undefined;
}

/** What the runs of one process share of the owner's mapping: the version
 *  the read-only types were last registered at, and the plan the last run
 *  applied, which the look between runs follows. */
export interface Mapped {
  version: number | undefined;
  plan: Plan | undefined;
}

export type Trigger = "schedule" | "look";

export interface RunResult {
  readonly succeeded: boolean;
  /** Whose failure ended a run that did not succeed. */
  readonly cause: Cause | undefined;
  /** What a refusal that failed the run asked to wait, where it did. */
  readonly retryAfterMs: number | undefined;
  readonly cursor: string | undefined;
  readonly settled: boolean;
  /** What failed a run reported as failed: absent for one that succeeded,
   *  was stopped or never started. */
  readonly failure?: unknown;
}

const createKey = "@create";

const wholeAbove = 200;

const marksPerRequest = 200;

/** At about a hundred bytes each, a small part of the state's cap. */
const relinkedCap = 1000;

/** Events that move a row between states and change none of its fields. */
const quiet = new Set([
  "item.trashed",
  "item.restored",
  "item.state_changed",
  "item.purged",
]);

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
  if (outbound !== undefined) {
    summary += `, pushed ${String(outbound.pushed)}, own ${String(outbound.own)}, conflicts ${String(counts.conflicts)}`;
  }
  if (deliveries !== undefined) {
    summary += `; deliveries processed ${String(deliveries.processed)}, rejected ${String(deliveries.rejected)}, duplicate ${String(deliveries.duplicate)}`;
  }
  return summary;
}

const moreNote = 80;

/** The longest a single condition may be, so one never crowds out the rest. */
const conditionCap = 500;

/** The condition key, before the scope's name, of a retry journal with no
 *  room for that scope's refusal. */
const journalFull = "retry-journal-full:";

/** The most conditions kept in the source's explicit problem snapshot. */
const keptConditions = 200;

/** The standing conditions as the summary names them: each message once,
 *  without its closing full stop, with the keys of every condition that
 *  says it. */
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

/** The conditions that fit in a report beside counts of this length. */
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

/** What a change sends, so the one a vendor refused is not sent again. */
function sending(change: Change): string {
  const ids = (items: readonly Item[]): string[] =>
    items.map((item) => item.id).sort();
  return mark({
    kind: change.kind,
    state: change.item.state,
    was: change.was,
    // A field the row does not hold is named alone, apart from any value.
    values: [...change.changed].sort().map((field) => {
      const value = change.item.properties[field];
      return value === undefined || value === null ? [field] : [field, value];
    }),
    connections: Object.fromEntries(
      Object.entries(change.connections ?? {}).map(([type, connected]) => [
        type,
        { added: ids(connected.added), removed: ids(connected.removed) },
      ]),
    ),
  });
}

/** How long a refused purge waits before it is asked again. */
const purgeAgainMs = 24 * 3_600_000;

/** The types whose changes go back to the vendor for the settings. */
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
          unreadable: kind.unreadable,
          type: kind.type.id,
          source: connector.source,
          link,
          fields,
          omitted,
          readOnly,
          derived: new Set(kept(kind.derived ?? [])),
          retired: kind.retired ?? [],
          twoWay,
          revive: kind.revive === true,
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
          ...(unfit.size > 0 && { unfit }),
          ...(off !== undefined && { off, owned: false }),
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
          }),
        },
      ];
    }),
  );
}

/** The kind's tag choice, where it carries any, as first seen at `since`:
 *  a run puts in when runs first saw it once it has read its state. */
function tagged(
  kind: Kind,
  mapped: unknown,
  since: number,
): { tags: TagChoice } | undefined {
  const tags = tagChoiceOf(kind, mapped, since);
  return tags === undefined ? undefined : { tags };
}

export function observe(
  kind: Spec,
  seen: Seen,
  agreement: Agreement,
): { next: Agreement; own: number } {
  let waiting: Record<string, string> = { ...agreement.waiting };
  Reflect.deleteProperty(waiting, stateKey);
  let stateSince = agreement.waiting?.[stateKey];
  let state = agreement.state;
  let stateBy = agreement.stateBy;
  let stateAt = agreement.stateAt;
  let own = 0;
  for (const { item } of seen.frames) {
    const policy = forRow(kind, item);
    if (policy.owned === false) continue;
    const fieldsToWatch = watchedFields(policy);
    if (
      item.state === state &&
      changedInMarfa(agreement, fieldsToWatch, item.properties).length === 0
    ) {
      own += 1;
    }
    const fields =
      noteWaiting(
        { ...agreement, waiting },
        fieldsToWatch,
        item.properties,
        item.updated_at,
      ) ?? {};
    for (const key of Object.keys(waiting)) {
      if (!key.startsWith("@")) Reflect.deleteProperty(waiting, key);
    }
    waiting = { ...waiting, ...fields };
    if (item.state === "trashed" && cascaded(item) && state !== "trashed") {
      state = "trashed";
      stateBy = "cascade";
      stateAt = item.updated_at;
      stateSince = undefined;
      continue;
    }
    const after = laterThan(item.updated_at, stateAt);
    if (stateBy === "cascade" && after) {
      if (state === "trashed" && item.state === "active" && policy.twoWay) {
        // Back with the row that took it: offered to remake before the
        // vendor is read, since the vendor's own cascade may have deleted it.
        state = "active";
        stateAt = item.updated_at;
      } else if (state === "trashed" && item.state !== "trashed") {
        state = agreedState(item.state);
        stateBy = undefined;
      } else if (state !== "trashed" && item.state !== state) {
        // A person moved it before it was offered: theirs to carry.
        stateBy = undefined;
      }
    }
    // A person moved it: whatever state follows is theirs.
    if (stateBy === "vendor" && item.state !== state && after) {
      stateBy = undefined;
    }
    stateSince =
      policy.twoWay && item.state !== state
        ? (stateSince ?? item.updated_at)
        : undefined;
  }
  if (stateBy === "cascade" && state === "active")
    stateSince ??= stateAt ?? agreement.stateAt;
  if (stateSince !== undefined) waiting[stateKey] = stateSince;
  const next: Agreement = { ...agreement, state };
  Reflect.deleteProperty(next, "waiting");
  Reflect.deleteProperty(next, "stateBy");
  Reflect.deleteProperty(next, "stateAt");
  if (stateBy !== undefined) next.stateBy = stateBy;
  if (stateBy !== undefined && stateAt !== undefined) next.stateAt = stateAt;
  if (Object.keys(waiting).length > 0) next.waiting = waiting;
  if (!carriable(next.waiting)) {
    Reflect.deleteProperty(next, "refused");
    Reflect.deleteProperty(next, "made");
  }
  return { next, own };
}

function sumOf(counts: readonly Counts[]): Counts {
  const total: Counts = {
    created: 0,
    updated: 0,
    archived: 0,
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

/** JSON is the durable contract: reject values JSON.stringify would silently lose. */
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

/** What a run takes from the owner's mapping before it reads or writes. */
interface Applied {
  readonly plan: Plan | undefined;
  /** The mapping applied, kept for a run whose read of it fails. */
  readonly mapping: Mapping | undefined;
  readonly conditions: ReadonlyMap<string, string>;
  /** Why the run cannot start, where the mapping could not be had. */
  readonly failure: unknown;
  /** The former types a rewrite emptied, by each kind's own type. */
  readonly emptied?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
}

function sameTypes(a: readonly string[], b: readonly string[]): boolean {
  return isDeepStrictEqual([...a].sort(), [...b].sort());
}

const ending = new Set<Cause>(["key", "registration", "address"]);

interface Landing {
  readonly properties: Record<string, unknown>;
  readonly clear: readonly string[];
  readonly faults: ReadonlyMap<string, string>;
}

/** The row's properties once the move lands it. */
function landedOn(row: Item, landing: Landing): Record<string, unknown> {
  const properties: Record<string, unknown> = { ...row.properties };
  for (const field of landing.clear) Reflect.deleteProperty(properties, field);
  return { ...properties, ...landing.properties };
}

/** What a rewrite sends to move a row to the kind's target: the kind's own
 *  fields, from the row or from `own` where it is on another type, as the
 *  mapping lands them, and the row's fields to clear. */
function movedProperties(
  planned: KindPlan,
  row: Item,
  own: Readonly<Record<string, unknown>> = row.properties,
): Landing {
  const fields = planned.fields;
  if (fields === undefined) {
    const properties =
      own === row.properties
        ? {}
        : Object.fromEntries(
            Object.entries(own).filter(
              ([field]) => !planned.omitted.includes(field),
            ),
          );
    return {
      properties,
      clear: Object.keys(row.properties).filter((field) =>
        own === row.properties
          ? planned.omitted.includes(field)
          : !Object.hasOwn(properties, field),
      ),
      faults: new Map(),
    };
  }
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
  return {
    properties,
    clear: Object.keys(row.properties).filter(
      (field) => !Object.hasOwn(properties, field),
    ),
    faults: shaped.faults,
  };
}

function permitsStatus(kind: Spec, item: Item, field: string): boolean {
  if (
    !kind.twoWay ||
    !kind.fields.includes(field) ||
    kind.observed?.has(field) ||
    mirrors(kind, field, item.properties)
  )
    return false;
  const map = kind.fieldMap;
  if (map === undefined) {
    const literal = literalOf(item.properties, field);
    return literal === null || (kind.statusWords?.has(literal) ?? true);
  }
  if (map.statusField() !== field) return false;
  const literal = literalOf(item.properties, field);
  return literal === null ? map.statusIdentity() : map.exactLiteral(literal);
}

/** Drops a status the current mapping does not allow the vendor to be sent.
 *  Exactness only narrows a field that was already going to be sent. */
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
    carriable: (field) =>
      !mirrors(kind, field, item.properties) &&
      kind.observed?.has(field) !== true,
  });
}

/** Keep the other captured fields, and decide status from the physical row. */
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
  return { ...change, item: { ...change.item, properties }, changed };
}

/** How the kit read a kind's rows on a type it mapped them onto before: the
 *  view of a row there, the kind's fields the view holds, and the view of
 *  the kind's own fields as that mapping lands them. */
interface Former {
  readonly read: (
    properties: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
  readonly landed: (
    own: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
  readonly carried: ReadonlySet<string>;
  readonly fields?: FieldMap;
}

/** How the kit read the kind's rows on a type it landed them on before, by
 *  the mapping it wrote them there under, or nothing where it does not
 *  know that mapping. */
async function formerReading<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
  kept: Kept | undefined,
  kind: RunSetup<E>["connector"]["types"][number],
  former: string,
): Promise<Former | undefined> {
  const name = kind.name;
  if (name === undefined) return undefined;
  const last = kept?.mapping?.kinds[name];
  const entry =
    kept?.landedUnder?.[kind.type.id]?.[former] ??
    (last?.target_type === former ? last : undefined);
  if (entry === undefined) return undefined;
  const { kinds } = await planKinds(
    setup.connector,
    { version: 0, kinds: { [name]: entry }, rewrites: [] },
    (type) => setup.marfa.resolvedType(type),
    () => setup.marfa.edgeTypes(),
  );
  const planned = kinds.get(kind.type.id);
  if (
    planned === undefined ||
    planned.off !== undefined ||
    planned.target !== former
  )
    return undefined;
  const fields = planned.fields;
  if (fields === undefined)
    return {
      read: (properties) => ({ ...properties }),
      landed: (own) => ({ ...own }),
      carried: new Set(
        kind.fields.filter((field) => !planned.omitted.includes(field)),
      ),
    };
  return {
    fields,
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

/** A row's move back to the kind's own type: the kind's own fields it is
 *  moved with, and its agreement as the move leaves it. */
interface Return {
  readonly own: Record<string, unknown>;
  readonly agreement: Agreement | undefined;
  /** The fields no stored value of matches what the vendor last agreed. */
  readonly older: readonly string[];
  /** The fields changed in Marfa and not yet carried. */
  readonly edited: ReadonlySet<string>;
}

/**
 * The kind's own fields a row is moved back with, so the move carries
 * nothing the vendor already holds and loses nothing made in Marfa. A field
 * the former type held is read as the row held it just before the move:
 * where it differs from what the vendor last agreed, it is a change made in
 * Marfa and not yet carried, so it is kept, the agreement keeps both its
 * sides and the watch carries it. Any other field takes the newest value
 * the row held on the kind's own type that lands as the vendor last agreed,
 * and both sides of the agreement take that value, so they hold the vendor's
 * own word and not the former mapping's reading of it; else the field takes
 * the value it held before the move where that is what the vendor agreed.
 * Where neither is, the row keeps its own value, the agreement forgets the
 * vendor's mark, and the vendor's value is taken when it next sends the
 * row. The vendor's side only ever keeps marks it held or the vendor's own
 * word for one, and a move that fails after its agreement was written is
 * judged the same way again, since a value stored as that word matches it.
 */
function returning(
  row: Item,
  versions: readonly Readonly<Record<string, unknown>>[],
  agreement: Agreement | undefined,
  former: Former | undefined,
  kindFields: readonly string[],
  statusField?: string,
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
  const edited = new Set<string>();
  const older: string[] = [];
  const restored: Record<string, string> = {};
  const marfa: Record<string, string> = {};
  const fields = new Set(
    Object.keys(agreement.vendor).filter((field) => !field.startsWith("@")),
  );
  for (const field of kindFields)
    if (former?.carried.has(field) === true) fields.add(field);
  for (const field of fields) {
    if (field === statusField && former !== undefined) {
      // Projected marks and former own versions cannot identify a collapsed word.
      const paired = agreement.paired;
      const original =
        paired?.sent !== undefined ? paired.sent : paired?.vendor;
      if (paired?.choice !== undefined) edited.add(field);
      let word: string | null | undefined;
      if (
        original !== undefined &&
        (original === null || former.fields?.declaresOwn(original) !== false)
      ) {
        word = original;
        restored[field] = mark(original);
      } else older.push(field);
      // An exact local baseline can differ from the vendor's, for example
      // when the row policy kept it. The move preserves both sides.
      const local = paired?.type === row.type ? paired.base : undefined;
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
    if (readable && mark(value) !== wanted && mark(value) !== landsAs) {
      edited.add(field);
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

/** What the rewrites a run carried out leave behind. */
interface Rewritten {
  /** The former types each kind's own type no longer has rows on. */
  readonly emptied: ReadonlyMap<string, ReadonlySet<string>>;
  /** Why a rewrite cannot be carried out until Marfa lets the key reach a
   *  type its kind's rows are on. */
  readonly unreached: string | undefined;
}

/** The types the kept state says each kind's rows were landed on besides
 *  its own, the last kept mapping's target among them. */
function landedTypes<E extends SettingsDeclaration>(
  connector: RunSetup<E>["connector"],
  kept: Kept | undefined,
): Map<string, Set<string>> {
  const landed = new Map<string, Set<string>>();
  for (const kind of connector.types) {
    const held = new Set(kept?.landed?.[kind.type.id] ?? []);
    const last =
      kind.name === undefined
        ? undefined
        : kept?.mapping?.kinds[kind.name]?.target_type;
    if (last !== undefined) held.add(last);
    held.delete(kind.type.id);
    landed.set(kind.type.id, held);
  }
  return landed;
}

/** The types the kept state says each kind's rows were landed on, besides
 *  its own, with this run's targets added and those a rewrite emptied
 *  taken out. */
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

/** For each kind's own type, the mapping under which its rows were last
 *  written on each type they are landed on, this run's target among them. */
function landedUnderAfter<E extends SettingsDeclaration>(
  connector: RunSetup<E>["connector"],
  kept: Kept,
  plan: Plan | undefined,
  mapping: Mapping | undefined,
  landed: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, Record<string, KindMapping>> | undefined {
  const under: Record<string, Record<string, KindMapping>> = {};
  for (const kind of connector.types) {
    const own = kind.type.id;
    const held: Record<string, KindMapping> = {};
    for (const type of landed?.[own] ?? []) {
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

/**
 * Carries out each rewrite the owner asked for: every row a kind wrote, on
 * each type the request's `from` names for the kind, under the connector's
 * source and outside the bin, is moved to the kind's target, its fields the
 * target lacks cleared. A row on a type the kind was mapped onto before
 * holds that type's fields, so it is moved with the kind's own fields from
 * its newest version on the kind's own type, brought to what the vendor
 * last agreed and keeping each change made in Marfa and not yet carried
 * (`returning`), and one never there is left. Its agreement is written
 * before the move, which is one write at the version read, so a move that
 * fails leaves the row where it was for the next run. A request is cleared
 * only once each of its kinds is done; one a row refused, whose target is gone or that is turned off waits
 * for a later run, and a condition says why. So does one whose rows are on a
 * type another kind's rows may be on too: Marfa does not say which kind
 * wrote an item, so the kit moves none it cannot tell apart. A type the key
 * is refused listing keeps the request open and the run from starting,
 * since its rows can be neither moved nor written.
 */
async function carryOutRewrites<E extends SettingsDeclaration>(
  setup: RunSetup<E>,
  plugin: string,
  mapping: Mapping,
  plan: Plan,
  kept: Kept | undefined,
  conditions: Map<string, string>,
): Promise<Rewritten> {
  const { connector, marfa, logger } = setup;
  const landed = landedTypes(connector, kept);
  const emptied = new Map<string, Set<string>>();
  const unreachedAll: string[] = [];
  /** The other kinds whose rows may be on a type, by what the kit knows. */
  const sharing = (type: string, own: string): string[] =>
    connector.types
      .filter(
        (kind) =>
          kind.type.id !== own &&
          (kind.type.id === type ||
            landed.get(kind.type.id)?.has(type) === true ||
            (kind.name !== undefined &&
              (mapping.kinds[kind.name]?.target_type === type ||
                mapping.rewrites.some(
                  (rewrite) =>
                    kind.name !== undefined &&
                    rewrite.from[kind.name]?.includes(type) === true,
                )))),
      )
      .map((kind) => kind.name ?? kind.type.id);
  for (const rewrite of mapping.rewrites) {
    const unfinished: string[] = [];
    const unreached: string[] = [];
    const older = new Map<string, number>();
    let moved = 0;
    for (const name of rewrite.kinds) {
      const kind = connector.types.find((one) => one.name === name);
      const planned =
        kind === undefined ? undefined : plan.kinds.get(kind.type.id);
      if (kind === undefined || planned === undefined) {
        unfinished.push(`this build has no kind ${name}`);
        continue;
      }
      if (planned.off !== undefined) {
        unfinished.push(
          mapping.kinds[name]?.enabled === false
            ? `the kind ${name} is turned off, so its rows move once it is on again`
            : planned.off,
        );
        continue;
      }
      for (const former of rewrite.from[name] ?? []) {
        if (former === planned.target) continue;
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
        const rows = listed.filter(
          (row) =>
            row.type === former &&
            row.source === connector.source &&
            row.state !== "trashed",
        );
        const others = rows.length > 0 ? sharing(former, planned.own) : [];
        if (others.length > 0) {
          unfinished.push(
            `the kind ${name}'s rows on ${former} are not moved, since the rows of ${others.join(", ")} may be there too and Marfa does not say which kind wrote each`,
          );
          continue;
        }
        let left = false;
        const leave = (row: Item, error: unknown): void => {
          if (ending.has(causeOf(error)) || causeOf(error) === "marfa")
            throw error;
          left = true;
          unfinished.push(`${row.id} was not moved: ${describe(error)}`);
        };
        const back = former !== planned.own && rows.length > 0;
        const store = new Store(marfa, setup.connectorId, setup.process);
        const reading = back
          ? await formerReading(setup, kept, kind, former)
          : undefined;
        const savedAt = new Map<string, string>();
        await store.fetch(
          rows.map((row) => row.id),
          savedAt,
        );
        const destination = await marfa.resolvedType(planned.target);
        const pairedTarget =
          planned.fields === undefined
            ? planned.target === planned.own
            : planned.fields.targetStatusField() !== undefined;
        const destinationStatus = pairedTarget
          ? destination?.status
          : undefined;
        const declaresStatus = (word: string): boolean =>
          destinationStatus?.words.some((one) => one.value === word) === true;
        const statusName =
          planned.ownStatus?.field ??
          planned.fields?.statusField() ??
          Object.entries(kind.type.fields).find(
            ([, field]) => field.type === "status",
          )?.[0];
        const sourceField = back
          ? reading === undefined
            ? (await marfa.resolvedType(former))?.status?.field
            : reading.fields?.targetStatusField()
          : statusName;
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
        const moves: {
          row: Item;
          landing: Landing;
          decision: "choice" | "fallback";
          choice: string | null | undefined;
          /** An edit of the paired status made while this move was open. */
          statusEdited: boolean;
          receipt?: StatusReturn;
        }[] = [];
        for (const row of rows) {
          if (setup.signal.aborted) throw new Stopped();
          if (kept?.statusReturns?.some((intent) => intent.id === row.id)) {
            left = true;
            continue;
          }
          const stored = store.get(row.id);
          if (back && !stored && !reading && statusName !== undefined) {
            left = true;
            unfinished.push(
              `${row.id} was not moved: the former mapping and its agreement are unavailable. Restore the former mapping and sync the row to recover its field values`,
            );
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
          let receipt: StatusReturn | undefined;
          let history: Version[] = [];
          if (
            back ||
            (stored !== undefined &&
              (current === undefined || current.row !== live) &&
              unprojected &&
              sourceField !== undefined)
          ) {
            try {
              history = await marfa.versions(row.id);
            } catch (error) {
              leave(row, error);
              continue;
            }
          }
          if (
            (current === undefined || current.row !== live) &&
            (unprojected ||
              reading?.fields?.targetStatusField() !== undefined) &&
            live !== undefined &&
            statusName !== undefined &&
            sourceField !== undefined
          ) {
            ownWords ??= new Map(
              planned.ownStatus?.words.map(({ value }) => [mark(value), value]),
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
              unfinished.push(
                `${row.id} changed while its status was read; the next run retries the move`,
              );
              continue;
            }
            const trace = statusHistory(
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
            if (!stored && back) {
              // A former target can be readable only for this rewrite. Its
              // agreement is then hidden until the retype commits. Only a
              // lossless landing can precede that read. A key replacement
              // can hide the retype itself; matching visible literals are
              // not a status edit.
              const fallback =
                (trace.origin === "move" || trace.origin === "connector") &&
                live === trace.base &&
                (live === null
                  ? !reading?.fields?.statusIdentity()
                  : !reading?.fields?.exactLiteral(live));
              const own = history.findLast((v) => v.type === planned.own);
              const raw = own?.properties[statusName];
              const fromOwn =
                typeof raw === "string"
                  ? planned.fields
                    ? planned.fields.word(raw)
                    : raw
                  : null;
              const liveDeclared = live === null || declaresStatus(live);
              // A connector landing can display a target-only word. The
              // receipt has to name a word the own type declares; restore
              // then puts the recorded vendor word back.
              const word =
                fallback && (trace.origin === "move" || !liveDeclared)
                  ? fromOwn
                  : live;
              const base =
                trace.base !== undefined
                  ? trace.base
                  : sameStatus
                    ? live
                    : undefined;
              if (
                base === undefined ||
                word === undefined ||
                (word !== null && !declaresStatus(word)) ||
                !destinationStatus ||
                !kept
              ) {
                left = true;
                unfinished.push(
                  `${row.id} was not moved: its agreement is unavailable on ${row.type} and the return cannot safely preserve its status. Restore the former mapping to sync the row, or choose a status both types hold`,
                );
                continue;
              }
              receipt = {
                id: row.id,
                version: row.version,
                from: row.type,
                to: planned.target,
                field: destinationStatus.field,
                own: planned.own,
                ...(row.source_id !== undefined && { sourceId: row.source_id }),
                ...(planned.fields && { mapping: planned.fields.mark }),
                key: setup.keyId,
                word,
                base,
                exactWords: [...ownWords.values()].filter((word) =>
                  reading?.fields?.exactLiteral(word),
                ),
                restoredFields: kind.fields.filter(
                  (field) =>
                    field !== statusName && !reading?.carried.has(field),
                ),
                ...(fallback && { restore: true }),
                ...(!fallback &&
                  trace.editAt !== undefined && { editAt: trace.editAt }),
                ...(trace.writtenAt && { writtenAt: trace.writtenAt }),
                ...(trace.origin === "connector" && { connectorWrite: true }),
              };
            }
            if (trace.origin === "gap" && !trace.edited && !sameStatus) {
              left = true;
              unfinished.push(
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
            if (trace.origin === "connector") {
              current = {
                type: row.type,
                row: live,
                base: trace.base,
                ...(stored?.paired?.base === trace.base &&
                  stored.paired.vendor !== undefined && {
                    vendor: stored.paired.vendor,
                  }),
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
              store.set(row.id, { ...stored, paired });
            }
          }
          const agreed = store.get(row.id);
          const choice = receipt ? receipt.word : agreed?.paired?.choice;
          const decision = statusMove({
            choice,
            declares: declaresStatus,
            hasStatus: destinationStatus !== undefined,
          });
          if (decision === "pending") {
            left = true;
            unfinished.push(
              `${row.id} was not moved: its status ${choice ?? ""} is not one ${planned.target} holds, so the move would erase it`,
            );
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
          if (!back) {
            const baseline = agreed?.paired?.base;
            moves.push({
              row,
              landing: holdChoice(movedProperties(planned, row)),
              decision,
              choice,
              statusEdited: baseline !== undefined && live !== baseline,
            });
            continue;
          }
          try {
            const versions = history
              .filter((one) => one.type === planned.own)
              .reverse()
              .map((one) => one.properties);
            if (versions.length === 0) {
              left = true;
              unfinished.push(
                `${row.id} is left on ${former}, since ${history.length === row.version - 1 ? `it was never on ${planned.own}` : `no readable retained version holds its fields on ${planned.own}`}`,
              );
              continue;
            }
            const returned = returning(
              row,
              versions,
              store.get(row.id),
              reading,
              kind.fields,
              statusName,
            );
            const landing = holdChoice(
              movedProperties(planned, row, returned.own),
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
            moves.push({
              row,
              landing,
              decision,
              choice,
              statusEdited:
                statusName !== undefined && returned.edited.has(statusName),
              ...(receipt && { receipt }),
            });
          } catch (error) {
            leave(row, error);
          }
        }
        // Agreed first: a move that then fails leaves the row where it was,
        // and the next run moves it on what this one agreed.
        await store.flush();
        const remembered: string[] = [];
        for (const {
          row,
          landing,
          decision,
          choice,
          statusEdited,
          receipt,
        } of moves) {
          if (setup.signal.aborted) throw new Stopped();
          try {
            for (const [field, message] of landing.faults)
              conditions.set(field, message);
            if (receipt && kept) {
              kept.statusReturns = [...(kept.statusReturns ?? []), receipt];
              await store.save(kept);
            }
            const movedRow = await marfa.retype(
              row.id,
              row.version,
              planned.target,
              landing.properties,
              landing.clear,
            );
            moved += 1;
            if (receipt && kept) {
              const properties =
                planned.fields?.read(movedRow.properties) ??
                movedRow.properties;
              receipt.landed = sideOf(receipt.restoredFields, properties);
              await store.save(kept);
              const missing = await finishStatusReturn(
                marfa,
                setup.connectorId,
                setup.process,
                kept,
                receipt,
                plan,
                conditions,
              );
              if (missing) older.set(missing, (older.get(missing) ?? 0) + 1);
            }
            const agreedMove = store.get(row.id);
            const statusField = statusName;
            if (
              agreedMove !== undefined &&
              statusField !== undefined &&
              destinationStatus !== undefined
            ) {
              const written = landedOn(row, landing)[destinationStatus.field];
              const literal = typeof written === "string" ? written : null;
              const view =
                literal === null
                  ? undefined
                  : (planned.fields?.wordBack(literal) ?? literal);
              store.set(
                row.id,
                rememberMove(
                  agreedMove,
                  statusField,
                  literal,
                  view,
                  planned.target,
                  decision === "choice" && literal === choice,
                  statusEdited,
                ),
              );
              remembered.push(row.id);
            }
          } catch (error) {
            if (receipt && kept?.statusReturns?.includes(receipt)) {
              if (!(error instanceof Refusal && error.status === 409))
                throw error;
              await finishStatusReturn(
                marfa,
                setup.connectorId,
                setup.process,
                kept,
                receipt,
                plan,
                conditions,
              );
            }
            leave(row, error);
          }
        }
        if (remembered.length > 0) await store.flush(remembered);
        if (!left && former !== planned.own) {
          const held = emptied.get(planned.own) ?? new Set<string>();
          held.add(former);
          emptied.set(planned.own, held);
        }
      }
    }
    const conditionKey = `rewrite:${String(rewrite.number)}`;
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
    if (unfinished.length > 0) {
      conditions.set(
        conditionKey,
        `the rewrite ${String(rewrite.number)} of ${rewrite.kinds.join(", ")} is not finished, so it waits for the next run: ${unfinished.slice(0, 3).join("; ")}${unfinished.length > 3 ? `; and ${String(unfinished.length - 3)} more` : ""}`,
      );
      continue;
    }
    try {
      await marfa.rewriteDone(plugin, rewrite.number);
      logger.info(
        `carried out the rewrite ${String(rewrite.number)} of ${rewrite.kinds.join(", ")}, moving ${String(moved)} ${moved === 1 ? "row" : "rows"}`,
      );
    } catch (error) {
      if (ending.has(causeOf(error)) || causeOf(error) === "marfa") throw error;
      conditions.set(
        conditionKey,
        `the rewrite ${String(rewrite.number)} was carried out and could not be cleared, so the next run looks at it again: ${describe(error)}`,
      );
    }
  }
  return {
    emptied,
    unreached: unreachedAll.length > 0 ? unreachedAll.join("; ") : undefined,
  };
}

/**
 * Whether the mapping's read says no installed plugin's connector holds this
 * key: `403` to a connector key, which only the plugin's own connector key
 * passes, or `404` to a key holding `connectors.manage`.
 */
export function noPluginHolds(error: unknown): boolean {
  return (
    error instanceof Refusal &&
    ((error.status === 403 && error.code === "forbidden") ||
      (error.status === 404 &&
        (error.code === "plugin_not_found" ||
          error.code === "plugin_connector_not_found")))
  );
}

/**
 * Reads the owner's mapping and works out what each kind does this run. Where
 * the read fails, the run applies the mapping the last run kept, and says
 * so; with none kept, or where Marfa says no plugin now holds a key that once
 * had a mapping, it does not start, since writing a kind's own type where the
 * owner chose another would be wrong. Registers
 * the read-only types again where the mapping's version or the types moved,
 * and carries out the rewrites the owner asked for.
 */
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
      kept = (await new Store(marfa, setup.connectorId, setup.process).load())
        .mapping;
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
  let plan: Plan;
  let emptied: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  try {
    plan = await planKinds(
      connector,
      mapping,
      (type) => marfa.resolvedType(type),
      () => marfa.edgeTypes(),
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
      const kept = await new Store(
        marfa,
        setup.connectorId,
        setup.process,
      ).load();
      for (const intent of kept.statusReturns ?? [])
        await finishStatusReturn(
          marfa,
          setup.connectorId,
          setup.process,
          kept,
          intent,
          plan,
          conditions,
        );
      const rewritten = await carryOutRewrites(
        setup,
        plugin,
        mapping,
        plan,
        kept,
        conditions,
      );
      if (rewritten.unreached !== undefined) {
        logger.error(rewritten.unreached);
        return failed(new Error(rewritten.unreached));
      }
      emptied = rewritten.emptied;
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
    emptied,
  };
}

export async function runOnce<E extends SettingsDeclaration>(
  given: RunSetup<E>,
  trigger: Trigger,
): Promise<RunResult> {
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
    retry?: InboundRetryCapability;
    journal: Map<string, PendingInbound | null>;
    ids: Set<string>;
    blocked?: "row-refused" | "connection-unresolved";
  }
  const scopes = new Map<string, Scope>();
  // The condition keys of the full retry journal whose scope committed a
  // checkpoint this run, which proves the journal had room for it.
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
  const store = new Store(setup.marfa, setup.connectorId, setup.process, {
    changed: (id) => {
      const ownership = owners.get(id) ?? new Set<Scope | undefined>();
      ownership.add(activeScope);
      owners.set(id, ownership);
      activeScope?.ids.add(id);
    },
    acknowledged: (id) => {
      const ownership = owners.get(id);
      ownership?.delete(undefined);
      if (ownership?.size === 0) owners.delete(id);
    },
    check: checkDurability,
  });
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
  const specs = specsOf(connector, env, setup.narrowed, applied.plan);
  const twoWay = [...specs.values()].some((spec) => spec.twoWay);
  const watching = [...specs.values()]
    .filter((spec) => spec.off === undefined)
    .map((spec) => spec.type);
  const watched = watching.flatMap(
    (type) => applied.plan?.map.reads(type) ?? [type],
  );
  const raised = new Map<string, string>(applied.conditions);
  if (applied.plan !== undefined)
    applied.plan.map.raise = (key, message) => raised.set(key, message);
  for (const [key, condition] of setup.narrowed?.conditions ?? []) {
    raised.set(key, condition);
  }
  const unreachedKeys = new Set<string>();
  const unreachedBatches: { prefixes: string[]; exceptKeys: string[] }[] = [];
  const waiting = new Map<string, { message: string; ids: Set<string> }>();
  const unreached = (id: string, error: Unreachable): void => {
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
  // What a refusal names is kept with the row, so it stands until settled,
  // but never at the cost of the row's agreement.
  const refuse = (id: string, change: Change, error: Refused): void => {
    const said = logger.redact(error.message);
    const agreement = store.get(id);
    const marked =
      agreement === undefined
        ? undefined
        : withRefusal(agreement, sending(change), said);
    refusedOf(id, change.kind, said, marked !== undefined);
    if (marked !== undefined) store.set(id, marked);
  };
  const refusedBefore = (
    id: string,
    agreement: Agreement,
    change: Change,
  ): boolean => {
    const refused = agreement.refused;
    if (refused?.change !== sending(change)) return false;
    refusedOf(id, change.kind, refused.reason);
    return true;
  };
  const purgeRefusedOf = (id: string, reason: string | undefined): void => {
    raised.set(
      `change-refused:${id}`,
      `the purge of ${id} was refused, so it is asked again a day after: ${reason ?? "its reason was too long to keep"}`,
    );
  };
  const startedAt = clock.now();
  let failure: unknown = applied.failure;
  let loaded: Kept | undefined;
  if (failure === undefined) {
    try {
      loaded = await store.load();
      for (const intent of loaded.statusReturns ?? [])
        await finishStatusReturn(
          given.marfa,
          setup.connectorId,
          setup.process,
          loaded,
          intent,
          applied.plan,
          raised,
        );
    } catch (error) {
      failure = error;
      loaded = undefined;
    }
  }
  const stored = loaded ?? { state: {}, conditions: {} };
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
  const statusRecovery = {
    ...(statusWriters?.length && { statusWriters }),
    ...(stored.statusReturns?.length && {
      statusReturns: stored.statusReturns,
    }),
  };
  // Kept on every run, not only when a status pair is mapped: an archive
  // and its agreement are two writes, and the next key has to recognize
  // the one that made the archive.
  const ownKeys = [
    setup.keyId,
    ...(stored.ownKeys ?? []).filter((id) => id !== setup.keyId),
  ].slice(0, 8);
  for (const [type, spec] of specs) {
    const held = stored.statusReturns?.filter((r) => (r.own ?? r.to) === type);
    if (!held?.length) continue;
    specs.set(type, {
      ...spec,
      suspended: (item, entry, earlier) =>
        held.some(
          (receipt) =>
            receipt.id === item?.id ||
            (receipt.sourceId !== undefined &&
              (receipt.sourceId === entry?.source_id ||
                earlier.includes(receipt.sourceId))),
        ),
    });
  }
  // A kind's tag agreements hold while its tags and favorite are chosen as
  // they were, whatever else of the mapping changes.
  const tagChoices: Record<string, ChoiceSeen> = {};
  for (const kind of connector.types) {
    const type = kind.type.id;
    const spec = specs.get(type);
    if (spec === undefined || (kind.tags !== true && kind.favorite !== true))
      continue;
    const seen = choiceSeen(
      spec.tags,
      stored.tagChoices?.[type],
      applied.plan?.version ?? 0,
    );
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
  const keptMapping = applied.mapping ?? stored.mapping;
  const keptLanded = landedAfter(
    connector,
    stored,
    applied.plan,
    applied.emptied,
  );
  const keptLandedUnder = landedUnderAfter(
    connector,
    stored,
    applied.plan,
    applied.mapping,
    keptLanded,
  );
  let acknowledged: Kept = structuredClone(stored);
  const draft = structuredClone(stored.state);
  const outbound = new Map(
    (stored.outbound ?? []).map((record) => [record.change.item.id, record]),
  );
  let activeOutbound:
    | {
        change: Change;
        operation: "change" | "remake";
        moved?: Carried;
        supersedes?: true;
      }
    | undefined;
  // An unanswered create or remake ends in linking its row, so a person's
  // trash or purge of the row since overtakes it.
  const making = (record: OutboundRecord | undefined): boolean =>
    record !== undefined &&
    !record.acknowledged &&
    (record.change.kind === "created" || record.operation === "remake");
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
  // An uncertain write must keep its local row until it can be recovered.
  // Reuse ownership admission so mirrors, inbound writes and connections
  // cannot replace it while another kind continues to sync.
  for (const type of new Set(
    [...outbound.values()].map((one) => one.change.item.type),
  )) {
    const original = specs.get(type);
    if (original === undefined) continue;
    specs.set(type, {
      ...original,
      suspended(item, entry, earlier) {
        if (original.suspended?.(item, entry, earlier)) return true;
        return [...outbound.values()].some((one) => {
          const captured = one.change.item;
          if (captured.type !== type || !suspendedOutbound.has(captured.id))
            return false;
          if (item?.id === captured.id) return true;
          if (entry === undefined) return false;
          const link =
            original.link === undefined
              ? undefined
              : (one.agreement?.link ?? captured.properties[original.link]);
          return (
            entry.source_id === captured.source_id ||
            (typeof link === "string" && earlier.includes(link)) ||
            (original.link === undefined &&
              captured.source_id !== undefined &&
              earlier.includes(captured.source_id)) ||
            (original.link !== undefined &&
              typeof link === "string" &&
              entry.properties[original.link] === link) ||
            (one.change.kind === "created" && link === undefined)
          );
        });
      },
    });
  }
  const refusedOutbound = new Map<
    string,
    { change: Change; reason?: string }
  >();
  let narrowed: Promise<string[]> | undefined;
  const retryOwners = new Map<string, Scope>();
  const retryContext = (scope: Scope): string =>
    digest({
      caller: scope.retry?.context,
      declarations: JSON.parse(
        JSON.stringify(
          connector.types.map((kind) => ({
            type: kind.type,
            fields: kind.fields,
            readOnly: kind.readOnly,
            derived: kind.derived,
            retired: kind.retired,
          })),
        ),
      ) as unknown,
      connections: JSON.parse(
        JSON.stringify(connector.connections ?? []),
      ) as unknown,
      // A write the narrowing changed is a different write.
      ...(setup.narrowed !== undefined && {
        narrowed: Object.fromEntries(setup.narrowed.fields),
      }),
    });
  const journalFor = (scope?: Scope): PendingInbound[] => {
    const entries = new Map(
      (acknowledged.inbound ?? []).map((record) => [
        identityKey(record.identity.type, record.identity.sourceId),
        record,
      ]),
    );
    for (const [key, record] of scope?.journal ?? []) {
      if (record === null) entries.delete(key);
      else entries.set(key, record);
    }
    return [...entries.values()];
  };
  const due = (scope: Scope, record: PendingInbound): boolean =>
    scope.retry !== undefined &&
    (record.context !== retryContext(scope) ||
      clock.now().getTime() >= Date.parse(record.dueAt));
  const ownRetry = (scope: Scope, key: string): boolean => {
    const owner = retryOwners.get(key);
    const saved = (acknowledged.inbound ?? []).find(
      (record) =>
        identityKey(record.identity.type, record.identity.sourceId) === key,
    );
    if (
      (owner !== undefined && owner !== scope) ||
      (saved !== undefined && saved.scope !== scope.name)
    ) {
      scope.blocked = "row-refused";
      return false;
    }
    retryOwners.set(key, scope);
    return true;
  };
  const archiveRetries = (type: string, key: string): PendingInbound[] => {
    const scope = activeScope;
    if (scope?.retry === undefined) return [];
    return journalFor(scope).filter(
      (record) =>
        record.identity.type === type &&
        (specs.get(type)?.link !== undefined
          ? record.identity.link
          : record.identity.sourceId) === key &&
        record.scope === scope.name &&
        record.mode === scope.retry?.mode,
    );
  };
  const hooks = {
    narrowed: () =>
      (narrowed ??= setup.marfa.narrower(
        new Set(connector.types.map((kind) => kind.type.id)),
        edgeTypesOf(connector.connections ?? []),
      )),
    refused: (sourceId: string, reason: string) =>
      raised.set(
        `refused:${sourceId}`,
        `the server refused ${sourceId}: ${reason}`,
      ),
    omitted: () => {
      if (activeScope !== undefined) activeScope.blocked = "row-refused";
    },
    suppressed: (type: string, entry: Entry): boolean => {
      const scope = activeScope;
      if (scope?.retry === undefined) return false;
      const key = identityKey(type, entry.source_id);
      const saved = journalFor(scope).find(
        (record) =>
          identityKey(record.identity.type, record.identity.sourceId) === key,
      );
      if (saved === undefined) return false;
      if (!ownRetry(scope, key)) return false;
      if (saved.mode !== scope.retry.mode) {
        scope.blocked = "row-refused";
        return false;
      }
      try {
        return (
          saved.fingerprint === digest(intentOf(type, entry)) &&
          !due(scope, saved)
        );
      } catch {
        scope.blocked = "row-refused";
        return false;
      }
    },
    captureUpsert: (type: string, entry: Entry): UpsertAttempt | undefined => {
      const scope = activeScope;
      if (scope?.retry === undefined) return undefined;
      try {
        const intent = intentOf(type, entry);
        const link = lanes.get(type)?.rows.linkOf(intent.entry.properties);
        return {
          intent,
          fingerprint: digest(intent),
          context: retryContext(scope),
          identity: {
            type,
            sourceId: intent.entry.source_id,
            ...(link !== undefined && { link }),
          },
        };
      } catch {
        return undefined;
      }
    },
    upsertRefused: (
      captured: UpsertAttempt,
      error: Refusal,
      singleton: boolean,
      refusedInsert: boolean,
    ): boolean => {
      const scope = activeScope;
      if (
        scope?.retry === undefined ||
        (error.code !== "invalid_properties" &&
          !(singleton && error.code === "request_too_large"))
      )
        return false;
      try {
        const { intent, identity, fingerprint, context } = captured;
        const key = identityKey(identity.type, identity.sourceId);
        if (!ownRetry(scope, key)) return false;
        const reason = logger.redact(error.detail);
        const boundedReason = capBytes(reason, reasonBytes);
        const record: PendingInbound = {
          identity,
          scope: scope.name,
          operation: "upsert",
          ...(refusedInsert && { refusedInsert: true }),
          fingerprint,
          context,
          code: error.code,
          reason:
            boundedReason === reason
              ? reason
              : `${capBytes(reason, reasonBytes - 14)} [abbreviated]`,
          attemptedAt: clock.now().toISOString(),
          dueAt: new Date(
            clock.now().getTime() + 24 * 60 * 60 * 1000,
          ).toISOString(),
          ...(scope.retry.mode === "replay"
            ? { mode: "replay" as const, intent }
            : { mode: "refetch" as const }),
        };
        scope.journal.set(key, record);
        if (!fitsJournal(journalFor(scope))) {
          scope.blocked = "row-refused";
          raised.set(
            `${journalFull}${scope.name}`,
            `the retry journal has no room for another refusal from scope ${scope.name} (it holds at most 128 records and 64 KiB across all scopes), so the scope keeps its position until refused rows are written or archived`,
          );
          return false;
        }
        return true;
      } catch {
        return false;
      }
    },
    upserted: (type: string, entry: Entry): void => {
      const scope = activeScope;
      const key = identityKey(type, entry.source_id);
      const saved = journalFor(scope).find(
        (record) =>
          identityKey(record.identity.type, record.identity.sourceId) === key,
      );
      if (saved === undefined) return;
      if (scope?.retry === undefined) {
        if (scope !== undefined) scope.blocked = "row-refused";
        return;
      }
      if (ownRetry(scope, key)) scope.journal.set(key, null);
    },
    archivePending: (type: string, key: string): boolean =>
      archiveRetries(type, key).length > 0,
    archived: (type: string, key: string, absent = false): void => {
      const scope = activeScope;
      if (scope === undefined) return;
      for (const record of archiveRetries(type, key)) {
        if (absent && record.refusedInsert !== true) continue;
        const identity = identityKey(type, record.identity.sourceId);
        if (ownRetry(scope, identity)) scope.journal.set(identity, null);
      }
    },
    inboundRefused: () => {
      if (activeScope !== undefined) activeScope.blocked = "row-refused";
    },
    condition: (key: string, message: string) => {
      raised.set(key, message);
      if (activeScope !== undefined && key.startsWith("connection-refused:")) {
        activeScope.blocked = "connection-unresolved";
      }
    },
    fenced: () =>
      phase.uncertainState ||
      phase.failedPrerequisite ||
      phase.unfinishedOperations ||
      setup.fenced?.() === true,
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
  );
  const lane = (type: string): { spec: Spec; rows: Rows } => {
    const found = lanes.get(type);
    if (found === undefined) {
      throw new Error(`the connector declares no type ${type}`);
    }
    return found;
  };
  const inLane = (
    id: string,
  ): { item: Item; spec: Spec; rows: Rows } | undefined => {
    for (const { spec, rows } of lanes.values()) {
      if (spec.off !== undefined) continue;
      const item = rows.known(id);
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
  ): Promise<Item | undefined> =>
    (await setup.marfa.lookup(type, { ids: [id] })).data.find(
      (one) => one.id === id,
    );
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
    if (link !== undefined) {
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
  const state: State = {
    get: (key) => draft[key],
    set: (key, value) => {
      draft[key] = value;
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
  });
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
    ];
  };
  const off = (type: string): boolean => lane(type).spec.off !== undefined;
  const pendingOutbound: RunContext<E>["pendingOutbound"] = () =>
    [...outbound.values()]
      .filter((record) => record.rejected === undefined)
      .map(publicIntent);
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
  const context: RunContext<E> = {
    waitUntil,
    pendingOutbound,
    env,
    signal: setup.signal,
    state,
    log,
    secret,
    get hints() {
      return hints;
    },
    forScope: (name, options) => {
      if (name.length === 0) throw new Error("a scope needs a name");
      if (
        options !== undefined &&
        (!/^[a-f0-9]{64}$/.test(options.retry.context) ||
          !["refetch", "replay"].includes(options.retry.mode))
      )
        throw new Error(
          "retry capability needs a mode and full nonsecret SHA-256 context",
        );
      const existing = scopes.get(name);
      if (
        existing !== undefined &&
        JSON.stringify(existing.retry) !== JSON.stringify(options?.retry)
      )
        throw new Error(
          "scope retry capability must stay consistent within a run",
        );
      const scope: Scope = existing ?? {
        name,
        ...(options !== undefined && { retry: { ...options.retry } }),
        journal: new Map(),
        ids: new Set<string>(),
      };
      scopes.set(name, scope);
      const scoped: ScopedRunContext<E> = {
        waitUntil,
        pendingOutbound,
        refusals: {
          pending: () =>
            (acknowledged.inbound ?? [])
              .filter((record) => record.scope === name)
              .map((record) => ({
                record: structuredClone(record),
                due: due(scope, record),
              })),
        },
        env,
        signal: setup.signal,
        log,
        secret,
        get hints() {
          return hints;
        },
        state: {
          get: (key) =>
            Object.hasOwn(acknowledged.state, key)
              ? structuredClone(acknowledged.state[key])
              : undefined,
          checkpoint: (key, value) =>
            serial(scope, () => checkpoint(scope, key, value)),
        },
        upsert: (type, entries) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () => upsertRows(type, entries)),
        archive: (type, keys) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () => archiveRows(type, keys)),
        derive: (type, keys, values, options) =>
          off(type)
            ? Promise.resolve()
            : serial(scope, () =>
                lane(type).rows.derive(keys, values, options?.when),
              ),
        linked: (...args) => serial(scope, () => linked(...args)),
        linkedEach: (...args) => serial(scope, () => linkedEach(...args)),
        known: (type, keys) => serial(scope, () => known(type, keys)),
        held: (type, options) => serial(scope, () => heldRows(type, options)),
        inspect: (type, by) => serial(scope, () => inspect(type, by)),
        written,
        tables: tablesIn((work) => serial(scope, work)),
      };
      return scoped;
    },
    upsert: (type, entries) =>
      off(type) ? Promise.resolve() : unscoped(() => upsertRows(type, entries)),
    archive: (type, keys) =>
      off(type) ? Promise.resolve() : unscoped(() => archiveRows(type, keys)),
    derive: (type, keys, values, options) =>
      off(type)
        ? Promise.resolve()
        : unscoped(() => lane(type).rows.derive(keys, values, options?.when)),
    linked: (...args) => unscoped(() => linked(...args)),
    linkedEach: (...args) => unscoped(() => linkedEach(...args)),
    known: (type, keys) => unscoped(() => known(type, keys)),
    held: (type, options) => unscoped(() => heldRows(type, options)),
    inspect: (type, by) => unscoped(() => inspect(type, by)),
    written,
    tables: tablesIn(unscoped),
  };
  // A kind that holds its archives keeps them until the run has read the
  // vendor, and an entry the vendor sends again is not among them.
  const upsertRows = (type: string, entries: readonly Entry[]) => {
    const { rows, spec } = lane(type);
    if (holds.holdsArchives(type))
      holds.sent(
        type,
        entries.flatMap((entry) => {
          const key =
            spec.link === undefined
              ? entry.source_id
              : rows.linkOf(cleaned(entry.properties));
          return key === undefined ? [] : [key];
        }),
      );
    return rows.upsert(entries);
  };
  // A kind that holds its archives counts every one this run reports, a
  // retry's included, among the rows a run for deliveries may archive. Only
  // what writes no archive goes to `archive` at once: a key that run did not
  // read, which it refuses, and a retry whose row is no longer active, which
  // it settles in its scope.
  const archiveRows = async (type: string, keys: readonly string[]) => {
    const { rows, spec } = lane(type);
    if (!holds.holdsArchives(type)) return rows.archive(keys);
    const named = [...new Set(keys)];
    const covered = named.filter(
      (key) => rows.archivable === undefined || rows.archivable.has(key),
    );
    const coveredSet = new Set(covered);
    const now = named.filter((key) => !coveredSet.has(key));
    const retried = new Set(
      covered.filter((key) => archiveRetries(type, key).length > 0),
    );
    let live = new Set<string>();
    if (retried.size > 0) {
      const found = await setup.marfa.lookup(
        type,
        spec.link === undefined
          ? { source: spec.source, source_ids: [...retried] }
          : { links: [...retried] },
      );
      live = new Set(
        found.data.flatMap((row) => {
          const key =
            spec.link === undefined
              ? row.source_id
              : rows.linkOf(row.properties);
          return row.state === "active" && typeof key === "string" ? [key] : [];
        }),
      );
      for (const key of retried) if (!live.has(key)) now.push(key);
    }
    holds.gather(
      type,
      covered.filter((key) => !retried.has(key) || live.has(key)),
    );
    if (now.length > 0) await rows.archive(now);
  };
  const inspect: RunContext<E>["inspect"] = async (type, by) => {
    const { spec } = lane(type);
    if (spec.off !== undefined) return { items: [], tombstones: [] };
    const found = await setup.marfa.lookup(
      type,
      "links" in by ? by : { source: spec.source, source_ids: by.source_ids },
    );
    return structuredClone({ items: found.data, tombstones: found.tombstones });
  };
  const known: RunContext<E>["known"] = async (type, keys) => {
    const { rows, spec } = lane(type);
    if (spec.off !== undefined) return new Set<string>();
    const found = await rows.named(keys);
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
    if (!specs.get(type)?.connections.has(connection)) {
      throw new Error(`${type} declares no connection ${connection}`);
    }
    const answer = new Map<string, Item[]>(targets.ids.map((id) => [id, []]));
    if (off(type) || off(targets.type)) return answer;
    const held = await lane(targets.type).rows.named([...answer.keys()]);
    if (held.size === 0) return answer;
    const keyOf = new Map([...held].map(([key, row]) => [row.id, key]));
    const found = await setup.marfa.connectedTo(
      type,
      wireOf(connection).edge,
      [...keyOf.keys()],
      wireOf(connection).inbound,
    );
    const every = [...found.values()].flat();
    const told =
      options?.rows === "all"
        ? new Set(every.map((row) => row.id))
        : await rows.told(every);
    for (const [targetRow, connected] of found) {
      const key = keyOf.get(targetRow);
      if (key === undefined) continue;
      answer.set(
        key,
        connected
          .filter((row) => {
            if (!told.has(row.id) || row.type !== type) return false;
            const named =
              rows.connecting.get(row.id)?.connections[connection] ??
              answeredConnections.get(row.id)?.[connection];
            return (
              named === undefined ||
              named.some((one) => one.type === targets.type && one.id === key)
            );
          })
          .map((row) => {
            rows.adopt(row);
            return structuredClone(row);
          }),
      );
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
    ).get(target.id) ?? [];
  const heldRows: RunContext<E>["held"] = async (type, options) => {
    const { rows, spec } = lane(type);
    if (spec.off !== undefined) return [];
    const state = options?.state ?? "active";
    const found = await setup.marfa.ownRows(
      type,
      state,
      options?.edges === true,
    );
    return found
      .filter(
        (row) =>
          row.type === type &&
          (state === "any" || row.state === "active") &&
          (options?.includeUnlinked === true ||
            (spec.link === undefined ||
            (state === "any" && row.source === spec.source)
              ? row.source === spec.source
              : rows.linkOf(row.properties) !== undefined)),
      )
      .map((row) => {
        // The rows index holds the row as a write reads it, without edges.
        const bare = { ...row };
        delete bare.edges;
        rows.adopt(bare);
        return structuredClone(row);
      });
  };
  const callChange = (change: Change) => {
    if (connector.onChange === undefined)
      throw new Error("no outbound handler");
    return connector.onChange(change, watchContext);
  };
  const callRemake = (change: Change) => {
    if (connector.remake === undefined) throw new Error("no remake handler");
    return connector.remake(change, watchContext);
  };
  // Persistence can yield to a new choice or to a change of row policy.
  const verifyStatus = async (change: Change): Promise<void> => {
    const spec = lane(change.item.type).spec;
    const field = spec.outboundStatusField;
    if (
      field === undefined ||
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
  // One object for preflight and every outbound callback, since a connector
  // keys what preflight approved by it.
  let preflighting = false;
  const watchContext: PreflightContext<E> = {
    env,
    signal: setup.signal,
    state,
    waitUntil,
    outbound: {
      get: (id) => {
        const record = outbound.get(id);
        return record === undefined ? undefined : publicIntent(record);
      },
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
          ...(agreement !== undefined && { agreement }),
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
        outbound.set(change.item.id, record);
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
          ...(original !== undefined && { original }),
        };
        outbound.set(id, record);
        await saveOutbound();
        await verifyStatus(activeOutbound.change);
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
        await verifyStatus(activeOutbound.change);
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
        let entry =
          answer === undefined
            ? undefined
            : checkedEntry(held.change.item.type, answer).entry;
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
            confirmationAgreement: structuredClone(confirmationAgreement),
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
    secret,
    setLink: (item, value) => lane(item.type).rows.setLink(item, value),
    holdDeletes: (batch) => {
      if (!preflighting)
        throw new Error("holdDeletes is called only from preflight");
      holds.holdDeletes(batch);
    },
  };

  let read: LogRead | undefined;
  /** Rows with work kept for a later run, as the run began. */
  let waitingIds: string[] = [];
  let pushed = 0;
  let own = 0;
  let collected: Collected | undefined;
  const whole = trigger === "schedule";
  // A failure reading deliveries is a condition, and the vendor is still read
  // whole.
  const bookkeeping = async <T>(
    key: string,
    message: string,
    step: () => Promise<T>,
  ): Promise<T | undefined> => {
    if (!whole) return step();
    try {
      return await step();
    } catch (error) {
      if (setup.signal.aborted) throw error;
      raised.set(key, `${message}: ${describe(error)}`);
      return undefined;
    }
  };
  const purged = new Map<string, Purge>(
    (stored.purges ?? []).map((purge) => [purge.id, purge]),
  );
  const refusals = (purge: Purge): number =>
    purge.refused === undefined ? 0 : (purge.refused.count ?? 1);
  // Past what the state may hold, the ones the vendor has refused most go
  // first, so they leave room for the rest of the state. Only the last save
  // gives them up, once the run has asked the vendor for every one; a save
  // before that keeps the same list and leaves them to be carried.
  const keepPurges = (final = false): Purge[] => {
    if (connector.preflight !== undefined) return [...purged.values()];
    const ranked = [...purged.values()].sort(
      (a, b) => refusals(a) - refusals(b),
    );
    let bytes = 0;
    const kept: Purge[] = [];
    const dropped: Purge[] = [];
    for (const purge of ranked) {
      // It settles a journaled write, which the journal's own limit bounds.
      if (making(outbound.get(purge.id))) {
        kept.push(purge);
        continue;
      }
      bytes += Buffer.byteLength(JSON.stringify(purge)) + 1;
      (bytes > purgeBytes ? dropped : kept).push(purge);
    }
    if (final && dropped.length > 0) {
      for (const purge of dropped) purged.delete(purge.id);
      raised.set(
        "purges-given-up",
        `${String(dropped.length)} ${dropped.length === 1 ? "purge was" : "purges were"} given up, since the state keeps at most ${String(purgeBytes / 1024)} KiB of them and more waited: the vendor may still hold ${dropped.length === 1 ? "that row" : "those rows"}`,
      );
    }
    return kept;
  };
  const relinked = new Map(
    Object.entries(stored.relinked?.rows ?? {}).filter(
      ([, row]) => specs.get(row.type)?.twoWay === true,
    ),
  );
  let overflowed = stored.relinked?.overflowed === true;
  let overflowing = false;
  const envelope = (
    vendorState: Record<string, unknown>,
    inbound = acknowledged.inbound ?? [],
  ): Kept => ({
    ...statusRecovery,
    ...holds.kept(),
    ...(ownKeys.length > 0 && { ownKeys }),
    ...(outboundRetryAt !== undefined && { outboundRetryAt }),
    ...(outbound.size > 0 && { outbound: [...outbound.values()] }),
    ...(purged.size > 0 && { purges: keepPurges() }),
    ...(inbound.length > 0 && { inbound }),
    state: vendorState,
    conditions: Object.fromEntries(
      [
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
      ].slice(0, keptConditions),
    ),
    ...(acknowledged.cursor !== undefined && { cursor: acknowledged.cursor }),
    ...(acknowledged.watched !== undefined && {
      watched: acknowledged.watched,
    }),
    ...(keptMapping !== undefined && { mapping: keptMapping }),
    ...(keptLanded !== undefined && { landed: keptLanded }),
    ...(keptLandedUnder !== undefined && { landedUnder: keptLandedUnder }),
    ...(Object.keys(tagChoices).length > 0 && { tagChoices }),
    ...((relinked.size > 0 || overflowed) && {
      relinked: {
        rows: Object.fromEntries(relinked),
        ...(overflowed && { overflowed: true as const }),
      },
    }),
  });
  const saveOutbound = async (): Promise<void> => {
    check();
    if (outboundBusy)
      throw new Error("outbound journal operations must be awaited");
    outboundBusy = true;
    try {
      const snapshot = envelope(acknowledged.state);
      await store.save(snapshot);
      check();
      acknowledged = structuredClone(snapshot);
    } catch (error) {
      phase.uncertainState = true;
      throw error;
    } finally {
      outboundBusy = false;
    }
  };
  const rememberVendorRetry = (error: Unreachable, itemId?: string): void => {
    if (error.retryAt === undefined) return;
    if (
      outboundRetryAt === undefined ||
      Date.parse(error.retryAt) > Date.parse(outboundRetryAt)
    )
      outboundRetryAt = error.retryAt;
    if (error.requestNotApplied === true && itemId !== undefined) {
      const held = outbound.get(itemId);
      if (held !== undefined && !held.acknowledged)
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
  const invoke = async <T>(
    change: Change,
    operation: "change" | "remake",
    callback: () => Promise<T>,
    moved?: Carried,
    supersedes = false,
  ): Promise<T> => {
    check();
    checkVendorRetry();
    activeOutbound = {
      change: structuredClone(change),
      operation,
      ...(moved !== undefined && { moved }),
      ...(supersedes && { supersedes: true as const }),
    };
    try {
      if (!outbound.has(change.item.id)) await verifyStatus(change);
      const result = await callback();
      checkDurability();
      if (outboundBusy || phase.rootInFlight > 0) {
        phase.unfinishedOperations = true;
        throw new Error("outbound journal operations were not awaited");
      }
      const pending = outbound.get(change.item.id);
      // One left unsettled under a trash or purge waits, named by the replay.
      if (pending !== undefined && !pending.acknowledged && !supersedes)
        throw new Error("outbound success requires a durable acknowledgment");
      return result;
    } catch (error) {
      // A refused trash leaves the create it overtook unrefused.
      if (error instanceof Refused && change.kind !== "purged" && !supersedes) {
        const held = outbound.get(change.item.id);
        if (held !== undefined && !held.acknowledged) {
          outbound.set(change.item.id, {
            ...held,
            rejected: capBytes(logger.redact(error.message), reasonBytes),
          });
          await saveOutbound();
        }
      }
      await keepVendorRetry(error, change.item.id);
      throw error;
    } finally {
      activeOutbound = undefined;
    }
  };
  /** The journalled change becomes the live word before the handler runs,
   *  so the settlement records that word and not the one first captured. */
  const commitReplay = async (sending: Change): Promise<boolean> => {
    const current = outbound.get(sending.item.id);
    if (current === undefined || current.acknowledged) return false;
    const change = captureChange(sending);
    if (digest(change) === digest(current.change)) return false;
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
    outbound.set(sending.item.id, {
      ...current,
      ...content,
      token: outboundToken(content),
    });
    await saveOutbound();
    return true;
  };
  const finishOutbound = async (id: string): Promise<void> => {
    if (!outbound.has(id)) return;
    check();
    try {
      await store.flush([id], check);
    } catch (error) {
      phase.failedPrerequisite = true;
      throw error;
    }
    outbound.delete(id);
    await saveOutbound();
  };
  const refusalStands = (change: Change): boolean => {
    const held = refusedOutbound.get(change.item.id);
    if (held === undefined) return false;
    const refused = held.change;
    const changed = new Set([...refused.changed, ...change.changed]);
    const current = { ...change, kind: refused.kind, changed };
    Reflect.deleteProperty(current, "was");
    if (refused.was !== undefined) Object.assign(current, { was: refused.was });
    // A confirmed create may now be an update; its link alone is no new edit.
    return sending(current) === sending({ ...refused, changed });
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
      : { committed: false, reason: scope.blocked };
  const checkpoint = async (
    scope: Scope,
    key: string,
    value: unknown,
  ): Promise<CheckpointResult> => {
    if (!phase.reading || hints !== undefined)
      throw new Error("checkpoint requires an active full vendor read");
    if (loaded === undefined)
      throw new Error("checkpoint requires acknowledged loaded state");
    const pending = (acknowledged.inbound ?? []).filter(
      (record) => record.scope === scope.name,
    );
    if (
      pending.length > 0 &&
      (scope.retry === undefined ||
        pending.some((record) => record.mode !== scope.retry?.mode))
    )
      return { committed: false, reason: "row-refused" };
    const candidate = jsonValue(value);
    const vendorState = { ...acknowledged.state, [key]: candidate };
    const inbound = journalFor(scope);
    if (!fitsJournal(inbound))
      return { committed: false, reason: "state-oversized" };
    const fitsState = (): boolean =>
      Buffer.byteLength(
        JSON.stringify({
          ...envelope(vendorState, inbound),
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
    await connections.connect(named, [], incoming);
    const connectionRefusal = blocked(scope);
    if (connectionRefusal !== undefined) return connectionRefusal;
    if (overlaps(scope)) return { committed: false, reason: "scope-overlap" };
    if (!fitsState()) return { committed: false, reason: "state-oversized" };
    try {
      await store.flush([...scope.ids], check);
    } catch (error) {
      if (error instanceof AgreementBlocked)
        return { committed: false, reason: error.reason };
      throw error;
    }
    for (const { rows, id, entry } of captured) {
      if (rows.connecting.get(id) === entry) rows.connecting.delete(id);
    }
    check();
    if (!fitsState()) return { committed: false, reason: "state-oversized" };
    const kept = jsonValue(envelope(vendorState, inbound)) as Kept;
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
    scope.journal.clear();
    roomProven.add(logger.redact(`${journalFull}${scope.name}`));
    for (const [identity, owner] of retryOwners)
      if (owner === scope) retryOwners.delete(identity);
    return { committed: true };
  };

  /** A link a person changed and the row purged before a run saw it would
   *  steer the purge. The window's first frame vouches for the link it
   *  shows where it changed no field, or is the connector's own create; any
   *  later frame showing another link, or a first one that may have set it,
   *  leaves nothing vouched for. Outside the window, a link that differed
   *  from the agreed one was kept. */
  const vouched = (kind: Spec, seen: Seen): string | undefined => {
    const [first, ...rest] = seen.frames;
    if (first === undefined) return undefined;
    const { rows } = lane(kind.type);
    const own =
      first.event === "item.created" && first.item.source === kind.source;
    if (!own && (first.event === undefined || !quiet.has(first.event))) {
      return undefined;
    }
    const link = rows.linkOf(first.item.properties);
    return rest.every((frame) => rows.linkOf(frame.item.properties) === link)
      ? link
      : undefined;
  };
  /** A row holding a link other than the agreed one, as the run records
   *  it and until its put-back writes the agreed one back, keeps the agreed
   *  one here, which its purge, dropping the agreement, would otherwise
   *  lose. A row in the bin cannot have it put back, so keeps it there. A
   *  row whose create was sent and got no link back, holding one since,
   *  keeps that none was agreed, so its purge carries no link a person may
   *  have typed. */
  const keepAgreedLink = (kind: Spec, item: Item, agreement: Agreement) => {
    const own = lane(kind.type).rows.linkOf(item.properties);
    if (
      kind.link === undefined ||
      own === agreement.link ||
      (agreement.link === undefined && agreement.attempted === undefined)
    ) {
      relinked.delete(item.id);
      return;
    }
    if (!relinked.has(item.id) && relinked.size >= relinkedCap) {
      overflowed = true;
      overflowing = true;
      raised.set(
        "relinked-full",
        `more than ${String(relinkedCap)} rows carry a link other than the one agreed, so the agreed link of ${item.id} is not kept, and a purge the kit cannot vouch for is not carried until a resync of the log finds them again`,
      );
      return;
    }
    relinked.set(item.id, {
      ...(agreement.link !== undefined && { link: agreement.link }),
      type: kind.type,
    });
  };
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
  let recorded = false;
  // The trashes preflight saw, when the connector has one.
  let previewed: ReadonlySet<string> | undefined;
  let unagreed = 0;

  const withoutWaiting = (agreement: Agreement): Agreement => {
    const next = { ...agreement };
    Reflect.deleteProperty(next, "waiting");
    return next;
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
      found === undefined ||
      found.spec.owned === false ||
      found.item.state === "trashed"
    ) {
      return undefined;
    }
    const { spec: kind, rows } = found;
    let current = found.item;
    if (
      agreement.link !== undefined &&
      rows.linkOf(current.properties) !== agreement.link
    ) {
      try {
        await rows.setLink(current, agreement.link);
      } catch (error) {
        if (!(error instanceof LinkTaken)) throw error;
        raised.set(
          `link-taken:${id}`,
          `the ${kind.link ?? "link"} of ${id} was changed in Marfa and cannot be put back: ${error.message}`,
        );
        keepAgreedLink(kind, current, agreement);
        return undefined;
      }
      current = rows.known(id) ?? current;
      keepAgreedLink(kind, current, agreement);
      raised.set(
        `link-put-back:${id}`,
        `the ${kind.link ?? "link"} of ${id} was changed in Marfa and put back, since it names the vendor's own item`,
      );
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
    for (const id of ids) {
      const row = await putBackFields(id);
      if (row !== undefined) rows.push(row);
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
        Reflect.deleteProperty(now, "made");
      }
      store.set(id, {
        ...now,
        ...(Object.keys(waiting).length > 0 && { waiting }),
      });
    }
  };
  const withWaiting = async (
    named: ReadonlyMap<string, ReadonlySet<string>>,
    ids: ReadonlySet<string>,
  ): Promise<ReadonlyMap<string, ReadonlySet<string>> | undefined> => {
    if (ids.size > wholeAbove) return undefined;
    const merged = new Map(
      [...named].map(([type, values]) => [type, new Set(values)]),
    );
    for (const id of ids) {
      const link = store.get(id)?.link;
      const found = link === undefined ? undefined : await find(id);
      if (link === undefined || found === undefined) continue;
      const values = merged.get(found.spec.type) ?? new Set<string>();
      values.add(link);
      merged.set(found.spec.type, values);
    }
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
  // The row as carried by the given link, or by none.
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
  ): string => {
    const named = [
      ...fields.map(namedField),
      ...landed.map((type) => `the ${type} connections`),
    ];
    const parts = [message];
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
  // Undoes a declined change's connections under a mark kept before the
  // first write, and keeps the connections waiting while the row's edges
  // still differ from what was agreed.
  const undoDeclined = async (
    item: Item,
    undo: Undo,
    message: string,
  ): Promise<{ landed: string[]; waits: string[] }> => {
    const before = store.get(item.id);
    if (before === undefined) return { landed: [], waits: [] };
    store.set(item.id, {
      ...before,
      puttingBack: { message, connections: undo },
      waiting: {
        ...before.waiting,
        [connectionsKey]:
          before.waiting?.[connectionsKey] ?? clock.now().toISOString(),
      },
    });
    await store.flush([item.id], check);
    const edgesNow = async () =>
      (await connections.edgesOf([item.id])).get(item.id)?.edges ?? [];
    const left = await connections.putBackDeclined(
      item,
      undo,
      await edgesNow(),
    );
    const after = store.get(item.id) ?? before;
    const next: Agreement = { ...after };
    Reflect.deleteProperty(next, "puttingBack");
    const waits = Object.keys(left);
    if (waits.length > 0)
      next.puttingBack = { message, connections: { ...left } };
    if (
      waits.length === 0 &&
      !(await connections.differ(item, after, await edgesNow()))
    ) {
      const waiting = { ...after.waiting };
      Reflect.deleteProperty(waiting, connectionsKey);
      Reflect.deleteProperty(next, "waiting");
      if (Object.keys(waiting).length > 0) next.waiting = waiting;
    }
    store.set(item.id, next);
    return {
      landed: Object.keys(undo).filter((type) => !waits.includes(type)),
      waits,
    };
  };
  // A put-back a run left partway is finished before any change is worked
  // out, so a half-undone change is never carried as one a person made.
  const finishPutBack = async (item: Item): Promise<void> => {
    const marked = store.get(item.id)?.puttingBack;
    if (marked === undefined) return;
    const { landed, waits } = await undoDeclined(
      item,
      marked.connections,
      marked.message,
    );
    raised.set(
      `declined:${item.id}`,
      declinedMessage(marked.message, [], landed, waits),
    );
  };
  const decline = async (
    kind: Spec,
    item: Item,
    changed: readonly string[],
    error: Declined,
    moved?: Carried,
  ): Promise<void> => {
    const rows = lane(kind.type).rows;
    const back =
      changed.length === 0 || item.state === "trashed"
        ? []
        : await rows.putBack(item.id, changed);
    const message = capBytes(logger.redact(error.message), reasonBytes);
    const undo = moved === undefined ? {} : undoOf(moved);
    const { landed, waits } =
      Object.keys(undo).length === 0
        ? { landed: [], waits: [] }
        : await undoDeclined(item, undo, message);
    raised.set(
      `declined:${item.id}`,
      declinedMessage(error.message, back, landed, waits),
    );
    const agreement = store.get(item.id);
    if (agreement === undefined) return;
    const waiting = { ...agreement.waiting };
    for (const key of [...back, stateKey, createKey]) {
      Reflect.deleteProperty(waiting, key);
    }
    const next: Agreement = {
      ...withoutWaiting(agreement),
      state: agreedState(item.state),
    };
    Reflect.deleteProperty(next, "attempted");
    if (Object.keys(waiting).length > 0) next.waiting = waiting;
    store.set(item.id, next);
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
    const wrote = agreement.linking;
    if (
      wrote === undefined ||
      agreement.link !== undefined ||
      kind.link === undefined ||
      lane(kind.type).rows.linkOf(item.properties) !== wrote
    )
      return agreement;
    const marked = mark(wrote);
    const next: Agreement = {
      ...agreement,
      vendor: { ...agreement.vendor, [kind.link]: marked },
      marfa: { ...agreement.marfa, [kind.link]: marked },
      link: wrote,
    };
    Reflect.deleteProperty(next, "linking");
    if (agreement.attempted !== undefined) {
      next.made = agreement.attempted;
      Reflect.deleteProperty(next, "attempted");
    }
    return next;
  };
  // What `carry` does with a row as it stands, before any side effect.
  const planOf = (
    spec: Spec,
    item: Item,
    agreement: Agreement,
  ):
    | { readonly skip: "foreign" }
    | {
        readonly skip: "cascade" | "cascaded" | "untold" | "held";
        readonly kind: Spec;
      }
    | Planned => {
    const kind = forRow(spec, item);
    if (kind.owned === false) return { skip: "foreign" };
    if (connector.onChange === undefined || !kind.twoWay)
      return { skip: "foreign" };
    // What changed before another row's trash took it waits for its restore.
    if (agreement.stateBy === "cascade") return { skip: "cascade", kind };
    if (item.state === "trashed" && cascaded(item))
      return { skip: "cascaded", kind };
    // A link on a row whose create sent got none back, that `setLink` did not
    // keep as its own, is not the connector's to use: nothing is carried by
    // it, and it is left alone, whoever put it there.
    if (
      kind.link !== undefined &&
      agreement.link === undefined &&
      agreement.attempted !== undefined &&
      item.state !== "trashed" &&
      lane(kind.type).rows.linkOf(item.properties) !== undefined
    )
      return { skip: "held", kind };
    // A trash of a row whose create sent got no link back carries no link
    // the row holds since, which a person may have typed.
    const unlinked =
      kind.link !== undefined &&
      agreement.link === undefined &&
      (lane(kind.type).rows.linkOf(item.properties) === undefined ||
        (item.state === "trashed" && agreement.attempted !== undefined));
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
      : current.state !== agreement.state
        ? current.state === "trashed"
          ? "trashed"
          : current.state === "archived"
            ? "archived"
            : "restored"
        : "updated";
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
      ...(moved !== undefined && { connections: moved.connections }),
      ...(agreement.refused !== undefined && {
        refused: agreement.refused.change,
      }),
      ...(changeKind === "created" && (await madeWith(kind, current.id))),
    };
    const unagreed = unagreedOf(kind, current, agreement);
    if (unagreed !== undefined) Object.assign(change, { unagreed });
    const placement = await connections.placementOf(current, kind, agreement);
    if (placement !== undefined) Object.assign(change, { placement });
    if (
      change.kind === "restored" ||
      (kind.fieldMap !== undefined &&
        kind.fieldMap.statusField() === undefined &&
        kind.outboundStatusField !== undefined)
    )
      return replayedStatus(kind, change, current, agreement, false);
    return change;
  };
  // The trash `carry` would send for a row this run, as it would send it;
  // none for one whose refusal stands, since that is not sent again. Reads
  // the row as the run's one batched lookup of the rows the log and waiting
  // agreements name left it: a row only a refusal names is not read, since
  // that refusal stands until the row changes, and the log then names it.
  // One trashed since waits for the next run's preflight.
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
    const change = await changeOf(plan, settled, [], undefined);
    if (refusalStands(change) || agreement.refused?.change === sending(change))
      return undefined;
    return change;
  };
  // Why a journaled write waits without replay, judged before its row is
  // read again.
  const replayHeld = (record: OutboundRecord): string | undefined => {
    const { item } = record.change;
    const declared = specs.get(item.type);
    if (declared === undefined || connector.onChange === undefined)
      return "its kind has no declared write handler";
    if (declared.off !== undefined) return declared.off;
    if (
      !record.acknowledged &&
      record.operation === "remake" &&
      connector.remake === undefined
    )
      return "its remake handler is no longer declared";
    const kind = forRow(declared, item);
    if (!kind.twoWay || kind.owned === false)
      return "its kind no longer has write authority";
    return undefined;
  };
  // Why a journaled write the vendor has not answered waits, judged on its
  // row as it is now.
  const replayUnproven = (
    { item, kind }: Change,
    live: Item | undefined,
  ): string | undefined => {
    const declared = specs.get(item.type);
    return (live === undefined && kind !== "purged") ||
      (live !== undefined &&
        (live.type !== item.type ||
          declared === undefined ||
          !forRow(declared, live).twoWay))
      ? "the current row does not prove write authority"
      : undefined;
  };
  // The purge of a row with an unanswered create or remake, as `onChange`
  // sees it: with when that write was first sent, so what it made can be
  // found.
  const purgeChange = (purge: Purge): Change => {
    const item: Item = { ...purge };
    Reflect.deleteProperty(item, "refused");
    const record = outbound.get(purge.id);
    const attempted = making(record) ? record?.agreement?.attempted : undefined;
    return {
      kind: "purged",
      item,
      changed: new Set(),
      ...(attempted !== undefined && { attempted }),
    };
  };
  // A person's trash of a row whose create or remake went unanswered, as
  // `onChange` sees it: with when that write was first sent, as for a trash
  // of a row whose create got no link.
  const trashOver = async (
    record: OutboundRecord,
    live: Item,
  ): Promise<Change> => {
    const kind = forRow(lane(live.type).spec, live);
    const agreement = store.get(live.id) ??
      record.agreement ?? { vendor: {}, marfa: {}, state: "active" };
    // A remake's first try is dropped from the agreement once its row
    // leaves active, so the journal's copy names it.
    const attempted = agreement.attempted ?? record.agreement?.attempted;
    return changeOf(
      {
        kind,
        // By the link its journal agreed: the row's own may be one a person
        // typed.
        current: linkedAs(kind, live, record.agreement?.link),
        changeKind: "trashed",
        unlinked: true,
      },
      attempted === undefined ? agreement : { ...agreement, attempted },
      [],
      undefined,
    );
  };
  // What replaying a journaled write sends, where a person's trash or purge
  // since overtook its create or remake: that trash or purge, or why it
  // waits. A refused create whose row is in the bin is carried as any
  // refused change is.
  const overtaken = async (
    record: OutboundRecord,
    live: Item | undefined,
  ): Promise<Change | string | undefined> => {
    if (!making(record)) return undefined;
    const { id, type } = record.change.item;
    if (live === undefined) {
      const purge = purged.get(id);
      return purge === undefined ? undefined : purgeChange(purge);
    }
    if (
      live.type !== type ||
      live.state !== "trashed" ||
      record.rejected !== undefined
    )
      return undefined;
    if (cascaded(live)) return "its row is in the bin with another row's trash";
    return trashOver(record, live);
  };
  // A row restored before the trash or purge that overtook its create or
  // remake was answered gets that write back with its own request, never
  // the step the trash or purge journaled since, such as a delete.
  const madeAgain = async (
    record: OutboundRecord,
    live: Item | undefined,
  ): Promise<void> => {
    const { original } = record;
    if (
      original === undefined ||
      record.acknowledged ||
      live?.type !== record.change.item.type ||
      live.state === "trashed"
    )
      return;
    const back: OutboundRecord = {
      ...record,
      token: original.token,
      request: original.request,
      baseline: original.baseline,
    };
    Reflect.deleteProperty(back, "original");
    Reflect.deleteProperty(back, "requestNotApplied");
    if (original.requestNotApplied === true) back.requestNotApplied = true;
    outbound.set(record.change.item.id, back);
    await saveOutbound();
  };
  // A conflicted copy is Marfa's own record of an edit that lost to another
  // writer's, not a new item, so it is left in Marfa for a person to resolve.
  // It stays unlinked and waiting, so every run looks again, and removing its
  // tag carries it. Its original is not named: a connector's key cannot read
  // the derived-from edge that joins them. A row gone since is left too. A row
  // whose create was already sent is never asked.
  const leftInMarfa = async (item: Item): Promise<boolean> => {
    const tags = await setup.marfa.tags(item.id);
    if (tags === undefined) return true;
    if (!tags.includes(conflictedCopyTag)) return false;
    raised.set(
      `conflicted-copy:${item.id}`,
      `${item.id} is tagged ${conflictedCopyTag}, which Marfa gives the copy it writes when two edits collide, so it is not created at the vendor: keep what you want from it in the original and put it in the bin, or remove the tag to have it created as a new item`,
    );
    return true;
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
    const changed = [
      ...(read?.tagged ?? []),
      ...[...(read?.rows ?? [])].flatMap(([id, seen]) => {
        const type = seen.frames.at(-1)?.item.type;
        const choice = type === undefined ? undefined : specs.get(type)?.tags;
        return type !== undefined &&
          choice !== undefined &&
          !seen.purged &&
          (typeof choice.tags === "object" || read?.resync === true)
          ? [[id, type] as const]
          : [];
      }),
    ];
    for (const [id, type] of changed) {
      if (due.has(id)) continue;
      const spec = specs.get(type);
      if (spec?.tags !== undefined && spec.off === undefined)
        due.set(id, { spec, quiet: false });
    }
    for (const id of waitingIds)
      if (!due.has(id) && store.get(id)?.tags?.due === true)
        due.set(id, { quiet: false });
    if (due.size === 0) return;
    await store.fetch([...due.keys()]);
    const sync = new TagSync({
      marfa: setup.marfa,
      store,
      keep: async (id) => {
        try {
          await store.flush([id], check);
          return true;
        } catch (error) {
          if (error instanceof AgreementBlocked) return false;
          throw error;
        }
      },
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
          : outbound.has(item.id)
            ? "later"
            : "yes",
      send: async (change) => {
        try {
          const answer = await invoke(change, "change", () =>
            callChange(change),
          );
          await finishOutbound(change.item.id);
          return { taken: true, answer: answer ?? undefined };
        } catch (error) {
          if (error instanceof Unreachable) {
            unreached(change.item.id, error);
            return { taken: false, why: "unreachable" };
          }
          if (error instanceof Refused || error instanceof Declined)
            return {
              taken: false,
              why: "refused",
              message: `the change to the tags of ${change.item.id} was not taken, so it is not sent again while it stands: ${logger.redact(error.message)}`,
            };
          throw error;
        }
      },
    });
    await sync.settleAll(due);
  };
  const carry = async (
    item: Item,
    agreement: Agreement,
  ): Promise<"unplaced" | undefined> => {
    if (recovered.has(item.id)) return;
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
      // Taken after the log was read: the log's frame will say the same.
      store.set(item.id, {
        ...agreement,
        state: "trashed",
        stateBy: "cascade",
        stateAt: item.updated_at,
      });
    }
    if (plan.skip === "untold") store.clear(item.id);
    if (plan.skip !== undefined) return;
    const { current, changeKind, unlinked } = plan;
    await finishPutBack(current);
    agreement = store.get(current.id) ?? agreement;
    if (
      changeKind === "created" &&
      agreement.attempted === undefined &&
      !outbound.has(current.id) &&
      (await leftInMarfa(current))
    )
      return;
    const carriable = watchedFields(kind).filter(
      (field) => !mirrors(kind, field, current.properties),
    );
    let changed =
      changeKind === "trashed"
        ? []
        : changedInMarfa(agreement, carriable, current.properties);
    if (changeKind !== "trashed") {
      const status = authorisedStatus(kind, current, agreement, changed);
      changed = status.changed;
      if (status.agreement !== agreement) {
        agreement = status.agreement;
        store.set(current.id, agreement);
      }
    }
    const moved =
      changeKind !== "trashed" &&
      kind.connections.size > 0 &&
      (changeKind === "created" ||
        agreement.waiting?.[connectionsKey] !== undefined)
        ? await connections.changes(
            current,
            kind,
            agreement,
            (await connections.edgesOf([current.id])).get(current.id)?.edges ??
              [],
            changeKind === "created",
          )
        : undefined;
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
      const binned =
        current.state === "trashed" &&
        connections
          .typesFrom(kind.type)
          .some((type) => connections.mirrored(kind, type));
      const left = Object.fromEntries(
        Object.entries(agreement.waiting ?? {}).filter(
          ([key]) =>
            key === connectKey ||
            mirrors(kind, key, current.properties) ||
            (binned && key === connectionsKey),
        ),
      );
      const next = withoutWaiting(agreement);
      Reflect.deleteProperty(next, "refused");
      Reflect.deleteProperty(next, "made");
      if (Object.keys(left).length > 0) next.waiting = left;
      store.set(current.id, settledConnections(next, moved));
      return;
    }
    if (
      hints !== undefined &&
      changeKind !== "created" &&
      (changed.length > 0 || connected) &&
      !rows.reached.has(current.id)
    ) {
      return;
    }
    const change = await changeOf(
      { kind, current, changeKind, unlinked },
      agreement,
      changed,
      connected ? moved : undefined,
    );
    if (!(await releaseRefused(change))) return;
    if (refusedBefore(current.id, agreement, change)) return;
    // A trash preflight did not see waits for the next run's.
    if (
      changeKind === "trashed" &&
      previewed !== undefined &&
      !previewed.has(current.id)
    )
      return;
    if (changeKind === "created") {
      // Kept before the vendor is asked, so a run that dies between its
      // answer and the link says so to the next.
      // The first try's time: a later one's would miss what the first made.
      store.set(current.id, {
        ...agreement,
        attempted: agreement.attempted ?? clock.now().toISOString(),
      });
      await store.flush([current.id]);
    }
    if (changeKind === "trashed" && spec.policy !== undefined) {
      const fresh = await currentItem(kind.type, current.id);
      if (fresh?.type !== kind.type) return;
      rows.adopt(fresh);
      // Preparation can yield while a person restores, adopts, or edits it.
      // Keep the observation waiting rather than send an obsolete trash.
      if (
        fresh.state !== "trashed" ||
        fresh.version !== current.version ||
        !forRow(spec, fresh).twoWay
      )
        return;
    }
    let answered: Entry | undefined;
    try {
      answered = await invoke(
        change,
        "change",
        () => callChange(change),
        moved,
      );
    } catch (error) {
      if (error instanceof Declined) {
        // The vendor holds none of a create's connections: they stay as
        // drawn, and are carried with the create once the row changes.
        await decline(
          kind,
          current,
          changed,
          error,
          connected && changeKind !== "created" ? moved : undefined,
        );
        return;
      }
      if (error instanceof Unreachable) {
        unreached(current.id, error);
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
    settle(kind, current, changeKind, changed, answered, moved);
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
      await rows.adoptAnswer(current.id, answered, new Set(changed), current);
    }
    await finishOutbound(current.id);
  };
  const settledConnections = (
    agreement: Agreement,
    moved: Carried | undefined,
  ): Agreement => {
    if (moved === undefined) return agreement;
    const next: Agreement = { ...agreement, connections: moved.agreed };
    if (moved.deferred) {
      next.waiting = {
        ...next.waiting,
        [connectionsKey]: clock.now().toISOString(),
      };
    }
    return next;
  };
  const answeredConnections = new Map<
    string,
    Readonly<Record<string, readonly Target[]>>
  >();
  const answeredBack = async (): Promise<void> => {
    if (answeredConnections.size === 0) return;
    const answers = new Map(answeredConnections);
    answeredConnections.clear();
    await connections.connect(answers, []);
  };
  const settle = (
    kind: Spec,
    item: Item,
    changeKind: ChangeKind,
    changed: readonly string[],
    answered: Entry | undefined,
    moved: Carried | undefined,
    capturedBase?: Agreement,
  ): void => {
    pushed += 1;
    if (answered?.connections !== undefined && item.state !== "trashed") {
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
    // A vendor makes a row live; a state beside the create is carried next.
    const later = changeKind === "created" && item.state !== "active";
    const next = carried({
      fields: kind.fields,
      agreement: base,
      properties: item.properties,
      state: later ? "active" : agreedState(item.state),
      changed,
      answered,
    });
    if (base?.paired !== undefined) next.paired = { ...base.paired };
    const field = kind.fieldMap?.statusField() ?? kind.statusField;
    if (field !== undefined && base?.paired !== undefined) {
      const previous = base.paired;
      // Answers are partial. Only a reported word or clear is an observation.
      const observation = answered?.properties[field];
      if (changed.includes(field)) {
        const sent = literalOf(item.properties, field);
        const vendor =
          observation === null ||
          (typeof observation === "string" &&
            (kind.fieldMap?.declaresOwn(observation) ??
              kind.statusWords?.has(observation) ??
              true))
            ? observation
            : previous.vendor;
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
        // Adoption compares the reported value with the agreement before the answer.
        const known = base.vendor[field];
        if (known === undefined) Reflect.deleteProperty(next.vendor, field);
        else next.vendor[field] = known;
      }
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
        if (mirrors(kind, field, item.properties) && since !== undefined) {
          waiting[field] = since;
        }
      }
    }
    store.set(
      item.id,
      settledConnections(
        {
          ...next,
          ...(base?.connections !== undefined && {
            connections: base.connections,
          }),
          ...(base?.pending !== undefined && { pending: base.pending }),
          ...(base?.file !== undefined && { file: base.file }),
          ...(Object.keys(waiting).length > 0 && { waiting }),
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

  // The tags a create or remake sent, as far as the vendor's answer took
  // them.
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
  const completeIntent = async (record: OutboundRecord): Promise<void> => {
    const change = restoreChange(record.superseding ?? record.change);
    const id = change.item.id;
    const { spec, rows } = lane(change.item.type);
    const kind = forRow(spec, change.item);
    if (change.kind === "purged") {
      await settlePurge(kind, change.item, record.answer);
      purged.delete(id);
      pushed += 1;
    } else if (record.superseding !== undefined) {
      const live = await currentItem(change.item.type, id);
      if (live !== undefined) {
        rows.adopt(live);
        settle(kind, change.item, "trashed", [], record.answer, undefined);
        // Restored while the vendor was asked: the restore waits to carry.
        const agreed = store.get(id);
        if (agreed !== undefined && live.state !== agreed.state)
          store.set(id, {
            ...agreed,
            waiting: { ...agreed.waiting, [stateKey]: live.updated_at },
          });
      }
    } else {
      let live = await currentItem(change.item.type, id);
      if (live !== undefined) {
        rows.adopt(live);
        // The create's link is confirmed separately from the captured values.
        const linked =
          record.confirmationAgreement?.link ?? store.get(id)?.link;
        const base: Agreement = {
          vendor: {},
          marfa: {},
          state: "active",
          ...record.agreement,
          ...(linked !== undefined && { link: linked }),
        };
        if (kind.link !== undefined && linked !== undefined) {
          base.vendor = { ...base.vendor, [kind.link]: mark(linked) };
          base.marfa = { ...base.marfa, [kind.link]: mark(linked) };
        }
        const sent =
          record.operation === "remake"
            ? new Set(
                watchedFields(kind).filter(
                  (field) =>
                    field !== kind.outboundStatusField ||
                    change.changed.has(field),
                ),
              )
            : change.changed;
        settle(
          kind,
          change.item,
          change.kind,
          [...sent],
          record.answer,
          record.moved,
          base,
        );
        if (record.answer !== undefined && live.state !== "trashed") {
          await rows.adoptAnswer(id, record.answer, sent, change.item, true);
          live = rows.known(id) ?? live;
        }
        const agreed = store.get(id);
        if (agreed === undefined)
          throw new Error("outbound settlement has no agreement");
        const waiting =
          noteWaiting(
            agreed,
            watchedFields(kind),
            live.properties,
            live.updated_at,
          ) ?? {};
        if (live.state !== agreed.state) waiting[stateKey] = live.updated_at;
        const settled: Agreement = {
          ...agreed,
          ...(Object.keys(waiting).length > 0 && { waiting }),
        };
        store.set(
          id,
          record.operation === "remake" || change.kind === "created"
            ? madeAgreement(id, settled, change, record.answer)
            : settled,
        );
      }
    }
    await finishOutbound(id);
    refusedOutbound.delete(id);
  };
  const settling: Settling = {
    active: (type) =>
      unscoped(async () => {
        const { rows, spec } = lane(type);
        if (spec.off !== undefined) return undefined;
        const found = await heldRows(type, { state: "active" });
        const keys = new Set(
          found.flatMap((row) => {
            const key =
              spec.link === undefined
                ? row.source_id
                : rows.linkOf(row.properties);
            return typeof key === "string" ? [key] : [];
          }),
        );
        return { keys, total: found.length };
      }),
    save: () => unscoped(saveOutbound),
    write: (type, keys) => unscoped(() => lane(type).rows.archive(keys)),
  };

  try {
    if (loaded === undefined) throw failure;
    // Kept before any tag agreement is made under a changed choice.
    if (tagChoicesMoved) await unscoped(saveOutbound);
    // A batch of archives an earlier run released and a stop cut short is
    // finished before this run writes anything else.
    await holds.finish(settling);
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
      const endpoints = whole
        ? await bookkeeping(
            "endpoints-unread",
            "the inbound endpoints could not be read, so whether one is live is not known",
            () => setup.marfa.endpoints(setup.connectorId),
          )
        : undefined;
      if (
        endpoints !== undefined &&
        !endpoints.some((endpoint) => endpoint.retired_at === null)
      ) {
        raised.set(
          "no-endpoint",
          `no inbound endpoint is live, so nothing reaches this connector but its schedule; make one with \`marfa connectors endpoints create ${setup.connectorId}\``,
        );
      }
    }
    if (!whole && connector.inbound === undefined) hints = new Map();
    // A type the cursor did not follow, such as a kind just turned on or
    // moved to another target, is compared whole with what was agreed.
    const following =
      stored.watched === undefined ||
      watched.every((type) => stored.watched?.includes(type) === true);
    const cursor = following ? stored.cursor : undefined;
    read = await new Watch(
      setup.marfa,
      watching,
      cursor,
      setup.signal,
      endsOf(connector.connections ?? []),
    ).read();
    if (read.resync && cursor !== undefined) {
      raised.set(
        "resync",
        "the log no longer holds the cursor, so every row of the connector's types was compared with what was last agreed",
      );
    }
    if (read.incomplete !== undefined) {
      logger.warn(`${read.incomplete}; the rest of the log is read next run`);
    }
    if (
      twoWay &&
      (read.incomplete !== undefined ||
        (connector.preflight !== undefined &&
          read.resync &&
          cursor !== undefined))
    )
      throw new Error(
        "outbound mutations are blocked because the complete watch inventory is unavailable",
      );
    if (read.resync && read.incomplete === undefined) {
      // Every row of the connector's types is in hand: one not among them
      // was purged unseen, and each still relinked is found again below.
      for (const id of relinked.keys()) {
        if (!read.rows.has(id)) relinked.delete(id);
      }
    }
    waitingIds = await store.waiting(setup.signal);
    await store.fetch([
      ...read.rows.keys(),
      ...read.connected.keys(),
      ...waitingIds,
      ...outbound.keys(),
    ]);
    const connected = new Map(read.connected);
    const left = await connections.leftBehind(read.updated);
    for (const [id, since] of left) {
      if (!connected.has(id)) connected.set(id, since);
    }
    for (const record of outbound.values()) {
      const change = restoreChange(record.change);
      if (record.rejected !== undefined)
        refusedOutbound.set(change.item.id, {
          change,
          reason: record.rejected,
        });
    }
    await fetchRows([
      ...connected.keys(),
      ...[...read.rows].filter(([, seen]) => !seen.purged).map(([id]) => id),
      ...waitingIds,
    ]);
    const order = new Set<string>();
    for (const [id, seen] of read.rows) {
      const last = seen.frames.at(-1)?.item;
      if (last === undefined) continue;
      const { spec, rows } = lane(last.type);
      const kind = forRow(spec, last);
      if (kind.owned === false) continue;
      const agreement = store.get(id);
      if (seen.purged) {
        // The instance drops a purged row's agreement and keeps its
        // keys as tombstones, named as the log last showed the row.
        const agreed = relinked.get(id);
        relinked.delete(id);
        const own = rows.linkOf(last.properties);
        const pending = outbound.get(id);
        const keep =
          kind.policy !== undefined || connector.preflight !== undefined;
        if (kind.twoWay && making(pending)) {
          // Remembered beside the unanswered create or remake it overtakes,
          // so that write can be settled, by the link its journal agreed:
          // the row's own may be one a person typed.
          const refused = purged.get(id)?.refused;
          purged.set(id, {
            ...purgeOf(last, kind.link, pending?.agreement?.link, keep),
            ...(refused !== undefined && { refused }),
          });
        } else if (
          kind.twoWay &&
          kind.link !== undefined &&
          own !== undefined &&
          !cascaded(last)
        ) {
          const link =
            agreed !== undefined
              ? agreed.link
              : overflowed
                ? undefined
                : vouched(kind, seen);
          if (link === undefined) {
            raised.set(
              `purge-unvouched:${id}`,
              `the purge of ${id} is not carried, since its link may have been changed in Marfa since the vendor last had it`,
            );
          } else {
            const refused = purged.get(id)?.refused;
            purged.set(id, {
              ...purgeOf(last, kind.link, link, keep),
              ...(refused !== undefined && { refused }),
            });
          }
        }
        continue;
      }
      if (agreement === undefined) {
        const unlinked =
          kind.link !== undefined && rows.linkOf(last.properties) === undefined;
        if (kind.twoWay && unlinked && last.state === "active") {
          store.set(id, {
            vendor: {},
            marfa: {},
            state: "active",
            waiting: {
              [createKey]: seen.frames[0]?.item.updated_at ?? last.updated_at,
            },
          });
          order.add(id);
        } else if (kind.twoWay && !unlinked) {
          unagreed += 1;
        }
        continue;
      }
      // Kept before the cursor passes the frames, so a put-back that fails
      // later in the run loses nothing a purge needs.
      if (kind.twoWay && rows.linkOf(last.properties) !== agreement.link) {
        keepAgreedLink(kind, last, agreement);
      }
      const observed = observe(spec, seen, agreement);
      own += observed.own;
      const next = observed.next;
      // A remake's first try holds only while its restore does.
      if (next.link !== undefined && last.state !== "active") {
        Reflect.deleteProperty(next, "attempted");
      }
      store.set(id, next);
      if (carriable(next.waiting)) order.add(id);
    }
    // Every row is in hand after a whole read of the log: past the cap only
    // where this one's rows overflowed it again.
    if (read.resync && read.incomplete === undefined) overflowed = overflowing;
    // Not the connector's to carry: a row nothing was agreed for, or one whose
    // connections are what was agreed, as the kit's own writes leave them.
    const edges = await connections.edgesOf(
      [...connected.keys()].filter((id) => store.get(id) !== undefined),
    );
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
    if (unagreed > 0) {
      raised.set(
        "unagreed",
        `${String(unagreed)} ${unagreed === 1 ? "row" : "rows"} the log named ${unagreed === 1 ? "has" : "have"} nothing agreed with the vendor yet, so nothing is carried for ${unagreed === 1 ? "it" : "them"} until the vendor next sends ${unagreed === 1 ? "it" : "them"}`,
      );
    }
    // Everything the log named is noted; the cursor passes it once the final
    // flush keeps that on the instance.
    if (connector.preflight !== undefined) {
      const inventory = new Map<string, Change>();
      for (const purge of purged.values()) {
        const item = { ...purge };
        Reflect.deleteProperty(item, "refused");
        inventory.set(item.id, { kind: "purged", item, changed: new Set() });
      }
      for (const seen of read.rows.values()) {
        const item = seen.frames.at(-1)?.item;
        if (seen.purged && item !== undefined)
          inventory.set(item.id, { kind: "purged", item, changed: new Set() });
      }
      for (const [id, purge] of purged)
        if (making(outbound.get(id))) inventory.set(id, purgeChange(purge));
      for (const pending of outbound.values())
        if (pending.change.kind === "purged")
          inventory.set(pending.change.item.id, restoreChange(pending.change));
      const trashes = new Map<string, Change>();
      // Journaled trashes the replay would send, and the trashes that
      // overtake an unanswered create or remake: not refused, since a refused
      // change is carried again, nor answered, since only settling remains.
      const replayed = [...outbound.values()].filter(
        (record) =>
          (record.change.kind === "trashed" || making(record)) &&
          record.rejected === undefined &&
          !record.acknowledged &&
          !inventory.has(record.change.item.id) &&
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
        const over = making(record)
          ? await overtaken(record, found)
          : restoreChange(record.change);
        if (over === undefined) await madeAgain(record, found);
        if (typeof over !== "object" || over.kind !== "trashed") continue;
        if (replayUnproven(over, found) !== undefined) continue;
        if (making(record) && store.get(id)?.refused?.change === sending(over))
          continue;
        trashes.set(id, over);
      }
      // A journaled change is replayed, not carried, unless it was refused
      // and its replay is not held.
      const carried = [
        ...new Set([...order, ...refusedOutbound.keys()]),
      ].filter((id) => {
        if (inventory.has(id)) return false;
        const record = outbound.get(id);
        return (
          record === undefined ||
          (record.rejected !== undefined && replayHeld(record) === undefined)
        );
      });
      for (const id of carried) {
        const trash = await trashOf(id);
        if (trash !== undefined) trashes.set(id, trash);
      }
      previewed = new Set(trashes.keys());
      check();
      preflighting = true;
      try {
        await connector.preflight(
          {
            purges: structuredClone([...inventory.values()]),
            trashes: structuredClone([...trashes.values()]),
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
      await saveOutbound();
    }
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
          error,
          own && change.kind !== "created" && record.operation !== "remake"
            ? record.moved
            : undefined,
        );
      }
      await finishOutbound(id);
    };
    for (const record of [...outbound.values()]) {
      const captured = restoreChange(record.change);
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
        continue;
      }
      const live = record.acknowledged
        ? undefined
        : await currentItem(captured.item.type, id);
      const over = record.acknowledged
        ? undefined
        : await overtaken(record, live);
      if (typeof over === "string") {
        suspend(over);
        continue;
      }
      if (over === undefined) await madeAgain(record, live);
      // The person's trash or purge since, sent in the create's place.
      const change = over ?? captured;
      if (over === undefined && refusedOutbound.has(id)) {
        if (live?.type === captured.item.type) {
          lane(live.type).rows.adopt(live);
          recovered.delete(id);
          order.add(id);
        }
        continue;
      }
      const refusal = purged.get(id)?.refused;
      if (
        !record.acknowledged &&
        change.kind === "purged" &&
        refusal !== undefined &&
        ((refusal.count ?? 0) >= purgeRefusalLimit ||
          clock.now().getTime() - Date.parse(refusal.at) < purgeAgainMs)
      ) {
        purgeRefusedOf(id, refusal.reason);
        continue;
      }
      const agreement = store.get(id);
      if (
        over !== undefined &&
        agreement !== undefined &&
        refusedBefore(id, agreement, over)
      )
        continue;
      try {
        if (!record.acknowledged) {
          const unproven = replayUnproven(change, live);
          if (unproven !== undefined) {
            suspend(unproven);
            continue;
          }
          // Its row may have changed since preflight left it out.
          if (
            change.kind === "trashed" &&
            previewed !== undefined &&
            !previewed.has(id)
          ) {
            suspend("preflight has not seen it");
            continue;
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
              continue;
            }
          } else {
            const remake = record.operation === "remake";
            let sending = change;
            if (
              live !== undefined &&
              change.kind !== "trashed" &&
              change.kind !== "purged"
            ) {
              const spec = lane(change.item.type).spec;
              const base = store.get(id) ??
                record.agreement ?? { vendor: {}, marfa: {}, state: "active" };
              let current = live;
              for (let attempt = 0; ; attempt += 1) {
                const unproven = replayUnproven(change, current);
                if (unproven !== undefined || current.state !== live.state) {
                  suspend(unproven ?? "the row changed state during replay");
                  break;
                }
                sending = replayedStatus(
                  forRow(spec, current),
                  change,
                  current,
                  base,
                  remake,
                );
                if (!(await commitReplay(sending))) break;
                if (attempt > 0) {
                  suspend("the status changed again while saving the retry");
                  break;
                }
                const fresh = await currentItem(change.item.type, id);
                if (fresh === undefined) {
                  suspend("the row is no longer available");
                  break;
                }
                current = fresh;
              }
              if (suspendedOutbound.has(id)) continue;
            }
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
        if (error instanceof Unreachable) {
          unreached(id, error);
          continue;
        }
        if (error instanceof Refused && change.kind !== "purged")
          refuse(id, change, error);
        if (error instanceof Refused && change.kind === "purged") {
          purged.set(id, {
            ...change.item,
            refused: {
              at: clock.now().toISOString(),
              reason: capBytes(logger.redact(error.message), reasonBytes),
              count: (refusal?.count ?? 0) + 1,
            },
          });
        }
        if (error instanceof Declined) {
          await declineReplay(record, change, live, over === undefined, error);
          continue;
        }
        if (error instanceof Refused) {
          raised.set(`outbound-pending:${id}`, error.message);
          continue;
        }
        throw error;
      }
      const confirmed = outbound.get(id);
      if (confirmed === undefined)
        throw new Error("pending outbound intent disappeared");
      await completeIntent(confirmed);
    }
    await putBack(order);
    if (hints !== undefined) hints = await withWaiting(hints, order);

    const done = new Set<string>();
    if (twoWay) {
      // Whether each row offered to remake was made again ("made"), kept by
      // a vendor that still has it ("kept"), or waits for a later run.
      const outcomes = new Map<string, "made" | "kept" | "waits">();
      const offerRemake = async (
        kind: Spec,
        item: Item,
        agreement: Agreement,
        cascade: boolean,
      ): Promise<"made" | "kept" | "waits"> => {
        const id = item.id;
        if (setup.fenced?.() === true || setup.signal.aborted) {
          throw new Stopped();
        }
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
        const edited = changedInMarfa(
          agreement,
          watchedFields(kind).filter(
            (field) => !mirrors(kind, field, item.properties),
          ),
          item.properties,
        );
        const handedTags = await madeWith(kind, id);
        const change = replayedStatus(
          kind,
          {
            kind: "restored",
            item,
            changed: new Set(edited),
            ...(Object.keys(handed).length > 0 && { connections: handed }),
            ...(cascade
              ? { was: "trashed" as const }
              : agreement.state !== "active" && { was: agreement.state }),
            ...(agreement.attempted !== undefined && {
              attempted: agreement.attempted,
            }),
            ...(agreement.refused !== undefined && {
              refused: agreement.refused.change,
            }),
            ...handedTags,
          },
          item,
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
        if (!(await releaseRefused(change))) return "waits";
        if (refusedBefore(id, agreement, change)) return "waits";
        store.set(id, {
          ...agreement,
          attempted: agreement.attempted ?? clock.now().toISOString(),
        });
        await store.flush([id]);
        let remade: boolean;
        try {
          remade = await invoke(change, "remake", () => callRemake(change));
        } catch (error) {
          if (error instanceof Declined) {
            await decline(kind, item, [...change.changed], error);
            // Back from another row's trash, a declined remake only returns it.
            if (cascade) returned(id);
          } else if (error instanceof Unreachable) unreached(id, error);
          else if (error instanceof Refused) refuse(id, change, error);
          else throw error;
          return "waits";
        }
        const pending = outbound.get(id);
        if (pending !== undefined) {
          await completeIntent(pending);
          return "made";
        }
        if (!remade) {
          const kept = { ...(store.get(id) ?? agreement) };
          Reflect.deleteProperty(kept, "attempted");
          store.set(id, kept);
          // Not carried as a restore: the vendor never had its trash.
          if (cascade) returned(id);
          await finishOutbound(id);
          return "kept";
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
        let paired = agreement.paired;
        if (status !== undefined && paired !== undefined) {
          if (change.changed.has(status)) {
            const literal = literalOf(change.item.properties, status);
            paired = { ...paired, row: literal, base: literal };
            Reflect.deleteProperty(paired, "choice");
          } else {
            const prior = agreement.vendor[status];
            if (prior === undefined) Reflect.deleteProperty(vendor, status);
            else vendor[status] = prior;
          }
        }
        const next: Agreement = {
          vendor,
          marfa: side,
          ...(paired !== undefined && { paired }),
          state: "active",
          ...(linked !== undefined && { link: linked }),
          ...(agreement.file !== undefined && { file: agreement.file }),
          ...(kind.connections.size > 0 && {
            // A two-way type handed to the remake is carried again after
            // the read, since a remake answers nothing of where it put it.
            connections: Object.fromEntries(
              [...kind.connections].map((type) => [
                type,
                placing.has(type) ? (placed?.agreed[type] ?? []) : [],
              ]),
            ),
            waiting: { [connectionsKey]: clock.now().toISOString() },
          }),
        };
        store.set(id, madeAgreement(id, next, change, undefined));
        await finishOutbound(id);
        return "made";
      };
      // A row out of another row's trash goes back to active, carrying
      // nothing either way.
      const returned = (id: string): void => {
        const agreement = store.get(id);
        if (agreement === undefined) return;
        const back: Agreement = { ...agreement, state: "active" };
        Reflect.deleteProperty(back, "stateBy");
        Reflect.deleteProperty(back, "stateAt");
        const waiting = { ...agreement.waiting };
        Reflect.deleteProperty(waiting, stateKey);
        Reflect.deleteProperty(back, "waiting");
        if (Object.keys(waiting).length > 0) back.waiting = waiting;
        store.set(id, back);
      };
      // Rows back from another row's trash, offered after the rows above
      // them, since the vendor's own cascade may have deleted them too.
      const cascaded: string[] = [];
      const creating = new Set<string>();
      // An untold or restored-but-vendor-lost row is made there before
      // the vendor is read, so failing before it links makes no twin.
      const unplaced: string[] = [];
      for (const id of order) {
        if (recovered.has(id)) continue;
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
    // a scoped reader can safely rescan their rows. Ownership leaves only on ACK.
    try {
      check();
      await store.flush(undefined, check);
      check();
    } catch (error) {
      phase.failedPrerequisite = true;
      throw error;
    }
    checkVendorRetry();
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
      waitingIds.filter(
        (id) => store.get(id)?.waiting?.[connectKey] !== undefined,
      ),
      incoming,
    );
    if (twoWay) {
      for (const { rows } of lanes.values()) {
        for (const id of rows.marked) order.add(id);
      }
      for (const id of order) {
        if (done.has(id)) continue;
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
      for (const { refused, ...item } of purged.values()) {
        if (recovered.has(item.id)) continue;
        const spec = specs.get(item.type);
        if (spec !== undefined && !forRow(spec, item).twoWay) {
          raised.set(
            `purge-pending:${item.id}`,
            spec.off === undefined
              ? `the purge of ${item.id} is retained while its kind has no write authority`
              : `the purge of ${item.id} is retained while ${spec.off}`,
          );
          continue;
        }
        if (setup.fenced?.() === true || setup.signal.aborted) {
          throw new Stopped();
        }
        if (
          refused !== undefined &&
          clock.now().getTime() - Date.parse(refused.at) < purgeAgainMs
        ) {
          purgeRefusedOf(item.id, refused.reason);
          continue;
        }
        if (!specs.has(item.type)) {
          raised.set(
            `purge-undeclared:${item.id}`,
            `the purge of ${item.id} is not carried, since the connector no longer declares ${item.type}`,
          );
          continue;
        }
        let answered: Entry | undefined;
        try {
          const change: Change = { kind: "purged", item, changed: new Set() };
          answered = await invoke(change, "change", () => callChange(change));
        } catch (error) {
          if (error instanceof Declined) {
            raised.set(`declined:${item.id}`, error.message);
            purged.delete(item.id);
          } else if (error instanceof Unreachable) {
            unreached(item.id, error);
            purged.set(item.id, {
              ...item,
              ...(refused !== undefined && { refused }),
            });
          } else if (error instanceof Refused) {
            const said = logger.redact(error.message);
            const count =
              (refused === undefined ? 0 : (refused.count ?? 1)) + 1;
            if (count >= purgeRefusalLimit && !outbound.has(item.id)) {
              purged.delete(item.id);
              raised.set(
                `purge-given-up:${item.id}`,
                `the purge of ${item.id} was refused ${String(count)} times, so it is given up and the vendor may still hold the row: ${said}`,
              );
            } else {
              purgeRefusedOf(item.id, said);
              purged.set(item.id, {
                ...item,
                refused: {
                  at: clock.now().toISOString(),
                  reason: capBytes(said, reasonBytes),
                  count,
                },
              });
            }
          } else throw error;
          continue;
        }
        const intent = outbound.get(item.id);
        if (intent !== undefined) {
          await completeIntent(intent);
          continue;
        }
        pushed += 1;
        await settlePurge(lane(item.type).spec, item, answered);
        purged.delete(item.id);
        await finishOutbound(item.id);
      }
    }
    await settleTags();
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
    await store.flush();
  } catch (error) {
    flushed = false;
    failure ??= error;
    logger.warn(
      `what the two sides agreed on could not be kept: ${describe(error)}`,
    );
  }
  const pastLog = recorded && flushed && read?.cursor !== undefined;

  const all = [...lanes.values()].map(({ rows }) => rows);
  const seeded = all.reduce((sum, rows) => sum + rows.seeded, 0);
  const held = all.reduce((sum, rows) => sum + rows.held, 0);
  for (const id of store.oversized) {
    raised.set(
      `oversized:${id}`,
      `what was agreed for ${id} outgrew the instance's cap and remains pending, so vendor progress cannot advance`,
    );
  }
  for (const [scope, { message, ids }] of waiting) {
    raised.set(
      `unreachable-in:${scope}`,
      `${String(ids.size)} ${ids.size === 1 ? "change waits" : "changes wait"}: ${message}`,
    );
  }
  const remembered = all.reduce((sum, rows) => sum + rows.remembered, 0);
  if (remembered > 0) {
    raised.set(
      "remembered",
      `${String(remembered)} ${remembered === 1 ? "entry names a row" : "entries name rows"} purged in Marfa and unchanged at the vendor since, so ${remembered === 1 ? "it is" : "they are"} not written back`,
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
  for (const record of acknowledged.inbound ?? []) {
    raised.set(
      `inbound:${identityKey(record.identity.type, record.identity.sourceId)}`,
      `the server refused ${record.identity.type} ${record.identity.sourceId}: ${record.code}, ${record.reason}; durable retry intent waits`,
    );
  }
  // A full journal stands until its scope commits, whether or not this run
  // reached the scope.
  for (const [key, message] of Object.entries(acknowledged.conditions)) {
    if (key.startsWith(journalFull) && !roomProven.has(key) && !raised.has(key))
      raised.set(key, message);
  }
  const keptPurges = keepPurges(true);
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
  const cleared: string[] = [];
  for (const [key, message] of Object.entries(acknowledged.conditions)) {
    const now = redacted.get(key);
    if (now !== undefined) standing.set(key, now);
    else if (
      clears &&
      !skippedKeys.has(key) &&
      !skippedBatches.some(
        ({ prefixes, exceptKeys }) =>
          !exceptKeys.has(key) &&
          prefixes.some((prefix) => key.startsWith(prefix)),
      )
    )
      cleared.push(message);
    else standing.set(key, message);
  }
  for (const message of standing.values()) logger.warn(message);

  const landed =
    failure === undefined &&
    held === 0 &&
    (acknowledged.inbound ?? []).length === 0;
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
  const shown = fitting(tallied(marking ? taken.length : 0), standing);
  let saved = false;
  // A state that could not be read is not written over with nothing.
  if (
    loaded !== undefined &&
    !fenced &&
    !phase.uncertainState &&
    !phase.failedPrerequisite &&
    !phase.unfinishedOperations
  ) {
    try {
      await store.save({
        ...statusRecovery,
        ...holds.kept(),
        ...(ownKeys.length > 0 && { ownKeys }),
        ...(outboundRetryAt !== undefined && { outboundRetryAt }),
        ...(outbound.size > 0 && { outbound: [...outbound.values()] }),
        ...(acknowledged.inbound !== undefined && {
          inbound: acknowledged.inbound,
        }),
        state: landed ? draft : acknowledged.state,
        conditions: Object.fromEntries(
          [
            ...[...standing].filter(([key]) => !shown.has(key)),
            ...[...standing].filter(([key]) => shown.has(key)),
          ].slice(0, keptConditions),
        ),
        ...(pastLog && read?.cursor !== undefined
          ? { cursor: read.cursor, watched }
          : {
              ...(acknowledged.cursor !== undefined && {
                cursor: acknowledged.cursor,
              }),
              ...(acknowledged.watched !== undefined && {
                watched: acknowledged.watched,
              }),
            }),
        ...(keptMapping !== undefined && { mapping: keptMapping }),
        ...(keptLanded !== undefined && { landed: keptLanded }),
        ...(keptLandedUnder !== undefined && {
          landedUnder: keptLandedUnder,
        }),
        ...(Object.keys(tagChoices).length > 0 && { tagChoices }),
        ...(keptPurges.length > 0 && { purges: keptPurges }),
        ...((relinked.size > 0 || overflowed) && {
          relinked: {
            rows: Object.fromEntries(relinked),
            ...(overflowed && { overflowed: true as const }),
          },
        }),
      });
      saved = true;
    } catch (error) {
      failure ??= new Error(
        `the connector's state could not be kept, so the next run starts from the state last kept: ${describe(error)}`,
        { cause: error },
      );
    }
  }
  if (saved) {
    for (const message of cleared) {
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
    try {
      await setup.marfa.report(setup.connectorId, {
        outcome: failure === undefined ? "succeeded" : "failed",
        started_at: startedAt.toISOString(),
        finished_at: finishedAt.toISOString(),
        summary: cap(logger.redact(summarize(counts, standing, shown))),
        ...(setup.requested !== undefined && {
          run_requested_at: setup.requested,
        }),
        ...(failure !== undefined && {
          error: cap(logger.redact(describe(failure))),
        }),
      });
    } catch (error) {
      logger.warn(`the run could not be reported: ${describe(error)}`);
    }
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
    settled,
    cursor: pastLog && saved ? read?.cursor : acknowledged.cursor,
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
  const specs = specsOf(setup.connector, setup.values, setup.narrowed, plan);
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
  const store = new Store(setup.marfa, setup.connectorId, setup.process);
  await store.fetch([...read.rows.keys(), ...read.connected.keys()]);
  const waiting = [...read.rows].some(([id, seen]) => {
    const last = seen.frames.at(-1)?.item;
    const declared = last === undefined ? undefined : specs.get(last.type);
    if (last === undefined || declared === undefined) return false;
    const spec = forRow(declared, last);
    if (spec.owned === false) return false;
    if (seen.purged) {
      if (!spec.twoWay) return false;
      const link =
        spec.link === undefined ? undefined : last.properties[spec.link];
      return !cascaded(last) && typeof link === "string" && link !== "";
    }
    const agreement = store.get(id);
    if (agreement === undefined) return spec.twoWay && last.state === "active";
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
  for (const { item, edges } of connected.values()) {
    const declared = specs.get(item.type);
    const spec = declared === undefined ? undefined : forRow(declared, item);
    if (spec?.twoWay !== true) continue;
    const agreed = store.get(item.id)?.connections ?? {};
    for (const type of spec.connections) {
      const list = agreed[type];
      if (list === undefined) continue;
      const was = new Set(list);
      const now = new Set(
        edges
          .filter((edge) => edge.edge_type === type)
          .map((edge) => edge.to_id),
      );
      for (const target of now)
        if (!was.has(target)) added.push([type, target]);
      for (const target of was) if (!now.has(target)) removed.push(target);
    }
  }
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
