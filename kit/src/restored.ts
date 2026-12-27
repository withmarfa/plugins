import {
  agreedPosition,
  laterThan,
  mark,
  type Agreement,
} from "./agreement.js";
import type { Item } from "./define.js";
import { withoutPlace, type LeftRows } from "./left-rows.js";
import type { Edge, Version } from "./marfa.js";
import { unpackPositions } from "./purges.js";
import { making } from "./replay.js";
import type { Spec } from "./rows.js";
import { wireOf } from "./shipped.js";
import { rememberMove } from "./status.js";
import type { CarriedKind, Kept } from "./store.js";
import { backup, unsentMark } from "./unsent.js";
import type { EdgeSeen, LogRead } from "./watch.js";

export interface TakenOver {
  readonly instance: string;
  readonly at: string;
  // The head of this instance's log, from which every change made here is read.
  readonly cursor: string | undefined;
  readonly kinds: readonly {
    readonly type: string;
    readonly carriesFrom: string | undefined;
    readonly target: string | undefined;
  }[];
}

// Another instance kept this state, and may have sent what waits in it since.
// Its places in the log are of that instance's log too. Every kind then begins
// here, as one that is turned on does. Answers what is let go of.
export function takeOver(
  kept: Kept,
  { instance, at, cursor, kinds }: TakenOver,
): [string, string][] {
  const purges = new Set([
    ...(kept.purges ?? []).map(({ id }) => id),
    ...(kept.outbound ?? []).flatMap(({ change, purged }) =>
      change.kind === "purged" || purged !== undefined ? [change.item.id] : [],
    ),
  ]);
  const purged = (kept.loggedPurges ?? []).reduce(
    (sum, { at: positions }) => sum + unpackPositions(positions).length,
    purges.size,
  );
  const creates =
    new Set([
      ...Object.keys(kept.unanswered?.sent ?? {}),
      ...(kept.outbound ?? [])
        .filter(making)
        .map(({ change }) => change.item.id),
    ]).size + (kept.unanswered?.more?.count ?? 0);
  for (const key of [
    "cursor",
    "outbound",
    "purges",
    "loggedPurges",
    "purgedWith",
    "purgesFrom",
    "unanswered",
    "agreedSince",
  ] as const)
    Reflect.deleteProperty(kept, key);
  kept.instance = instance;
  kept.restoredAt = at;
  if (cursor !== undefined) kept.cursor = cursor;
  // Followed no further than the cursor, each type is compared whole.
  kept.watched = [];
  kept.carried = Object.fromEntries(
    kinds.map(({ type, carriesFrom }): [string, CarriedKind] => [
      type,
      {
        on: false,
        ...(carriesFrom !== undefined && { key: carriesFrom }),
        since: at,
      },
    ]),
  );
  const leftRows: Record<string, Record<string, LeftRows>> = {};
  for (const { type: own, target } of kinds) {
    const types = new Set([
      ...Object.keys(kept.leftRows?.[own] ?? {}),
      ...Object.keys(kept.onTypes?.[own] ?? {}),
    ]);
    for (const type of types) {
      (leftRows[own] ??= {})[type] = {
        ...withoutPlace(kept.leftRows?.[own]?.[type] ?? {}),
        ...(cursor !== undefined &&
          type !== target && { from: cursor, unproven: true as const }),
      };
    }
  }
  kept.leftRows = leftRows;
  const one = purged === 1;
  return [
    [
      "restored",
      `the connector's state came with ${backup}, so nothing that waited there is sent to the vendor. What is done in Marfa from now on is sent. The vendor may still hold an item that was purged just before the backup`,
    ],
    ...(purged === 0
      ? []
      : [
          [
            "purges-let-go:restored",
            `${String(purged)} ${one ? "purge" : "purges"} that waited in ${backup} ${one ? "is" : "are"} not sent, so the vendor may still hold ${one ? "that item" : "those items"}. If ${one ? "it is" : "they are"} no longer wanted, delete ${one ? "it" : "them"} there`,
          ] satisfies [string, string],
        ]),
    ...(creates === 0
      ? []
      : [
          [
            "creates-let-go:restored",
            `the vendor had not answered whether it made ${String(creates)} new ${creates === 1 ? "item" : "items"} by the time of ${backup}, so ${creates === 1 ? "it is" : "they are"} not sent again. The vendor may hold a copy, which can come in as another item`,
          ] satisfies [string, string],
        ]),
  ];
}

export const unsentAs = (
  { unsent, ...agreement }: Agreement,
  field: string,
  word: string | null,
): Agreement => ({
  ...agreement,
  unsent: { ...unsent, [field]: { ...unsent?.[field], mark: mark(word) } },
});

// A move of a row whose status is not to be sent, which stays so.
export function rememberUnsent(
  agreement: Agreement,
  field: string,
  written: string | null,
  view: unknown,
  type: string,
): Agreement {
  const next = rememberMove(
    unsentAs(agreement, field, written),
    field,
    written,
    view,
    type,
    false,
  );
  const base = agreement.paired?.base;
  return next.paired === undefined || base === undefined
    ? next
    : { ...next, paired: { ...next.paired, base } };
}

