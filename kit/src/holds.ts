import { createHash } from "node:crypto";
import type { Setting, SettingsDeclaration } from "./define.js";

/** A batch is held when it is more than this many... */
export const holdLimit = 20;
/** ...and more than this share of the whole it is part of, as Marfa's own
 *  folder rule holds a mass removal, so a small whole can still be emptied. */
export const holdShare = 0.25;

/** Whether `count` of a whole of `size` is a batch to hold. */
export function overHold(
  count: number,
  size: number,
  limit = holdLimit,
): boolean {
  return count > limit && count > size * holdShare;
}

/**
 * The value that confirms one batch: its count and a short hash of its
 * members, in any order, after the confirmation last spent, so that the same
 * members once released need a new confirmation.
 */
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

/** The setting that confirms a held batch: `<connector>_confirm_<what>`. */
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

/** Why a declared setting cannot confirm a hold, or `undefined` where it can. */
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

/** One thing a batch would delete at the vendor. */
export interface Deleting {
  /** The vendor's id, or the row's, unique in the batch. */
  readonly id: string;
  /** How many things it deletes at the vendor, the vendor's own cascades
   *  included, such as the bookmarks a deleted collection takes with it. One
   *  where left out. */
  readonly count?: number;
  /** Whether a trash in Marfa sends it, which restoring the row undoes. */
  readonly trashed?: boolean;
}

/** A whole the deletes are compared against: the library, or a container. */
export interface DeletingFrom {
  /** Where, as the owner reads it after the count, such as `on Work` or
   *  `in the library`. */
  readonly where: string;
  /** How many things the whole holds at the vendor now. */
  readonly size: number;
  readonly deletes: readonly Deleting[];
}

export interface DeleteBatch {
  /** The vendor as the owner knows it, such as `Google Calendar`. */
  readonly vendor: string;
  /** What the vendor holds, in the plural, such as `events`. */
  readonly things: string;
  /** More than this many, and more than a quarter of a whole, is held.
   *  20 where left out. */
  readonly limit?: number;
  readonly from: readonly DeletingFrom[];
}

/** What the kit keeps of the holds between runs. */
export interface KeptHolds {
  /** Archives of a held kind not yet written, by type: the vendor's word that
   *  they are gone, kept until counted and written or the vendor sends them
   *  again. */
  heldArchives?: Record<string, string[]>;
  /** Archives released, by confirmation or under the hold, not yet all
   *  written: a stop part way leaves the rest to the next run, uncounted. */
  releasing?: Record<string, string[]>;
  /** The confirmation each hold last spent. */
  confirmed?: { deletes?: string; archives?: string };
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((one) => typeof one === "string")
    ? value
    : undefined;
}

function keysByType(value: unknown): Record<string, string[]> {
  const byType: Record<string, string[]> = {};
  if (typeof value === "object" && value !== null) {
    for (const [type, keys] of Object.entries(value)) {
      const list = stringList(keys);
      if (list !== undefined && list.length > 0) byType[type] = list;
    }
  }
  return byType;
}

function keptKeys(
  byType: ReadonlyMap<string, ReadonlySet<string>>,
): Record<string, string[]> {
  return Object.fromEntries(
    [...byType]
      .filter(([, keys]) => keys.size > 0)
      .map(([type, keys]) => [type, [...keys]]),
  );
}

/** What a kept envelope holds of the holds, dropping what is malformed. */
export function readHolds(kept: Record<string, unknown>): KeptHolds {
  const heldArchives = keysByType(kept["heldArchives"]);
  const releasing = keysByType(kept["releasing"]);
  const given = kept["confirmed"];
  const confirmed: { deletes?: string; archives?: string } = {};
  if (typeof given === "object" && given !== null) {
    const { deletes, archives: spent } = given as Record<string, unknown>;
    if (typeof deletes === "string") confirmed.deletes = deletes;
    if (typeof spent === "string") confirmed.archives = spent;
  }
  return {
    ...(Object.keys(heldArchives).length > 0 && { heldArchives }),
    ...(Object.keys(releasing).length > 0 && { releasing }),
    ...(Object.keys(confirmed).length > 0 && { confirmed }),
  };
}

