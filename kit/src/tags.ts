import { mark, type Agreement, type AgreedTags } from "./agreement.js";
import type { Change, Entry, Item } from "./define.js";
import { conflictedCopyTag, Refusal, type Marfa } from "./marfa.js";
import type { Spec } from "./rows.js";
import { fits } from "./store.js";
import { cleaned } from "./values.js";

/** The tag Marfa marks a favorite with. */
export const favoriteTag = "favorite";

/** The most tags Marfa holds on one item, and the longest tag. */
export const tagCount = 100;
export const tagLength = 128;

/** Where a kind's vendor tags land in Marfa. */
export type TagMode = "marfa" | "none" | { readonly field: string };

/** What a kind's tags and favorite do in a run, by the owner's mapping. */
export interface TagChoice {
  /** Absent where the kind declares no tags. */
  readonly tags: TagMode | undefined;
  readonly favorite: boolean;
  /** False where the kind moves only in: nothing goes to the vendor. */
  readonly sends: boolean;
  /** The mapping version at which a run first saw the kind's tags and
   *  favorite chosen as they are now. */
  readonly since: number;
}

/** How often a stale tag write is read and merged again in one run. */
const staleTries = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The kind's choice, from what it declares and the owner's mapping of it.
 *  A mapping that says nothing, as a server that knows no tags, takes the
 *  defaults. Undefined where nothing is carried. */
export function tagChoiceOf(
  kind: {
    readonly tags?: boolean;
    readonly favorite?: boolean;
    readonly direction?: "in" | "out" | "both";
  },
  mapped: unknown,
  since: number,
): TagChoice | undefined {
  if (kind.tags !== true && kind.favorite !== true) return undefined;
  const held = isRecord(mapped) ? mapped : {};
  let tags: TagMode | undefined;
  if (kind.tags === true) {
    const said = held["tags"];
    const field = isRecord(said) ? said["field"] : undefined;
    tags =
      said === "none"
        ? "none"
        : typeof field === "string" && field !== ""
          ? { field }
          : "marfa";
  }
  const favorite = kind.favorite === true && held["favorite"] !== false;
  if ((tags === undefined || tags === "none") && !favorite) return undefined;
  return { tags, favorite, sends: kind.direction !== "in", since };
}

/** What runs have seen of a kind's tag choice: a mark of its tags and
 *  favorite, or of neither where the kind is off or carries none, and the
 *  mapping version at which a run first saw it so. */
export interface ChoiceSeen {
  readonly choice: string;
  readonly since: number;
}

/** The kind's choice as runs have now seen it: what was seen before while
 *  the choice is the same, whatever else of the mapping changed, and this
 *  version where it changed. */
export function choiceSeen(
  choice: TagChoice | undefined,
  before: ChoiceSeen | undefined,
  version: number,
): ChoiceSeen {
  const now = mark([choice?.tags ?? null, choice?.favorite ?? false]);
  return before?.choice === now ? before : { choice: now, since: version };
}

function tagsOn(choice: TagChoice): boolean {
  return choice.tags !== undefined && choice.tags !== "none";
}

function fieldOf(choice: TagChoice): string | undefined {
  return typeof choice.tags === "object" ? choice.tags.field : undefined;
}

/** A mark of the kind's tags and favorite choice and the version since
 *  which runs have seen it: an agreement made under another starts again
 *  from a union, so a change of the choice, or one changed and changed
 *  back, removes no tag, and a change elsewhere in the mapping keeps it. */
export function epochOf(choice: TagChoice): string {
  return mark([choice.tags ?? null, choice.favorite, choice.since]);
}

/** What `written(type)` adds for the choice, so a connector that reads by
 *  delta reads in full when it changes. */
export function writtenMarks(choice: TagChoice | undefined): string[] {
  if (choice === undefined) return [];
  const field = fieldOf(choice);
  return [
    ...(tagsOn(choice)
      ? [field === undefined ? "@tags" : `@tags:${field}`]
      : []),
    ...(choice.favorite ? ["@favorite"] : []),
  ];
}

/** Why Marfa would refuse a tag, or undefined where it takes it. */
export function refusalOf(tag: unknown): string | undefined {
  if (typeof tag !== "string") return "is not text";
  if (tag === favoriteTag)
    return "is named favorite, which Marfa keeps for its own favorite";
  if (tag === conflictedCopyTag)
    return "is named conflicted-copy, which Marfa keeps for a conflicted copy";
  if (/^\s*$/u.test(tag)) return "is blank";
  if (tag === "." || tag === "..") return "is . or .., which Marfa refuses";
  if (Array.from(tag).length > tagLength)
    return `is longer than ${String(tagLength)} characters`;
  return undefined;
}

/** What the vendor holds of a row's tags, as an entry says it. A member
 *  the entry leaves out is absent, and stays as it is. */
