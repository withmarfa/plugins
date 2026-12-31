import {
  agreedAs,
  agreementIn,
  alikeAfter,
  at,
  held,
  holdsSent,
  isAlike,
  laterThan,
  stateKey,
  tagsAsMarks,
  unsettled,
  type Agreement,
  type Conflicts,
  type StoredAgreement,
} from "./agreement.js";
import { readHolds, unpacked, type KeptHolds } from "./holds.js";
import { readJournal, type WaitingRow } from "./inbound-retry.js";
import {
  readLoggedPurges,
  type LoggedAt,
  type LoggedPurges,
} from "./purges.js";
import {
  readOutbound,
  retryDeadline,
  type OutboundRecord,
} from "./outbound.js";
import type { JsonValue, Item } from "./define.js";
import type { Marfa } from "./marfa.js";
import { isMapping, type KindMapping, type Mapping } from "./mapping.js";
import type { Carrying, LeftOut, Moving, Places } from "./carrying.js";
import {
  restoredOf,
  restoreOf,
  withoutDropped,
  type Restore,
  type Restored,
} from "./restored.js";
import type { ChoiceSeen } from "./tags.js";
import type { LeftRows } from "./left-rows.js";
import { linkToKeep } from "./purged-links.js";
import { readUnanswered, type KeptUnanswered } from "./unanswered.js";

export interface RefusedPurge {
  at: string;
  reason?: string;
  count?: number;
  // The vendor refused what the journal held, so the purge outlives its kind
  // being turned off, as one still in the journal does.
  journaled?: true;
}

export type Purge = Item & {
  refused?: RefusedPurge;
  logged?: LoggedAt;
  // It was due once the vendor was read and nothing had come back under its
  // link. What comes back later may be the work of a delete the connector sent.
  checked?: true;
  // Marfa holds its link until the run clears it. Without this, only the state
  // vouches for the link.
  held?: true;
};

// A refused purge is asked again a day later, so this is about a week.
export const purgeRefusalLimit = 7;

// The rows the kit is purging are named in the state until the watch sees each
// purge, so a run purges at most this many. Their names and the tombstones the
// kit's own purges left take at most `withdrawnBytes`, the oldest tombstones
// given up first to make room: a thousand trashes in flight take about 66 KB,
// which leaves the owner's links their room beside the purges and the journals.
// An entry under a tombstone given up blocks as after a person's purge.
export const purgesPerRun = 1_000;
export const withdrawnBytes = 96 * 1024;

// A purge carries the row's own fields and its link, never the rest of its
// properties, edges or extensions, unless a row policy needs its properties to
// decide ownership when the purge is retried. Without a link it carries none,
// not even the row's own.
export function purgeOf(
  item: Item,
  linkField: string | undefined,
  link: string | undefined,
  keepProperties = false,
): Purge {
  const properties = { ...(keepProperties ? item.properties : {}) };
  if (linkField !== undefined) {
    Reflect.deleteProperty(properties, linkField);
    if (link !== undefined) properties[linkField] = link;
  }
  const kept: Purge = { ...item, properties };
  Reflect.deleteProperty(kept, "edges");
  Reflect.deleteProperty(kept, "extensions");
  return kept;
}

export interface Relinked {
  // No link where none was agreed for a row whose create got none back.
  rows: Record<string, { link?: string; type: string }>;
}

// What a connector of 0.0.61 or earlier kept of the links that it agreed.
export interface KeptEarlier {
  // Each a packed list of hashes, as `packed` answers.
  readonly unagreed?: string;
  readonly agreedSince?: string;
  readonly overflowed?: true;
}

function earlierOf(kept: Record<string, unknown>): KeptEarlier {
  const own = kept["earlier"];
  const { unagreed, agreedSince, overflowed } = isRecord(own)
    ? own
    : {
        ...kept,
        overflowed:
          isRecord(kept["relinked"]) && kept["relinked"]["overflowed"],
      };
  return {
    ...(typeof unagreed === "string" && { unagreed }),
    ...(typeof agreedSince === "string" && { agreedSince }),
    ...(overflowed === true && { overflowed }),
  };
}

export interface CarriedKind {
  on: boolean;
  key?: string;
  // When the kind last began, by the instance's clock: the purge of a row in
  // the bin by then is never carried, nor is one made by hand by then created
  // before it changes again. With `on` false, its rows are still being settled.
  since?: string;
  // The type whose owner's items synced as the kind was last on, until it is on
  // again and a run has passed the log.
  owners?: string;
}

export interface Misplaced {
  // The own type of the kind that the vendor holds it as.
  readonly of: string;
  // The type that it was last on, as Marfa has it.
  readonly on: string;
  // Since when Marfa hasn't answered it to the key, which looks the same where
  // it's purged as where it's on a type that the key can't read.
  readonly unseen?: string;
}

export interface RowCount {
  // Not known where the last run of the kind there did not end.
  readonly live?: number;
  readonly binned: number;
}

// A save that only gave Marfa its link leaves the agreement as old as it was.
const savedAtOf = (
  agreement: Agreement | undefined,
  updatedAt: string,
  restoredAt: string | undefined,
): string =>
  updatedAt === restoredAt ? updatedAt : (agreement?.savedAt ?? updatedAt);

