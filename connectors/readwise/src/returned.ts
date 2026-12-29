import type { Entry, HeldRows, Item } from "@withmarfa/connector";
import type { Highlight, Source } from "./export.js";
import type { ExportClient } from "./export-client.js";
import { identity, ofAnotherAccount } from "./mapping.js";
import { ownSourceType } from "./own-source.js";
import { isReaderManaged, readerIdentity, validId } from "./reader.js";
import { Recognition, type Exported } from "./recognition.js";
import { putBack } from "./replaced.js";
import {
  countReturned,
  noteUnknown,
  noteWaiting,
  reportReturned,
  type CountedState,
} from "./returned-count.js";
import { highlightType } from "./types.js";

export type Pair = readonly [sent: number, held: number];

export interface ReturnedState extends CountedState {
  returned?: Pair[];
}

const pairsLimit = 3_000;

interface Inspected {
  items: readonly Item[];
  tombstones: readonly { key: string; purged_at: string }[];
}
export interface ReturnsContext {
  inspect(
    type: string,
    query: { links?: readonly string[]; source_ids?: readonly string[] },
  ): Promise<Inspected>;
  held(
    type: string,
    options?: { state: "any" | "active" },
  ): Promise<Pick<HeldRows, "rows">>;
  log: { condition(key: string, message: string): void };
}

export type Fate = { row: Item } | "aside";

export class Returns {
  private recognition: Promise<Recognition | undefined> | undefined;
  private fromReader: Promise<ReadonlyMap<string, number>> | undefined;
  private exported: Promise<Map<number, Exported>> | undefined;
  private fates = new Map<number, Fate>();
  private linked = new Map<string, Item>();
  // The deleted highlights that nothing says the look of.
  private readonly unknown = new Set<number>();
  private untold = false;
  constructor(
    private readonly account: string,
    private readonly context: ReturnsContext,
    private readonly client: ExportClient,
    private readonly keepMine: boolean,
    private readonly now: () => number,
  ) {}

