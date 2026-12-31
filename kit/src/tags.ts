import {
  laterThan,
  mark,
  tagsAsMarks,
  withoutWriting,
  type Adopt,
  type Agreement,
  type AgreedTags,
  type TagPart,
  type TagWrite,
} from "./agreement.js";
import type { Change, Entry, Item } from "./define.js";
import {
  conflictedCopyTag,
  Refusal,
  type Marfa,
  type TaggedRow,
} from "./marfa.js";
import type { Spec } from "./rows.js";
import { capBytes, fits, fitsWhole, reasonBytes } from "./store.js";
import { cleaned } from "./values.js";

export const favoriteTag = "favorite";

// The most tags Marfa holds on one item, and the longest tag.
export const tagCount = 100;
export const tagLength = 128;

export type TagMode = "marfa" | "none" | { readonly field: string };

export interface TagChoice {
  readonly tags: TagMode | undefined;
  readonly favorite: boolean;
  readonly sends: boolean;
  readonly since: number;
}

const staleTries = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A mapping that says nothing, as a server that knows no tags, takes the
// defaults.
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

export function tagsFieldOf(
  kind: Parameters<typeof tagChoiceOf>[0],
  mapped: unknown,
): string | undefined {
  const choice = tagChoiceOf(kind, mapped, 0);
  return choice === undefined ? undefined : fieldOf(choice);
}

export interface ChoiceSeen {
  readonly choice: string;
  readonly since: number;
}

export function choiceSeen(
  choice: TagChoice | undefined,
  before: ChoiceSeen | undefined,
  version: number,
): ChoiceSeen {
  const now = mark([choice?.tags ?? null, choice?.favorite ?? false]);
  // A run that falls back to an older mapping must not make that version's
  // agreements count again.
  return before?.choice === now
    ? before
    : { choice: now, since: Math.max(version, before?.since ?? 0) };
}

function tagsOn(choice: TagChoice): boolean {
  return choice.tags !== undefined && choice.tags !== "none";
}

export function fieldOf(choice: TagChoice): string | undefined {
  return typeof choice.tags === "object" ? choice.tags.field : undefined;
}

// An agreement made under another choice starts again from a union, so a change
// of choice, or one changed and changed back, removes no tag; a change
// elsewhere in the mapping keeps it.
export function epochOf(choice: TagChoice): string {
  return mark([choice.tags ?? null, choice.favorite, choice.since]);
}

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

export interface VendorTags {
  readonly tags?: {
    readonly landable: ReadonlySet<string>;
    readonly refused: ReadonlyMap<string, string>;
  };
  readonly favorite?: boolean;
}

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

function keepsLeft(spec: Spec, choice: TagChoice): boolean {
  return tagsOn(choice) && spec.fields.includes("original_values");
}

// Tags Marfa would leave out of an item that holds none of its own: each it
// refuses, and as Marfa tags, each past the first hundred. The tag phase writes
// what it really left out.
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

function leftMark(left: readonly string[]): string | undefined {
  return left.length === 0 ? undefined : mark([...new Set(left)].sort());
}

function heldLeft(item: Item): string[] {
  const held = item.properties["original_values"];
  const tags = isRecord(held) ? held["tags"] : undefined;
  return Array.isArray(tags)
    ? tags.filter((tag): tag is string => typeof tag === "string")
    : [];
}

// An answer says nothing of the tags kept out of Marfa, so those the row keeps stay.
export function withHeldTags(answer: Entry, item: Item, spec: Spec): Entry {
  const left = heldLeft(item);
  if (
    left.length === 0 ||
    spec.tags === undefined ||
    !keepsLeft(spec, spec.tags) ||
    !Object.hasOwn(answer.properties, "original_values")
  )
    return answer;
  const held = answer.properties["original_values"];
  return {
    ...answer,
    properties: {
      ...answer.properties,
      original_values: { ...(isRecord(held) ? held : {}), tags: left },
    },
  };
}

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

// Never the favorite or a conflicted copy. Empty where the choice carries no
// tags or the field is not a list of text.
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

// A tag only one side holds is not agreed, so the next settle sends it again or
// lands it, and removes neither.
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

// As `land` would write them on an item that holds none.
export function tagsOfNew(entry: Entry, choice: TagChoice): string[] {
  const vendor = vendorTagsOf(entry, choice);
  return [
    ...(fieldOf(choice) === undefined ? (vendor?.tags?.landable ?? []) : []),
    ...(vendor?.favorite === true ? [favoriteTag] : []),
  ].slice(0, tagCount);
}

