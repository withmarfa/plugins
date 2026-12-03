import { createHash } from "node:crypto";
import type { Setting, SettingsDeclaration } from "./define.js";

/** A batch is held when it is more than this many... */
export const holdLimit = 20;
/** ...and more than this share of the whole it is part of, as Marfa's own
 *  folder rule holds a mass removal, so a small whole can still be emptied. */
export const holdShare = 0.25;
/** The most archives one run writes, so the batch it keeps while writing
 *  them, 8 bytes a key, stays far under the 512 KiB the state may take. */
export const releaseLimit = 16_000;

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
   *  included, such as the bookmarks a deleted collection takes with it.
   *  Where left out, one and each id `takes` lists. */
  readonly count?: number;
  /** What the vendor's cascade deletes with it: the ids, or a stable digest
   *  of them where they are too many to list, so a confirmation names what
   *  goes, not only how much. A digest needs `count`. */
  readonly takes?: readonly string[] | string;
  /** Whether a trash in Marfa sends it, which restoring the row undoes. */
  readonly trashed?: boolean;
}

/** A whole the deletes are compared against: the library, or a container. */
export interface DeletingFrom {
  /** Where, as the owner reads it after the count, such as `on Work` or
   *  `in the library`. It also names the whole in the confirmation. */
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
  /** Every whole the batch deletes from, those under the limit included,
   *  since a confirmation names the whole batch. */
  readonly from: readonly DeletingFrom[];
}

/** What the kit keeps of the holds between runs: no key of a held batch,
 *  which each run gathers again from the vendor. */
export interface KeptHolds {
  /** Archives a run released and has not yet all written, which the next
   *  run finishes before it writes anything else: the value that confirmed
   *  them, if one did, and by type the first 8 bytes of each key's SHA-256,
   *  packed in base64, matched against the type's active rows. */
  releasing?: { value?: string; hashes: Record<string, string> };
  /** The confirmation each hold last spent. A spent value confirms nothing
   *  again, so the owner may leave it set or clear it. */
  confirmed?: { deletes?: string; archives?: string };
}

const hashBytes = 8;

/** The hash a released key is kept as: 8 bytes of its SHA-256, in hex. */
function keyHash(type: string, key: string): string {
  return createHash("sha256")
    .update(`${type}\n${key}`)
    .digest()
    .subarray(0, hashBytes)
    .toString("hex");
}

function packed(hashes: Iterable<string>): string {
  return Buffer.concat(
    [...hashes].map((one) => Buffer.from(one, "hex")),
  ).toString("base64");
}

function unpacked(value: unknown): Set<string> | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.length % hashBytes !== 0) return undefined;
  const hashes = new Set<string>();
  for (let at = 0; at < bytes.length; at += hashBytes)
    hashes.add(bytes.subarray(at, at + hashBytes).toString("hex"));
  return hashes;
}

/** What a kept envelope holds of the holds, dropping what is malformed. */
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
    const { value, hashes } = release as Record<string, unknown>;
    const byType: Record<string, string> = {};
    if (typeof hashes === "object" && hashes !== null)
      for (const [type, list] of Object.entries(hashes))
        if (typeof list === "string" && unpacked(list) !== undefined)
          byType[type] = list;
    if (Object.keys(byType).length > 0)
      releasing = {
        ...(typeof value === "string" && { value }),
        hashes: byType,
      };
  }
  return {
    ...(releasing !== undefined && { releasing }),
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
    ? ` ${setting} is ${given}, which confirmed an earlier batch and confirms nothing again.`
    : ` ${setting} is ${given}, which names another batch.`;
}