/** What the owner's setting says of a batch's confirmation. */
function stale(
  setting: string,
  given: unknown,
  spent: string | undefined,
): string {
  if (typeof given !== "string" || given === "") return "";
  return given === spent
    ? ` ${setting} is ${given}, which confirmed an earlier batch.`
    : ` ${setting} is ${given}, which names another batch.`;
}

interface HoldOptions {
  readonly connector: string;
  /** The vendor as the owner knows it. */
  readonly vendor: string;
  readonly settings: SettingsDeclaration;
  readonly env: Readonly<Record<string, unknown>>;
  /** Each kind that holds its archives, by type, with its label. */
  readonly archiving: ReadonlyMap<string, string>;
  readonly stored: KeptHolds;
  readonly info: (message: string) => void;
  readonly condition: (key: string, message: string) => void;
}

/** What settling the archives needs of the run. */
export interface Settling {
  /** The keys of the type's active rows, by link or natural key as `archive`
   *  takes them, and how many there are, read from the instance. */
  readonly active: (
    type: string,
  ) => Promise<{ keys: ReadonlySet<string>; total: number }>;
  /** Keeps the kit's state, before a confirmed batch is written. */
  readonly save: () => Promise<void>;
  readonly write: (type: string, keys: readonly string[]) => Promise<void>;
}

/**
 * The two holds of a run: the deletes `preflight` hands `holdDeletes`, and
 * the archives of each kind that holds them, gathered through the run and
 * written, or held, once it has read the vendor.
 */
export class Holds {
  private readonly pending = new Map<string, Set<string>>();
  private readonly releasing = new Map<string, Set<string>>();
  private readonly confirmed: { deletes?: string; archives?: string };

  constructor(private readonly options: HoldOptions) {
    for (const [type, keys] of Object.entries(
      options.stored.heldArchives ?? {},
    ))
      if (options.archiving.has(type)) this.pending.set(type, new Set(keys));
    for (const [type, keys] of Object.entries(options.stored.releasing ?? {}))
      if (options.archiving.has(type)) this.releasing.set(type, new Set(keys));
    this.confirmed = { ...options.stored.confirmed };
  }

  holdsArchives(type: string): boolean {
    return this.options.archiving.has(type);
  }

  /** The vendor's word that these are gone, kept until settled. */
  gather(type: string, keys: readonly string[]): void {
    const held = this.pending.get(type) ?? new Set<string>();
    for (const key of keys) held.add(key);
    if (held.size > 0) this.pending.set(type, held);
  }

  /** The vendor's word that these are there, which a later archive alone
   *  undoes. */
  sent(type: string, keys: readonly string[]): void {
    for (const byType of [this.pending, this.releasing]) {
      const held = byType.get(type);
      if (held === undefined) continue;
      for (const key of keys) held.delete(key);
      if (held.size === 0) byType.delete(type);
    }
  }

  kept(): KeptHolds {
    const heldArchives = keptKeys(this.pending);
    const releasing = keptKeys(this.releasing);
    return {
      ...(Object.keys(heldArchives).length > 0 && { heldArchives }),
      ...(Object.keys(releasing).length > 0 && { releasing }),
      ...(Object.keys(this.confirmed).length > 0 && {
        confirmed: { ...this.confirmed },
      }),
    };
  }