// The tags a create gave an item, as agreed and still to be settled. The entry
// may be a later one than the create's, and say less.
export function agreedOfNew(
  entry: Entry,
  choice: TagChoice,
  made: readonly string[],
): AgreedTags {
  const vendor = vendorTagsOf(entry, choice);
  const held = made.filter((tag) => tag !== favoriteTag).sort();
  const favorite = made.includes(favoriteTag);
  return {
    epoch: epochOf(choice),
    ...(choice.tags === "marfa" &&
      (held.length > 0 || vendor?.tags !== undefined) && { held }),
    ...(choice.favorite &&
      (favorite || vendor?.favorite === false) && { favorite }),
    due: true,
  };
}

export function shownTags(vendor: VendorTags): string[] {
  return [...(vendor.tags?.landable ?? [])].slice(0, tagCount);
}

// A tag added on either side is kept; one removed on one side goes only where
// the other still holds it as agreed. Nothing agreed is a union. Where Marfa
// may not change the vendor (`keepVendor`), every vendor tag and Marfa's own
// additions stay.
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

function agreedTest(agreed: AgreedTags): (tag: string) => boolean {
  if (agreed.held !== undefined) {
    const held = new Set(agreed.held);
    return (tag) => held.has(tag);
  }
  const marks = new Set(agreed.marks ?? []);
  return (tag) => marks.has(mark(tag));
}

// Agrees on each part of a write that a side is seen to have taken: both sides
// held it, whatever became of it since.
function agreeSeen(
  agreed: AgreedTags,
  { added, removed, favorite }: TagWrite,
  side: {
    readonly tags?: ReadonlySet<string> | undefined;
    readonly favorite?: boolean | undefined;
  },
): AgreedTags {
  const next = { ...agreed };
  const { tags } = side;
  if (tags !== undefined) {
    const taken = added.filter((tag) => tags.has(tag));
    const gone = new Set(removed.filter((tag) => !tags.has(tag)));
    if (next.marks === undefined)
      next.held = [...new Set([...(next.held ?? []), ...taken])].filter(
        (tag) => !gone.has(tag),
      );
    else {
      const marks = new Set([...gone].map((tag) => mark(tag)));
      next.marks = [
        ...new Set([...next.marks, ...taken.map((tag) => mark(tag))]),
      ].filter((held) => !marks.has(held));
    }
  }
  if (favorite !== undefined && side.favorite === favorite)
    next.favorite = favorite;
  return next;
}

// Agrees on what a run cut off before it saved that had written of a row's
// tags, as far as the row is seen to have held it since.
export function agreeWrittenTags(
  agreed: AgreedTags,
  choice: TagChoice,
  rows: readonly { readonly raw: Item; readonly tags: readonly string[] }[],
): AgreedTags {
  const { writing } = agreed;
  if (writing === undefined) return agreed;
  let next = { ...agreed };
  delete next.writing;
  for (const row of rows)
    if (laterThan(row.raw.updated_at, writing.since))
      next = agreeSeen(next, writing, {
        ...(tagsOn(choice) && { tags: new Set(carriedTags(row, choice)) }),
        favorite: row.tags.includes(favoriteTag),
      });
  return next;
}

// Agrees on what was sent as far as the vendor states it, which settles it all.
export function agreeAnsweredTags(
  agreed: AgreedTags,
  { tags, favorite }: VendorTags,
): AgreedTags {
  const { sent } = agreed;
  if (sent === undefined) return agreed;
  const next = agreeSeen(agreed, sent, { tags: tags?.landable, favorite });
  delete next.sent;
  return next;
}

export function withSentTags(
  sent: TagWrite | undefined,
  { added, removed, favorite }: TagWrite,
): TagWrite {
  return {
    ...sent,
    added: [...new Set([...(sent?.added ?? []), ...added])],
    removed: [...new Set([...(sent?.removed ?? []), ...removed])],
    ...(favorite !== undefined && { favorite }),
  };
}