export interface VendorTags {
  readonly tags?: {
    /** Those Marfa takes, in the entry's order. */
    readonly landable: ReadonlySet<string>;
    readonly refused: ReadonlyMap<string, string>;
  };
  readonly favorite?: boolean;
}

/** The entry's tags and favorite, as far as the choice carries them;
 *  undefined where the entry says nothing of either. */
export function vendorTagsOf(
  entry: Pick<Entry, "tags" | "favorite">,
  choice: TagChoice,
): VendorTags | undefined {
  const tags = tagsOn(choice) && Array.isArray(entry.tags);
  const favorite = choice.favorite && typeof entry.favorite === "boolean";
  if (!tags && !favorite) return undefined;
  const landable = new Set<string>();
  const refused = new Map<string, string>();
  if (tags) {
    // A connector in plain JavaScript may send anything.
    const given: readonly unknown[] = entry.tags ?? [];
    for (const tag of given) {
      const why = refusalOf(tag);
      if (why !== undefined) refused.set(String(tag), why);
      else if (typeof tag === "string") landable.add(tag);
    }
  }
  return {
    ...(tags && { tags: { landable, refused } }),
    ...(favorite && { favorite: entry.favorite === true }),
  };
}

/** Whether the kind keeps the vendor's tags Marfa leaves out in
 *  `original_values`. */
function keepsLeft(spec: Spec, choice: TagChoice): boolean {
  return tagsOn(choice) && spec.fields.includes("original_values");
}

/** The vendor's tags Marfa would leave out of an item that holds none of
 *  its own: each it refuses, and as Marfa tags, each past the first
 *  hundred. The tag phase writes what it really left out. */
function leftOf(vendor: VendorTags, choice: TagChoice): string[] {
  const tags = vendor.tags;
  if (tags === undefined) return [];
  return [
    ...tags.refused.keys(),
    ...(fieldOf(choice) === undefined
      ? [...tags.landable].slice(tagCount)
      : []),
  ];
}

/** A mark of tags as `original_values` holds them, in any order. */
function leftMark(left: readonly string[]): string | undefined {
  return left.length === 0 ? undefined : mark([...new Set(left)].sort());
}

/** The tags the row's `original_values` holds. */
function heldLeft(item: Item): string[] {
  const held = item.properties["original_values"];
  const tags = isRecord(held) ? held["tags"] : undefined;
  return Array.isArray(tags)
    ? tags.filter((tag): tag is string => typeof tag === "string")
    : [];
}

/** The entry with what Marfa will not hold of its tags under
 *  `original_values`, where the kind writes one, as far as the entry
 *  tells: the tag phase then writes exactly what landing left out, the
 *  person's own tags and favorite counted. */
export function withOriginalTags(entry: Entry, spec: Spec): Entry {
  const choice = spec.tags;
  if (
    choice === undefined ||
    !keepsLeft(spec, choice) ||
    !Array.isArray(entry.tags)
  )
    return entry;
  const vendor = vendorTagsOf(entry, choice);
  const left = vendor === undefined ? [] : leftOf(vendor, choice);
  if (left.length === 0) return entry;
  const held = entry.properties["original_values"];
  return {
    ...entry,
    properties: {
      ...entry.properties,
      original_values: { ...(isRecord(held) ? held : {}), tags: left },
    },
  };
}

/**
 * The tags a row holds in Marfa that a vendor can be told of, as the choice
 * reads them: those in the field the owner named, or the item's own, never
 * the favorite or a conflicted copy. Empty where the choice carries no tags
 * or the field is not a list of text.
 */
export function carriedTags(
  read: { readonly raw: Item; readonly tags: readonly string[] },
  choice: TagChoice,
): string[] {
  if (!tagsOn(choice)) return [];
  const field = fieldOf(choice);
  if (field === undefined)
    return read.tags.filter(
      (tag) => tag !== favoriteTag && tag !== conflictedCopyTag,
    );
  const value = read.raw.properties[field];
  return Array.isArray(value) && value.every((tag) => typeof tag === "string")
    ? value.filter((tag) => refusalOf(tag) === undefined)
    : [];
}

/**
 * The tags both sides hold once a remake made the row: the vendor's as its
 * answer states them, else what the remake carried, and Marfa's as carried.
 * A tag only one side holds is not agreed, so the next settle sends it
 * again or lands it, and removes neither.
 */