  /**
   * Lets a batch of deletes through, or holds it by raising `deletes-held`
   * and throwing: held where it deletes more than the limit and more than a
   * quarter of a whole, unless the setting confirms exactly that batch.
   */
  holdDeletes(batch: DeleteBatch): void {
    const setting = confirmSetting(this.options.connector, "deletes");
    const problem = confirmSettingProblem(this.options.settings, setting);
    if (problem !== undefined) throw new Error(`holdDeletes needs ${problem}`);
    const limit = batch.limit ?? holdLimit;
    const held = batch.from
      .map((whole) => {
        const byId = new Map<string, { count: number; trashed: boolean }>();
        for (const one of whole.deletes) {
          const count = one.count ?? 1;
          if (!Number.isInteger(count) || count < 0)
            throw new Error(
              `holdDeletes takes a whole count for ${one.id}, not ${String(count)}`,
            );
          const was = byId.get(one.id);
          byId.set(one.id, {
            count: Math.max(count, was?.count ?? 0),
            trashed: one.trashed === true || was?.trashed === true,
          });
        }
        const count = [...byId.values()].reduce(
          (sum, one) => sum + one.count,
          0,
        );
        return { whole, byId, count };
      })
      .filter(({ whole, count }) => overHold(count, whole.size, limit));
    if (held.length === 0) return;
    const count = held.reduce((sum, one) => sum + one.count, 0);
    const members = held.flatMap(({ byId }) =>
      [...byId].map(([id, one]) => `${id}:${String(one.count)}`),
    );
    const value = confirmationOf(count, members, this.confirmed.deletes);
    const given = this.options.env[setting];
    if (given === value) {
      this.confirmed.deletes = value;
      this.options.info(
        `${setting} confirms deleting ${String(count)} ${batch.things} from ${batch.vendor}`,
      );
      return;
    }
    const listed = held.map(
      ({ whole, count: one }) =>
        `${String(one)} of the ${String(whole.size)} ${batch.things} ${whole.where}`,
    );
    const undo = held.some(({ byId }) =>
      [...byId.values()].some((one) => one.trashed),
    )
      ? ` To keep the ${batch.things}, restore the trashed rows in Marfa.`
      : "";
    const message = `Rows trashed or purged in Marfa would delete ${listed.join(" and ")} in ${batch.vendor}, more than ${String(limit)} ${batch.things} and a quarter of what holds them, so nothing is carried and the connector stops.${stale(setting, given, this.confirmed.deletes)}${undo} To delete them, set ${setting}=${value} for one run, then remove it.`;
    this.options.condition("deletes-held", message);
    throw new Error(message);
  }

  /**
   * Counts the archives gathered and kept against each held kind's active
   * rows, and writes those of each kind under the hold, or those the setting
   * confirms. A kind over it writes none and raises `archives-held`.
   */
  async settle(settling: Settling): Promise<void> {
    await this.release(settling);
    const types = [...this.pending.keys()];
    if (types.length === 0) return;
    const over: { type: string; doomed: string[]; total: number }[] = [];
    const under: string[] = [];
    for (const type of types) {
      const keys = this.pending.get(type) ?? new Set<string>();
      if (keys.size <= holdLimit) {
        under.push(type);
        continue;
      }
      const active = await settling.active(type);
      const doomed = [...keys].filter((key) => active.keys.has(key));
      if (overHold(doomed.length, active.total))
        over.push({ type, doomed, total: active.total });
      else under.push(type);
    }
    let released = under;
    if (over.length > 0) {
      const setting = confirmSetting(this.options.connector, "archives");
      const count = over.reduce((sum, one) => sum + one.doomed.length, 0);
      const value = confirmationOf(
        count,
        over.flatMap(({ type, doomed }) =>
          doomed.map((key) => `${type}\n${key}`),
        ),
        this.confirmed.archives,
      );
      const given = this.options.env[setting];
      if (given === value) {
        this.confirmed.archives = value;
        this.options.info(
          `${setting} confirms archiving ${String(count)} rows ${this.options.vendor} no longer holds`,
        );
        released = types;
      } else {
        const { vendor } = this.options;
        const listed = over.map(
          ({ type, doomed, total }) =>
            `${String(doomed.length)} of the ${String(total)} active ${this.options.archiving.get(type) ?? type} rows`,
        );
        this.options.condition(
          "archives-held",
          `${vendor} reports ${listed.join(" and ")} gone, more than ${String(holdLimit)} rows and a quarter of a kind, so none is archived and the rest of the run is written.${stale(setting, given, this.confirmed.archives)} If they are gone, set ${setting}=${value} for one run, then remove it. If not, the hold ends once ${vendor} sends them again.`,
        );
      }
    }
    if (released.length === 0) return;
    for (const type of released) {
      const keys = this.pending.get(type);
      if (keys === undefined) continue;
      const releasing = this.releasing.get(type) ?? new Set<string>();
      for (const key of keys) releasing.add(key);
      this.releasing.set(type, releasing);
      this.pending.delete(type);
    }
    // Kept before any is written, with the confirmation it spends, so a stop
    // part way leaves the rest to the next run and the setting spent.
    await settling.save();
    await this.release(settling);
  }

  /** Writes what is released, each kind dropped once all of it is written. */
  private async release(settling: Settling): Promise<void> {
    for (const [type, keys] of [...this.releasing]) {
      await settling.write(type, [...keys]);
      this.releasing.delete(type);
    }
  }
}