// Whether Marfa holds a tag or favorite the two sides did not agree, less what
// the vendor did not take.
export function tagsChanged(
  read: TaggedRow,
  choice: TagChoice,
  held: AgreedTags | undefined,
): boolean {
  const agreed = held?.epoch === epochOf(choice) ? held : undefined;
  const untaken = new Set(agreed?.untaken);
  const favorite = read.tags.includes(favoriteTag);
  if (
    choice.favorite &&
    favorite !== (agreed?.favorite ?? false) &&
    !untaken.has(mark(`favorite:${String(favorite)}`))
  )
    return true;
  const tags = carriedTags(read, choice);
  const isAgreed = agreed && agreedTest(agreed);
  if (tags.some((tag) => !isAgreed?.(tag) && !untaken.has(mark(`+${tag}`))))
    return true;
  if (agreed === undefined || !tagsOn(choice)) return false;
  if (agreed.held === undefined) {
    const marks = new Set(tags.map((tag) => mark(tag)));
    return (agreed.marks ?? []).some((held) => !marks.has(held));
  }
  return agreed.held.some(
    (tag) => !tags.includes(tag) && !untaken.has(mark(`-${tag}`)),
  );
}

// Whether settling the row's tags again would leave both sides, and what is
// agreed of them, as they are.
export function tagsStand(
  read: TaggedRow,
  choice: TagChoice,
  agreed: AgreedTags | undefined,
): boolean {
  if (agreed?.epoch !== epochOf(choice)) return false;
  const quiet = new Set(["epoch", "held", "marks", "favorite", "left"]);
  return (
    Object.keys(agreed).every((key) => quiet.has(key)) &&
    !tagsChanged(read, choice, agreed)
  );
}