export function remadeTags(
  choice: TagChoice,
  change: Pick<Change, "tags" | "favorite">,
  answer: Entry | undefined,
): AgreedTags {
  const stated =
    answer === undefined ? undefined : vendorTagsOf(answer, choice);
  const sent = change.tags?.added ?? [];
  const vendor = stated?.tags?.landable ?? new Set(sent);
  const vendorFavorite = stated?.favorite ?? change.favorite;
  const both = sent.filter((tag) => vendor.has(tag)).sort();
  const differs =
    (tagsOn(choice) &&
      (both.length !== sent.length || both.length !== vendor.size)) ||
    vendorFavorite !== change.favorite;
  return {
    epoch: epochOf(choice),
    ...(tagsOn(choice) && { held: both }),
    ...(choice.favorite &&
      vendorFavorite === change.favorite &&
      change.favorite !== undefined && { favorite: change.favorite }),
    ...(differs && {
      seen: seenOf(tagsOn(choice) ? vendor : undefined, vendorFavorite),
      due: true,
    }),
  };
}

/** The first hundred tags of the vendor's that Marfa would take, as a
 *  preview shows them. */
export function shownTags(vendor: VendorTags): string[] {
  return [...(vendor.tags?.landable ?? [])].slice(0, tagCount);
}

/**
 * The tag set both sides should hold, from what each holds now and what
 * they last agreed. A tag added on either side is kept; one removed on one
 * side goes only where the other still holds it as agreed. Nothing agreed
 * is a union. Where Marfa may not change the vendor (`keepVendor`), every
 * tag the vendor holds stays, and Marfa's own additions stay too.
 */
export function mergeTags(
  vendor: ReadonlySet<string>,
  marfa: ReadonlySet<string>,
  agreed: ((tag: string) => boolean) | undefined,
  keepVendor: boolean,
): Set<string> {
  const result = new Set<string>();
  for (const tag of vendor) {
    if (marfa.has(tag) || keepVendor || !agreed?.(tag)) result.add(tag);
  }
  for (const tag of marfa) {
    if (vendor.has(tag)) continue;
    if (!agreed?.(tag)) result.add(tag);
  }
  return result;
}

/** The favorite both sides should hold, by the rule `mergeTags` keeps. */
export function mergeFavorite(
  vendor: boolean,
  marfa: boolean,
  agreed: boolean | undefined,
  keepVendor: boolean,
): boolean {
  if (vendor === marfa) return vendor;
  if (keepVendor) return vendor || agreed !== true;
  if (agreed === undefined) return true;
  return vendor === agreed ? marfa : vendor;
}

/** The agreed tags as a test, readable or by mark. */
function agreedTest(agreed: AgreedTags): (tag: string) => boolean {
  if (agreed.held !== undefined) {
    const held = new Set(agreed.held);
    return (tag) => held.has(tag);
  }
  const marks = new Set(agreed.marks ?? []);
  return (tag) => marks.has(mark(tag));
}

/** Whether the vendor says it holds what both sides last held, with no
 *  work left on the row: nothing it says is new. */
export function statesAgreed(
  agreed: AgreedTags | undefined,
  choice: TagChoice,
  vendor: VendorTags,
): boolean {
  if (agreed?.epoch !== epochOf(choice) || agreed.due === true) return false;
  if (vendor.tags !== undefined) {
    const stated = vendor.tags.landable;
    if (agreed.held !== undefined) {
      if (
        agreed.held.length !== stated.size ||
        agreed.held.some((tag) => !stated.has(tag))
      )
        return false;
    } else if (agreed.marks !== undefined) {
      const marks = new Set(agreed.marks);
      if (
        marks.size !== stated.size ||
        [...stated].some((tag) => !marks.has(mark(tag)))
      )
        return false;
    } else if (stated.size > 0) return false;
  }
  return vendor.favorite === undefined || vendor.favorite === agreed.favorite;
}

/** What the vendor says, as the agreement keeps it until it is settled. */
function seenOf(
  tags: Iterable<string> | undefined,
  favorite: boolean | undefined,
): NonNullable<AgreedTags["seen"]> {
  return {
    ...(tags !== undefined && { tags: [...tags] }),
    ...(favorite !== undefined && { favorite }),
  };
}

/** The row's agreed tags with what the vendor's entry says kept until it
 *  is settled, or undefined where the entry says nothing new. Kept with
 *  the row's agreement, it outlasts a run that stops before its tags are
 *  settled. */
export function notedTags(
  choice: TagChoice,
  agreed: AgreedTags | undefined,
  entry: Entry,
): AgreedTags | undefined {
  const vendor = vendorTagsOf(entry, choice);
  if (vendor === undefined || statesAgreed(agreed, choice, vendor))
    return undefined;
  return {
    ...(agreed ?? { epoch: epochOf(choice) }),
    seen: {
      ...agreed?.seen,
      ...seenOf(vendor.tags?.landable, vendor.favorite),
    },
    due: true,
  };
}

function settled(tags: AgreedTags): AgreedTags {
  const next = { ...tags };
  delete next.seen;
  delete next.due;
  return next;
}