export interface Kept extends KeptHolds {
  // The instance whose log `cursor` and every position here are of.
  instance?: string;
  // When the instance saved it, by its own clock, and the restore that brought it.
  // No part of the document.
  savedAt?: string;
  restore?: Restore;
  restored?: Restored;
  statusWriters?: string[];
  // Key ids this connector has run as, newest first. A successor recognizes an
  // archive its predecessor wrote when the host replaced the key before the
  // agreement was saved.
  ownKeys?: string[];
  outboundRetryAt?: string;
  outbound?: OutboundRecord[];
  waitingRows?: WaitingRow[];
  state: Record<string, unknown>;
  conditions: Record<string, string>;
  cursor?: string;
  purges?: Purge[];
  // The purges past what `purges` has room for, by where the log holds them.
  loggedPurges?: LoggedPurges[];
  // By type, where the log holds the purges of rows that went to the bin with
  // one whose own delete is not sent yet, as `packPositions` packs them.
  purgedWith?: Record<string, string>;
  relinked?: Relinked;
  // The types, as written, whose agreements each hold their link in Marfa. A
  // state without them is of a connector that wrote none there.
  linked?: string[];
  // Until `linked` is kept, unchanged.
  earlier?: KeptEarlier;
  // The purged items that need nothing more, whose links Marfa may still hold,
  // as `packed` packs the hashes of their IDs.
  uncleared?: string;
  // The items whose agreement had no room, so the log's cursor passed what was
  // read of each: the next run compares them whole.
  unkept?: string[];
  // A run applies it when Marfa does not answer its own read.
  mapping?: Mapping;
  // The types, as written, whose changes the cursor has followed: a type not
  // among them is compared whole once it is followed again.
  watched?: string[];
  // A rewrite moves no row from a type another kind's rows may be on, since
  // Marfa does not say which kind wrote it.
  landed?: Record<string, string[]>;
  // For each kind's own type, the mapping of the kind under which the kit last
  // wrote its rows on each other type, by which a rewrite reads a row there
  // before it moves it back.
  landedUnder?: Record<string, Record<string, KindMapping>>;
  // For each kind's own type, how many rows the connector's source had on each
  // other type when last counted: Marfa closes a former target to the key.
  onTypes?: Record<string, Record<string, RowCount>>;
  // By a kind's own type, then by the type its rows are on.
  leftRows?: Record<string, Record<string, LeftRows>>;
  buried?: Record<string, string>;
  // For each kind's own type, how many times rows that missed what the vendor
  // sent, as they waited for a rewrite or were in the bin, were moved by one or
  // came back to it.
  rejoined?: Record<string, number>;
  // For each kind's own type, the keys of entries held back since their rows may
  // be on a former target under another key.
  heldBack?: Record<string, string[]>;
  tagChoices?: Record<string, ChoiceSeen>;
  // For each kind's own type, as `carryingNow` lists them.
  carrying?: Record<string, Carrying[]>;
  moving?: Moving;
  // What rewrites left out, by condition, until a run that ends well says it.
  leftOut?: Record<string, LeftOut>;
  carried?: Record<string, CarriedKind>;
  // As `OwnerLinks` packs them.
  ownerLinks?: string;
  // As `Withdrawn` keeps them: the ids of rows in the bin by the kit, and of
  // rows whose trash got no answer, each with its `updated_at` before it.
  withdrawn?: string[];
  trashing?: Record<string, string>;
  // As `OwnTombstones` keeps them: the type, then the tombstone's key, to its
  // `purged_at`.
  ownTombstones?: Record<string, string>;
  // As `Unanswered` keeps them.
  unanswered?: KeptUnanswered;
  // By ID, the items on a type of another kind than the vendor holds each as.
  misplaced?: Record<string, Misplaced>;
  // By a kind's own type, where in the log to begin reading for the purges of
  // rows with an unanswered write, since Marfa kept the kind's rows from the key.
  purgesFrom?: Record<string, string>;
}

// The state document as the instance keeps it, without the conditions.
export function stateOf(kept: Kept): Record<string, unknown> {
  return {
    ...(kept.statusWriters?.length && { statusWriters: kept.statusWriters }),
    ...(kept.ownKeys?.length && { ownKeys: kept.ownKeys.slice(0, 8) }),
    ...(kept.outboundRetryAt !== undefined && {
      outboundRetryAt: retryDeadline(kept.outboundRetryAt),
    }),
    ...(kept.outbound !== undefined && { outbound: kept.outbound }),
    ...(kept.waitingRows !== undefined && { waitingRows: kept.waitingRows }),
    state: kept.state,
    ...(kept.cursor !== undefined && { cursor: kept.cursor }),
    ...(kept.purges !== undefined && { purges: kept.purges }),
    ...(kept.loggedPurges !== undefined && {
      loggedPurges: kept.loggedPurges,
    }),
    ...(kept.purgedWith !== undefined && { purgedWith: kept.purgedWith }),
    ...(kept.relinked !== undefined && { relinked: kept.relinked }),
    ...(kept.mapping !== undefined && { mapping: kept.mapping }),
    ...(kept.watched !== undefined && { watched: kept.watched }),
    ...(kept.landed !== undefined && { landed: kept.landed }),
    ...(kept.landedUnder !== undefined && {
      landedUnder: kept.landedUnder,
    }),
    ...(kept.onTypes !== undefined && { onTypes: kept.onTypes }),
    ...(kept.leftRows !== undefined && { leftRows: kept.leftRows }),
    ...(kept.buried !== undefined && { buried: kept.buried }),
    ...(kept.rejoined !== undefined && { rejoined: kept.rejoined }),
    ...(kept.heldBack !== undefined && { heldBack: kept.heldBack }),
    ...(kept.gathered !== undefined && { gathered: kept.gathered }),
    ...(kept.purging !== undefined && { purging: kept.purging }),
    ...(kept.tagChoices !== undefined && { tagChoices: kept.tagChoices }),
    ...(kept.carrying !== undefined && { carrying: kept.carrying }),
    ...(kept.moving !== undefined && { moving: kept.moving }),
    ...(kept.leftOut !== undefined && { leftOut: kept.leftOut }),
    ...(kept.carried !== undefined && { carried: kept.carried }),
    ...(kept.ownerLinks !== undefined && { ownerLinks: kept.ownerLinks }),
    ...(kept.releasing !== undefined && { releasing: kept.releasing }),
    ...(kept.confirmed !== undefined && { confirmed: kept.confirmed }),
    ...(kept.unconfirmed !== undefined && { unconfirmed: kept.unconfirmed }),
    ...(kept.withdrawn?.length && { withdrawn: kept.withdrawn }),
    ...(kept.trashing !== undefined &&
      Object.keys(kept.trashing).length > 0 && { trashing: kept.trashing }),
    ...(kept.ownTombstones !== undefined &&
      Object.keys(kept.ownTombstones).length > 0 && {
        ownTombstones: kept.ownTombstones,
      }),
    ...(kept.unanswered !== undefined && { unanswered: kept.unanswered }),
    ...(kept.purgesFrom !== undefined && { purgesFrom: kept.purgesFrom }),
    ...(kept.misplaced !== undefined && { misplaced: kept.misplaced }),
    ...(kept.instance !== undefined && { instance: kept.instance }),
    ...(kept.restored !== undefined && { restored: kept.restored }),
    ...(kept.linked !== undefined && { linked: kept.linked }),
    ...(kept.uncleared !== undefined && { uncleared: kept.uncleared }),
    ...(kept.unkept?.length && { unkept: kept.unkept }),
    ...(kept.earlier !== undefined && { earlier: kept.earlier }),
  };
}

export function stateBytes(kept: Kept): number {
  return Buffer.byteLength(JSON.stringify(stateOf(kept)));
}

// The instance's cap on a connector's state.
export const stateCap = 512 * 1024;

