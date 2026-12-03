import { mark, type Agreement, type AgreedTags } from "./agreement.js";
import type { Change, Entry, Item } from "./define.js";
import { conflictedCopyTag, type Marfa } from "./marfa.js";
import type { Spec } from "./rows.js";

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
}

/** The agreed tags stay readable while they fit; past this, only marks. */
const heldBytes = 4096;

/** How often a stale tag write is read and merged again in one run. */
const staleTries = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The kind's choice, from what it declares and the owner's mapping of it.
 *  A mapping that says nothing, as a server that knows no tags, takes the
 *  defaults. Undefined where nothing is carried. */
export function tagChoiceOf(
  kind: { readonly tags?: boolean; readonly favorite?: boolean },
  mapped: unknown,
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
  return { tags, favorite };
}

function tagsOn(choice: TagChoice): boolean {
  return choice.tags !== undefined && choice.tags !== "none";
}

function fieldOf(choice: TagChoice): string | undefined {
  return typeof choice.tags === "object" ? choice.tags.field : undefined;
}

/** A mark of the choice: an agreement made under another starts again
 *  from a union, so a change of mapping removes no tag. */
export function epochOf(choice: TagChoice): string {
  return mark([choice.tags ?? null, choice.favorite]);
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

/** What the vendor holds of a row's tags, as an entry says it. */
export interface VendorTags {
  /** Every tag the vendor holds, as text, those Marfa refuses among them. */
  readonly all: ReadonlySet<string>;
  /** Those Marfa takes. */
  readonly landable: ReadonlySet<string>;
  readonly refused: ReadonlyMap<string, string>;
  readonly favorite: boolean | undefined;
}

/** The entry's tags, or undefined where it leaves out one the choice
 *  carries: the row's tags then stay as they are. */
export function vendorTagsOf(
  entry: Pick<Entry, "tags" | "favorite">,
  choice: TagChoice,
): VendorTags | undefined {
  if (tagsOn(choice) && !Array.isArray(entry.tags)) return undefined;
  if (choice.favorite && typeof entry.favorite !== "boolean") return undefined;
  const all = new Set<string>();
  const landable = new Set<string>();
  const refused = new Map<string, string>();
  if (tagsOn(choice)) {
    // A connector in plain JavaScript may send anything.
    const given: readonly unknown[] = entry.tags ?? [];
    for (const tag of given) {
      const why = refusalOf(tag);
      if (typeof tag === "string") all.add(tag);
      if (why !== undefined) refused.set(String(tag), why);
      else if (typeof tag === "string") landable.add(tag);
    }
  }
  return {
    all,
    landable,
    refused,
    favorite: choice.favorite ? entry.favorite : undefined,
  };
}

/** The entry with the tags Marfa refuses kept under `original_values`,
 *  where the kind writes one. */
export function withOriginalTags(entry: Entry, spec: Spec): Entry {
  const choice = spec.tags;
  if (
    choice === undefined ||
    !tagsOn(choice) ||
    !spec.fields.includes("original_values")
  )
    return entry;
  const refused = (entry.tags ?? []).filter(
    (tag) => refusalOf(tag) !== undefined,
  );
  if (refused.length === 0) return entry;
  const held = entry.properties["original_values"];
  return {
    ...entry,
    properties: {
      ...entry.properties,
      original_values: { ...(isRecord(held) ? held : {}), tags: refused },
    },
  };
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

function heldOrMarks(
  tags: Iterable<string>,
): Pick<AgreedTags, "held" | "marks"> {
  const list = [...tags].sort();
  return Buffer.byteLength(JSON.stringify(list)) <= heldBytes
    ? { held: list }
    : { marks: list.map((tag) => mark(tag)) };
}

/** What a run's tag phase needs of the run. */
export interface TagHost {
  readonly marfa: Marfa;
  readonly store: {
    get(id: string): Agreement | undefined;
    set(id: string, agreement: Agreement): void;
  };
  condition(key: string, message: string): void;
  /** Throws once the run is stopped or its hold lost. */
  check(): void;
  /** Whether the connector keeps the row at all. */
  owns(spec: Spec, item: Item): boolean;
  /** Whether the row's changes may go to the vendor this run. */
  carries(spec: Spec, item: Item): boolean;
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

/** What Marfa holds of a row's tags, as the choice reads them. */
interface MarfaTags {
  readonly item: Item;
  readonly raw: Item;
  readonly meta: readonly string[];
  readonly field: readonly string[] | undefined;
  readonly tags: Set<string>;
  readonly favorite: boolean;
}

function list(tags: Iterable<string>): string {
  return [...tags].join(", ");
}

/** Reads, merges and writes each row's tags, then carries what Marfa
 *  changed to the vendor. */
export class TagSync {
  constructor(private readonly host: TagHost) {}

  private marfaSide(
    read: { item: Item; raw: Item; tags: readonly string[] },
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

  /** Writes the merged tags to Marfa: the tags it took, or why not. */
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
            `Marfa refused the tags of ${id}${typeof done === "object" ? `: ${done.message}` : ""}, so they are left as they are`,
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
   * Settles one row. `vendor` is what the vendor's entry said this run, or
   * undefined where it sent none, when the vendor is taken to hold what
   * was last agreed.
   */
  async settle(
    spec: Spec,
    id: string,
    vendor: VendorTags | undefined,
  ): Promise<void> {
    const choice = spec.tags;
    if (choice === undefined || this.host.store.get(id) === undefined) return;
    const epoch = epochOf(choice);
    const before = this.host.store.get(id)?.tags;
    const agreed = before?.epoch === epoch ? before : undefined;
    // Nothing the vendor holds is known, or only by mark.
    if (vendor === undefined && agreed?.held === undefined) return;
    const known: VendorTags = vendor ?? {
      all: new Set(agreed?.held),
      landable: new Set(agreed?.held),
      refused: new Map(),
      favorite: choice.favorite ? agreed?.favorite === true : undefined,
    };
    if (vendor !== undefined && vendor.refused.size > 0) {
      this.host.condition(
        `tags-vendor:${id}`,
        `the vendor's tags ${list([...vendor.refused].map(([tag, why]) => `"${tag.slice(0, 40)}" (${why})`))} on ${id} are not Marfa tags, so they stay at the vendor only`,
      );
    }
    let keepVendor: boolean;
    const test = agreed === undefined ? undefined : agreedTest(agreed);
    let side: MarfaTags | undefined;
    let tags = new Set<string>();
    let favorite: boolean;
    let capped: string[] = [];
    for (let attempt = 0; ; attempt += 1) {
      this.host.check();
      const read = await this.host.marfa.tagged(id);
      // In the bin or purged: its tags wait for it.
      if (read === undefined) return;
      side = this.marfaSide(read, choice, id);
      if (side === undefined) return;
      if (!this.host.owns(spec, read.item)) return;
      keepVendor = !this.host.carries(spec, read.item);
      tags = mergeTags(known.landable, side.tags, test, keepVendor);
      favorite =
        known.favorite === undefined
          ? false
          : mergeFavorite(
              known.favorite,
              side.favorite,
              agreed?.favorite,
              keepVendor,
            );
      const landed = await this.land(id, choice, side, tags, favorite);
      if (landed === "gone" || landed === "refused") return;
      if (landed !== "stale") {
        capped = landed.capped;
        break;
      }
      if (attempt + 1 >= staleTries) {
        this.host.condition(
          `tags-stale:${id}`,
          `the tags of ${id} changed in Marfa while they were merged, so they are merged again next run`,
        );
        return;
      }
    }
    for (const tag of capped) tags.delete(tag);
    if (capped.length > 0) {
      this.host.condition(
        `tags-cap:${id}`,
        `the vendor's tags ${list(capped)} on ${id} would take it past Marfa's ${String(tagCount)} tags, so they stay at the vendor only`,
      );
    }
    const landable = new Set(
      [...known.landable].filter((tag) => !capped.includes(tag)),
    );
    let next: AgreedTags = {
      epoch,
      ...heldOrMarks(landable),
      ...(known.favorite !== undefined && { favorite: known.favorite }),
    };
    if (!keepVendor) {
      const untaken = new Set(agreed?.untaken ?? []);
      const added = [...tags].filter(
        (tag) => !known.all.has(tag) && !untaken.has(mark(`+${tag}`)),
      );
      const removed = [...landable].filter(
        (tag) => !tags.has(tag) && !untaken.has(mark(`-${tag}`)),
      );
      const flip =
        known.favorite !== undefined &&
        known.favorite !== favorite &&
        !untaken.has(mark(`favorite:${String(favorite)}`))
          ? favorite
          : undefined;
      // A sent change the vendor did not take is kept while it still stands.
      const standing = new Set<string>();
      for (const tag of tags)
        if (!known.all.has(tag) && untaken.has(mark(`+${tag}`)))
          standing.add(mark(`+${tag}`));
      for (const tag of landable)
        if (!tags.has(tag) && untaken.has(mark(`-${tag}`)))
          standing.add(mark(`-${tag}`));
      if (
        known.favorite !== undefined &&
        known.favorite !== favorite &&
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
          if (sent.why === "unreachable") {
            this.agree(id, { ...next, ...untakenOf(standing) });
            return;
          }
          this.host.condition(`tags-change-refused:${id}`, sent.message);
          for (const tag of added) standing.add(mark(`+${tag}`));
          for (const tag of removed) standing.add(mark(`-${tag}`));
          if (flip !== undefined)
            standing.add(mark(`favorite:${String(flip)}`));
        } else {
          const answered =
            sent.answer === undefined
              ? undefined
              : vendorTagsOf(sent.answer, choice);
          const holds = new Set(
            answered?.all ??
              [...known.all, ...added].filter((tag) => !removed.includes(tag)),
          );
          const holdsFavorite = answered?.favorite ?? flip ?? known.favorite;
          const now = [...holds].filter((tag) => refusalOf(tag) === undefined);
          next = {
            epoch,
            ...heldOrMarks(now),
            ...(holdsFavorite !== undefined && { favorite: holdsFavorite }),
          };
          const left: string[] = [];
          for (const tag of added)
            if (!holds.has(tag)) {
              standing.add(mark(`+${tag}`));
              left.push(`adding ${tag}`);
            }
          for (const tag of removed)
            if (holds.has(tag)) {
              standing.add(mark(`-${tag}`));
              left.push(`removing ${tag}`);
            }
          if (flip !== undefined && holdsFavorite !== flip) {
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
      next = { ...next, ...untakenOf(standing) };
    }
    this.agree(id, next);
  }

  private agree(id: string, tags: AgreedTags): void {
    const agreement = this.host.store.get(id);
    if (agreement === undefined) return;
    this.host.store.set(id, { ...agreement, tags });
  }
}

function untakenOf(standing: ReadonlySet<string>): Pick<AgreedTags, "untaken"> {
  return standing.size > 0 ? { untaken: [...standing].sort() } : {};
}
