import { createHash } from "node:crypto";
import type { Entry, Item } from "@withmarfa/connector";
import type { Highlight, Source } from "./export.js";
import type { ExportClient } from "./export-client.js";
import { identity, ofAnotherAccount, properties, webUrl } from "./mapping.js";
import { ownSourceType } from "./own-source.js";
import { isReaderManaged, readerIdentity } from "./reader.js";
import { digestOf, putBack, replacedIn, written } from "./replaced.js";
import { highlightType, sourceType } from "./types.js";

/** A highlight its source sent again, then the highlight Marfa holds it as. */
export type Pair = readonly [sent: number, held: number];

export interface ReturnedState {
  returned?: Pair[];
  kept?: { count: number; at: string };
}

const pairsLimit = 3_000;
const day = 24 * 60 * 60 * 1000;
const reportedFor = 7 * day;
// An app can send its copies some time before it deletes what they replace.
const waitsFor = 2 * day;
// Shorter passages can stand in two sources by chance.
const longText = 40;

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
  holding: boolean;
  standing: boolean;
  marfa: boolean;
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

/** How alike two highlights are, 0 where nothing says they are the same one. */
function likeness(held: Looks, sent: Looks): number {
  const text = [...sent.texts].some((one) => held.texts.has(one));
  const moment = held.moment !== undefined && held.moment === sent.moment;
  const place = held.place === sent.place;
  const placed = place && sent.place !== undefined;
  const source = held.source === sent.source;
  const named = ["url", "external"] as const;
  const shared = named.filter(
    (name) => held[name] !== undefined && held[name] === sent[name],
  );
  const same =
    shared.length > 0
      ? text || moment
      : (held.url === undefined || sent.url === undefined) &&
        ((text && place && (source || sent.long || moment)) ||
          (placed && moment && source));
  const signs = [text, placed, moment, source].filter(Boolean);
  return same ? 1 + shared.length + signs.length : 0;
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
  near(one: Looks): T[] {
    return [
      ...new Set(
        Shelf.marksOf(one).flatMap((mark) => this.marks.get(mark) ?? []),
      ),
    ];
  }
}

interface Library {
  known: Shelf<Known>;
  /** The live highlights no row holds. */
  unheld: Shelf<Looks>;
}

interface Inspected {
  items: readonly Item[];
  tombstones: readonly { key: string }[];
}
export interface ReturnsContext {
  inspect(
    type: string,
    query: { links?: readonly string[]; source_ids?: readonly string[] },
  ): Promise<Inspected>;
  held(type: string, options?: { state: "any" | "active" }): Promise<Item[]>;
  log: { condition(key: string, message: string): void };
}

/** Where a highlight its source sent again goes: to the row that takes it, or nowhere. */
export type Fate = { row: Item } | "aside";

/** Knows the highlights an app deleted and sent again under new IDs. */
export class Returns {
  private library: Promise<Library> | undefined;
  private fates = new Map<number, Fate>();
  private linked = new Map<string, Item>();
  constructor(
    private readonly account: string,
    private readonly context: ReturnsContext,
    private readonly client: ExportClient,
    private readonly keepMine: boolean,
    /** The links of the rows whose own values stand against what Readwise sends, shared with the row policy. */
    readonly adopting: Set<string>,
    private readonly now: () => number,
  ) {}

  /** Reads what a page's highlights are to Marfa, and answers whether it found any sent again. */
  async prepare(
    sources: readonly Source[],
    saved: ReturnedState & { completed?: string; finished?: string },
    look: boolean,
  ): Promise<boolean> {
    const all = sources.flatMap((source) =>
      source.highlights.map((highlight) => ({ source, highlight })),
    );
    this.fates = new Map();
    const found = await this.read(
      all.flatMap(({ source, highlight: { id, external_id: external } }) => [
        this.link(id),
        ...(source.source === "reader" && external
          ? [readerIdentity(this.account, "highlight", external)]
          : []),
      ]),
    );
    this.linked = found.rows;
    const pairs = new Map(saved.returned);
    const paired = pairs.size;
    const unknown: { source: Source; highlight: Highlight }[] = [];
    for (const { source, highlight } of all) {
      const { id, external_id: external, is_deleted: deleted } = highlight;
      if (deleted === true) {
        pairs.delete(id);
        continue;
      }
      if (
        look &&
        !pairs.has(id) &&
        source.source !== ownSourceType &&
        !found.known.has(this.link(id)) &&
        !(
          external &&
          found.known.has(readerIdentity(this.account, "highlight", external))
        ) &&
        this.older(highlight, saved)
      )
        unknown.push({ source, highlight });
    }
    let changed = pairs.size !== paired;
    if (unknown.length > 0) {
      this.library ??= this.readLibrary(new Set(pairs.keys()));
      const library = await this.library;
      for (const { source, highlight } of unknown) {
        const held = this.match(library, source, highlight);
        if (held === "wait") this.fates.set(highlight.id, "aside");
        if (typeof held !== "number") continue;
        pairs.set(highlight.id, held);
        this.count(saved);
        changed = true;
      }
    }
    if (changed) saved.returned = [...pairs].slice(-pairsLimit);
    await this.settle(all, pairs);
    return changed;
  }

