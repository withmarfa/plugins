import {
  agreementIn,
  type Agreement,
  type Newer,
  type StoredAgreement,
} from "./agreement.js";
import type { Carried } from "./connections.js";
import type {
  Change,
  Connected,
  Entry,
  Item,
  JsonValue,
  OutboundIntent,
} from "./define.js";
import type { RefusedPurge } from "./store.js";
import { checkedJson, digest } from "./inbound-retry.js";

// A record may name no `moved` and no `position`, and its token covers exactly
// what it holds: a capture leaves out both where empty, and reading fills them
// in, never the record.
export type JournaledConnected = Omit<Connected, "added" | "moved"> & {
  readonly added: readonly (Item & { readonly position?: number | null })[];
  readonly moved?: Connected["moved"];
};

export type JournaledCarried = Omit<Carried, "connections"> & {
  readonly connections: Readonly<Record<string, JournaledConnected>>;
};

type CapturedChange = Omit<Change, "changed" | "unagreed" | "connections"> & {
  changed: string[];
  unagreed?: string[];
  connections?: Readonly<Record<string, JournaledConnected>>;
};

export function readConnected(connected: JournaledConnected): Connected {
  return {
    ...connected,
    added: connected.added.map((row) => ({
      ...row,
      position: row.position ?? null,
    })),
    moved: connected.moved ?? [],
  };
}

export interface OutboundRecord {
  token: string;
  change: CapturedChange;
  request: JsonValue;
  baseline: JsonValue;
  agreement?: StoredAgreement;
  moved?: JournaledCarried;
  operation: "change" | "remake";
  acknowledged: boolean;
  rejected?: string;
  // Of the step last sent alone.
  requestNotApplied?: true;
  // An earlier step may have landed.
  advanced?: true;
  answer?: Entry;
  confirmationAgreement?: StoredAgreement;
  superseding?: CapturedChange;
  // The unanswered create's or remake's own step, kept once a trash or purge
  // that overtook it advanced the intent, and handed back if the row is
  // restored first.
  original?: OriginalStep;
  // The purge of the row that waits, made again from this record.
  purged?: PurgeMark;
}

export const agreedIn = (
  record: OutboundRecord | undefined,
): Agreement | undefined => record?.agreement && agreementIn(record.agreement);

export const tookNone = (record: OutboundRecord): boolean =>
  record.requestNotApplied === true && record.advanced !== true;

export interface PurgeMark {
  // The link the purge goes by where the record names another, `null` where it
  // goes by none.
  link?: string | null;
  refused?: RefusedPurge;
  checked?: true;
  held?: true;
}

export interface OriginalStep {
  token: string;
  request: JsonValue;
  baseline: JsonValue;
  requestNotApplied?: true;
}

// What `keepBeforeTrash` kept stays in the row's agreement in Marfa alone: the
// state that holds the journal has no room for one a row.
export function withoutKept<
  Holds extends { beforeTrash?: JsonValue; newer?: Newer },
>(holds: Holds): Holds {
  const left = { ...holds };
  Reflect.deleteProperty(left, "beforeTrash");
  Reflect.deleteProperty(left, "newer");
  return left;
}

export function captureChange(change: Change): CapturedChange {
  const { changed, unagreed, connections, ...rest } = withoutKept(change);
  return JSON.parse(
    JSON.stringify({
      ...rest,
      changed: [...changed],
      ...(unagreed !== undefined && { unagreed: [...unagreed] }),
      ...(connections !== undefined && {
        connections: Object.fromEntries(
          Object.entries(connections).map(
            ([type, { added, moved, ...was }]) => [
              type,
              {
                ...was,
                added: added.map(({ position, ...row }) =>
                  position === null ? row : { ...row, position },
                ),
                ...(moved.length > 0 && { moved }),
              },
            ],
          ),
        ),
      }),
    }),
  ) as CapturedChange;
}

export function restoreChange(
  change: CapturedChange,
  beforeTrash?: JsonValue,
): Change {
  const { changed, unagreed, connections, ...rest } = structuredClone(change);
  return {
    ...rest,
    ...(beforeTrash !== undefined && { beforeTrash }),
    changed: new Set(changed),
    ...(unagreed !== undefined && { unagreed: new Set(unagreed) }),
    ...(connections !== undefined && {
      connections: Object.fromEntries(
        Object.entries(connections).map(([type, connected]) => [
          type,
          readConnected(connected),
        ]),
      ),
    }),
  };
}

export function publicIntent(record: OutboundRecord): OutboundIntent {
  return {
    token: record.token,
    change: restoreChange(record.change),
    request: structuredClone(record.request),
    baseline: structuredClone(record.baseline),
    acknowledged: record.acknowledged,
    ...(record.requestNotApplied === true && { requestNotApplied: true }),
  };
}

