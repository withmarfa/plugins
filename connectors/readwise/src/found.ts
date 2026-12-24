import type { Item } from "@withmarfa/connector";
import { isReaderManaged, ofAnotherAccount } from "./readwise.js";

export interface Inspection {
  items: readonly Item[];
  tombstones: readonly { key: string; purged_at: string; settled_at: string }[];
}

export interface Named {
  key: string;
  /** The link the row has once Reader manages it. */
  readerLink: string | undefined;
}

const linksOf = ({ key, readerLink }: Named): string[] =>
  readerLink === undefined ? [key] : [key, readerLink];

/** The rows of a page as Marfa held them when asked for all of them at once. */
export class Found {
  private readonly byLink = new Map<unknown, Item[]>();
  private readonly byKey = new Map<string, Item>();
  private readonly purged = new Set<string>();

  private constructor(private readonly account: string) {}

  static async ask(
    inspect: (
      query: { links: string[] } | { source_ids: string[] },
    ) => Promise<Inspection>,
    type: string,
    account: string,
    rows: readonly Named[],
  ): Promise<Found> {
    const found = new Found(account);
    if (rows.length === 0) return found;
    const keys = [...new Set(rows.flatMap(linksOf))];
    const linked = await inspect({ links: keys });
    // On another type, a row deleted for good is found by its key alone.
    const natural = await inspect({ source_ids: keys });
    for (const item of linked.items) {
      const link = item.properties["canonical_key"];
      found.byLink.set(link, [...(found.byLink.get(link) ?? []), item]);
    }
    // A row made again at Readwise keeps the first ID as its natural key, so only its link says what it is now.
    for (const item of natural.items)
      if (
        item.source_id !== undefined &&
        (item.properties["canonical_key"] === undefined ||
          isReaderManaged(type, item.properties))
      )
        found.byKey.set(item.source_id, item);
    for (const { key } of [...linked.tombstones, ...natural.tombstones])
      found.purged.add(key);
    return found;
  }

  row(named: Named): Item | "purged" | undefined {
    const links = linksOf(named);
    const keyed = this.byKey.get(named.key);
    const items = new Map(
      [
        ...links.flatMap((link) => this.byLink.get(link) ?? []),
        ...(keyed === undefined ? [] : [keyed]),
      ].map((item) => [item.id, item]),
    );
    const purged = links.some((link) => this.purged.has(link));
    if (items.size > 1 || (items.size > 0 && purged))
      throw new Error(
        "Readwise identity conflict across existing rows or tombstones",
      );
    if (purged) return "purged";
    const item = items.values().next().value;
    if (item !== undefined && ofAnotherAccount(item, this.account))
      throw new Error("Readwise identity conflict across accounts");
    return item;
  }
}