  private async settle(
    all: readonly { highlight: Highlight }[],
    pairs: ReadonlyMap<number, number>,
  ): Promise<void> {
    const sent = all.flatMap(({ highlight: { id, is_deleted: deleted } }) => {
      const held = pairs.get(id);
      return held === undefined || deleted === true ? [] : [{ id, held }];
    });
    const { rows } = await this.read(
      sent
        .filter(({ id }) => !this.linked.has(this.link(id)))
        .map(({ held }) => this.link(held)),
    );
    for (const { id, held } of sent) {
      const row = this.linked.get(this.link(id)) ?? rows.get(this.link(held));
      const takes =
        row !== undefined &&
        (this.linked.has(this.link(id)) ||
          (holds(row) && row.properties["readwise_source"] !== ownSourceType));
      this.fates.set(id, takes ? { row } : "aside");
      if (takes) this.adopting.add(this.link(id));
    }
  }

  fate(id: number): Fate | undefined {
    return this.fates.get(id);
  }

  /** The row a highlight or source is linked to, as it stood when the page was read. */
  row(id: number): Item | undefined {
    return this.linked.get(this.link(id));
  }

  /** Whether any highlight of a source Marfa does not hold needs it there. */
  needs(source: Source): boolean {
    return (
      source.highlights.length === 0 ||
      source.highlights.some(({ id, is_deleted: deleted }) => {
        if (deleted === true || this.fates.has(id)) return false;
        const under = this.row(id)?.properties["readwise_source_id"];
        return under !== String(source.user_book_id);
      })
    );
  }

  /** Forgets a pair once its row holds the highlight. */
  settled(id: number, saved: ReturnedState): void {
    if (this.fates.get(id) === "aside" || saved.returned === undefined) return;
    saved.returned = saved.returned.filter(([sent]) => sent !== id);
  }

  /** Counts a highlight Readwise changed since its row was written, where it holds again what Marfa had replaced. */
  noticed(highlight: Highlight, saved: ReturnedState): void {
    const row = this.row(highlight.id);
    if (
      row !== undefined &&
      row.properties["readwise_updated_at"] !== highlight.updated_at &&
      putBack(row, { ...highlight }).length > 0
    )
      this.count(saved);
  }

  private count(saved: ReturnedState): void {
    const at = this.now();
    const { kept } = saved;
    saved.kept = {
      count:
        kept !== undefined && at - Date.parse(kept.at) < reportedFor
          ? kept.count + 1
          : 1,
      at: new Date(at).toISOString(),
    };
  }

  report({ kept }: ReturnedState): void {
    if (kept === undefined || this.now() - Date.parse(kept.at) >= reportedFor)
      return;
    const one = kept.count === 1;
    const highlights = one ? "1 highlight" : `${String(kept.count)} highlights`;
    this.context.log.condition(
      "readwise:returned",
      this.keepMine
        ? `${highlights} came back from ${one ? "its" : "their"} source as first sent. Marfa kept ${one ? "yours as it was" : "yours as they were"}, and brought back none you had deleted`
        : `${highlights} came back from ${one ? "its" : "their"} source as first sent. Marfa took the source's copy, and kept any words of yours it replaced as another highlight, tagged my-version`,
    );
  }

  private link(id: number): string {
    return identity(this.account, "highlight", id);
  }

  private async read(
    links: readonly string[],
  ): Promise<{ rows: Map<string, Item>; known: Set<string> }> {
    const { items, tombstones } =
      links.length === 0
        ? { items: [], tombstones: [] }
        : await this.context.inspect(highlightType.id, { links });
    const rows = new Map(
      items.map((item) => [String(item.properties["canonical_key"]), item]),
    );
    return {
      rows,
      known: new Set([...rows.keys(), ...tombstones.map(({ key }) => key)]),
    };
  }

  /** Whether Marfa can have held the highlight before: one made since the last whole read is new. */
  private older(
    { highlighted_at: made }: Highlight,
    { completed, finished }: { completed?: string; finished?: string },
  ): boolean {
    if (completed === undefined) return false;
    const at = Date.parse(made ?? "");
    return !(at > Date.parse(finished ?? "") && at <= this.now());
  }

  private async readLibrary(paired: ReadonlySet<number>): Promise<Library> {
    const exported = new Map<number, { source: Source; one: Highlight }>();
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.client.page(cursor ? { cursor } : {});
      for (const source of page.results)
        for (const one of source.highlights)
          exported.set(one.id, { source, one });
      cursor = page.nextPageCursor ?? undefined;
      if (cursor !== undefined && seen.has(cursor))
        throw new Error("Readwise repeated an export cursor");
      seen.add(cursor ?? "");
    } while (cursor !== undefined);

