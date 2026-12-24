import type { Item } from "@withmarfa/connector";
import type { Highlight, Source } from "./export.js";
import { webUrl } from "./mapping.js";
import { ownSourceType } from "./own-source.js";
import { digestOf, replacedIn } from "./replaced.js";

const day = 24 * 60 * 60 * 1000;
// An app can send its copies some time before it deletes what they replace.
const waitsFor = 2 * day;
// Shorter passages can stand in two sources by chance.
const longText = 40;
const aloneThere = 10;

interface Looks {
  id: number;
  source: number;
  url: string | undefined;
  external: string | undefined;
  place: string | undefined;
  moment: number | undefined;
  texts: ReadonlySet<string>;
  long: boolean;
}

interface Known extends Looks {
  state: "active" | "archived" | "removed";
  removedAt: number;
  standing: boolean;
  marfa: boolean;
}

export type Found = number | "new" | "early" | "held back";

export interface Exported {
  source: Source;
  one: Highlight;
}

function looks(
  id: number,
  source: number,
  one: Readonly<Record<string, unknown>>,
  texts: readonly string[] = [],
): Looks {
  const moment = Date.parse(String(one["highlighted_at"]));
  const text = typeof one["text"] === "string" ? one["text"] : "";
  const location = one["location"] as number | null | undefined;
  return {
    id,
    source,
    url: webUrl(one["url"] as string | null | undefined),
    external: (one["external_id"] as string | null | undefined) ?? undefined,
    place:
      location == null
        ? undefined
        : `${String(one["location_type"])}:${String(location)}`,
    moment: Number.isNaN(moment) ? undefined : moment,
    texts: new Set([...(text === "" ? [] : [digestOf(text)]), ...texts]),
    long: text.trim().length >= longText,
  };
}

function shared(one: Looks, other: Looks) {
  const both = (name: "url" | "external" | "place" | "moment") =>
    one[name] !== undefined && one[name] === other[name];
  return {
    text: [...one.texts].some((text) => other.texts.has(text)),
    place: both("place"),
    moment: both("moment"),
    source: one.source === other.source,
    named: both("url") || both("external"),
  };
}

/** A page's own address is shared by every passage marked on it, however long after. */
function anotherPassage(held: Looks, sent: Looks): boolean {
  const { text, place } = shared(held, sent);
  return (
    !text &&
    !place &&
    held.moment !== undefined &&
    sent.moment !== undefined &&
    sent.moment > held.moment
  );
}

/** One place and time say the same passage, even where its words were changed at Readwise, unless each has an address of its own. */
function sameMark(one: Looks, other: Looks): boolean {
  const { place, moment, named } = shared(one, other);
  const unplaced = one.place === undefined && other.place === undefined;
  return named
    ? moment && (place || unplaced)
    : moment && place && (one.url === undefined || other.url === undefined);
}

function alike(one: Looks, other: Looks): boolean {
  return shared(one, other).text || sameMark(one, other);
}

function likeness(held: Looks, sent: Looks): number {
  const { text, place, moment, source, named } = shared(held, sent);
  const samePlace = held.place === sent.place;
  const same = named
    ? text || moment
    : (held.url === undefined || sent.url === undefined) &&
      ((text && samePlace && (source || sent.long || moment)) ||
        (place && moment && source));
  // An app can send a highlight again under another source, so its moment says more.
  return same
    ? 1 + Number(text) + Number(place) + (moment ? 2 : Number(source))
    : 0;
}

class Shelf<T extends Looks> {
  private readonly marks = new Map<string, T[]>();
  private static marksOf(one: Looks): string[] {
    const { url, external, texts, place, moment } = one;
    return [
      ...(url === undefined ? [] : [url]),
      ...(external === undefined ? [] : [`external ${external}`]),
      ...texts,
      ...(place === undefined ? [] : [`${place}@${String(moment)}`]),
    ];
  }
  add(one: T): void {
    for (const mark of Shelf.marksOf(one)) {
      const held = this.marks.get(mark);
      if (held === undefined) this.marks.set(mark, [one]);
      else held.push(one);
    }
  }
  at(mark: string): readonly T[] {
    return this.marks.get(mark) ?? [];
  }
  near(one: Looks): T[] {
    return [
      ...new Set(Shelf.marksOf(one).flatMap((mark) => [...this.at(mark)])),
    ];
  }
}

export class Recognition {
  private readonly known = new Shelf<Known>();
  private readonly unheld = new Shelf<Looks>();
  constructor(
    private readonly exported: ReadonlyMap<number, Exported>,
    private readonly taken: Set<number>,
    private readonly now: () => number,
  ) {}

  /** False where nothing says how the highlight looked, so that no copy of it can be known. */
  addRow(id: number, row: Item): boolean {
    const { properties: values, state } = row;
    const exported = this.exported.get(id);
    const text = exported?.one.text;
    const known: Known = {
      ...looks(
        id,
        Number(values["readwise_source_id"] ?? exported?.source.user_book_id),
        { ...exported?.one, ...values },
        [...replacedIn(row, "text"), ...(text ? [digestOf(text)] : [])],
      ),
      state: state === "active" || state === "archived" ? state : "removed",
      removedAt: Date.parse(row.trashed_at ?? ""),
      standing: this.standing(id),
      marfa:
        (values["readwise_source"] ?? exported?.source.source) ===
        ownSourceType,
    };
    this.known.add(known);
    return (
      known.moment !== undefined ||
      known.url !== undefined ||
      known.external !== undefined
    );
  }