// The state without what a run can do without, where all of it has no room.
export function fittedState(kept: Kept): Kept {
  if (stateBytes(kept) <= stateCap) return kept;
  const {
    moving,
    leftOut,
    carrying,
    leftRows,
    buried,
    misplaced,
    restored,
    uncleared,
    ...rest
  } = kept;
  let fitted: Kept = {
    ...rest,
    ...(restored && { restored: withoutDropped(restored) }),
  };
  for (const more of [
    uncleared && { uncleared },
    restored && { restored },
    moving && { moving },
    leftOut && { leftOut },
    carrying && { carrying },
    leftRows && { leftRows },
    buried && { buried },
    misplaced && { misplaced },
  ])
    if (more && stateBytes({ ...fitted, ...more }) <= stateCap)
      fitted = { ...fitted, ...more };
  return fitted;
}

const perRequest = 500;

// The instance's cap on one agreement, serialized.
const recordBytes = 16 * 1024;

// The vendor values an agreement keeps for a decline, at most half of it, so a
// later refusal's reason still fits beside them.
export const theirsBytes = recordBytes / 2;

// The same half, for what `keepBeforeTrash` keeps, and the room left beside it
// for what edits in the bin and the restore add: a time for each field, and a
// refusal with its reason.
export const beforeTrashBytes = recordBytes / 2;
export const restoreBytes = recordBytes / 4;

// The same half, for the values a connector reads back.
const besideBytes = recordBytes / 2;

// The values of these fields that fit together, the first named first, and
// `null` for one with no value: only a field with no room is not named.
export function besideOf(
  fields: readonly string[],
  values: Readonly<Record<string, unknown>>,
): Record<string, JsonValue> {
  const kept: Record<string, JsonValue> = {};
  for (const field of fields) {
    const value = (held(values, field) ?? null) as JsonValue;
    const next = { ...kept, [field]: value };
    if (Buffer.byteLength(JSON.stringify(next)) <= besideBytes)
      kept[field] = value;
  }
  return kept;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function choicesSeenOf(value: unknown): Record<string, ChoiceSeen> | undefined {
  if (!isRecord(value)) return undefined;
  const seen = Object.entries(value).filter(
    (entry): entry is [string, ChoiceSeen] =>
      isRecord(entry[1]) &&
      typeof entry[1]["choice"] === "string" &&
      Number.isInteger(entry[1]["since"]),
  );
  return seen.length > 0 ? Object.fromEntries(seen) : undefined;
}

function carriedOf(value: unknown): Record<string, CarriedKind> | undefined {
  if (!isRecord(value)) return undefined;
  const kinds = Object.entries(value).filter(
    (entry): entry is [string, CarriedKind] =>
      isRecord(entry[1]) &&
      typeof entry[1]["on"] === "boolean" &&
      [entry[1]["key"], entry[1]["since"], entry[1]["owners"]].every(
        (one) => one === undefined || typeof one === "string",
      ),
  );
  return kinds.length > 0 ? Object.fromEntries(kinds) : undefined;
}

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

const isPlaces = (value: unknown): value is Places =>
  isRecord(value) && Object.values(value).every(isTexts);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function onTypesOf(value: unknown): Kept["onTypes"] {
  if (!isRecord(value)) return undefined;
  const kinds = Object.entries(value).filter(
    (entry): entry is [string, Record<string, RowCount>] =>
      isRecord(entry[1]) &&
      Object.values(entry[1]).every(
        (one) =>
          isRecord(one) &&
          isCount(one["binned"]) &&
          (one["live"] === undefined || isCount(one["live"])),
      ),
  );
  return kinds.length > 0 ? Object.fromEntries(kinds) : undefined;
}

function leftRowsOf(value: unknown): Kept["leftRows"] {
  if (!isRecord(value)) return undefined;
  const kinds = Object.entries(value).flatMap(([own, types]) => {
    if (!isRecord(types)) return [];
    const left = Object.entries(types).flatMap(([type, one]) => {
      if (!isRecord(one)) return [];
      const { from, unproven, renamed, knownAs } = one;
      const kept: LeftRows = {
        ...(typeof from === "string" && { from }),
        ...(unproven === true && { unproven }),
        ...(typeof renamed === "string" && { renamed }),
        ...(isRecord(knownAs) &&
          isTexts(Object.values(knownAs)) && {
            knownAs: knownAs as Record<string, string>,
          }),
      };
      return [[type, kept] as const];
    });
    return [[own, Object.fromEntries(left)] as const];
  });
  return kinds.length > 0 ? Object.fromEntries(kinds) : undefined;
}

function misplacedOf(value: unknown): Kept["misplaced"] {
  if (!isRecord(value)) return undefined;
  const items = Object.entries(value).filter(
    (entry): entry is [string, Misplaced] =>
      isRecord(entry[1]) &&
      typeof entry[1]["of"] === "string" &&
      typeof entry[1]["on"] === "string" &&
      ["string", "undefined"].includes(typeof entry[1]["unseen"]),
  );
  return items.length > 0 ? Object.fromEntries(items) : undefined;
}

function rejoinedOf(value: unknown): Kept["rejoined"] {
  if (!isRecord(value)) return undefined;
  const kinds = Object.entries(value).filter(
    (entry): entry is [string, number] => isCount(entry[1]),
  );
  return kinds.length > 0 ? Object.fromEntries(kinds) : undefined;
}

function leftOutOf(value: unknown): Record<string, LeftOut> | undefined {
  if (!isRecord(value)) return undefined;
  const left = Object.entries(value).filter(
    (entry): entry is [string, LeftOut] =>
      isRecord(entry[1]) &&
      typeof entry[1]["place"] === "string" &&
      Number.isSafeInteger(entry[1]["rows"]) &&
      isTexts(entry[1]["first"]),
  );
  return left.length > 0 ? Object.fromEntries(left) : undefined;
}

function carryingIn(value: unknown): Record<string, Carrying[]> | undefined {
  if (!isRecord(value)) return undefined;
  const kinds = Object.entries(value).filter(
    (entry): entry is [string, Carrying[]] =>
      Array.isArray(entry[1]) &&
      entry[1].length > 0 &&
      entry[1].every(
        (one) =>
          isRecord(one) &&
          typeof one["id"] === "string" &&
          typeof one["target"] === "string" &&
          isPlaces(one["fields"]),
      ),
  );
  return kinds.length > 0 ? Object.fromEntries(kinds) : undefined;
}

const isLanded = (value: unknown): boolean =>
  isRecord(value) &&
  isRecord(value["marks"]) &&
  isTexts(Object.values(value["marks"])) &&
  ["string", "undefined"].includes(typeof (value["status"] ?? undefined)) &&
  isTexts(value["tags"] ?? []);

function movingOf(value: unknown): Moving | undefined {
  return isRecord(value) &&
    typeof value["type"] === "string" &&
    typeof value["to"] === "string" &&
    typeof value["from"] === "string" &&
    isPlaces(value["places"]) &&
    isTexts(value["ids"]) &&
    isRecord(value["was"]) &&
    Object.values(value["was"]).every(
      (marks) => isRecord(marks) && isTexts(Object.values(marks)),
    ) &&
    isRecord(value["landed"]) &&
    Object.values(value["landed"]).every(isLanded) &&
    (value["unsent"] === undefined || isTexts(value["unsent"]))
    ? (value as unknown as Moving)
    : undefined;
}

function keyList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value
    .filter((id): id is string => typeof id === "string" && id !== "")
    .slice(0, 8);
  return ids.length > 0 ? ids : undefined;
}