    const known = new Shelf<Known>();
    const held = new Set<number>();
    for (const row of await this.context.held(highlightType.id, {
      state: "any",
    })) {
      const id = this.currentId(row);
      if (id === undefined) continue;
      held.add(id);
      const entry = exported.get(id);
      const { properties: values } = row;
      known.add({
        ...looks(id, Number(values["readwise_source_id"]), values, [
          ...replacedIn(row, "text"),
          ...(entry?.one.text ? [digestOf(entry.one.text)] : []),
        ]),
        holding: holds(row),
        standing: entry !== undefined && entry.one.is_deleted !== true,
        marfa: values["readwise_source"] === ownSourceType,
      });
    }
    const others = [...exported.keys()].filter((id) => !held.has(id));
    const keys = others.map((id) => this.link(id));
    const purged = new Set<string>();
    if (keys.length > 0)
      for (const query of [{ links: keys }, { source_ids: keys }])
        for (const { key } of (
          await this.context.inspect(highlightType.id, query)
        ).tombstones)
          purged.add(key);
    const unheld = new Shelf<Looks>();
    for (const id of others) {
      const { source, one } = exported.get(id) ?? {};
      if (source === undefined || one === undefined) continue;
      const standing = one.is_deleted !== true;
      const facts = looks(id, source.user_book_id, { ...one });
      if (purged.has(this.link(id)))
        known.add({ ...facts, holding: false, standing, marfa: false });
      else if (standing && source.source !== ownSourceType && !paired.has(id))
        unheld.add(facts);
    }
    return { known, unheld };
  }

  /** The ID a row's link names, where it is a highlight of this account that the export answers for. */
  private currentId(row: Item): number | undefined {
    if (
      ofAnotherAccount(row, this.account) ||
      isReaderManaged(highlightType.id, row.properties)
    )
      return undefined;
    const prefix = `${this.account}:highlight:`;
    const link = row.properties["canonical_key"] ?? row.source_id;
    return typeof link === "string" && link.startsWith(prefix)
      ? Number(link.slice(prefix.length))
      : undefined;
  }

  /** The highlight Marfa holds this one as, or undefined for a new one. */
  private match(
    { known, unheld }: Library,
    source: Source,
    highlight: Highlight,
  ): number | "wait" | undefined {
    const sent = looks(highlight.id, source.user_book_id, { ...highlight });
    const near = known
      .near(sent)
      .filter(({ id }) => id !== sent.id)
      .map((one) => ({ one, score: likeness(one, sent) }));
    const best = Math.max(1, ...near.map(({ score }) => score));
    const fits = near
      .filter(({ score }) => score === best)
      .map(({ one }) => one);
    const holding = fits.filter((one) => one.holding);
    const gone = holding.filter((one) => !one.standing && !one.marfa);
    const [taken] = gone;
    if (taken !== undefined) {
      const rivals = unheld
        .near(taken)
        .filter((one) => one.id !== sent.id && likeness(taken, one) >= best);
      return gone.length === 1 && rivals.length === 0 ? taken.id : undefined;
    }
    const standing = holding.filter((one) => one.standing);
    const made = standing.find((one) => one.marfa);
    if (made !== undefined) return made.id;
    if (
      standing.length > 0 &&
      this.now() - Date.parse(highlight.created_at ?? "") < waitsFor
    )
      return "wait";
    const removed = fits.filter((one) => !one.holding);
    if (!this.keepMine || removed.length === 0) return undefined;
    return removed.some((one) => one.standing)
      ? "wait"
      : Math.max(...removed.map(({ id }) => id));
  }
}

const holds = ({ state }: Item): boolean =>
  state === "active" || state === "archived";

const keptKind = "kept-highlight";
export const isKeptCopy = (link: unknown): boolean =>
  typeof link === "string" && link.includes(`:${keptKind}:`);

/** The person's version of a highlight, as a row of its own, where the source's copy replaces any of its words or its color. */
export function keptCopy(
  account: string,
  row: Item,
  entry: Entry,
): Entry | undefined {
  const own = written.filter((field) => {
    const value = row.properties[field];
    return (
      typeof value === "string" &&
      value.trim() !== "" &&
      value !== entry.properties[field] &&
      // No API changes the words of a highlight from Reader, so nothing replaces them in Marfa either.
      !(field === "text" && entry.properties["readwise_source"] === "reader")
    );
  });
  if (own.length === 0) return undefined;
  const digest = createHash("sha256")
    .update(JSON.stringify(written.map((field) => row.properties[field])))
    .digest("hex")
    .slice(0, 12);
  const link = `${account}:${keptKind}:${row.id}-${digest}`;
  const source = Number(row.properties["readwise_source_id"]);
  return {
    source_id: link,
    ...(row.occurred_at && { occurred_at: row.occurred_at }),
    properties: properties({
      ...row.properties,
      canonical_key: link,
      readwise_id: undefined,
      readwise_replaced: undefined,
    }),
    tags: ["my-version"],
    ...(source > 0 && {
      connections: {
        "excerpt-of": [
          { type: sourceType.id, id: identity(account, "source", source) },
        ],
      },
    }),
  };
}