/** What a run's tag phase needs of the run. */
export interface TagHost {
  readonly marfa: Marfa;
  readonly store: {
    get(id: string): Agreement | undefined;
    set(id: string, agreement: Agreement): void;
  };
  /** Keeps the row's agreement on the instance now; false where the
   *  instance would not take it. */
  keep(id: string): Promise<boolean>;
  condition(key: string, message: string): void;
  /** Throws once the run is stopped or its hold lost. */
  check(): void;
  /** The spec of a type, for a row due from an earlier run. */
  spec(type: string): Spec | undefined;
  /** Whether the connector keeps the row at all, as its policy says of the
   *  row and of the entry the vendor sent for it this run, where it did. */
  owns(spec: Spec, item: Item, entry?: Entry): boolean;
  /** Whether the row's changes go to the vendor, as its policy says: `later`
   *  where they wait this run on another change to the row. */
  carries(spec: Spec, item: Item, entry?: Entry): "yes" | "never" | "later";
  /** Sends the change: the vendor's answer, or why it was not taken. */
  send(change: Change): Promise<Sent>;
}

export type Sent =
  | { readonly taken: true; readonly answer: Entry | undefined }
  | { readonly taken: false; readonly why: "unreachable" }
  | {
      readonly taken: false;
      readonly why: "refused";
      readonly message: string;
    };

/** A row whose tags a run settles. */
export interface DueTags {
  /** Absent for a row left due by an earlier run. */
  readonly spec?: Spec;
  /** What the vendor's entry said this run. */
  readonly vendor?: VendorTags;
  /** The entry the vendor sent for the row this run, which a row policy
   *  reads. */
  readonly entry?: Entry;
  /** No tag of the row changed in Marfa since the last run, by the log. */
  readonly quiet: boolean;
}

interface TagRead {
  item: Item;
  raw: Item;
  tags: readonly string[];
}

/** What Marfa holds of a row's tags, as the choice reads them. */
interface MarfaTags {
  readonly item: Item;
  readonly raw: Item;
  readonly meta: readonly string[];
  readonly field: readonly string[] | undefined;
  readonly tags: Set<string>;
  readonly favorite: boolean;
}

/** Rows read from Marfa in one request. */
const readBatch = 100;

function list(tags: Iterable<string>): string {
  return [...tags].join(", ");
}

/**
 * Reads, merges and writes each row's tags, then carries what Marfa changed
 * to the vendor. A tag or the favorite is agreed only once both sides hold
 * it. Before either side loses a tag or the favorite, the agreement is kept
 * without it, so a run that stops after the removal never removes it again
 * once a person puts it back.
 */
export class TagSync {
  constructor(private readonly host: TagHost) {}

  async settleAll(due: ReadonlyMap<string, DueTags>): Promise<void> {
    const reading: string[] = [];
    for (const [id, row] of due) {
      const choice = row.spec?.off === undefined ? row.spec?.tags : undefined;
      const agreed = this.host.store.get(id)?.tags;
      if (
        row.quiet &&
        choice !== undefined &&
        row.vendor !== undefined &&
        statesAgreed(agreed, choice, row.vendor) &&
        // The entry's write of original_values holds what landing left out.
        (row.spec === undefined ||
          !keepsLeft(row.spec, choice) ||
          leftMark(leftOf(row.vendor, choice)) === agreed?.left)
      ) {
        this.vendorRefused(id, row.vendor);
        continue;
      }
      reading.push(id);
    }
    for (let at = 0; at < reading.length; at += readBatch) {
      this.host.check();
      const ids = reading.slice(at, at + readBatch);
      const reads = await this.host.marfa.taggedMany(ids);
      for (const id of ids) {
        const row = due.get(id);
        if (row !== undefined) await this.settle(id, row, reads.get(id));
      }
    }
  }

  private vendorRefused(id: string, vendor: VendorTags | undefined): void {
    const refused = vendor?.tags?.refused;
    if (refused === undefined || refused.size === 0) return;
    this.host.condition(
      `tags-vendor:${id}`,
      `the vendor's tags ${list([...refused].map(([tag, why]) => `"${tag.slice(0, 40)}" (${why})`))} on ${id} are not Marfa tags, so they stay at the vendor only`,
    );
  }

  private marfaSide(
    read: TagRead,
    choice: TagChoice,
    id: string,
  ): MarfaTags | undefined {
    const field = fieldOf(choice);
    let held: string[] | undefined;
    const tags = new Set<string>();
    if (field !== undefined) {
      const value = read.raw.properties[field];
      if (value !== undefined && value !== null) {
        if (
          !Array.isArray(value) ||
          value.some((tag) => typeof tag !== "string")
        ) {
          this.host.condition(
            `tags-field:${id}`,
            `the ${field} of ${id} is not a list of text, so its tags are left as they are`,
          );
          return undefined;
        }
        held = value as string[];
      } else held = [];
      for (const tag of held) if (refusalOf(tag) === undefined) tags.add(tag);
    } else if (choice.tags === "marfa") {
      for (const tag of read.tags)
        if (tag !== favoriteTag && tag !== conflictedCopyTag) tags.add(tag);
    }
    return {
      item: read.item,
      raw: read.raw,
      meta: read.tags,
      field: held,
      tags,
      favorite: choice.favorite && read.tags.includes(favoriteTag),
    };
  }