export function outboundToken(
  record: Omit<
    OutboundRecord,
    | "token"
    | "acknowledged"
    | "answer"
    | "confirmationAgreement"
    | "rejected"
    | "requestNotApplied"
    | "advanced"
    | "superseding"
    | "original"
    | "purged"
  >,
): string {
  return digest(record);
}

// A corrupt journal cannot be treated as no pending vendor work.
function isObject(value: unknown): boolean {
  return value !== null && typeof value === "object";
}

function overtakes(value: unknown, change: CapturedChange): boolean {
  if (!isObject(value)) return false;
  const kind: unknown = Reflect.get(value as object, "kind");
  const item: unknown = Reflect.get(value as object, "item");
  const changed: unknown = Reflect.get(value as object, "changed");
  return (
    (kind === "trashed" || kind === "purged") &&
    isObject(item) &&
    Reflect.get(item as object, "id") === change.item.id &&
    Reflect.get(item as object, "type") === change.item.type &&
    Array.isArray(changed) &&
    changed.length === 0
  );
}

function isPurgeMark(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { link, refused } = value as Record<string, unknown>;
  return (
    (link === undefined || link === null || typeof link === "string") &&
    (refused === undefined ||
      (isObject(refused) &&
        typeof Reflect.get(refused as object, "at") === "string"))
  );
}

export function readOutbound(value: unknown): OutboundRecord[] {
  if (value === undefined) return [];
  checkedJson(value);
  if (!Array.isArray(value)) throw new Error("invalid outbound journal");
  const ids = new Set<string>();
  for (const raw of value) {
    const record = raw as OutboundRecord | null;
    const requestNotApplied: unknown =
      record !== null && typeof record === "object"
        ? Reflect.get(record, "requestNotApplied")
        : undefined;
    const rejected: unknown =
      record !== null && typeof record === "object"
        ? Reflect.get(record, "rejected")
        : undefined;
    const superseding: unknown =
      record !== null && typeof record === "object"
        ? Reflect.get(record, "superseding")
        : undefined;
    const original: unknown =
      record !== null && typeof record === "object"
        ? Reflect.get(record, "original")
        : undefined;
    if (
      record === null ||
      typeof record !== "object" ||
      typeof record.token !== "string" ||
      typeof record.acknowledged !== "boolean" ||
      (rejected !== undefined &&
        (typeof rejected !== "string" || record.acknowledged)) ||
      (requestNotApplied !== undefined && requestNotApplied !== true) ||
      ![undefined, true].includes(record.advanced) ||
      !["change", "remake"].includes(record.operation) ||
      !isObject(record.change) ||
      !isObject(record.change.item) ||
      (rejected !== undefined && record.change.kind === "purged") ||
      ![
        "created",
        "updated",
        "restored",
        "archived",
        "trashed",
        "purged",
      ].includes(record.change.kind) ||
      typeof record.change.item.id !== "string" ||
      typeof record.change.item.type !== "string" ||
      !Array.isArray(record.change.changed) ||
      record.change.changed.some((field) => typeof field !== "string") ||
      (record.change.unagreed !== undefined &&
        (!Array.isArray(record.change.unagreed) ||
          record.change.unagreed.some((field) => typeof field !== "string"))) ||
      !Object.hasOwn(record, "request") ||
      !Object.hasOwn(record, "baseline") ||
      (superseding !== undefined &&
        (!record.acknowledged || !overtakes(superseding, record.change))) ||
      (original !== undefined &&
        (!isObject(original) ||
          typeof Reflect.get(original as object, "token") !== "string" ||
          !Object.hasOwn(original as object, "request") ||
          !Object.hasOwn(original as object, "baseline") ||
          ![undefined, true].includes(
            Reflect.get(original as object, "requestNotApplied") as
              true | undefined,
          ) ||
          (record.change.kind !== "created" &&
            record.operation !== "remake"))) ||
      (record.purged !== undefined && !isPurgeMark(record.purged))
    )
      throw new Error("invalid outbound journal record");
    const intent = { ...record };
    for (const field of [
      "token",
      "acknowledged",
      "answer",
      "confirmationAgreement",
      "rejected",
      "requestNotApplied",
      "advanced",
      "superseding",
      "original",
      "purged",
    ])
      Reflect.deleteProperty(intent, field);
    if (
      record.token !== outboundToken(intent) ||
      (record.original !== undefined &&
        record.original.token !==
          outboundToken({
            ...intent,
            request: record.original.request,
            baseline: record.original.baseline,
          })) ||
      ids.has(record.change.item.id)
    )
      throw new Error("invalid outbound journal identity");
    ids.add(record.change.item.id);
  }
  return structuredClone(value) as OutboundRecord[];
}

export function retryDeadline(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("invalid outbound retry deadline");
  return new Date(value).toISOString();
}