export const saysRestored = (key: string): boolean =>
  key === "restored" ||
  key.startsWith("restored-") ||
  key.endsWith(":restored");

export function droppedText(
  type: string,
  {
    binned,
    made,
    others,
  }: {
    readonly binned: readonly string[];
    readonly made: readonly string[];
    readonly others: number;
  },
): [string, string][] {
  const one = (count: number): boolean => count === 1;
  const rows = (count: number): string =>
    `${String(count)} ${one(count) ? "row" : "rows"} of ${type}`;
  const some = (ids: readonly string[]): string =>
    `${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` and ${String(ids.length - 5)} more` : ""}`;
  return [
    ...(binned.length === 0
      ? []
      : [
          [
            `restored-binned:${type}`,
            `${rows(binned.length)} went to the bin before ${backup}, and the vendor may still hold ${one(binned.length) ? "it" : "them"}, since a trash that waited there is not sent, and nor is a purge of one now. To delete one at the vendor, restore it and put it in the bin again: ${some(binned)}`,
          ] satisfies [string, string],
        ]),
    ...(made.length === 0
      ? []
      : [
          [
            `restored-made:${type}`,
            `${rows(made.length)} made before ${backup} ${one(made.length) ? "is" : "are"} not made at the vendor until ${one(made.length) ? "it changes" : "each changes"}. If the vendor made one meanwhile, it can come in as another item: ${some(made)}`,
          ] satisfies [string, string],
        ]),
    ...(others === 0
      ? []
      : [
          [
            `restored-changed:${type}`,
            `${rows(others)} ${one(others) ? "holds a change" : "hold changes"} that waited in ${backup}, so ${one(others) ? "it stays" : "they stay"} in Marfa only. A change made from now on is sent`,
          ] satisfies [string, string],
        ]),
  ];
}

// What was done to a row since its kind's `since`, which is left to be sent.
export interface DoneSince {
  readonly fields: ReadonlySet<string>;
  readonly state: boolean;
  readonly tags: boolean;
  // Marfa answers no version of a row in the bin, so its fields are settled once
  // it's out.
  readonly fieldsUnread?: true;
}

export const nothingDone: DoneSince = {
  fields: new Set(),
  state: false,
  tags: false,
};

// One version of a row by the kind's own names, and when the next replaced it.
export interface Written extends Pick<Version, "version"> {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly byKit: boolean;
  readonly until?: string;
}

// Which of the fields somebody wrote since. The kit's own write, such as the move
// of a row onto another type, can change how a value reads. `versions` are in
// order, and one that Marfa no longer keeps leaves those before it unknown.
export function writtenSince(
  kind: Spec,
  fields: readonly string[],
  versions: readonly Written[],
  since: string,
): ReadonlySet<string> {
  const written = new Set<string>();
  for (let at = versions.length - 1; at > 0; at -= 1) {
    const [before, after] = [versions[at - 1], versions[at]];
    if (
      before?.version !== (after?.version ?? 0) - 1 ||
      after === undefined ||
      !laterThan(before.until, since)
    )
      break;
    if (after.byKit) continue;
    for (const field of fields)
      if (unsentMark(kind, before, field) !== unsentMark(kind, after, field))
        written.add(field);
  }
  return written;
}

// A change of state moves no version, so the log alone says when a row left the
// bin or the archive.
export const stateMovedSince = (
  { state, trashed_at }: Pick<Item, "state" | "trashed_at">,
  seen: ReturnType<LogRead["rows"]["get"]>,
  since: string,
): boolean =>
  state === "trashed"
    ? laterThan(trashed_at ?? undefined, since)
    : seen?.frames.some(
        ({ event, item }) =>
          (event === "item.restored" || event === "item.state_changed") &&
          laterThan(item.updated_at, since),
      ) === true;

// The connections as they stood at `since`, as far as the edges and the log say,
// for what was done since to differ from them. `shown` holds what this
// instance's log says of the row.
export function standingAt(
  since: string,
  standing: Readonly<Record<string, Readonly<Record<string, number | null>>>>,
  agreement: Agreement,
  edges: readonly Edge[],
  shown: readonly EdgeSeen[],
): Record<string, Record<string, number | null>> {
  return Object.fromEntries(
    Object.entries(standing).map(([type, now]) => {
      const agreed = agreement.connections?.[type] ?? [];
      const before = new Map(Object.entries(now));
      const place = (target: string, position: number | null): void => {
        const was = agreedPosition(agreement, type, target);
        before.set(target, was === undefined ? position : was.marfa);
      };
      for (const edge of edges) {
        if (edge.edge_type !== type || !laterThan(edge.updated_at, since))
          continue;
        const position = now[edge.to_id];
        if (position === undefined) continue;
        if (agreed.includes(edge.to_id)) place(edge.to_id, position);
        else before.delete(edge.to_id);
      }
      const wire = wireOf(type);
      for (const { edge, gone } of shown) {
        const target = wire.inbound ? edge.from_id : edge.to_id;
        if (
          gone &&
          edge.edge_type === wire.edge &&
          agreed.includes(target) &&
          !Object.hasOwn(now, target)
        )
          place(target, null);
      }
      return [type, Object.fromEntries(before)];
    }),
  );
}