  async prepare(
    sources: readonly Source[],
    saved: ReturnedState & { completed?: string; finished?: string },
    look: boolean,
  ): Promise<void> {
    const recognizes = look && this.keepMine;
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
    const unknown: { source: Source; highlight: Highlight }[] = [];
    for (const { source, highlight } of all) {
      const { id, external_id: external, is_deleted: deleted } = highlight;
      if (deleted === true) {
        pairs.delete(id);
        continue;
      }
      if (
        look &&
        (this.keepMine || source.source === "reader") &&
        !pairs.has(id) &&
        source.source !== ownSourceType &&
        !found.known.has(this.link(id)) &&
        !(
          external &&
          found.known.has(readerIdentity(this.account, "highlight", external))
        )
      )
        unknown.push({ source, highlight });
    }
    const waiting: number[] = [];
    let fresh = false;
    if (unknown.some(({ highlight }) => this.older(highlight, saved)))
      if (this.keepMine) this.recognition ??= this.readLibrary(pairs, saved);
      else this.fromReader ??= this.readReaderIds();
    const recognition = await this.recognition;
    const fromReader = await this.fromReader;
    const unheld: Highlight[] = [];
    for (const { source, highlight } of unknown) {
      if (!this.keepMine) {
        // Readwise can give a highlight of Reader's a new ID, and in Reader it is the same one.
        const held = fromReader?.get(highlight.external_id ?? "");
        if (held !== undefined) pairs.set(highlight.id, held);
        else if (saved.completed !== undefined && this.older(highlight, saved))
          unheld.push(highlight);
        continue;
      }
      const match = recognition?.find(source, highlight) ?? "new";
      if (match === "new") {
        fresh ||= this.older(highlight, saved);
        continue;
      }
      if (match === "held back") waiting.push(highlight.id);
      if (typeof match === "number") {
        pairs.set(highlight.id, match);
        // Readwise gave it a new ID: Reader sent nothing again.
        if (source.source !== "reader") countReturned(saved, this.now());
      } else this.fates.set(highlight.id, "aside");
    }
    for (const [id, held] of await this.purgedInReader(unheld))
      pairs.set(id, held);
    if (fresh && this.unknown.size > 0)
      this.untold =
        noteUnknown(saved, this.unknown.size, this.now()) || this.untold;
    if (recognizes)
      noteWaiting(
        saved,
        new Set(all.map(({ highlight }) => highlight.id)),
        waiting,
      );
    else if (!this.keepMine) {
      delete saved.waiting;
      delete saved.unknown;
    }
    saved.returned = [...pairs].slice(-pairsLimit);
    await this.settle(all, pairs);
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
    }
  }

  fate(id: number): Fate | undefined {
    return this.fates.get(id);
  }

  row(id: number): Item | undefined {
    return this.linked.get(this.link(id));
  }

  /** Whether its archive waits for a run after the one that first says its copies can't be known. */
  waits(id: number): boolean {
    return this.untold && this.unknown.has(id);
  }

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

  settled(id: number, saved: ReturnedState): void {
    if (this.fates.get(id) === "aside" || saved.returned === undefined) return;
    saved.returned = saved.returned.filter(([sent]) => sent !== id);
  }

  noticed(id: number, entry: Entry, saved: ReturnedState): void {
    const row = this.row(id);
    if (
      this.keepMine &&
      row !== undefined &&
      entry.properties["readwise_source"] !== "reader" &&
      row.properties["readwise_updated_at"] !==
        entry.properties["readwise_updated_at"] &&
      putBack(row, entry.properties).length > 0
    )
      countReturned(saved, this.now());
  }

  report(saved: ReturnedState): void {
    reportReturned(saved, this.now(), (key, message) => {
      this.context.log.condition(key, message);
    });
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

  // One made since the last whole read is new, so most new highlights cost no read of the whole export.
  older(
    { highlighted_at: made }: Highlight,
    { finished }: { finished?: string },
  ): boolean {
    const at = Date.parse(made ?? "");
    return !(at > Date.parse(finished ?? "") && at <= this.now());
  }

  /** The Highlights ID that each row from Reader is linked by, by its Reader ID. */
  private async readReaderIds(): Promise<ReadonlyMap<string, number>> {
    const { rows } = await this.context.held(highlightType.id, {
      state: "any",
    });
    const found = new Map<string, number>();
    for (const row of rows) {
      const id = this.currentId(row);
      const { external_id: external, readwise_source: from } = row.properties;
      if (id === undefined || from !== "reader" || !validId(external)) continue;
      if (row.state === "active" || !found.has(external))
        found.set(external, id);
    }
    return found;
  }

  /** The earlier Highlights ID, of a row deleted for good, that each of these from Reader had. */
  private async purgedInReader(
    highlights: readonly Highlight[],
  ): Promise<Map<number, number>> {
    if (highlights.length === 0) return new Map();
    const ids = new Map<string, number[]>();
    for (const [id, { one }] of await (this.exported ??= this.readExport()))
      if (validId(one.external_id))
        ids.set(one.external_id, [...(ids.get(one.external_id) ?? []), id]);
    const earlier = highlights.flatMap(({ id, external_id: external }) =>
      (ids.get(external ?? "") ?? [])
        .filter((was) => was !== id)
        .map((was) => [id, was] as const),
    );
    const purged = await this.purged(earlier.map(([, was]) => this.link(was)));
    return new Map(earlier.filter(([, was]) => purged.has(this.link(was))));
  }

  private async readLibrary(
    pairs: ReadonlyMap<number, number>,
    { completed }: { completed?: string },
  ): Promise<Recognition | undefined> {
    const { rows } = await this.context.held(highlightType.id, {
      state: "any",
    });
    if (completed === undefined && rows.length === 0) return undefined;
    const exported = await this.readExport();
    const live = (id: number) =>
      exported.has(id) && exported.get(id)?.one.is_deleted !== true;
    const recognition = new Recognition(
      exported,
      new Set([...pairs].flatMap(([sent, to]) => (live(sent) ? [to] : []))),
      this.now,
    );
    const held = new Set<number>();
    for (const row of rows) {
      const id = this.currentId(row);
      if (id === undefined) continue;
      held.add(id);
      const known = recognition.addRow(id, row);
      const noted = row.properties["readwise_id"] !== undefined;
      if (!known && !noted && !(live(id) && holds(row))) this.unknown.add(id);
    }
    const others = [...exported].filter(([id]) => !held.has(id));
    const purged = await this.purged(others.map(([id]) => this.link(id)));
    for (const [id, one] of others) {
      const at = purged.get(this.link(id));
      if (at !== undefined) recognition.addPurged(id, one, at);
      else if (!pairs.has(id)) recognition.addUnheld(id, one);
    }
    return recognition;
  }

  private async readExport(): Promise<Map<number, Exported>> {
    const exported = new Map<number, Exported>();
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
    return exported;
  }

  private async purged(keys: readonly string[]): Promise<Map<string, string>> {
    const purged = new Map<string, string>();
    if (keys.length > 0)
      for (const query of [{ links: keys }, { source_ids: keys }])
        for (const { key, purged_at: at } of (
          await this.context.inspect(highlightType.id, query)
        ).tombstones)
          purged.set(key, at);
    return purged;
  }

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
}

const holds = ({ state }: Item): boolean =>
  state === "active" || state === "archived";