function statesAgreed(
  agreed: AgreedTags | undefined,
  choice: TagChoice,
  vendor: VendorTags,
): boolean {
  if (agreed?.epoch !== epochOf(choice)) return false;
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

function seenOf(
  tags: Iterable<string> | undefined,
  favorite: boolean | undefined,
): NonNullable<AgreedTags["seen"]> {
  return {
    ...(tags !== undefined && { tags: [...tags] }),
    ...(favorite !== undefined && { favorite }),
  };
}

// Kept with the row's agreement, it outlasts a run that stops before its tags
// are settled.
export function notedTags(
  choice: TagChoice,
  agreed: AgreedTags | undefined,
  entry: Entry,
  adopt?: Adopt,
): AgreedTags | undefined {
  const vendor = vendorTagsOf(entry, choice);
  if (vendor === undefined) return undefined;
  const stated = agreed?.due !== true && statesAgreed(agreed, choice, vendor);
  // As for a field, what is already agreed to differ is not adopted again, nor
  // by name a part the vendor says as agreed.
  const adopting = (["tags", "favorite"] as const).filter(
    (part) =>
      vendor[part] !== undefined &&
      (adopt === true
        ? !(stated && agreed?.untaken !== undefined)
        : adopt?.has(part) === true &&
          !statesAgreed(agreed, choice, { [part]: vendor[part] })),
  );
  if (stated && adopting.length === 0) return undefined;
  return {
    ...(agreed ?? { epoch: epochOf(choice) }),
    ...(adopting.length > 0 && {
      adopt: { parts: adopting, ...(adopt === true && { changed: true }) },
    }),
    seen: {
      ...agreed?.seen,
      ...seenOf(vendor.tags?.landable, vendor.favorite),
    },
    due: true,
  };
}

const overMark = (tags: readonly string[]): string => mark([...tags].sort());

// Which of the two the vendor changed since they were agreed, by an entry, or by
// an earlier one where it doesn't say, and the row's tags with only those to settle.
export function newerTags(
  choice: TagChoice,
  agreed: AgreedTags | undefined,
  entry: Entry,
): { readonly named: readonly TagPart[]; readonly tags?: AgreedTags } {
  const vendor = vendorTagsOf(entry, choice);
  const { seen, ...known } = agreed ?? { epoch: epochOf(choice) };
  const tags = [...(vendor?.tags?.landable ?? seen?.tags ?? [])];
  const isSaid = vendor?.tags !== undefined || seen?.tags !== undefined;
  const favorite = vendor?.favorite ?? seen?.favorite;
  const apart = new Set(known.untaken);
  const isAgreed = agreedTest(known);
  const added = tags.filter(
    (tag) => !isAgreed(tag) && !apart.has(mark(`-${tag}`)),
  );
  const marks = new Set(tags.map((tag) => mark(tag)));
  const isGone =
    known.held?.some(
      (tag) => !tags.includes(tag) && !apart.has(mark(`-${tag}`)),
    ) ?? known.marks?.some((held) => !marks.has(held));
  // One settled before the kit marked them held as many as Marfa takes.
  const isOver =
    known.over === undefined
      ? choice.tags === "marfa" && (known.held?.length ?? 0) >= tagCount - 1
      : known.over === overMark(added);
  const named: TagPart[] = [];
  if (isSaid && (isGone === true || (added.length > 0 && !isOver)))
    named.push("tags");
  if (favorite !== undefined && favorite !== (known.favorite ?? false))
    named.push("favorite");
  if (named.length === 0) return { named, ...(agreed && { tags: known }) };
  return {
    named,
    tags: {
      ...known,
      seen: seenOf(
        named.includes("tags") ? tags : undefined,
        named.includes("favorite") ? favorite : undefined,
      ),
      due: true,
    },
  };
}

function settled(tags: AgreedTags): AgreedTags {
  const next = { ...tags };
  delete next.seen;
  delete next.due;
  delete next.adopt;
  return next;
}

// Each side as it stands, agreed to differ: what one side alone holds is marked
// as a change the vendor did not take, so it is neither sent nor removed. What
// Marfa changed after `since` is not marked. A tag agreed by mark alone that
// Marfa lacks has no name to mark, so it is let go.
export function apartTags(
  choice: TagChoice,
  agreed: AgreedTags | undefined,
  marfa: { readonly tags: ReadonlySet<string>; readonly favorite: boolean },
  parts: readonly TagPart[] = ["tags", "favorite"],
  since?: AgreedTags,
): AgreedTags {
  const epoch = epochOf(choice);
  const known: AgreedTags = agreed?.epoch === epoch ? agreed : { epoch };
  const next = { ...known };
  delete next.refused;
  delete next.untaken;
  delete next.writing;
  const favorites = [mark("favorite:true"), mark("favorite:false")];
  const untaken = new Set(
    known.untaken?.filter(
      (held) => !parts.includes(favorites.includes(held) ? "favorite" : "tags"),
    ),
  );
  if (tagsOn(choice) && parts.includes("tags")) {
    const marks = known.held === undefined ? known.marks : undefined;
    if (marks === undefined) {
      next.held = known.held ?? [];
      delete next.marks;
    } else {
      const inMarfa = new Set([...marfa.tags].map((tag) => mark(tag)));
      next.marks = marks.filter((held) => inMarfa.has(held));
    }
    const test = agreedTest(next);
    const was =
      since?.held === undefined && since?.marks === undefined
        ? undefined
        : agreedTest(since);
    const apart = (tag: string, held: boolean): void => {
      const difference = mark(`${held ? "+" : "-"}${tag}`);
      if (
        was === undefined ||
        was(tag) === held ||
        since?.untaken?.includes(difference) === true
      )
        untaken.add(difference);
    };
    for (const tag of marfa.tags) if (!test(tag)) apart(tag, true);
    for (const tag of next.held ?? [])
      if (!marfa.tags.has(tag)) apart(tag, false);
  }
  if (choice.favorite && parts.includes("favorite")) {
    next.favorite = known.favorite ?? false;
    const difference = mark(`favorite:${String(marfa.favorite)}`);
    if (
      marfa.favorite !== next.favorite &&
      (since?.favorite === undefined ||
        since.favorite === marfa.favorite ||
        since.untaken?.includes(difference) === true)
    )
      untaken.add(difference);
  }
  if (untaken.size > 0) next.untaken = [...untaken].sort();
  return next;
}

export interface TagHost {
  readonly marfa: Marfa;
  readonly store: {
    get(id: string): Agreement | undefined;
    set(id: string, agreement: Agreement): void;
  };
  // Saves what these agree, and answers those Marfa did not keep.
  keep(ids: readonly string[]): Promise<ReadonlySet<string>>;
  condition(key: string, message: string): void;
  check(): void;
  spec(type: string): Spec | undefined;
  owns(spec: Spec, item: Item, entry?: Entry): boolean;
  carries(spec: Spec, item: Item, entry?: Entry): "yes" | "never" | "later";
  send(change: Change): Promise<Sent>;
  // Keeps the person's version of a row as a conflicted copy before what they
  // changed is put back; the copy's id, or why it could not be kept.
  keepCopy(
    item: Item,
    content: string,
  ): Promise<{ copy: string } | { refused: string }>;
}

export type Sent =
  | { readonly taken: true; readonly answer: Entry | undefined }
  // Sent again next run. Only one with no answer may have been taken.
  | { readonly taken: false; readonly why: "unanswered" | "unsent" }
  | {
      readonly taken: false;
      readonly why: "refused";
      readonly message: string;
    }
  | {
      readonly taken: false;
      readonly why: "declined";
      readonly message: string;
      readonly keepCopy: boolean;
    };

export interface DueTags {
  readonly spec?: Spec;
  readonly vendor?: VendorTags;
  readonly entry?: Entry;
  readonly quiet: boolean;
}

interface MarfaTags {
  readonly item: Item;
  readonly raw: Item;
  readonly meta: readonly string[];
  readonly field: readonly string[] | undefined;
  readonly tags: Set<string>;
  readonly favorite: boolean;
}

const readBatch = 100;

function list(tags: Iterable<string>): string {
  return [...tags].join(", ");
}

interface TagPlan {
  readonly row: DueTags;
  readonly spec: Spec;
  readonly choice: TagChoice;
  readonly agreed: AgreedTags | undefined;
  readonly side: MarfaTags;
  readonly carried: "yes" | "never" | "later";
  readonly vendorTags: Set<string> | undefined;
  readonly vendorFavorite: boolean | undefined;
  readonly unknown: string[];
  readonly tags: Set<string>;
  readonly favorite: boolean;
  readonly sending: TagWrite | undefined;
  // As it stands while either side has yet to take what the other holds.
  readonly waiting: AgreedTags;
}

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
        agreed?.due !== true &&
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
      const plans = new Map<string, TagPlan>();
      for (const id of ids) {
        const row = due.get(id);
        const plan = row && this.plan(id, row, reads.get(id));
        if (plan !== undefined) plans.set(id, plan);
      }
      try {
        const unkept = await this.keepWrites(plans);
        for (const [id, plan] of plans) {
          plans.delete(id);
          if (unkept.has(id)) this.put(id, plan.waiting);
          else await this.settle(id, plan);
        }
      } finally {
        // Nothing was written or sent of those a throw left out.
        for (const [id, { waiting }] of plans) this.put(id, waiting);
      }
    }
  }

  // Saves what each plan is about to write on either side, in one request, and
  // answers the rows that must not be written.
  private async keepWrites(
    plans: ReadonlyMap<string, TagPlan>,
  ): Promise<ReadonlySet<string>> {
    const keeping: string[] = [];
    for (const [id, plan] of plans) {
      const { side, tags, favorite, choice, sending, waiting } = plan;
      const added = [...tags].filter((tag) => !side.tags.has(tag));
      const removed = [...side.tags].filter((tag) => !tags.has(tag));
      const lands =
        added.length > 0 || removed.length > 0 || favorite !== side.favorite;
      if (!lands && sending === undefined) continue;
      const { epoch, seen, adopt } = waiting;
      const next: AgreedTags = {
        // Nothing is agreed yet under this choice, whatever was under another.
        ...(epoch === epochOf(choice)
          ? waiting
          : {
              epoch: epochOf(choice),
              ...(seen !== undefined && { seen }),
              ...(adopt !== undefined && { adopt }),
              due: true,
            }),
        ...(lands && {
          writing: {
            since: side.raw.updated_at,
            added,
            removed,
            ...(favorite !== side.favorite && { favorite }),
          },
        }),
        ...(sending !== undefined && {
          sent: withSentTags(waiting.sent, sending),
        }),
      };
      const agreement = this.host.store.get(id);
      // Written all the same where the agreement has no room for it.
      if (agreement === undefined || !fitsWhole({ ...agreement, tags: next }))
        continue;
      this.host.store.set(id, { ...agreement, tags: next });
      keeping.push(id);
    }
    return this.host.keep(keeping);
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
    read: TaggedRow,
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

  // Tags are added in the merge's order, the vendor's first.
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

  // What the merge of the two sides asks of each, or nothing where the row's
  // tags are done with or wait.
  private plan(
    id: string,
    row: DueTags,
    read: TaggedRow | undefined,
  ): TagPlan | undefined {
    const before = this.host.store.get(id)?.tags;
    if (this.host.store.get(id) === undefined) return undefined;
    // In the bin or purged: kept due, since the log that named its tags is
    // passed and the row may come back.
    if (read === undefined) {
      if (before?.due !== true)
        this.put(id, { ...(before ?? { epoch: "" }), due: true });
      return undefined;
    }
    const spec = row.spec ?? this.host.spec(read.item.type);
    const choice = spec?.off === undefined ? spec?.tags : undefined;
    if (spec === undefined || choice === undefined) {
      if (before?.due === true) this.put(id, settled(before));
      return undefined;
    }
    this.vendorRefused(id, row.vendor);
    const epoch = epochOf(choice);
    let agreed = before?.epoch === epoch ? before : undefined;
    if (agreed !== undefined) {
      // Not where the log said already what the row held since.
      agreed = agreeWrittenTags(agreed, choice, [read]);
      if (row.vendor !== undefined)
        agreed = agreeAnsweredTags(agreed, row.vendor);
    }
    const statedTags = row.vendor?.tags?.landable ?? before?.seen?.tags;
    const statedFavorite = row.vendor?.favorite ?? before?.seen?.favorite;
    const waiting: AgreedTags = {
      ...(agreed ?? before ?? { epoch }),
      seen: seenOf(statedTags, statedFavorite),
      due: true,
    };
    const side = this.marfaSide(read, choice, id);
    if (side === undefined) {
      this.put(id, waiting);
      return undefined;
    }
    if (!this.host.owns(spec, read.item, row.entry)) {
      if (before?.due === true) this.put(id, settled(before));
      return undefined;
    }
    const carried = choice.sends
      ? this.host.carries(spec, read.item, row.entry)
      : "never";
    if (before?.adopt !== undefined) {
      const { parts, changed } = before.adopt;
      const whole = (part: TagPart) => !changed && parts.includes(part);
      agreed = apartTags(
        choice,
        {
          ...(agreed ?? { epoch }),
          ...(whole("tags") &&
            statedTags !== undefined && { held: [...statedTags] }),
          ...(whole("favorite") &&
            statedFavorite !== undefined && { favorite: statedFavorite }),
        },
        side,
        parts,
        changed || carried === "never" ? undefined : agreed,
      );
    }
    const test = agreed === undefined ? undefined : agreedTest(agreed);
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
    const untaken = new Set(agreed?.untaken);
    for (const tag of vendorTags ?? [])
      if (!side.tags.has(tag) && untaken.has(mark(`-${tag}`))) tags.delete(tag);
    const favorite =
      vendorFavorite === undefined ||
      (!side.favorite && untaken.has(mark("favorite:false")))
        ? side.favorite
        : mergeFavorite(
            vendorFavorite,
            side.favorite,
            agreed?.favorite,
            keepVendor,
          );
    let sending: TagWrite | undefined;
    if (carried === "yes") {
      const vendor = vendorTags ?? tags;
      const added = [...tags].filter(
        (tag) => !vendor.has(tag) && !untaken.has(mark(`+${tag}`)),
      );
      const removed = [...vendor].filter(
        (tag) => !tags.has(tag) && !untaken.has(mark(`-${tag}`)),
      );
      const flips =
        vendorFavorite !== undefined &&
        vendorFavorite !== favorite &&
        !untaken.has(mark(`favorite:${String(favorite)}`));
      if (added.length > 0 || removed.length > 0 || flips)
        sending = { added, removed, ...(flips && { favorite }) };
    }
    return {
      row,
      spec,
      choice,
      agreed,
      side,
      carried,
      vendorTags,
      vendorFavorite,
      unknown,
      tags,
      favorite,
      sending,
      waiting,
    };
  }

  private async settle(id: string, first: TagPlan): Promise<void> {
    let plan = first;
    for (let attempt = 0; ; attempt += 1) {
      this.host.check();
      if (attempt > 0) {
        const again = this.plan(id, plan.row, await this.host.marfa.tagged(id));
        if (again === undefined) return;
        plan = again;
        if ((await this.keepWrites(new Map([[id, plan]]))).has(id)) {
          this.put(id, plan.waiting);
          return;
        }
      }
      const { choice, side, tags, favorite, waiting } = plan;
      const landed = await this.land(id, choice, side, tags, favorite);
      if (landed === "stale" && attempt + 1 < staleTries) continue;
      if (typeof landed === "object") {
        await this.finish(id, plan, landed.capped);
        return;
      }
      if (landed === "stale")
        this.host.condition(
          `tags-stale:${id}`,
          `the tags of ${id} changed in Marfa while they were merged, so they are merged again next run`,
        );
      this.put(id, waiting);
      return;
    }
  }

  private async finish(
    id: string,
    settling: TagPlan,
    cappedNow: readonly string[],
  ): Promise<void> {
    const { choice, agreed, side, carried, unknown, sending } = settling;
    let { tags, favorite } = settling;
    let { sent } = agreed ?? {};
    let capped: ReadonlySet<string> = new Set(cappedNow);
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
    let vendorTags = settling.vendorTags;
    let vendorFavorite = settling.vendorFavorite;
    const untaken = new Set(agreed?.untaken ?? []);
    const standing = new Set<string>(carried === "later" ? untaken : []);
    const refused = new Set(agreed?.refused?.marks ?? []);
    let reason = agreed?.refused?.reason;
    // A change the vendor did not take, or one agreed to stay in Marfa, is kept
    // while it still stands. What it refused is not, once nothing is sent.
    if (carried !== "later") {
      const standingNow = [
        ...[...tags]
          .filter((tag) => vendorTags?.has(tag) === false)
          .map((tag) => mark(`+${tag}`)),
        ...[...(vendorTags ?? [])]
          .filter((tag) => !tags.has(tag))
          .map((tag) => mark(`-${tag}`)),
        ...(vendorFavorite !== undefined && vendorFavorite !== favorite
          ? [mark(`favorite:${String(favorite)}`)]
          : []),
      ];
      for (const held of standingNow)
        if (untaken.has(held) && (carried === "yes" || !refused.has(held)))
          standing.add(held);
    }
    if (sending !== undefined) {
      const { added, removed, favorite: flip } = sending;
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
      const outcome = await this.host.send(change);
      const refuse = (message: string): void => {
        reason = message;
        const marks = [
          ...added.map((tag) => mark(`+${tag}`)),
          ...removed.map((tag) => mark(`-${tag}`)),
          ...(flip === undefined ? [] : [mark(`favorite:${String(flip)}`)]),
        ];
        for (const held of marks) {
          standing.add(held);
          refused.add(held);
        }
      };
      if (!outcome.taken) {
        if (outcome.why === "unanswered") sent = withSentTags(sent, sending);
        if (outcome.why === "refused") refuse(outcome.message);
        if (outcome.why === "declined") {
          const back = await this.putBack(id, settling, {
            tags,
            favorite,
            added,
            removed,
            flip,
            sent: outcome,
          });
          if (back === "waiting") return;
          if ("refused" in back) refuse(back.refused);
          else {
            tags = back.tags;
            favorite = back.favorite;
            capped = back.capped;
          }
        }
      } else {
        const answered =
          outcome.answer === undefined
            ? undefined
            : vendorTagsOf(outcome.answer, choice);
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

    const inMarfa = new Set([...tags].filter((tag) => !capped.has(tag)));
    const favoriteInMarfa = favorite && !capped.has(favoriteTag);
    const stillRefused = [...standing].filter((held) => refused.has(held));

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
        // One the answer shows the vendor changed meanwhile stays as the two
        // sides held it before the answer, for the next settle to bring in.
        const both = new Set([...inMarfa].filter((tag) => vendor.has(tag)));
        for (const tag of new Set([...inMarfa, ...vendor])) {
          if (tags.has(tag) === vendor.has(tag)) continue;
          const met = settling.vendorTags?.has(tag) === inMarfa.has(tag);
          if (met ? inMarfa.has(tag) : test?.(tag) === true) both.add(tag);
        }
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
    const agreedFavorite =
      settling.vendorFavorite === favoriteInMarfa ||
      vendorFavorite === favoriteInMarfa
        ? favoriteInMarfa
        : agreed?.favorite;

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
    if (stillRefused.length > 0) {
      due = true;
      this.host.condition(
        `tags-change-refused:${id}`,
        reason ?? `the vendor refused the change to the tags of ${id}`,
      );
    }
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
      epoch: epochOf(choice),
      ...agreedTags,
      ...(sent !== undefined && { sent }),
      ...(agreedFavorite !== undefined && { favorite: agreedFavorite }),
      ...(standing.size > 0 && { untaken: [...standing].sort() }),
      ...(stillRefused.length > 0 && {
        refused: {
          marks: stillRefused.sort(),
          reason: capBytes(reason ?? "", reasonBytes),
        },
      }),
      ...(left !== undefined && { left }),
      ...(choice.tags === "marfa" &&
        (vendorCapped.length > 0 || inMarfa.size >= tagCount - 1) && {
          over: overMark(vendorCapped),
        }),
      ...(due && {
        seen: seenOf(tagsOn(choice) ? vendorTags : undefined, vendorFavorite),
        due: true,
      }),
    });
  }

  // A declined change of tags goes back to what the vendor holds, after the
  // person's version is kept as a conflicted copy where the decline asks. The
  // row is saved due before the copy, so a run that stops before the tags go
  // back settles it again, under the same copy.
  private async putBack(
    id: string,
    settling: TagPlan,
    declined: {
      tags: Set<string>;
      favorite: boolean;
      added: readonly string[];
      removed: readonly string[];
      flip: boolean | undefined;
      sent: { message: string; keepCopy: boolean };
    },
  ): Promise<
    | "waiting"
    | { refused: string }
    | { tags: Set<string>; favorite: boolean; capped: Set<string> }
  > {
    const { choice } = settling;
    const { added, removed, flip, sent } = declined;
    const tags = new Set(
      [...declined.tags].filter((tag) => !added.includes(tag)),
    );
    for (const tag of removed) tags.add(tag);
    const favorite =
      flip === undefined
        ? declined.favorite
        : (settling.vendorFavorite ?? !flip);
    const parts = [sent.message];
    if (sent.keepCopy) {
      const { waiting } = settling;
      if (!this.put(id, waiting) || (await this.host.keep([id])).has(id)) {
        this.put(id, waiting);
        return "waiting";
      }
      const read = await this.host.marfa.tagged(id);
      if (read === undefined) return "waiting";
      const kept = await this.host.keepCopy(
        read.item,
        mark({ tags: [...declined.tags].sort(), favorite: declined.favorite }),
      );
      if ("refused" in kept)
        return {
          refused: `${sent.message}; the person's version could not be kept as a conflicted copy, so nothing was put back (${kept.refused})`,
        };
      parts.push(
        `what the person changed is kept in Marfa as the conflicted copy ${kept.copy}`,
      );
    }
    this.host.check();
    const read = await this.host.marfa.tagged(id);
    const side =
      read === undefined ? undefined : this.marfaSide(read, choice, id);
    const landed =
      side === undefined
        ? "gone"
        : await this.land(id, choice, side, tags, favorite);
    if (typeof landed !== "object") {
      this.host.condition(
        `tags-declined:${id}`,
        `${parts.join("; ")}; putting the vendor's tags back is waiting`,
      );
      this.put(id, settling.waiting);
      return "waiting";
    }
    const agreement = this.host.store.get(id);
    if (agreement?.copying !== undefined) {
      const next = { ...agreement };
      delete next.copying;
      this.host.store.set(id, next);
    }
    parts.push("the vendor's tags were put back");
    this.host.condition(`tags-declined:${id}`, parts.join("; "));
    return { tags, favorite, capped: new Set(landed.capped) };
  }

  // Writes under `original_values` the vendor tags this landing left out (Marfa
  // refused or had no room); returns the mark of what it holds, or false where
  // Marfa did not take the write, so the row settles again next run.
  private async keepLeft(
    id: string,
    { spec, row: { vendor }, side }: TagPlan,
    capped: readonly string[],
  ): Promise<string | undefined | false> {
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
    const agreed = this.host.store.get(id);
    if (agreed !== undefined) {
      const marks = { original_values: mark(next) };
      const writing = { version: side.raw.version, marks };
      this.host.store.set(id, { ...agreed, writing });
      if ((await this.host.keep([id])).has(id)) return false;
    }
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
      this.host.store.set(id, { ...withoutWriting(agreement), marfa });
    }
    return leftMark(left);
  }

  // By mark where the agreement could not hold them whole, and without what the
  // vendor said where even that does not fit.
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

export function fitTags(
  id: string,
  agreement: Agreement,
  tags: AgreedTags,
  condition: (key: string, message: string) => void,
): Agreement | undefined {
  let next = tags;
  if (!fits({ ...agreement, tags: next })) next = tagsAsMarks(next);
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

export const tagsUnkept = (id: string): [key: string, message: string] => [
  `tags-unkept:${id}`,
  `the agreement of ${id} has no room for its tags, so a change made to them in Marfa is not sent until it does`,
];

// Left as it is where it has no room: an item whose agreement is too large to
// save doesn't sync.
export function withTagsDue(
  id: string,
  agreement: Agreement,
  condition: (key: string, message: string) => void,
): Agreement {
  const tags = { epoch: "", ...agreement.tags, due: true as const };
  const next = fitTags(id, agreement, tags, condition);
  if (next === undefined) condition(...tagsUnkept(id));
  return next ?? agreement;
}