  /** Writes the merged tags to Marfa: the tags it had no room for, or why
   *  not. Tags are added in the merge's order, the vendor's first. */
  private async land(
    id: string,
    choice: TagChoice,
    side: MarfaTags,
    tags: ReadonlySet<string>,
    favorite: boolean,
  ): Promise<{ capped: string[] } | "stale" | "gone" | "refused"> {
    const field = fieldOf(choice);
    const inMeta = (tag: string): boolean =>
      tag === favoriteTag
        ? choice.favorite
        : choice.tags === "marfa" && tag !== conflictedCopyTag;
    const wanted = new Set(field === undefined ? tags : []);
    if (favorite) wanted.add(favoriteTag);
    const meta = side.meta.filter((tag) => !inMeta(tag) || wanted.has(tag));
    const added = [...wanted].filter((tag) => !side.meta.includes(tag));
    const room = Math.max(tagCount, side.meta.length) - meta.length;
    const capped = added.slice(Math.max(room, 0));
    meta.push(...added.slice(0, Math.max(room, 0)));
    if (
      meta.length !== side.meta.length ||
      meta.some((tag, at) => tag !== side.meta[at])
    ) {
      const done = await this.host.marfa.replaceTags(id, meta, side.meta);
      if (done !== "done") {
        if (typeof done === "object") {
          this.host.condition(
            `tags-refused:${id}`,
            `Marfa refused the tags of ${id}: ${done.message}, so they are left as they are`,
          );
          return "refused";
        }
        return done;
      }
    }
    if (field !== undefined && side.field !== undefined) {
      const kept = side.field.filter(
        (tag) => refusalOf(tag) !== undefined || tags.has(tag),
      );
      for (const tag of tags) if (!kept.includes(tag)) kept.push(tag);
      if (
        kept.length !== side.field.length ||
        kept.some((tag, at) => tag !== side.field?.[at])
      ) {
        const done = await this.host.marfa.writeField(
          id,
          side.raw.version,
          field,
          kept,
        );
        if (done !== "done") {
          if (typeof done === "object") {
            this.host.condition(
              `tags-refused:${id}`,
              `Marfa refused the ${field} of ${id}: ${done.message}, so its tags are left as they are`,
            );
            return "refused";
          }
          return done;
        }
      }
    }
    return { capped };
  }

