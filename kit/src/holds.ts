import { createHash } from "node:crypto";
import type { Setting, SettingsDeclaration } from "./define.js";

/**
 * The default `limit` of a hold: a batch of more than this, and of more than a
 * quarter of its whole, is held, as Marfa's folder rule holds a mass removal,
 * so a small whole can still be emptied.
 */
export const holdLimit = 20;

export const holdShare = 0.25;

// More than this many is held whatever the share, as Marfa's folder ceiling
// pauses a removal in a large folder. No `limit` a connector gives raises it.
export const holdCeiling = 100;

// The most archives one run writes, and the most keys the state keeps, 8 bytes
// a key, so they stay far under the 512 KiB the state may take.
export const releaseLimit = 16_000;

/** Whether `count` of the `size` of a whole is held: the delete hold's rule. */
export function overHold(
  count: number,
  size: number,
  limit = holdLimit,
): boolean {
  return count > holdCeiling || (count > limit && count > size * holdShare);
}

// Archives are inferred from what the vendor no longer reports, and a source
// that wrongly reads as empty reports every row gone, so a batch is also held
// when it takes every active row of the kind, whatever the size of the kind.
// Deletes are not held by this: a person trashed those rows in Marfa.
export function archivesOverHold(count: number, size: number): boolean {
  return overHold(count, size) || (count > 0 && count >= size);
}

// The count and a short hash of the members, in any order, after the
// confirmation last spent, so the same members once released need a new
// confirmation.
export function confirmationOf(
  count: number,
  members: readonly string[],
  spent: string | undefined,
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([spent ?? null, [...members].sort()]))
    .digest("hex")
    .slice(0, 12);
  return `${String(count)}:${hash}`;
}

/** What a hold keeps of a batch for the next run. */
export interface KeptBatch {
  /** `true` while the batch waits for a value, `false` once its value let it go and none of it has gone. */
  readonly held?: boolean;
  readonly spent?: string;
}

export interface JudgedBatch {
  /** Whether the batch is large enough to hold, as `overHold` says. */
  readonly over: boolean;
  readonly count: number;
  /**
   * What would go, by ids that don't change between runs. Where one setting
   * confirms more than one hold, name what each hold is on too, or the value
   * for one releases another with the same members.
   */
  readonly members: readonly string[];
  /** The owner's setting that confirms the batch. */
  readonly given: unknown;
  readonly kept?: KeptBatch | undefined;
}

export interface BatchJudgment {
  /** The value to ask the owner for, where the batch is held. */
  readonly ask?: string;
  /** What to keep at once, and give back on the next run. */
  readonly kept: KeptBatch;
  /** Where the owner's value let the batch go, what to keep in place of `kept` once some of it has gone. */
  readonly gone?: KeptBatch;
}

/**
 * Whether a batch may go: held where `ask` gives the value to confirm it. What
 * is left of a held batch stays held, however few, until its value is given.
 *
 * Call it on every run until a `count` of 0 ends the hold. A value is spent
 * once some of its batch has gone, so a run that sends none spends no value.
 */
export function judgeBatch({
  over,
  count,
  members,
  given,
  kept = {},
}: JudgedBatch): BatchJudgment {
  if (count === 0 || (!over && kept.held !== true)) {
    const spent =
      typeof given === "string" && given !== "" ? given : kept.spent;
    return { kept: spent === undefined ? {} : { spent } };
  }
  const value = confirmationOf(count, members, kept.spent);
  return given === value
    ? { kept: { ...kept, held: false }, gone: { spent: value } }
    : { ask: value, kept: { ...kept, held: true } };
}