/** The digest a delete's cascade is named by. */
function takenBy(takes: Deleting["takes"]): string {
  if (takes === undefined) return "";
  if (typeof takes === "string") return `digest:${takes}`;
  return createHash("sha256")
    .update(JSON.stringify([...new Set(takes)].sort()))
    .digest("hex");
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
   *  takes them, and how many there are, read from the instance; `undefined`
   *  where the kind writes nothing this run. */
  readonly active: (
    type: string,
  ) => Promise<{ keys: ReadonlySet<string>; total: number } | undefined>;
  /** Keeps the kit's state, before a released batch is written. */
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
  private releasing:
    { value?: string; hashes: Map<string, Set<string>> } | undefined;
  private readonly confirmed: { deletes?: string; archives?: string };

  constructor(private readonly options: HoldOptions) {
    const kept = options.stored.releasing;
    if (kept !== undefined) {
      const hashes = new Map<string, Set<string>>();
      for (const [type, list] of Object.entries(kept.hashes)) {
        const one = unpacked(list);
        if (one !== undefined && options.archiving.has(type))
          hashes.set(type, one);
      }
      if (hashes.size > 0)
        this.releasing = {
          ...(kept.value !== undefined && { value: kept.value }),
          hashes,
        };
    }
    this.confirmed = { ...options.stored.confirmed };
  }

  holdsArchives(type: string): boolean {
    return this.options.archiving.has(type);
  }

  /** The vendor's word that these are gone, counted once the run has read
   *  the vendor. */
  gather(type: string, keys: readonly string[]): void {
    const held = this.pending.get(type) ?? new Set<string>();
    for (const key of keys) held.add(key);
    if (held.size > 0) this.pending.set(type, held);
  }

  /** The vendor's word that these are there, which a later archive alone
   *  undoes. */
  sent(type: string, keys: readonly string[]): void {
    const held = this.pending.get(type);
    if (held === undefined) return;
    for (const key of keys) held.delete(key);
    if (held.size === 0) this.pending.delete(type);
  }

  kept(): KeptHolds {
    const releasing = this.releasing;
    return {
      ...(releasing !== undefined && {
        releasing: {
          ...(releasing.value !== undefined && { value: releasing.value }),
          hashes: Object.fromEntries(
            [...releasing.hashes].map(([type, hashes]) => [
              type,
              packed(hashes),
            ]),
          ),
        },
      }),
      ...(Object.keys(this.confirmed).length > 0 && {
        confirmed: { ...this.confirmed },
      }),
    };
  }

  /**
   * Lets a batch of deletes through, or holds it by raising `deletes-held`
   * and throwing: held where it deletes more than the limit and more than a
   * quarter of a whole, unless the setting confirms exactly that batch,
   * every whole's deletes and what each cascade takes included.
   */
  holdDeletes(batch: DeleteBatch): void {
    const setting = confirmSetting(this.options.connector, "deletes");
    const problem = confirmSettingProblem(this.options.settings, setting);
    if (problem !== undefined) throw new Error(`holdDeletes needs ${problem}`);
    const limit = batch.limit ?? holdLimit;
    const wholes = batch.from.map((whole) => {
      const byId = new Map<
        string,
        { count: number; takes: string; trashed: boolean }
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
        });
      }
      const count = [...byId.values()].reduce((sum, one) => sum + one.count, 0);
      return { whole, byId, count };
    });
    const held = wholes.filter(({ whole, count }) =>
      overHold(count, whole.size, limit),
    );
    if (held.length === 0) return;
    const count = wholes.reduce((sum, one) => sum + one.count, 0);
    const members = wholes.flatMap(({ whole, byId }) =>
      [...byId].map(([id, one]) =>
        JSON.stringify([whole.where, id, one.count, one.takes]),
      ),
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
    const elsewhere = count - held.reduce((sum, one) => sum + one.count, 0);
    if (elsewhere > 0) listed.push(`${String(elsewhere)} elsewhere`);
    const undo = wholes.some(({ byId }) =>
      [...byId.values()].some((one) => one.trashed),
    )
      ? ` To keep the ${batch.things}, restore the trashed rows in Marfa.`
      : "";
    const message = `Set ${setting}=${value} for one run to delete them. Rows trashed or purged in Marfa would delete ${listed.join(" and ")} in ${batch.vendor}, more than ${String(limit)} ${batch.things} and a quarter of what holds them, so nothing is carried and the connector stops.${stale(setting, given, this.confirmed.deletes)}${undo}`;
    this.options.condition("deletes-held", message);
    throw new Error(message);
  }

  /**
   * Writes what an earlier run released and did not finish, before the run
   * writes anything else: each active row whose key's hash the batch holds.
   */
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

  /**
   * Counts the archives gathered this run against each held kind's active
   * rows, and writes those of each kind under the hold, or those the setting
   * confirms. A kind over it writes none and raises `archives-held`. Only
   * the keys counted are written: one gathered that was not active when
   * counted waits for the vendor to report it again.
   */
  async settle(settling: Settling): Promise<void> {
    const writes = new Map<string, string[]>();
    const over: { type: string; doomed: string[]; total: number }[] = [];
    for (const [type, keys] of this.pending) {
      if (keys.size <= holdLimit) {
        writes.set(type, [...keys].sort());
        continue;
      }
      const active = await settling.active(type);
      if (active === undefined) continue;
      const doomed = [...keys].filter((key) => active.keys.has(key)).sort();
      if (overHold(doomed.length, active.total))
        over.push({ type, doomed, total: active.total });
      else writes.set(type, doomed);
    }
    this.pending.clear();
    let value: string | undefined;
    if (over.length > 0) {
      const setting = confirmSetting(this.options.connector, "archives");
      const all = over.flatMap(({ type, doomed }) =>
        doomed.map((key) => ({ type, key })),
      );
      const part = all.slice(0, releaseLimit);
      const count = part.length;
      const offered = confirmationOf(
        count,
        part.map(({ type, key }) => `${type}\n${key}`),
        this.confirmed.archives,
      );
      const given = this.options.env[setting];
      if (given === offered) {
        value = offered;
        this.confirmed.archives = offered;
        this.options.info(
          `${setting} confirms archiving ${String(count)} rows ${this.options.vendor} no longer holds`,
        );
        const released = new Map<string, string[]>();
        for (const { type, key } of part)
          released.set(type, [...(released.get(type) ?? []), key]);
        for (const [type, keys] of writes)
          released.set(type, [...(released.get(type) ?? []), ...keys]);
        writes.clear();
        for (const [type, keys] of released) writes.set(type, keys);
      } else {
        const { vendor } = this.options;
        const listed = over.map(
          ({ type, doomed, total }) =>
            `${String(doomed.length)} of the ${String(total)} active ${this.options.archiving.get(type) ?? type} rows`,
        );
        const which =
          count < all.length
            ? `the first ${String(count)} of them; the rest are counted again next run`
            : "them";
        this.options.condition(
          "archives-held",
          `Set ${setting}=${offered} for one run to archive ${which}. ${vendor} reports ${listed.join(" and ")} gone, more than ${String(holdLimit)} rows and a quarter of a kind, so none is archived and the rest of the run is written.${stale(setting, given, this.confirmed.archives)} If they are not gone, the hold ends once ${vendor} sends them again.`,
        );
      }
    }
    let room = releaseLimit;
    const batch = new Map<string, string[]>();
    for (const [type, keys] of writes) {
      const taken = keys.slice(0, room);
      room -= taken.length;
      if (taken.length > 0) batch.set(type, taken);
      if (taken.length < keys.length)
        this.options.info(
          `${String(keys.length - taken.length)} archives of ${type} wait for the next run, past the ${String(releaseLimit)} one run writes`,
        );
    }
    if (batch.size === 0) return;
    // Kept before any is written, with the confirmation it spends, so a stop
    // part way leaves the rest to the start of the next run.
    this.releasing = {
      ...(value !== undefined && { value }),
      hashes: new Map(
        [...batch].map(([type, keys]) => [
          type,
          new Set(keys.map((key) => keyHash(type, key))),
        ]),
      ),
    };
    await settling.save();
    for (const [type, keys] of batch) await settling.write(type, keys);
    this.releasing = undefined;
  }
}