  /**
   * Settles one row from what Marfa holds (`first`, read in bulk) and what
   * the vendor holds: its entry this run, else what it said before, else
   * what both sides last held. `row.entry` is the entry the vendor sent,
   * which the connector's row policy reads.
   */
  private async settle(
    id: string,
    row: DueTags,
    first: TagRead | undefined,
  ): Promise<void> {
    const before = this.host.store.get(id)?.tags;
    if (this.host.store.get(id) === undefined) return;
    // In the bin or purged: its tags wait for it.
    if (first === undefined) return;
    const spec = row.spec ?? this.host.spec(first.item.type);
    const choice = spec?.off === undefined ? spec?.tags : undefined;
    if (spec === undefined || choice === undefined) {
      if (before?.due === true) this.put(id, settled(before));
      return;
    }
    this.vendorRefused(id, row.vendor);
    const epoch = epochOf(choice);
    const agreed = before?.epoch === epoch ? before : undefined;
    const statedTags = row.vendor?.tags?.landable ?? before?.seen?.tags;
    const statedFavorite = row.vendor?.favorite ?? before?.seen?.favorite;
    const waiting = (): AgreedTags => ({
      ...(before ?? { epoch }),
      seen: seenOf(statedTags, statedFavorite),
      due: true,
    });
    const test = agreed === undefined ? undefined : agreedTest(agreed);
    let kept = agreed;
    let read: TagRead | undefined = first;
    for (let attempt = 0; ; attempt += 1) {
      this.host.check();
      if (attempt > 0) read = await this.host.marfa.tagged(id);
      if (read === undefined) {
        this.put(id, waiting());
        return;
      }
      const side = this.marfaSide(read, choice, id);
      if (side === undefined) {
        this.put(id, waiting());
        return;
      }
      if (!this.host.owns(spec, read.item, row.entry)) {
        if (before?.due === true) this.put(id, settled(before));
        return;
      }
      const carried = choice.sends
        ? this.host.carries(spec, read.item, row.entry)
        : "never";
      const keepVendor = carried === "never";
      // The vendor's tags, or where only marks are agreed and it said
      // nothing, those of Marfa's it is known to hold.
      let vendorTags: Set<string> | undefined;
      let unknown: string[] = [];
      if (tagsOn(choice)) {
        if (statedTags !== undefined) vendorTags = new Set(statedTags);
        else if (agreed?.held !== undefined) vendorTags = new Set(agreed.held);
        else if (agreed?.marks !== undefined) {
          const marks = new Set(agreed.marks);
          const inMarfa = new Set([...side.tags].map((tag) => mark(tag)));
          vendorTags = new Set([...side.tags].filter((tag) => test?.(tag)));
          unknown = [...marks].filter((held) => !inMarfa.has(held));
        }
      }
      const vendorFavorite = choice.favorite
        ? (statedFavorite ?? agreed?.favorite)
        : undefined;
      const tags =
        vendorTags === undefined
          ? new Set(side.tags)
          : mergeTags(vendorTags, side.tags, test, keepVendor);
      const favorite =
        vendorFavorite === undefined
          ? side.favorite
          : mergeFavorite(
              vendorFavorite,
              side.favorite,
              agreed?.favorite,
              keepVendor,
            );

      // Kept without what either side is about to lose.
      if (kept !== undefined && test !== undefined) {
        const held = agreedTest(kept);
        const sending = carried === "yes";
        const losing = new Set(
          [...side.tags, ...(sending ? (vendorTags ?? []) : [])].filter(
            (tag) => !tags.has(tag) && held(tag),
          ),
        );
        const unfavoring =
          kept.favorite === true &&
          !favorite &&
          (side.favorite || (sending && vendorFavorite === true));
        if (losing.size > 0 || unfavoring) {
          const shrunk: AgreedTags = {
            ...kept,
            ...(kept.held !== undefined && {
              held: kept.held.filter((tag) => !losing.has(tag)),
            }),
            ...(kept.marks !== undefined && {
              marks: kept.marks.filter(
                (held) => ![...losing].some((tag) => mark(tag) === held),
              ),
            }),
            seen: seenOf(statedTags, statedFavorite),
            due: true,
          };
          if (unfavoring) delete shrunk.favorite;
          if (!this.put(id, shrunk) || !(await this.host.keep(id))) {
            this.put(id, waiting());
            return;
          }
          kept = shrunk;
        }
      }

      const landed = await this.land(id, choice, side, tags, favorite);
      if (landed === "gone" || landed === "refused") {
        this.put(id, waiting());
        return;
      }
      if (landed === "stale") {
        if (attempt + 1 >= staleTries) {
          this.host.condition(
            `tags-stale:${id}`,
            `the tags of ${id} changed in Marfa while they were merged, so they are merged again next run`,
          );
          this.put(id, waiting());
          return;
        }
        continue;
      }
      const capped = landed.capped;
      await this.finish(id, {
        spec,
        vendor: row.vendor,
        choice,
        epoch,
        agreed,
        side,
        carried,
        vendorTags,
        vendorFavorite,
        unknown,
        tags,
        favorite,
        capped,
      });
      return;
    }
  }