export function confirmSetting(
  connector: string,
  what: "deletes" | "archives",
): string {
  const stem = connector
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${stem}_confirm_${what}`;
}

export function confirmSettingProblem(
  settings: SettingsDeclaration,
  name: string,
): string | undefined {
  const found: Setting | undefined = settings.find((one) => one.name === name);
  if (found === undefined)
    return `the setting ${name}, which it does not declare`;
  if (found.kind !== "text" || found.secret === true)
    return `the setting ${name} as text that is not secret`;
  return undefined;
}

export interface Deleting {
  readonly id: string;
  /**
   * How many things it deletes at the vendor, cascades included, such as the
   * bookmarks a deleted collection takes with it. Where left out, one and each
   * id `takes` lists.
   */
  readonly count?: number;
  /**
   * What the cascade deletes with it: the ids, or a stable digest of them where
   * too many to list, so a confirmation names what goes, not only how much. A
   * digest needs `count`.
   */
  readonly takes?: readonly string[] | string;
  /** Whether a trash in Marfa sends it, which restoring the row undoes. */
  readonly trashed?: boolean;
  /**
   * What the vendor does with it, such as `trash` or `purge`, where it has more
   * than one way to delete.
   */
  readonly operation?: string;
}

export interface DeletingFrom {
  /**
   * Where, as the owner reads it after the count, such as `on Work`; it also
   * names the whole in the confirmation.
   */
  readonly where: string;
  readonly size: number;
  readonly deletes: readonly Deleting[];
}

export interface DeleteBatch {
  readonly vendor: string;
  readonly things: string;
  /**
   * More than this many, and more than a quarter of a whole, is held. 20 where
   * left out. More than 100 is held whatever this is and whatever the share.
   */
  readonly limit?: number;
  /**
   * Every whole the batch deletes from, those under the limit included, since a
   * confirmation names the whole batch.
   */
  readonly from: readonly DeletingFrom[];
}

export interface ConfirmedDelete {
  /** The trashed or purged row, as `change.item.id` names it. */
  readonly item: string;
  /** What goes, as the owner reads it after "delete", such as `the list "Work" and its 12 tasks`. */
  readonly what: string;
  /** The vendor's id of what is deleted. */
  readonly id: string;
  /** The vendor's id of everything the delete takes with it, whether or not Marfa holds it. */
  readonly takes: readonly string[];
  /** The type of the rows `takes` names by their link. */
  readonly type: string;
}

export interface ConfirmedDeletes {
  readonly vendor: string;
  readonly deletes: readonly ConfirmedDelete[];
}

export interface DeletesWaiting {
  readonly why?: string;
  readonly blocked?: readonly string[];
  readonly unread: readonly string[];
}

interface AskedDelete extends ConfirmedDelete {
  readonly trashedAt: string | null;
}

// Each key is kept as the first 8 bytes of its SHA-256, packed in base64 by
// type, and matched against the type's active rows.
export interface KeptHolds {
  // Archives the vendor reported gone that no run has written yet, so a
  // deletion the vendor reports once is not lost.
  gathered?: Record<string, string>;
  // Archives a run released and has not yet all written, which the next run
  // finishes first.
  releasing?: { hashes: Record<string, string> };
  // Purges a value released, which go on the runs that can purge them with no
  // other value, for as long as each scheduled run names them.
  purging?: Record<string, string>;
  // A spent value confirms nothing again, so the owner may leave it set or
  // clear it.
  confirmed?: { deletes?: string; archives?: string };
  // The kinds whose archives, and whether deletes, an earlier run held. What is
  // left of a held batch stays held however few are left, since a listing that
  // takes several runs, or an owner who restores row by row, shrinks it in steps.
  unconfirmed?: { deletes?: true; archives?: string[] };
}

const hashBytes = 8;

export function keyHash(type: string, key: string): string {
  return createHash("sha256")
    .update(`${type}\n${key}`)
    .digest()
    .subarray(0, hashBytes)
    .toString("hex");
}

export function packed(hashes: Iterable<string>): string {
  return Buffer.concat(
    [...hashes].map((one) => Buffer.from(one, "hex")),
  ).toString("base64");
}

export function unpacked(value: unknown): Set<string> | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.length % hashBytes !== 0) return undefined;
  const hashes = new Set<string>();
  for (let at = 0; at < bytes.length; at += hashBytes)
    hashes.add(bytes.subarray(at, at + hashBytes).toString("hex"));
  return hashes;
}

function packedByType(given: unknown): Record<string, string> | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  const byType: Record<string, string> = {};
  for (const [type, list] of Object.entries(given))
    if (typeof list === "string" && unpacked(list) !== undefined)
      byType[type] = list;
  return Object.keys(byType).length > 0 ? byType : undefined;
}

export function readHolds(kept: Record<string, unknown>): KeptHolds {
  const confirmed: { deletes?: string; archives?: string } = {};
  const given = kept["confirmed"];
  if (typeof given === "object" && given !== null) {
    const { deletes, archives } = given as Record<string, unknown>;
    if (typeof deletes === "string") confirmed.deletes = deletes;
    if (typeof archives === "string") confirmed.archives = archives;
  }
  let releasing: KeptHolds["releasing"];
  const release = kept["releasing"];
  if (typeof release === "object" && release !== null) {
    const { hashes } = release as Record<string, unknown>;
    const byType = packedByType(hashes);
    if (byType !== undefined) releasing = { hashes: byType };
  }
  const unconfirmed: { deletes?: true; archives?: string[] } = {};
  const waits = kept["unconfirmed"];
  if (typeof waits === "object" && waits !== null) {
    const { deletes, archives } = waits as Record<string, unknown>;
    if (deletes === true) unconfirmed.deletes = true;
    if (Array.isArray(archives))
      unconfirmed.archives = archives.filter(
        (type) => typeof type === "string",
      );
  }
  const gathered = packedByType(kept["gathered"]);
  const purging = packedByType(kept["purging"]);
  return {
    ...(gathered !== undefined && { gathered }),
    ...(purging !== undefined && { purging }),
    ...(releasing !== undefined && { releasing }),
    ...(Object.keys(confirmed).length > 0 && { confirmed }),
    ...(Object.keys(unconfirmed).length > 0 && { unconfirmed }),
  };
}

// As many as fit in `room`, the first always in part.
function listing(all: readonly string[], room: number): string {
  for (let shown = all.length; shown > 0; shown -= 1) {
    const rest = all.length - shown;
    const text = [
      ...all.slice(0, shown),
      ...(rest > 0 ? [`${String(rest)} more`] : []),
    ].join(" and ");
    if (text.length <= room) return text;
    if (shown === 1) return `${text.slice(0, Math.max(0, room - 3))}...`;
  }
  return "";
}

function stale(
  setting: string,
  given: unknown,
  spent: string | undefined,
): string {
  if (typeof given !== "string" || given === "") return "";
  return given === spent
    ? ` ${setting} is ${given}, which was set for an earlier batch and confirms nothing again.`
    : ` ${setting} is ${given}, which names another batch.`;
}

function takenBy(takes: Deleting["takes"]): string {
  if (takes === undefined) return "";
  if (typeof takes === "string") return `digest:${takes}`;
  return createHash("sha256")
    .update(JSON.stringify([...new Set(takes)].sort()))
    .digest("hex");
}

interface HoldOptions {
  readonly connector: string;
  readonly vendor: string;
  readonly settings: SettingsDeclaration;
  readonly env: Readonly<Record<string, unknown>>;
  readonly archiving: ReadonlyMap<string, string>;
  readonly stored: KeptHolds;
  readonly info: (message: string) => void;
  readonly condition: (key: string, message: string) => void;
  // The longest condition kept.
  readonly conditionCap: number;
}

export interface Settling {
  /** Whether the run read everything, so what it names of a kind is all there is. */
  readonly whole: boolean;
  /**
   * The active rows of a kind the connector holds. With `most`, listing stops
   * once that many are found and `complete` is false, and `total` is only
   * those listed. `among` is a batch: `keys` includes any the connector holds,
   * and no key it does not, even when the listing stopped first.
   */
  readonly active: (
    type: string,
    most?: number,
    among?: readonly string[],
  ) => Promise<
    { keys: ReadonlySet<string>; total: number; complete: boolean } | undefined
  >;
  readonly save: () => Promise<void>;
  readonly write: (type: string, keys: readonly string[]) => Promise<void>;
  readonly purge: (type: string, keys: readonly string[]) => Promise<void>;
}

export class Holds {
  private readonly pending = new Map<string, Map<string, string | undefined>>();
  // Never kept: the connector names what the vendor withdrew on every run.
  private readonly purging = new Map<string, Set<string>>();
  private readonly released = new Map<string, Set<string>>();
  private releasing: { hashes: Map<string, Set<string>> } | undefined;
  private archivesSpent: string | undefined;
  private deletes: KeptBatch;
  // As they are once the vendor takes a delete of the batch a value released.
  private deletesGone: KeptBatch | undefined;
  private archivesUnconfirmed: ReadonlySet<string>;
  // By type, the hashes of a batch an earlier run held, as this run began.
  private readonly heldBefore: ReadonlyMap<string, ReadonlySet<string>>;
  private asking = "";
  private readonly asked = new Map<string, AskedDelete>();

  constructor(private readonly options: HoldOptions) {
    const kept = options.stored.releasing;
    if (kept !== undefined) {
      const hashes = new Map<string, Set<string>>();
      for (const [type, list] of Object.entries(kept.hashes)) {
        const one = unpacked(list);
        if (one !== undefined && options.archiving.has(type))
          hashes.set(type, one);
      }
      if (hashes.size > 0) this.releasing = { hashes };
    }
    for (const [type, list] of Object.entries(options.stored.gathered ?? {})) {
      const one = unpacked(list);
      if (one !== undefined && options.archiving.has(type))
        this.pending.set(
          type,
          new Map([...one].map((hash) => [hash, undefined])),
        );
    }
    for (const [type, list] of Object.entries(options.stored.purging ?? {})) {
      const one = unpacked(list);
      if (one !== undefined && options.archiving.has(type))
        this.released.set(type, one);
    }
    const { confirmed, unconfirmed } = options.stored;
    this.archivesSpent = confirmed?.archives;
    this.deletes = {
      ...(confirmed?.deletes !== undefined && { spent: confirmed.deletes }),
      ...(unconfirmed?.deletes === true && { held: true }),
    };
    const { archives = [] } = unconfirmed ?? {};
    this.archivesUnconfirmed = new Set(
      archives.filter((type) => options.archiving.has(type)),
    );
    this.heldBefore = new Map(
      [...this.archivesUnconfirmed].map((type) => [
        type,
        new Set(this.pending.get(type)?.keys()),
      ]),
    );
  }

  private release(type: string, purges: readonly string[]): void {
    if (purges.length === 0) return;
    const held = this.released.get(type) ?? new Set<string>();
    for (const key of purges) held.add(keyHash(type, key));
    this.released.set(type, held);
  }

  holdsArchives(type: string): boolean {
    return this.options.archiving.has(type);
  }

  gather(type: string, keys: readonly string[]): void {
    const held = this.pending.get(type) ?? new Map<string, string>();
    for (const key of keys) held.set(keyHash(type, key), key);
    if (held.size > 0) this.pending.set(type, held);
  }

  purge(type: string, keys: readonly string[]): void {
    if (keys.length === 0) return;
    const held = this.purging.get(type) ?? new Set<string>();
    for (const key of keys) held.add(key);
    this.purging.set(type, held);
  }

  // Whether the vendor's archive of the key waits to be released.
  archives(type: string, key: string): boolean {
    return this.pending.get(type)?.has(keyHash(type, key)) === true;
  }

  sent(type: string, keys: readonly string[]): void {
    const purging = this.purging.get(type);
    for (const key of keys) purging?.delete(key);
    if (purging?.size === 0) this.purging.delete(type);
    this.stillThere(type, keys);
  }

  // A purge stands: the vendor can still have what it withdrew.
  stillThere(type: string, keys: Iterable<string>): void {
    const held = this.pending.get(type);
    if (held === undefined) return;
    for (const key of keys) held.delete(keyHash(type, key));
    if (held.size === 0) this.pending.delete(type);
  }

  // `deleted` says whether the vendor took a delete this run.
  kept(deleted = false): KeptHolds {
    const releasing = this.releasing;
    let room = releaseLimit;
    for (const hashes of [
      ...(releasing?.hashes.values() ?? []),
      ...this.released.values(),
    ])
      room -= hashes.size;
    const gathered: Record<string, string> = {};
    for (const [type, held] of this.pending) {
      if (room <= 0) break;
      const hashes = [...held.keys()].slice(0, room);
      room -= hashes.length;
      gathered[type] = packed(hashes);
    }
    const { spent, held } =
      (deleted ? this.deletesGone : undefined) ?? this.deletes;
    const confirmed = {
      ...(spent !== undefined && { deletes: spent }),
      ...(this.archivesSpent !== undefined && { archives: this.archivesSpent }),
    };
    return {
      ...(Object.keys(gathered).length > 0 && { gathered }),
      ...(releasing !== undefined && {
        releasing: {
          hashes: Object.fromEntries(
            [...releasing.hashes].map(([type, hashes]) => [
              type,
              packed(hashes),
            ]),
          ),
        },
      }),
      ...(this.released.size > 0 && {
        purging: Object.fromEntries(
          [...this.released].map(([type, hashes]) => [type, packed(hashes)]),
        ),
      }),
      ...(Object.keys(confirmed).length > 0 && { confirmed }),
      ...((held === true || this.archivesUnconfirmed.size > 0) && {
        unconfirmed: {
          ...(held === true && { deletes: true }),
          ...(this.archivesUnconfirmed.size > 0 && {
            archives: [...this.archivesUnconfirmed],
          }),
        },
      }),
    };
  }

  holdDeletes(batch: DeleteBatch): void {
    const setting = confirmSetting(this.options.connector, "deletes");
    const problem = confirmSettingProblem(this.options.settings, setting);
    if (problem !== undefined) throw new Error(`holdDeletes needs ${problem}`);
    const limit = batch.limit ?? holdLimit;
    const wholes = batch.from.map((whole) => {
      const byId = new Map<
        string,
        {
          count: number;
          takes: string;
          trashed: boolean;
          operations: readonly string[];
        }
      >();
      for (const one of whole.deletes) {
        if (typeof one.takes === "string" && one.count === undefined)
          throw new Error(
            `holdDeletes needs a count for ${one.id}, whose takes is a digest`,
          );
        const count =
          one.count ??
          1 + (Array.isArray(one.takes) ? new Set(one.takes).size : 0);
        if (!Number.isInteger(count) || count < 0)
          throw new Error(
            `holdDeletes takes a whole count for ${one.id}, not ${String(count)}`,
          );
        const was = byId.get(one.id);
        const takes = takenBy(one.takes);
        byId.set(one.id, {
          count: Math.max(count, was?.count ?? 0),
          takes: was === undefined || was.takes < takes ? takes : was.takes,
          trashed: one.trashed === true || was?.trashed === true,
          operations: [
            ...new Set([
              ...(was?.operations ?? []),
              ...(one.operation === undefined ? [] : [one.operation]),
            ]),
          ].sort(),
        });
      }
      const count = [...byId.values()].reduce((sum, one) => sum + one.count, 0);
      return { whole, byId, count };
    });
    const held = wholes.filter(({ whole, count }) =>
      overHold(count, whole.size, limit),
    );
    const count = wholes.reduce((sum, one) => sum + one.count, 0);
    if (count === 0) return;
    const members = wholes.flatMap(({ whole, byId }) =>
      [...byId].map(([id, one]) =>
        JSON.stringify([
          whole.where,
          id,
          one.count,
          one.takes,
          one.trashed,
          one.operations,
        ]),
      ),
    );
    const given = this.options.env[setting];
    const {
      ask: value,
      kept,
      gone,
    } = judgeBatch({
      over: held.length > 0,
      count,
      members,
      given,
      kept: this.deletes,
    });
    this.deletes = kept;
    this.deletesGone = gone;
    if (value === undefined) {
      if (gone !== undefined)
        this.options.info(
          `${setting} confirms deleting ${String(count)} ${batch.things} from ${batch.vendor}`,
        );
      return;
    }
    const listed = held.map(
      ({ whole, count: one }) =>
        `${String(one)} of the ${String(whole.size)} ${batch.things} ${whole.where}`,
    );
    const elsewhere = count - held.reduce((sum, one) => sum + one.count, 0);
    if (elsewhere > 0) listed.push(`${String(elsewhere)} elsewhere`);
    const byOperation = new Map<string, number>();
    for (const { byId } of wholes)
      for (const one of byId.values())
        if (one.operations.length > 0) {
          const named = one.operations.join(" and ");
          byOperation.set(named, (byOperation.get(named) ?? 0) + one.count);
        }
    const operations =
      byOperation.size > 0
        ? ` Of them, ${[...byOperation]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([named, one]) => `${String(one)} by ${named}`)
            .join(", ")}.`
        : "";
    const undo = wholes.some(({ byId }) =>
      [...byId.values()].some((one) => one.trashed),
    )
      ? ` To keep the ${batch.things}, restore the trashed rows in Marfa.`
      : "";
    // Under the limit a connector need not ask the vendor what it still has, so
    // neither the count nor the size of a whole is exact.
    const why =
      held.length > 0
        ? `${listed.join(" and ")} in ${batch.vendor}, more than ${String(limit)} ${batch.things} and a quarter of what holds them, or more than ${String(holdCeiling)} ${batch.things}`
        : `up to ${String(count)} of the ${batch.things} in ${batch.vendor}, left of a batch held earlier`;
    const rest =
      held.length > 0
        ? " If a run ends before all of them go, a large rest needs a new value."
        : "";
    const message = `Set ${setting}=${value} for one run to delete ${count === 1 ? "it" : "them"}. Rows trashed or purged in Marfa would delete ${why}, so nothing is carried and the connector stops.${operations}${stale(setting, given, undefined)}${undo}${rest}`;
    this.options.condition("deletes-held", message);
    throw new Error(message);
  }

  confirmDeletes(
    { vendor, deletes }: ConfirmedDeletes,
    trashedAt: (item: string) => string | null,
  ): void {
    const problem = confirmSettingProblem(
      this.options.settings,
      confirmSetting(this.options.connector, "deletes"),
    );
    if (problem !== undefined)
      throw new Error(`confirmDeletes needs ${problem}`);
    this.asking = vendor;
    for (const one of deletes)
      this.asked.set(one.item, { ...one, trashedAt: trashedAt(one.item) });
  }

  asksFor(item: string): boolean {
    return this.asked.has(item);
  }

  // The named deletes the setting confirms: all of them or none.
  confirmedDeletes(): readonly ConfirmedDelete[] {
    const all = [...this.asked.values()];
    return this.confirms(all) ? all : [];
  }

  // From the deletes alone, never the value last spent: one setting serves this
  // and holdDeletes, and a value spent there must not change the one shown here.
  // When each row was trashed is what makes a value good for one batch, since a
  // row restored and trashed again has another.
  private valueOf(deletes: readonly AskedDelete[]): string {
    const members = deletes.map(({ item, id, type, takes, trashedAt }) => {
      const taken = [...new Set(takes)].sort();
      return { size: 1 + taken.length, of: [item, id, type, taken, trashedAt] };
    });
    return confirmationOf(
      members.reduce((sum, { size }) => sum + size, 0),
      members.map(({ of }) => JSON.stringify(of)),
      undefined,
    );
  }

  private confirms(deletes: readonly AskedDelete[]): boolean {
    const given =
      this.options.env[confirmSetting(this.options.connector, "deletes")];
    return deletes.length > 0 && given === this.valueOf(deletes);
  }

  // Says the named deletes still wait, and what for where they are confirmed.
  // Ids go before the words that say what to do are cut.
  deletesWait(
    waiting: (item: string) => boolean,
    { why, blocked = [], unread }: DeletesWaiting,
  ): void {
    const deletes = [...this.asked.values()].filter(({ item }) =>
      waiting(item),
    );
    if (deletes.length === 0) return;
    const setting = confirmSetting(this.options.connector, "deletes");
    const value = this.valueOf(deletes);
    const keep = "To keep one, restore it in Marfa.";
    const meanwhile =
      unread.length > 0
        ? `Meanwhile nothing of ${unread.join(" or ")} is read from ${this.asking}, since what an unanswered create made there can't be told apart.`
        : undefined;
    const whats = deletes.map((one) => one.what);
    const named = (ids: number): string => {
      if (ids === 0) return "";
      const rest = blocked.length - ids;
      return `: ${blocked.slice(0, ids).join(", ")}${rest > 0 ? ` and ${String(rest)} more` : ""}`;
    };
    const said = (ids: number): { text: string; room: number } => {
      const [start, end] = this.confirms(deletes)
        ? [
            `${setting}=${value} confirms deleting `,
            [
              ` from ${this.asking}. Leave it set until this condition clears. ${keep}`,
              meanwhile,
              why,
              blocked.length > 0 &&
                `It waits for ${String(blocked.length)} ${blocked.length === 1 ? "row" : "rows"} it would take, whose changes in Marfa have not reached the vendor${named(ids)}.`,
            ],
          ]
        : [
            `Set ${setting}=${value} until this condition clears to delete `,
            [
              ` from ${this.asking}. ${keep}`,
              `${meanwhile ?? "Nothing else waits for it."}${stale(setting, this.options.env[setting], undefined)}`,
            ],
          ];
      const rest = end.filter(Boolean).join(" ");
      const room = this.options.conditionCap - start.length - rest.length;
      return { text: `${start}${listing(whats, room)}${rest}`, room };
    };
    const enough = Math.min(100, whats.join(" and ").length);
    let ids = Math.min(3, blocked.length);
    while (ids > 0 && said(ids).room < enough) ids -= 1;
    this.options.condition("deletes-waiting", said(ids).text);
  }

  // Says the vendor keeps what these purges would have deleted.
  purgesUnconfirmed(purges: readonly ConfirmedDelete[]): void {
    if (purges.length === 0) return;
    const whats = purges.map(({ what }) => what);
    const start = `${this.asking} keeps `;
    const end =
      purges.length === 1
        ? ", since its row was purged in Marfa before the delete was confirmed and done. If it is no longer wanted, delete it there."
        : ", since their rows were purged in Marfa before the deletes were confirmed and done. If they are no longer wanted, delete them there.";
    this.options.info(`${start}${whats.join(" and ")}${end}`);
    this.options.condition(
      "purges-unconfirmed",
      `${start}${listing(whats, this.options.conditionCap - start.length - end.length)}${end}`,
    );
  }

  // Called once preflight returns. A hold ends, and its value is spent, only
  // once no trash or purge is `left` that confirmDeletes does not name, since a
  // connector that could not ask the vendor leaves its deletes out of
  // holdDeletes.
  preflighted(left: boolean): void {
    if (left) return;
    this.deletes = judgeBatch({
      over: false,
      count: 0,
      members: [],
      given:
        this.options.env[confirmSetting(this.options.connector, "deletes")],
      kept: this.deletes,
    }).kept;
  }

  // Writes what an earlier run released and did not finish, before the run
  // writes anything else.
  async finish(settling: Settling): Promise<void> {
    const releasing = this.releasing;
    if (releasing === undefined) return;
    for (const [type, hashes] of [...releasing.hashes]) {
      const active = await settling.active(type);
      if (active === undefined) continue;
      const keys = [...active.keys].filter((key) =>
        hashes.has(keyHash(type, key)),
      );
      if (keys.length > 0) await settling.write(type, keys);
      releasing.hashes.delete(type);
    }
    if (releasing.hashes.size > 0) return;
    this.releasing = undefined;
    await settling.save();
  }

  // A key gathered that was not active when counted is not kept, and counts
  // again only if the vendor reports it again.
  async settle(settling: Settling): Promise<void> {
    const writes = new Map<string, string[]>();
    const purges = new Map<string, string[]>();
    const over: {
      type: string;
      doomed: string[];
      purged: string[];
      going: number;
      total: number;
      left: boolean;
    }[] = [];
    const unconfirmed = new Set<string>();
    const uncounted = new Map<string, Map<string, string | undefined>>();
    const purging = new Map(this.purging);
    this.purging.clear();
    for (const type of new Set([
      ...this.pending.keys(),
      ...purging.keys(),
      ...this.archivesUnconfirmed,
      ...this.released.keys(),
    ])) {
      const earlier = this.heldBefore.get(type);
      const held =
        this.pending.get(type) ?? new Map<string, string | undefined>();
      const wait = (isHeld: boolean) => {
        if (held.size > 0) uncounted.set(type, held);
        if (isHeld) unconfirmed.add(type);
      };
      // Only a scheduled run asks for a value or releases a batch: another may
      // name only part of what is gone, and archives nothing it did not name.
      if (
        !settling.whole &&
        (earlier !== undefined ||
          [...held.values()].some((key) => key === undefined))
      ) {
        wait(earlier !== undefined);
        continue;
      }
      const purged = purging.get(type) ?? new Set<string>();
      const released = this.released.get(type);
      const isReleased = (key: string): boolean =>
        released?.has(keyHash(type, key)) === true;
      const withdrawn = [...purged].filter((key) => !isReleased(key)).sort();
      // A batch takes every active row only when the kind holds no more rows
      // than the batch has keys, so one row more than the batch is all that
      // needs listing, unless the quarter rule or a batch held earlier needs the
      // total, or a key is only a hash.
      const known = [...held.values()].filter(
        (key): key is string => key !== undefined,
      );
      const named = [...new Set([...known, ...withdrawn])];
      const small =
        named.length <= (earlier === undefined ? holdLimit : 0) &&
        known.length === held.size;
      const active = await settling.active(
        type,
        small ? named.length + 1 : undefined,
        small ? named : undefined,
      );
      if (active === undefined) {
        wait(earlier !== undefined);
        continue;
      }
      const cleared = [...purged].filter(isReleased);
      purges.set(type, cleared);
      if (settling.whole) {
        this.released.delete(type);
        this.release(type, cleared);
      }
      const doomed = matching(type, held, active.keys).filter(
        (key) => !purged.has(key),
      );
      const taken = withdrawn.filter((key) => active.keys.has(key)).length;
      const going = doomed.length + taken;
      // A held purge is not kept, so any purge of the kind may be the batch's.
      const waits =
        earlier !== undefined &&
        (taken > 0 || doomed.some((key) => earlier.has(keyHash(type, key))));
      // Where the listing stopped first there are more counted rows than this
      // batch, so it is not a hold. A key the connector holds is written, even
      // when the short listing never reached it. A key the count leaves out is
      // not.
      const left = !active.complete || !archivesOverHold(going, active.total);
      if (!left && !settling.whole) {
        wait(true);
        this.options.info(
          `${String(going)} rows of ${type} that ${this.options.vendor} no longer holds wait for the next scheduled run, which asks before it archives so many`,
        );
      } else if (!left || waits)
        over.push({
          type,
          doomed,
          purged: withdrawn,
          going,
          total: active.total,
          left,
        });
      else {
        writes.set(type, doomed);
        purges.set(type, [...cleared, ...withdrawn]);
      }
    }
    this.pending.clear();
    const keep = (type: string, keys: readonly string[]) => {
      if (keys.length === 0) return;
      const held = this.pending.get(type) ?? new Map<string, string>();
      for (const key of keys) held.set(keyHash(type, key), key);
      this.pending.set(type, held);
    };
    // A value set while nothing is held was set for a batch that has gone, and
    // is spent, so it cannot confirm the same rows going again later.
    if (over.length === 0 && uncounted.size === 0 && unconfirmed.size === 0) {
      const given =
        this.options.env[confirmSetting(this.options.connector, "archives")];
      if (typeof given === "string" && given !== "") this.archivesSpent = given;
    }
    if (over.length > 0) {
      const setting = confirmSetting(this.options.connector, "archives");
      const all = over.flatMap(({ type, doomed, purged }) => [
        ...doomed.map((key) => ({ type, key, purge: false })),
        ...purged.map((key) => ({ type, key, purge: true })),
      ]);
      const withPurges = all.some(({ purge }) => purge);
      const part = all.slice(0, releaseLimit);
      const count = part.length;
      const offered = confirmationOf(
        count,
        part.map(({ type, key, purge }) =>
          purge ? `${type}\npurge\n${key}` : `${type}\n${key}`,
        ),
        this.archivesSpent,
      );
      const given = this.options.env[setting];
      // Kept in the order offered, so the state keeps the part the value
      // names, and a later run that hears nothing of them offers it again.
      const unreleased = given === offered ? all.slice(count) : all;
      for (const { type, key, purge } of unreleased) {
        unconfirmed.add(type);
        if (!purge) keep(type, [key]);
      }
      if (given === offered) {
        this.archivesSpent = offered;
        this.options.info(
          `${setting} confirms ${withPurges ? "archiving or purging" : "archiving"} ${String(count)} rows ${this.options.vendor} no longer holds`,
        );
        const released = new Map<string, string[]>();
        for (const { type, key, purge } of part) {
          const into = purge ? purges : released;
          into.set(type, [...(into.get(type) ?? []), key]);
        }
        for (const [type, keys] of writes)
          released.set(type, [...(released.get(type) ?? []), ...keys]);
        writes.clear();
        for (const [type, keys] of released) writes.set(type, keys);
        for (const { type, key, purge } of part)
          if (purge) this.release(type, [key]);
      } else {
        const { vendor } = this.options;
        const one = all.length === 1;
        const listed = over.map(
          ({ type, going, total }) =>
            `${String(going)} of the ${String(total)} active ${this.options.archiving.get(type) ?? type} rows`,
        );
        const which =
          count < all.length
            ? `the first ${String(count)} of them; the rest are counted once ${vendor} reports them again`
            : one
              ? "it"
              : "them";
        const why = new Intl.ListFormat("en", { type: "disjunction" }).format([
          ...(over.some(({ left }) => !left)
            ? [
                "every active row of a kind",
                `more than ${String(holdLimit)} rows and a quarter of one`,
                `more than ${String(holdCeiling)} rows`,
              ]
            : []),
          ...(over.some(({ left }) => left)
            ? ["what is left of a batch held earlier"]
            : []),
        ]);
        this.options.condition(
          "archives-held",
          `Set ${setting}=${offered} for one run to ${withPurges ? "archive or purge" : "archive"} ${which}. The next scheduled run uses it, and \`marfa plugins run ${this.options.connector}\` starts one at once. ${vendor} reports ${listed.join(" and ")} ${withPurges ? "gone or withdrawn" : "gone"}, which is ${why}, so ${one ? "it is not" : "none is"} archived and the rest of the run is written.${stale(setting, given, this.archivesSpent)} If ${one ? "it is" : "they are"} not gone, the hold ends once ${vendor} sends ${one ? "it" : "them"} again.`,
        );
      }
    }
    this.archivesUnconfirmed = unconfirmed;
    let room = releaseLimit;
    const batch = new Map<string, string[]>();
    for (const [type, keys] of writes) {
      const taken = keys.slice(0, room);
      room -= taken.length;
      if (taken.length > 0) batch.set(type, taken);
      if (taken.length < keys.length) {
        keep(type, keys.slice(taken.length));
        this.options.info(
          `${String(keys.length - taken.length)} archives of ${type} wait for the next run, past the ${String(releaseLimit)} one run writes`,
        );
      }
    }
    for (const [type, held] of uncounted) {
      const kept = this.pending.get(type);
      if (kept === undefined) this.pending.set(type, held);
      else for (const [hash, key] of held) kept.set(hash, key);
    }
    if (batch.size > 0) {
      // An earlier batch of a kind that is off this run.
      const unfinished = this.releasing;
      // Kept before any is written, with the confirmation it spends, so a
      // stop part way leaves the rest to the start of the next run.
      this.releasing = {
        hashes: new Map([
          ...(unfinished?.hashes ?? []),
          ...[...batch].map(([type, keys]): [string, Set<string>] => [
            type,
            new Set(keys.map((key) => keyHash(type, key))),
          ]),
        ]),
      };
      await settling.save();
      for (const [type, keys] of batch) await settling.write(type, keys);
      this.releasing = unfinished;
    }
    for (const [type, keys] of purges)
      if (keys.length > 0) await settling.purge(type, keys);
    let waiting = 0;
    for (const held of this.pending.values()) waiting += held.size;
    if (waiting > releaseLimit)
      this.options.info(
        `${String(waiting - releaseLimit)} archives past the ${String(releaseLimit)} the state keeps are counted again only once ${this.options.vendor} reports them again`,
      );
  }
}

function matching(
  type: string,
  held: ReadonlyMap<string, string | undefined>,
  active: ReadonlySet<string>,
): string[] {
  const doomed = new Set<string>();
  let unseen = 0;
  for (const key of held.values())
    if (key === undefined) unseen += 1;
    else if (active.has(key)) doomed.add(key);
  if (unseen > 0)
    for (const key of active)
      if (!doomed.has(key) && held.has(keyHash(type, key))) doomed.add(key);
  return [...doomed].sort();
}