  addPurged(id: number, { source, one }: Exported, at: string): void {
    this.known.add({
      ...looks(id, source.user_book_id, { ...one }),
      state: "removed",
      removedAt: Date.parse(at),
      standing: this.standing(id),
      marfa: false,
    });
  }

  addUnheld(id: number, { source, one }: Exported): void {
    if (this.standing(id) && source.source !== ownSourceType)
      this.unheld.add(looks(id, source.user_book_id, { ...one }));
  }

  private standing(id: number): boolean {
    const entry = this.exported.get(id);
    return entry !== undefined && entry.one.is_deleted !== true;
  }

  find(source: Source, highlight: Highlight): Found {
    const fits = this.fits(
      looks(highlight.id, source.user_book_id, { ...highlight }),
    );
    const [best] = fits;
    if (best === undefined) return "new";
    if (best.state !== "removed") {
      if (this.free(best) || (best.marfa && best.standing)) {
        this.taken.add(best.id);
        return best.id;
      }
      if (this.now() - Date.parse(highlight.created_at ?? "") < waitsFor)
        return "early";
    }
    const removed = fits.filter(({ state }) => state === "removed");
    if (removed.length === 0) return "new";
    return removed.find(({ standing }) => standing) === undefined
      ? (removed[0]?.id ?? "new")
      : "held back";
  }

  // An active row goes before a later one in the bin, so deleting one of two duplicates never costs the other.
  private fits(sent: Looks): Known[] {
    const fitting = this.known
      .near(sent)
      .filter((one) => one.id !== sent.id && !this.surelyOther(one, sent))
      .map((one) => ({ one, score: this.score(one, sent) }))
      .filter(({ one, score }) => score > 0 && !this.rivaled(one, sent, score));
    const best = Math.max(...fitting.map(({ score }) => score));
    const top = fitting
      .filter(({ score }) => score === best)
      .map(({ one }) => one);
    const rank = (one: Known) =>
      one.state === "active" ? (this.free(one) ? 2 : 1) : 0;
    return [...top, ...this.cleanedLater(top, sent)].sort(
      (a, b) => rank(b) - rank(a) || b.id - a.id,
    );
  }

  // Words changed at Readwise after an earlier sending leave only that sending's place and time to know the later row by.
  private cleanedLater(top: readonly Known[], sent: Looks): readonly Known[] {
    if (top.some(({ state }) => state === "active")) return [];
    const last = Math.max(...top.map(({ id }) => id));
    const later = [
      ...new Set(top.flatMap((one) => this.known.near(one))),
    ].filter(
      (one) =>
        one.id > last &&
        one.id !== sent.id &&
        top.some((first) => sameMark(first, one)) &&
        !this.surelyOther(one, sent) &&
        !this.rivaled(one, sent, this.score(one, sent)) &&
        !this.unheld.near(one).some((other) => this.unworded(other, one, sent)),
    );
    // Two passages can be marked at one place and time, and one still standing can be the other of them.
    const replaced = later.filter(({ standing }) => !standing);
    return replaced.length > 0 ? replaced : later;
  }

  // Another copy at the same mark, whose words no row holds, is the likelier copy of a reworded row.
  private unworded(other: Looks, one: Known, sent: Looks): boolean {
    return (
      other.id !== sent.id &&
      sameMark(one, other) &&
      !this.known.near(other).some((held) => shared(held, other).text)
    );
  }

  private free({ id, standing, marfa }: Known): boolean {
    return !standing && !marfa && !this.taken.has(id);
  }

  private surelyOther(one: Known, sent: Looks): boolean {
    return one.state === "removed"
      ? sent.moment !== undefined &&
          sent.moment !== one.moment &&
          sent.moment > one.removedAt
      : one.marfa && !one.standing;
  }

  private rivaled(one: Known, sent: Looks, score: number): boolean {
    return this.unheld
      .near(one)
      .some((other) => other.id !== sent.id && this.score(one, other) > score);
  }

  private score(held: Known, sent: Looks): number {
    return held.url !== undefined && held.url === sent.url && this.alone(sent)
      ? aloneThere
      : likeness(held, sent);
  }

  // Highlights marked on one page can share its address.
  private alone(sent: Looks): boolean {
    const held = this.known.at(sent.url ?? "");
    const [one, ...others] = held;
    return (
      one !== undefined &&
      this.unheld.at(sent.url ?? "").length < 2 &&
      held.filter(({ state }) => state === "active").length < 2 &&
      others.every((other) => alike(one, other)) &&
      held.every((other) => !other.standing || alike(other, sent)) &&
      held.some((other) => !anotherPassage(other, sent))
    );
  }
}