  private async finish(
    id: string,
    settling: {
      spec: Spec;
      vendor: VendorTags | undefined;
      choice: TagChoice;
      epoch: string;
      agreed: AgreedTags | undefined;
      side: MarfaTags;
      carried: "yes" | "never" | "later";
      vendorTags: Set<string> | undefined;
      vendorFavorite: boolean | undefined;
      unknown: string[];
      tags: Set<string>;
      favorite: boolean;
      capped: string[];
    },
  ): Promise<void> {
    const { choice, epoch, agreed, side, carried, unknown, tags, favorite } =
      settling;
    const capped = new Set(settling.capped);
    const vendorCapped = [...capped].filter((tag) => tag !== favoriteTag);
    if (vendorCapped.length > 0) {
      this.host.condition(
        `tags-cap:${id}`,
        `the vendor's tags ${list(vendorCapped)} on ${id} would take it past Marfa's ${String(tagCount)} tags, so they stay at the vendor only`,
      );
    }
    if (capped.has(favoriteTag)) {
      this.host.condition(
        `tags-cap:${id}`,
        `${id} holds Marfa's ${String(tagCount)} tags, so the vendor's favorite stays at the vendor only`,
      );
    }
    const inMarfa = new Set([...tags].filter((tag) => !capped.has(tag)));
    const favoriteInMarfa = favorite && !capped.has(favoriteTag);
    let vendorTags = settling.vendorTags;
    let vendorFavorite = settling.vendorFavorite;
    const untaken = new Set(agreed?.untaken ?? []);
    const standing = new Set<string>(carried === "later" ? untaken : []);
    if (carried === "yes") {
      const added =
        vendorTags === undefined
          ? []
          : [...tags].filter(
              (tag) => !vendorTags?.has(tag) && !untaken.has(mark(`+${tag}`)),
            );
      const removed =
        vendorTags === undefined
          ? []
          : [...vendorTags].filter(
              (tag) => !tags.has(tag) && !untaken.has(mark(`-${tag}`)),
            );
      const flip =
        vendorFavorite !== undefined &&
        vendorFavorite !== favorite &&
        !untaken.has(mark(`favorite:${String(favorite)}`))
          ? favorite
          : undefined;
      // A sent change the vendor did not take is kept while it still stands.
      for (const tag of tags)
        if (vendorTags?.has(tag) === false && untaken.has(mark(`+${tag}`)))
          standing.add(mark(`+${tag}`));
      for (const tag of vendorTags ?? [])
        if (!tags.has(tag) && untaken.has(mark(`-${tag}`)))
          standing.add(mark(`-${tag}`));
      if (
        vendorFavorite !== undefined &&
        vendorFavorite !== favorite &&
        untaken.has(mark(`favorite:${String(favorite)}`))
      )
        standing.add(mark(`favorite:${String(favorite)}`));
      if (added.length > 0 || removed.length > 0 || flip !== undefined) {
        const change: Change = {
          kind: "updated",
          item: side.item,
          changed: new Set(),
          ...(tagsOn(choice) &&
            (added.length > 0 || removed.length > 0) && {
              tags: { added, removed },
            }),
          ...(flip !== undefined && { favorite: flip }),
        };
        const sent = await this.host.send(change);
        if (!sent.taken) {
          if (sent.why === "refused") {
            this.host.condition(`tags-change-refused:${id}`, sent.message);
            for (const tag of added) standing.add(mark(`+${tag}`));
            for (const tag of removed) standing.add(mark(`-${tag}`));
            if (flip !== undefined)
              standing.add(mark(`favorite:${String(flip)}`));
          }
        } else {
          const answered =
            sent.answer === undefined
              ? undefined
              : vendorTagsOf(sent.answer, choice);
          if (answered?.tags !== undefined)
            vendorTags = new Set(answered.tags.landable);
          else if (vendorTags !== undefined)
            vendorTags = new Set(
              [...vendorTags, ...added].filter((tag) => !removed.includes(tag)),
            );
          vendorFavorite = answered?.favorite ?? flip ?? vendorFavorite;
          const left: string[] = [];
          for (const tag of added)
            if (vendorTags?.has(tag) === false) {
              standing.add(mark(`+${tag}`));
              left.push(`adding ${tag}`);
            }
          for (const tag of removed)
            if (vendorTags?.has(tag) === true) {
              standing.add(mark(`-${tag}`));
              left.push(`removing ${tag}`);
            }
          if (flip !== undefined && vendorFavorite !== flip) {
            standing.add(mark(`favorite:${String(flip)}`));
            left.push(flip ? "the favorite" : "unfavoriting");
          }
          if (left.length > 0)
            this.host.condition(
              `tags-untaken:${id}`,
              `the vendor did not take ${list(left)} on ${id}, so it is not sent again while Marfa holds it`,
            );
        }
      }
    }

    // Agreed: what both sides hold now, and each agreed tag a side has yet
    // to remove, so the removal is made again.
    let agreedTags: Pick<AgreedTags, "held" | "marks"> = {};
    if (tagsOn(choice)) {
      if (vendorTags === undefined) {
        agreedTags = {
          ...(agreed?.held !== undefined && { held: agreed.held }),
          ...(agreed?.marks !== undefined && { marks: agreed.marks }),
        };
      } else {
        const test = agreed === undefined ? undefined : agreedTest(agreed);
        const vendor = vendorTags;
        const both = new Set([...inMarfa].filter((tag) => vendor.has(tag)));
        for (const tag of vendor)
          if (!tags.has(tag) && test?.(tag) === true) both.add(tag);
        const sorted = [...both].sort();
        agreedTags =
          unknown.length > 0
            ? {
                marks: [
                  ...new Set([...sorted.map((tag) => mark(tag)), ...unknown]),
                ].sort(),
              }
            : { held: sorted };
      }
    }
    let agreedFavorite: boolean | undefined;
    if (vendorFavorite === undefined) agreedFavorite = agreed?.favorite;
    else if (vendorFavorite === favoriteInMarfa && favorite === favoriteInMarfa)
      agreedFavorite = favoriteInMarfa;
    else if (agreed?.favorite !== undefined && favorite !== agreed.favorite)
      agreedFavorite = agreed.favorite;

    // Left due while either side has yet to take what the other holds.
    const sends = carried !== "never";
    let due = unknown.length > 0;
    if (vendorTags !== undefined) {
      for (const tag of inMarfa)
        if (!vendorTags.has(tag) && sends && !standing.has(mark(`+${tag}`)))
          due = true;
      for (const tag of vendorTags)
        if (
          !inMarfa.has(tag) &&
          !capped.has(tag) &&
          !standing.has(mark(`-${tag}`))
        )
          due = true;
    }
    if (
      vendorFavorite !== undefined &&
      vendorFavorite !== favoriteInMarfa &&
      !capped.has(favoriteTag) &&
      !(favoriteInMarfa && !sends) &&
      !standing.has(mark(`favorite:${String(favoriteInMarfa)}`))
    )
      due = true;
    let left = agreed?.left;
    if (keepsLeft(settling.spec, choice)) {
      const kept = await this.keepLeft(id, settling, vendorCapped);
      if (kept === false) due = true;
      else left = kept;
    }
    if (unknown.length > 0) {
      this.host.condition(
        `tags-waiting:${id}`,
        `a tag was removed from ${id} in Marfa, which can be removed at the vendor only once the vendor next sends ${id}`,
      );
    }
    this.put(id, {
      epoch,
      ...agreedTags,
      ...(agreedFavorite !== undefined && { favorite: agreedFavorite }),
      ...(standing.size > 0 && { untaken: [...standing].sort() }),
      ...(left !== undefined && { left }),
      ...(due && {
        seen: seenOf(tagsOn(choice) ? vendorTags : undefined, vendorFavorite),
        due: true,
      }),
    });
  }