function keptOf(value: unknown, problems: unknown): Kept {
  const kept = isRecord(value) ? value : {};
  const state = isRecord(kept["state"]) ? kept["state"] : {};
  const conditions = isRecord(problems)
    ? Object.fromEntries(
        Object.entries(problems).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {};
  const cursor = kept["cursor"];
  const mapping = kept["mapping"];
  const watched = kept["watched"];
  const landed = isRecord(kept["landed"])
    ? Object.fromEntries(
        Object.entries(kept["landed"]).flatMap(
          ([own, types]): [string, string[]][] =>
            Array.isArray(types) &&
            types.every((type) => typeof type === "string")
              ? [[own, types]]
              : [],
        ),
      )
    : {};
  const landedUnder = isRecord(kept["landedUnder"])
    ? Object.fromEntries(
        Object.entries(kept["landedUnder"]).flatMap(
          ([own, types]): [string, Record<string, KindMapping>][] => {
            if (!isRecord(types)) return [];
            const entries = Object.entries(types).filter(
              ([type, entry]) =>
                isRecord(entry) && entry["target_type"] === type,
            );
            return entries.length > 0
              ? [
                  [
                    own,
                    Object.fromEntries(entries) as Record<string, KindMapping>,
                  ],
                ]
              : [];
          },
        ),
      )
    : {};
  const onTypes = onTypesOf(kept["onTypes"]);
  const leftRows = leftRowsOf(kept["leftRows"]);
  const { buried } = kept;
  const misplaced = misplacedOf(kept["misplaced"]);
  const rejoined = rejoinedOf(kept["rejoined"]);
  const heldBack = kept["heldBack"];
  const tagChoices = choicesSeenOf(kept["tagChoices"]);
  const carried = carriedOf(kept["carried"]);
  const carrying = carryingIn(kept["carrying"]);
  const moving = movingOf(kept["moving"]);
  const leftOut = leftOutOf(kept["leftOut"]);
  const restored = restoredOf(kept["restored"]);
  const ownerLinks =
    unpacked(kept["ownerLinks"]) === undefined
      ? undefined
      : (kept["ownerLinks"] as string);
  const outboundRetryAt = retryDeadline(kept["outboundRetryAt"]);
  const ownKeys = keyList(kept["ownKeys"]);
  const purges = Array.isArray(kept["purges"])
    ? kept["purges"].filter(isRecord).map((purge) => purge as unknown as Purge)
    : [];
  const loggedPurges = readLoggedPurges(kept["loggedPurges"]);
  const held = isRecord(kept["relinked"]) ? kept["relinked"] : {};
  const unanswered = readUnanswered(kept["unanswered"]);
  const relinked: Relinked = {
    rows: Object.fromEntries(
      Object.entries(isRecord(held["rows"]) ? held["rows"] : {}).flatMap(
        ([id, row]): [string, Relinked["rows"][string]][] =>
          isRecord(row) &&
          (row["link"] === undefined || typeof row["link"] === "string") &&
          typeof row["type"] === "string"
            ? [
                [
                  id,
                  {
                    ...(typeof row["link"] === "string" && {
                      link: row["link"],
                    }),
                    type: row["type"],
                  },
                ],
              ]
            : [],
      ),
    ),
  };
  const linked = kept["linked"];
  const unkept = kept["unkept"];
  return {
    ...readHolds(kept),
    state,
    conditions,
    ...(Array.isArray(kept["statusWriters"]) &&
      kept["statusWriters"].every((id) => typeof id === "string") && {
        statusWriters: kept["statusWriters"],
      }),
    ...(ownKeys !== undefined && { ownKeys }),
    ...(Array.isArray(kept["withdrawn"]) && {
      withdrawn: kept["withdrawn"].filter(
        (id): id is string => typeof id === "string" && id !== "",
      ),
    }),
    ...(isRecord(kept["ownTombstones"]) && {
      ownTombstones: Object.fromEntries(
        Object.entries(kept["ownTombstones"]).filter(
          (entry): entry is [string, string] =>
            entry[0] !== "" && typeof entry[1] === "string",
        ),
      ),
    }),
    ...(isRecord(kept["trashing"]) && {
      trashing: Object.fromEntries(
        Object.entries(kept["trashing"]).filter(
          (entry): entry is [string, string] =>
            entry[0] !== "" && typeof entry[1] === "string",
        ),
      ),
    }),
    ...(outboundRetryAt !== undefined && { outboundRetryAt }),
    ...(kept["outbound"] !== undefined && {
      outbound: readOutbound(kept["outbound"]),
    }),
    ...(kept["waitingRows"] !== undefined && {
      waitingRows: readJournal(kept["waitingRows"]),
    }),
    ...(typeof cursor === "string" && { cursor }),
    ...(isMapping(mapping) && { mapping }),
    ...(Array.isArray(watched) &&
      watched.every((type) => typeof type === "string") && { watched }),
    ...(Object.keys(landed).length > 0 && { landed }),
    ...(Object.keys(landedUnder).length > 0 && { landedUnder }),
    ...(onTypes !== undefined && { onTypes }),
    ...(leftRows !== undefined && { leftRows }),
    ...(isRecord(buried) &&
      isTexts(Object.values(buried)) && {
        buried: buried as Record<string, string>,
      }),
    ...(rejoined !== undefined && { rejoined }),
    ...(isPlaces(heldBack) && {
      heldBack: structuredClone(heldBack) as Record<string, string[]>,
    }),
    ...(tagChoices !== undefined && { tagChoices }),
    ...(carrying !== undefined && { carrying }),
    ...(moving !== undefined && { moving }),
    ...(leftOut !== undefined && { leftOut }),
    ...(restored !== undefined && { restored }),
    ...(carried !== undefined && { carried }),
    ...(ownerLinks !== undefined && { ownerLinks }),
    ...(purges.length > 0 && { purges }),
    ...(loggedPurges.length > 0 && { loggedPurges }),
    ...(isRecord(kept["purgedWith"]) && {
      purgedWith: Object.fromEntries(
        Object.entries(kept["purgedWith"]).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      ),
    }),
    ...(Object.keys(relinked.rows).length > 0 && { relinked }),
    ...(isTexts(linked)
      ? { linked }
      : typeof cursor === "string" && { earlier: earlierOf(kept) }),
    ...(isTexts(unkept) && { unkept }),
    ...(unanswered !== undefined && { unanswered }),
    ...(misplaced !== undefined && { misplaced }),
    ...(isRecord(kept["purgesFrom"]) &&
      isTexts(Object.values(kept["purgesFrom"])) && {
        purgesFrom: kept["purgesFrom"] as Record<string, string>,
      }),
    ...Object.fromEntries(
      (["instance", "uncleared"] as const).flatMap((key) =>
        typeof kept[key] === "string" ? [[key, kept[key]]] : [],
      ),
    ),
  };
}

export function agreementOf(value: unknown): Agreement | undefined {
  if (!isRecord(value)) return undefined;
  const { vendor, marfa, state } = value;
  if (!isRecord(vendor) || !isRecord(marfa)) return undefined;
  if (state !== "active" && state !== "archived" && state !== "trashed") {
    return undefined;
  }
  return agreementIn(value as unknown as StoredAgreement);
}

export const reasonBytes = 200;

export function capBytes(text: string, bytes: number): string {
  let kept = "";
  for (const char of text) {
    if (Buffer.byteLength(kept + char) > bytes) break;
    kept += char;
  }
  return kept;
}

// What a condition shows of each of the vendor's IDs.
const nameBytes = 60;
// A condition goes to the log and to telemetry, and a link can hold a person's
// address, as a calendar's ID does, or a text or a web address that they typed.
const addresses = /[^/]+@[^/]+/g;
export const shownLink = (link: string): string | undefined =>
  /\s|^https?:/i.test(link)
    ? undefined
    : capBytes(link.replace(addresses, "…"), nameBytes);
export const holdsAddress = (link: string): boolean =>
  link.search(addresses) >= 0;

// After the words that name it, or nothing where it can't be shown.
export const quoted = (link: string | undefined): string => {
  const shown = link && shownLink(link);
  return shown ? ` ${shown}` : "";
};

// `Store.set` gives these up where it has no room, so nothing else is given up
// for them.
export function fits(agreement: Agreement, spare = 0): boolean {
  const rest = JSON.stringify({
    ...agreement,
    begun: undefined,
    edges: undefined,
    sent: undefined,
    beside: undefined,
  });
  return Buffer.byteLength(rest) <= recordBytes - spare;
}

// Whether it can be kept with nothing given up.
export function fitsWhole(agreement: Agreement): boolean {
  return Buffer.byteLength(JSON.stringify(agreement)) <= recordBytes;
}

// The reason goes first where both would pass the instance's cap, and nothing
// is answered where even the mark would, so the mark never costs the row its
// agreement.
export function withRefusal(
  agreement: Agreement,
  change: string,
  reason: string,
  as: "refused" | "declined" = "refused",
): Agreement | undefined {
  const full: Agreement = {
    ...agreement,
    [as]: { change, reason: capBytes(reason, reasonBytes) },
  };
  if (fits(full)) return full;
  const bare: Agreement = { ...agreement, [as]: { change } };
  for (const key of ["edited", "moved"] as const)
    if (!fits(bare)) Reflect.deleteProperty(bare, key);
  return fits(bare) ? bare : undefined;
}

// Whether Marfa lists it for every run, as `Store.waiting` reads. A copy is
// always listed, so a run knows it before it reads a row.
export const isListed = (agreement: Agreement): boolean =>
  agreement.waiting !== undefined ||
  agreement.tags?.due === true ||
  agreement.unsaid !== undefined ||
  agreement.unsent !== undefined ||
  holdsSent(agreement) ||
  agreement.edges?.writing !== undefined ||
  agreement.copy === true;

interface AgreementWrite {
  readonly item_id: string;
  readonly waiting: boolean;
  readonly record: Agreement;
  readonly link?: string;
}

export class Store {
  private readonly conflicts = new Map<string, Conflicts>();
  private readonly read = new Map<string, Agreement | null>();
  private readonly pending = new Map<string, Agreement | null>();
  // Each item that Marfa has no room to agree on, and whose change it was: what
  // the vendor holds, what a person changed, or neither, as an edit's own time.
  readonly oversized = new Map<string, "vendor" | "person" | "unsaved">();
  // Marfa kept nothing of these: each is gone, or on a type closed to the key.
  readonly skipped = new Set<string>();
  // As Marfa answers them, by the purged item's ID.
  readonly purgedLinks = new Map<string, string>();
  // An agreement last saved at that very time came with the restore, and is
  // unsettled, as is one saved by the time that its kind began.
  restoredAt: string | undefined;
  begunAt: string | undefined;

  constructor(
    private readonly marfa: Marfa,
    private readonly connectorId: string,
    private readonly process: string,
    // The own type of the kind that an item is agreed as, where its agreement
    // names none.
    private readonly ownTypeOf: (id: string) => string | undefined = () =>
      undefined,
    private readonly hooks?: {
      changed(id: string): void;
      isUnanswered(id: string): boolean;
      // Nothing of it waits for this save any more, kept or not.
      acknowledged(id: string): void;
      // The own type of the kind that syncs it.
      kindOf(id: string): string | undefined;
      check(): void;
    },
  ) {}

  async load(): Promise<Kept> {
    const snapshot = await this.marfa.connectorState(this.connectorId);
    if (
      !isRecord(snapshot) ||
      !isRecord(snapshot["state"]) ||
      !isRecord(snapshot["problems"]) ||
      Object.values(snapshot["problems"]).some(
        (message) => typeof message !== "string",
      )
    )
      throw new Error("invalid state snapshot");
    const { updated_at: savedAt } = snapshot;
    const restore = restoreOf(snapshot);
    return {
      ...keptOf(snapshot["state"], snapshot["problems"]),
      ...(typeof savedAt === "string" && { savedAt }),
      ...(restore !== undefined && { restore }),
    };
  }

  // Marked as it is read, since the save of any part of it says it's this
  // instance's.
  private agreementOf(
    record: unknown,
    updatedAt: string,
  ): Agreement | undefined {
    const agreement = agreementOf(record);
    const { begunAt, restoredAt } = this;
    const savedAt = savedAtOf(agreement, updatedAt, restoredAt);
    const isSettled =
      savedAt !== restoredAt &&
      (begunAt === undefined ||
        begunAt === restoredAt ||
        agreement?.settled === begunAt ||
        laterThan(savedAt, begunAt));
    return agreement === undefined || isSettled
      ? agreement
      : { ...agreement, settled: unsettled };
  }

  // When the instance kept it, by its own clock.
  save(kept: Kept): Promise<string> {
    if (kept.waitingRows !== undefined) readJournal(kept.waitingRows);
    if (kept.outbound !== undefined) readOutbound(kept.outbound);
    const state = stateOf(fittedState(kept));
    if (
      (kept.waitingRows !== undefined || kept.outbound !== undefined) &&
      Buffer.byteLength(JSON.stringify(state)) > stateCap
    )
      throw new Error("inbound or outbound retry envelope exceeds 512 KiB");
    if (
      Object.keys(kept.conditions).length > 200 ||
      Object.values(kept.conditions).some((message) => message.length > 500) ||
      Buffer.byteLength(JSON.stringify(kept.conditions)) > 512 * 1024
    )
      throw new Error("problem snapshot exceeds its limits");
    return this.marfa.putConnectorState(
      this.connectorId,
      this.process,
      state,
      kept.conditions,
    );
  }

  async fetch(
    ids: Iterable<string>,
    savedAt?: Map<string, string>,
  ): Promise<void> {
    const wanted = [...new Set(ids)].filter((id) => !this.read.has(id));
    for (let at = 0; at < wanted.length; at += perRequest) {
      const page = wanted.slice(at, at + perRequest);
      const { data, purged } = await this.marfa.lookupAgreements(
        this.connectorId,
        page,
      );
      for (const { item_id: id, link } of purged)
        this.purgedLinks.set(id, link);
      const found = data.map((row) => ({
        ...row,
        agreement: this.agreementOf(row.record, row.updated_at),
      }));
      for (const id of page) this.read.set(id, null);
      const unsure = found.flatMap(({ item_id: id, agreement }) =>
        agreement?.statusWrite === undefined ? [] : [id],
      );
      const live = new Map(
        (await this.marfa.raw.withWriters(unsure, [])).map(
          (item) => [item.id, item] as const,
        ),
      );
      for (const { item_id: id, agreement, updated_at: at } of found) {
        const agreed = await this.recoverStatus(id, agreement, live.get(id));
        this.read.set(id, agreed ?? null);
        savedAt?.set(id, agreed?.savedAt ?? at);
      }
    }
  }

  // As this run knows them, for at most `perRequest` rows, keeping none that it
  // reads but one whose status write got no answer, which is settled and saved.
  async peek(ids: readonly string[]): Promise<ReadonlyMap<string, Agreement>> {
    const found = new Map<string, Agreement>();
    const unread = ids.filter(
      (id) => !this.read.has(id) && !this.pending.has(id),
    );
    if (unread.length > 0) {
      const { data } = await this.marfa.lookupAgreements(
        this.connectorId,
        unread,
      );
      for (const { item_id: id, record, updated_at: at } of data) {
        const agreement = this.agreementOf(record, at);
        if (agreement !== undefined) found.set(id, agreement);
      }
    }
    await this.fetch(
      [...found].flatMap(([id, { statusWrite }]) =>
        statusWrite === undefined ? [] : [id],
      ),
    );
    for (const id of ids) {
      const known = this.get(id);
      if (known !== undefined) found.set(id, known);
    }
    return found;
  }

  isRead(id: string): boolean {
    return this.read.has(id) || this.pending.has(id);
  }

  // Takes what this run read of it before, and let go of.
  recall(id: string, agreement: Agreement | undefined): void {
    if (!this.isRead(id)) this.read.set(id, agreement ?? null);
  }

  // Lets go of what `fetch` read of it, unless the run has changed it since.
  release(id: string): void {
    if (!this.pending.has(id)) this.read.delete(id);
  }

  private async recoverStatus(
    id: string,
    agreement: Agreement | undefined,
    live?: Item,
  ): Promise<Agreement | undefined> {
    const intended = agreement?.statusWrite;
    if (!agreement || !intended) return agreement;
    const raw = this.marfa.raw;
    // A bulk read leaves out the bin.
    const current = live ?? (await raw.item(id, true));
    if (!current || current.version <= intended.version) return agreement;
    const successor =
      current.version === intended.version + 1
        ? current
        : (await raw.versions(id)).find(
            (snapshot) => snapshot.version === intended.version + 1,
          );
    const landed =
      successor?.type === intended.paired.type &&
      successor.writer?.kind === "key" &&
      successor.writer.id === intended.key &&
      (successor.properties[intended.physical] ?? null) === intended.paired.row;
    // Even if retention removed that version, the observed vendor word and
    // its landing already agree with the live row. That needs no echo,
    // whoever wrote it. This establishes only the status field.
    const agrees =
      current.type === intended.paired.type &&
      intended.paired.choice === undefined &&
      intended.paired.vendor !== undefined &&
      (current.properties[intended.physical] ?? null) === intended.paired.row;
    if (!landed && !agrees) return agreement;
    const next = {
      ...agreement,
      vendor: { ...agreement.vendor },
      marfa: { ...agreement.marfa },
      paired: intended.paired,
      ...(landed &&
        intended.occurrence !== undefined && {
          occurrence: intended.occurrence,
        }),
    };
    delete next.statusWrite;
    for (const [side, value] of [
      [next.marfa, intended.localMark],
      [next.vendor, intended.vendorMark],
    ] as const) {
      if (value) side[intended.field] = value;
      else Reflect.deleteProperty(side, intended.field);
    }
    if (next.waiting && next.paired.choice === undefined) {
      next.waiting = { ...next.waiting };
      Reflect.deleteProperty(next.waiting, intended.field);
      if (!Object.keys(next.waiting).length) delete next.waiting;
    }
    this.set(id, next);
    return next;
  }

  async waiting(signal: AbortSignal): Promise<string[]> {
    const ids: string[] = [];
    for await (const row of this.marfa.agreements(this.connectorId, signal, {
      waiting: true,
    }))
      ids.push(row.item_id);
    return ids;
  }

  async holding(
    test: (agreement: Agreement) => boolean,
    signal: AbortSignal,
  ): Promise<string[]> {
    const found = new Set<string>();
    for (const id of this.pending.keys()) {
      const agreement = this.get(id);
      if (agreement !== undefined && test(agreement)) found.add(id);
    }
    for await (const row of this.marfa.agreements(this.connectorId, signal)) {
      const id = row.item_id;
      const held = this.pending.has(id) || this.read.has(id);
      const agreement = held
        ? this.get(id)
        : await this.recoverStatus(
            id,
            this.agreementOf(row.record, row.updated_at),
          );
      if (agreement === undefined || !test(agreement)) continue;
      if (!held) this.read.set(id, agreement);
      found.add(id);
    }
    return [...found];
  }

  // Those this run read or wrote.
  *agreements(): Iterable<[string, Agreement]> {
    for (const id of new Set([...this.read.keys(), ...this.pending.keys()])) {
      const agreement = this.get(id);
      if (agreement !== undefined) yield [id, agreement];
    }
  }

  get(id: string): Agreement | undefined {
    const pending = this.pending.get(id);
    if (pending !== undefined) return pending ?? undefined;
    return this.read.get(id) ?? undefined;
  }

  // Kept with the row's agreement until the run is about to report, and answers
  // all of that side which the run has settled of the row.
  settled(
    id: string,
    side: keyof Conflicts,
    fields: readonly string[],
  ): readonly string[] {
    const known = this.conflicts.get(id);
    const all = [...new Set([...(known?.[side] ?? []), ...fields])];
    const unsaid = { ...known, [side]: all };
    this.conflicts.set(id, unsaid);
    const agreement = this.get(id);
    if (agreement !== undefined) this.set(id, { ...agreement, unsaid });
    return all;
  }

  // The run says them now, so the last save leaves none to the next.
  said(): void {
    for (const id of this.conflicts.keys()) {
      const agreement = this.get(id);
      if (agreement === undefined) continue;
      const left = { ...agreement };
      Reflect.deleteProperty(left, "unsaid");
      this.pending.set(id, left);
    }
  }

  set(id: string, agreement: Agreement): void {
    this.hooks?.changed(id);
    this.pending.set(id, this.settledFrom(id, agreement));
  }

  // Asked before what it says is written or sent: a write that Marfa keeps no
  // agreement of would pass for a person's own.
  hasRoomFor(id: string, agreement: Agreement): boolean {
    return fits(this.settledFrom(id, agreement));
  }

  // Back to what Marfa last kept of it.
  revert(id: string): Agreement | undefined {
    this.pending.delete(id);
    return this.get(id);
  }

  private settledFrom(id: string, agreement: Agreement): Agreement {
    // An agreement rebuilt for its fields keeps the row's agreed tags, when it
    // was settled, who wrote what, what the vendor held before its trash, what
    // the connector reads back, the occurrence it is at, and what is yet to be
    // said.
    const was = this.get(id);
    const next: Agreement = { ...agreement };
    Reflect.deleteProperty(next, "savedAt");
    for (const key of [
      "tags",
      "settled",
      "carriedAs",
      "byHand",
      "unsent",
      "wrote",
      "beforeTrash",
      "newer",
      "trashWord",
      "beside",
      "occurrence",
      "unsaid",
    ] as const)
      if (next[key] === undefined && was?.[key] !== undefined)
        Object.assign(next, { [key]: was[key] });
    const alike = alikeAfter(was, next);
    Reflect.deleteProperty(next, "alike");
    if (alike !== undefined) next.alike = alike;
    const of = (was && agreedAs(was)) ?? this.hooks?.kindOf(id);
    if (of !== undefined) next.of = of;
    for (const key of ["byHand", "unsent", "wrote", "beside"] as const)
      if (Object.keys(next[key] ?? {}).length === 0)
        Reflect.deleteProperty(next, key);
    // Only of a create that isn't settled do these say anything.
    if (next.attempted === undefined && next.made === undefined) {
      Reflect.deleteProperty(next, "tried");
      if (Object.keys(next.sent ?? {}).length === 0)
        Reflect.deleteProperty(next, "sent");
    }
    if (
      next.state !== "trashed" &&
      next.waiting?.[stateKey] === undefined &&
      this.hooks?.isUnanswered(id) !== true
    ) {
      Reflect.deleteProperty(next, "beforeTrash");
      Reflect.deleteProperty(next, "newer");
      Reflect.deleteProperty(next, "trashWord");
      Reflect.deleteProperty(next, "missed");
    }
    if (
      Object.keys({
        ...next.newer?.properties,
        ...next.newer?.movedOn,
        ...next.newer?.connections,
      }).length === 0
    )
      Reflect.deleteProperty(next, "newer");
    const waits = Object.entries(next.edited ?? {}).filter(
      ([key]) => next.waiting?.[key] !== undefined,
    );
    Reflect.deleteProperty(next, "edited");
    if (waits.length > 0) next.edited = Object.fromEntries(waits);
    // A move ends where the field is agreed again, or the vendor moved back.
    const moved = Object.entries(agreement.moved ?? {}).filter(
      ([field, from]) =>
        ![from, at(agreement.marfa, field)].includes(
          at(agreement.vendor, field),
        ),
    );
    Reflect.deleteProperty(next, "moved");
    if (moved.length > 0) next.moved = Object.fromEntries(moved);
    for (const key of [
      "begun",
      "unsaid",
      "edges",
      "tried",
      "sent",
      "beside",
    ] as const)
      if (next[key] !== undefined && !fitsWhole(next))
        Reflect.deleteProperty(next, key);
    for (const key of ["unsent", "theirs", "edited", "moved"] as const)
      if (next[key] !== undefined && !fits(next))
        Reflect.deleteProperty(next, key);
    if (next.tags !== undefined && !fits(next))
      next.tags = tagsAsMarks(next.tags);
    return next;
  }

  // A purged row's agreement goes with it on the instance.
  forget(id: string): void {
    this.pending.delete(id);
    this.read.delete(id);
  }

  clear(id: string): void {
    this.hooks?.changed(id);
    this.pending.set(id, null);
  }

  // Keeps what these say before it is acted on, and answers the rows that Marfa
  // kept nothing of, which must then not be acted on. Those with nothing kept
  // yet, such as of rows just made, go along: what a person then changes on one
  // would be lost.
  async keep(
    ids: Iterable<string>,
    check: () => void,
  ): Promise<ReadonlySet<string>> {
    const named = [...ids];
    if (named.length === 0) return new Set();
    for (const [id, agreement] of this.pending)
      if (agreement !== null && !this.read.get(id)) named.push(id);
    return this.flush(named, check);
  }

  private linkKept(id: string, agreement: Agreement): string | undefined {
    // The vendor gave the item the one that is about to be written.
    return agreement.copy === true
      ? undefined
      : linkToKeep(
          agreement.of ?? this.ownTypeOf(id),
          agreement.linking ?? agreement.link,
          isAlike(agreement),
        );
  }

  // Answers those that Marfa kept nothing of: one too large stays as it was
  // last kept there, and one skipped is forgotten.
  async flush(
    only?: readonly string[],
    check?: () => void,
  ): Promise<ReadonlySet<string>> {
    const unkept = new Set<string>();
    const snapshot = new Map(
      [...new Set(only ?? this.pending.keys())].flatMap((id) => {
        const agreement = this.pending.get(id);
        return agreement === undefined ? [] : [[id, agreement] as const];
      }),
    );
    const set: AgreementWrite[] = [];
    const clear: string[] = [];
    for (const [id, agreement] of snapshot) {
      if (this.oversized.get(id) === "unsaved") this.oversized.delete(id);
      if (agreement === null) {
        clear.push(id);
        continue;
      }
      if (!fits(agreement)) {
        if (!this.oversized.has(id)) this.oversized.set(id, "unsaved");
        unkept.add(id);
        this.hooks?.acknowledged(id);
        continue;
      }
      const link = this.linkKept(id, agreement);
      set.push({
        item_id: id,
        waiting: isListed(agreement),
        record: agreement,
        ...(link !== undefined && { link }),
      });
    }
    for (
      let at = 0;
      at < Math.max(set.length, clear.length);
      at += perRequest
    ) {
      check?.();
      const writing = set.slice(at, at + perRequest);
      const clearing = clear.slice(at, at + perRequest);
      const skipped = await this.write(writing, clearing);
      for (const id of [
        ...writing.map((entry) => entry.item_id),
        ...clearing,
      ]) {
        const agreement = snapshot.get(id);
        if (skipped.has(id)) {
          if (agreement !== null) {
            unkept.add(id);
            this.skipped.add(id);
          }
          this.forget(id);
          this.hooks?.acknowledged(id);
          continue;
        }
        if (agreement === undefined || this.pending.get(id) !== agreement)
          continue;
        this.read.set(id, agreement);
        this.pending.delete(id);
        this.hooks?.acknowledged(id);
      }
    }
    return unkept;
  }

  // Answers those that Marfa skipped.
  private async write(
    set: readonly AgreementWrite[],
    clear: readonly string[],
  ): Promise<ReadonlySet<string>> {
    this.hooks?.check();
    const result: unknown = await this.marfa.writeAgreements(
      this.connectorId,
      this.process,
      set,
      clear,
    );
    const ids = new Set([...set.map((entry) => entry.item_id), ...clear]);
    if (
      !isRecord(result) ||
      !Array.isArray(result["skipped"]) ||
      !result["skipped"].every((id) => typeof id === "string" && ids.has(id)) ||
      new Set(result["skipped"]).size !== result["skipped"].length ||
      !Number.isInteger(result["written"]) ||
      !Number.isInteger(result["cleared"])
    ) {
      throw new Error("invalid agreement acknowledgment");
    }
    const skipped = new Set(result["skipped"] as string[]);
    const written = set.filter((entry) => !skipped.has(entry.item_id)).length;
    const clearable = clear.filter((id) => !skipped.has(id)).length;
    // cleared counts deleted rows, not accepted clear IDs. A readable row
    // without an agreement correctly acknowledges an idempotent clear as 0.
    if (
      result["written"] !== written ||
      (result["cleared"] as number) < 0 ||
      (result["cleared"] as number) > clearable
    ) {
      throw new Error("invalid agreement acknowledgment counts");
    }
    return skipped;
  }

  // Writes once more each agreement that holds no link in Marfa. Marfa lists the
  // one written longest ago first, so a pass that is cut short goes on where it
  // stopped, and this one ends where it meets the first that it wrote.
  async giveLinks(
    typesOf: (ids: readonly string[]) => Promise<ReadonlyMap<string, string>>,
    signal: AbortSignal,
  ): Promise<void> {
    const given = new Set<string>();
    let batch: { id: string; waiting: boolean; agreement: Agreement }[] = [];
    const give = async (): Promise<void> => {
      const unnamed = batch.filter(
        ({ id, agreement: { of } }) => (of ?? this.ownTypeOf(id)) === undefined,
      );
      const types =
        unnamed.length === 0
          ? new Map<string, string>()
          : await typesOf(unnamed.map(({ id }) => id));
      const set = batch.flatMap(({ id, waiting, agreement }) => {
        const link =
          this.linkKept(id, agreement) ??
          linkToKeep(types.get(id), agreement.link, isAlike(agreement));
        return link === undefined
          ? []
          : [{ item_id: id, waiting, record: agreement, link }];
      });
      batch = [];
      if (set.length === 0) return;
      await this.write(set, []);
      for (const { item_id: id } of set) given.add(id);
    };
    for await (const row of this.marfa.agreements(this.connectorId, signal)) {
      if (given.has(row.item_id)) break;
      const agreement = agreementOf(row.record);
      if (row.link !== null || agreement?.link === undefined) continue;
      const dated = {
        ...agreement,
        savedAt: savedAtOf(agreement, row.updated_at, this.restoredAt),
      };
      // Without its time, the write would pass for a later agreement.
      if (!fitsWhole(dated)) continue;
      batch.push({ id: row.item_id, waiting: row.waiting, agreement: dated });
      if (batch.length === perRequest) await give();
    }
    await give();
  }

  // The links that Marfa holds now of those that are purged. It lets go of one
  // once an item of that ID is there again.
  async purgedAmong(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const found = new Map<string, string>();
    for (let at = 0; at < ids.length; at += perRequest) {
      const { purged } = await this.marfa.lookupAgreements(
        this.connectorId,
        ids.slice(at, at + perRequest),
      );
      for (const { item_id: id, link } of purged) found.set(id, link);
    }
    return found;
  }

  // One whose item is there again holds an agreement, which a clear would take.
  async clearPurged(ids: readonly string[]): Promise<void> {
    for (let at = 0; at < ids.length; at += perRequest) {
      const page = ids.slice(at, at + perRequest);
      const { data } = await this.marfa.lookupAgreements(
        this.connectorId,
        page,
      );
      const back = new Set(data.map((row) => row.item_id));
      const gone = page.filter((id) => !back.has(id));
      if (gone.length > 0) await this.write([], gone);
    }
  }
}