  /**
   * Writes under `original_values` exactly the vendor's tags this landing
   * left out: each Marfa refuses, and each it had no room for. The mark of
   * what it holds, or false where Marfa did not take the write, so the row
   * is settled again next run.
   */
  private async keepLeft(
    id: string,
    settling: {
      spec: Spec;
      vendor: VendorTags | undefined;
      side: MarfaTags;
    },
    capped: readonly string[],
  ): Promise<string | undefined | false> {
    const { spec, vendor, side } = settling;
    const held = heldLeft(side.item);
    // Without an entry this run, the refused tags are those it kept.
    const refused =
      vendor?.tags === undefined
        ? held.filter((tag) => refusalOf(tag) !== undefined)
        : [...vendor.tags.refused.keys()];
    const left = [...new Set([...refused, ...capped])];
    if (leftMark(left) === leftMark(held)) return leftMark(left);
    const view = cleaned(side.item.properties);
    const before = view["original_values"];
    const rest: Record<string, unknown> = isRecord(before) ? { ...before } : {};
    delete rest["tags"];
    const next =
      left.length > 0
        ? { ...rest, tags: left }
        : Object.keys(rest).length > 0
          ? rest
          : undefined;
    if (next === undefined) delete view["original_values"];
    else view["original_values"] = next;
    this.host.check();
    let written: Item;
    try {
      written = (
        await this.host.marfa.update(
          id,
          side.raw.version,
          view,
          undefined,
          undefined,
          spec.policy !== undefined,
        )
      ).item;
    } catch (error) {
      if (
        error instanceof Refusal &&
        (error.status === 400 ||
          error.status === 404 ||
          error.code === "version_conflict")
      ) {
        this.host.condition(
          `tags-original:${id}`,
          `Marfa did not take the tags left out of ${id} under original_values: ${error.message}, so they are written again next run`,
        );
        return false;
      }
      throw error;
    }
    // Written by the kit, it is no change made in Marfa.
    const agreement = this.host.store.get(id);
    if (agreement !== undefined) {
      const marfa = { ...agreement.marfa };
      const now = mark(cleaned(written.properties)["original_values"]);
      if (now === "") delete marfa["original_values"];
      else marfa["original_values"] = now;
      this.host.store.set(id, { ...agreement, marfa });
    }
    return leftMark(left);
  }

  /** Puts the row's agreed tags, by mark where the agreement could not
   *  hold them whole, and without what the vendor said where even that
   *  does not fit. False where nothing fits. */
  private put(id: string, tags: AgreedTags): boolean {
    const agreement = this.host.store.get(id);
    if (agreement === undefined) return false;
    const next = fitTags(id, agreement, tags, (key, message) => {
      this.host.condition(key, message);
    });
    if (next === undefined) return false;
    this.host.store.set(id, next);
    return true;
  }
}

/** The agreement with the row's agreed tags, by mark where it could not
 *  hold them whole, and without what the vendor said where even that does
 *  not fit. Undefined where nothing fits. */
export function fitTags(
  id: string,
  agreement: Agreement,
  tags: AgreedTags,
  condition: (key: string, message: string) => void,
): Agreement | undefined {
  let next = tags;
  if (!fits({ ...agreement, tags: next }) && next.held !== undefined) {
    const { held, ...rest } = next;
    next = { ...rest, marks: held.map((tag) => mark(tag)).sort() };
  }
  if (!fits({ ...agreement, tags: next }) && next.seen !== undefined) {
    next = { ...next };
    delete next.seen;
    condition(
      `tags-unkept:${id}`,
      `the vendor's tags on ${id} are too many to keep until they are settled, so they are settled when the vendor next sends ${id}`,
    );
  }
  return fits({ ...agreement, tags: next })
    ? { ...agreement, tags: next }
    : undefined;
}
