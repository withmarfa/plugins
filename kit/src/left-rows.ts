import { keyHash, packed, unpacked } from "./holds.js";
import type { Item } from "./define.js";
import { conflictedCopyTag, Refusal, type Marfa } from "./marfa.js";
import { chosenTrash } from "./rows.js";
import { Watch, type LogRead, type Seen } from "./watch.js";

// How a kind's rows stand on a type of the owner's. Marfa keeps their agreements
// from the key once the kind lands elsewhere, so only this says it then.
export interface LeftRows {
  // Where the log is next read for them, once the cursor doesn't follow the type.
  readonly from?: string;
  // Each row in the bin whose trash the vendor hasn't taken, packed.
  readonly untold?: string;
  // The link of each row that has another than its natural key was made from,
  // packed. Marfa refuses a second row under the key alone.
  readonly renamed?: string;
  // By the link that a row holds, the one that the vendor has since given it.
  readonly knownAs?: Readonly<Record<string, string>>;
  // Nothing shows what the connector agreed of the rows by `from`, since a
  // restored archive brought them.
  readonly unproven?: true;
}

export function withoutPlace(left: LeftRows): LeftRows {
  const next = { ...left };
  Reflect.deleteProperty(next, "from");
  Reflect.deleteProperty(next, "unproven");
  return next;
}

const mostUntold = 5_000;
const mostRenamed = 2_000;
const mostBuried = 2_000;
const mostKnownAs = 200;

export function relinkedTo(
  { knownAs = {}, ...left }: LeftRows,
  from: readonly string[],
  to: string,
): LeftRows {
  const held = new Set([
    ...from,
    ...Object.keys(knownAs).filter((link) =>
      from.includes(knownAs[link] ?? ""),
    ),
  ]);
  const next: [string, string][] = [
    ...Object.entries(knownAs).filter(([link]) => !held.has(link)),
    ...[...held]
      .filter((link) => link !== to)
      .map((link): [string, string] => [link, to]),
  ].slice(-mostKnownAs);
  return {
    ...left,
    ...(next.length > 0 && { knownAs: Object.fromEntries(next) }),
  };
}

class Hashes {
  private readonly held: Set<string>;

  constructor(
    private readonly of: string,
    private readonly most: number,
    kept: string | undefined,
  ) {
    this.held = unpacked(kept) ?? new Set();
  }

  has(key: string): boolean {
    return this.held.has(keyHash(this.of, key));
  }

  set(key: string, holds: boolean): void {
    const hash = keyHash(this.of, key);
    this.held.delete(hash);
    if (holds) this.held.add(hash);
  }

  keepOnly(keys: readonly string[]): void {
    const wanted = new Set(keys.map((key) => keyHash(this.of, key)));
    for (const hash of this.held) if (!wanted.has(hash)) this.held.delete(hash);
  }

  packed(): string | undefined {
    return this.held.size === 0
      ? undefined
      : packed([...this.held].slice(-this.most));
  }
}

export class Standing {
  readonly untold: Hashes;
  readonly renamed: Hashes;

  constructor(kept: LeftRows | undefined) {
    this.untold = new Hashes("", mostUntold, kept?.untold);
    this.renamed = new Hashes("link", mostRenamed, kept?.renamed);
  }

  kept({ from, unproven }: LeftRows): LeftRows {
    const untold = this.untold.packed();
    const renamed = this.renamed.packed();
    return {
      ...(from !== undefined && { from }),
      ...(unproven && { unproven }),
      ...(untold !== undefined && { untold }),
      ...(renamed !== undefined && { renamed }),
    };
  }
}

export function renamedAmong(
  all: readonly LeftRows[],
): (links: readonly string[]) => boolean {
  const held = all.map((left) => new Standing(left).renamed);
  return (links) => held.some((one) => links.some((link) => one.has(link)));
}

// Marfa holds no such type now, so no log of its rows either.
const untraced: LogRead = {
  rows: new Map(),
  connected: new Map(),
  edges: new Map(),
  updated: [],
  tagged: new Map(),
  tags: new Map(),
  cursor: undefined,
  resync: true,
  incomplete: undefined,
};

type Held = Pick<Item, "version" | "writer" | "properties">;

// The rows of a kind on a type that it has left, and what the log shows of them
// since it was last read. Nothing else tells what a person did to one there.
export class RowsBehind {
  private readonly standing: Standing;
  private readonly knownAs: Readonly<Record<string, string>>;
  private readonly unproven: boolean;
  private readonly histories = new Map<string, readonly Held[]>();
  private left = new Map<string, Item>();

  private constructor(
    private readonly log: LogRead,
    kept: LeftRows | undefined,
    private readonly from: string | undefined,
  ) {
    this.standing = new Standing(kept);
    this.knownAs = kept?.knownAs ?? {};
    this.unproven = kept?.unproven === true;
  }

  static async read(
    marfa: Marfa,
    type: string,
    kept: LeftRows | undefined,
    from: string | undefined,
    signal: AbortSignal,
  ): Promise<RowsBehind> {
    const log = await new Watch(marfa, [type], from, signal)
      .read()
      .catch((error: unknown) => {
        if (error instanceof Refusal && error.code === "unknown_type")
          return untraced;
        throw error;
      });
    if (log.incomplete !== undefined) throw new Error(log.incomplete);
    return new RowsBehind(log, kept, from);
  }

  private get lost(): boolean {
    return this.log.resync && this.from !== undefined;
  }

  now(listed: readonly Item[]): Item[] {
    const rows = listed.flatMap((row) => {
      const seen = this.log.rows.get(row.id);
      return seen?.purged === true ? [] : [seen?.frames.at(-1)?.item ?? row];
    });
    this.left = new Map(rows.map((row) => [row.id, row]));
    return rows;
  }

  moved(id: string): void {
    this.left.delete(id);
  }

  untold(): string[] {
    const { untold } = this.standing;
    for (const row of this.left.values()) {
      const isBinned =
        this.log.rows
          .get(row.id)
          ?.frames.some(({ event }) => event === "item.trashed") === true;
      if (row.state !== "trashed") untold.set(row.id, false);
      else if (chosenTrash(row) && (this.lost || this.unproven || isBinned))
        untold.set(row.id, true);
    }
    // A conflicted copy has no natural key, and the vendor never had it.
    return [...this.left.values()].flatMap(({ id, source_id: key }) =>
      key !== undefined && untold.has(id) ? [id] : [],
    );
  }

  // With the row as it stands last, where Marfa said who wrote it.
  knows(id: string, versions: readonly Held[]): void {
    this.histories.set(id, versions);
  }

  // Whether the row still holds the link that it held when the log was last
  // read or, where the log doesn't say, that the kit made it with.
  private keeps(
    row: Item,
    link: string,
    isKitsKey: (id: string) => boolean,
  ): boolean {
    const versions = this.histories.get(row.id) ?? [];
    const isSame = ({ properties }: Pick<Item, "properties">): boolean =>
      properties[link] === row.properties[link];
    if (!this.log.resync && !this.unproven) {
      const changed = (this.log.rows.get(row.id)?.frames ?? []).flatMap(
        ({ event, item }) =>
          event === "item.updated" || event === "item.created" ? [item] : [],
      );
      const [first] = changed;
      if (first === undefined) return true;
      const before = versions.find(
        ({ version }) => version === first.version - 1,
      );
      if (before !== undefined) return isSame(before) && changed.every(isSame);
    }
    const [made] = versions;
    return (
      made?.version === 1 &&
      made.writer?.kind === "key" &&
      isKitsKey(made.writer.id) &&
      versions.filter(({ version }) => version < row.version).length ===
        row.version - 1 &&
      versions.every(isSame)
    );
  }

  read({
    view,
    linkField: link,
    isKitsKey = () => false,
  }: {
    view: (item: Item) => Item;
    linkField?: string | undefined;
    isKitsKey?: (id: string) => boolean;
  }): Omit<Behind, "own" | "type"> {
    const linkIn = ({ properties }: Item): string | undefined => {
      const held = link === undefined ? undefined : properties[link];
      return typeof held === "string" ? held : undefined;
    };
    const asKnown = (item: Item): Item => {
      const shown = view(item);
      const to = this.knownAs[linkIn(shown) ?? ""];
      return link === undefined || to === undefined
        ? shown
        : { ...shown, properties: { ...shown.properties, [link]: to } };
    };
    const purged = new Map<string, Seen>();
    const purgedCopies: string[] = [];
    for (const [id, seen] of this.log.rows) {
      const last = seen.frames.at(-1)?.item;
      if (!seen.purged || last === undefined) continue;
      // Marfa gives a copy no natural key, and it holds its original's link.
      if (last.source_id === undefined) {
        const tags = this.log.tags.get(id)?.flatMap((shown) => shown.tags);
        if (tags?.includes(conflictedCopyTag) !== true) purgedCopies.push(id);
        continue;
      }
      const { changed } = seen;
      purged.set(id, {
        purged: true,
        ...(changed !== undefined && { changed }),
        frames: seen.frames.map(({ item, ...frame }) => ({
          ...frame,
          item: asKnown(item),
        })),
      });
    }
    const left = [...this.left.values()];
    this.standing.untold.keepOnly(left.map(({ id }) => id));
    const links = left.flatMap((row) => linkIn(row) ?? []);
    this.standing.renamed.keepOnly(links);
    const knownAs = Object.entries(this.knownAs).filter(([from]) =>
      links.includes(from),
    );
    return {
      rows: left.filter((row) => row.source_id !== undefined).map(asKnown),
      purged,
      purgedCopies,
      linked: new Set(
        link === undefined
          ? []
          : left
              .filter((row) => this.keeps(row, link, isKitsKey))
              .map(({ id }) => id),
      ),
      lost: this.lost,
      unproven: this.unproven,
      knownAs: this.knownAs,
      kept: {
        ...this.standing.kept(
          this.log.cursor === undefined ? {} : { from: this.log.cursor },
        ),
        ...(knownAs.length > 0 && { knownAs: Object.fromEntries(knownAs) }),
      },
    };
  }
}

export interface Behind {
  readonly own: string;
  readonly type: string;
  // Those still there but for copies, in the bin or not, by the kind's names.
  readonly rows: readonly Item[];
  // Without where the log holds each, since a later read of the type may not.
  readonly purged: ReadonlyMap<string, Seen>;
  readonly purgedCopies: readonly string[];
  // The rows whose own link vouches for them.
  readonly linked: ReadonlySet<string>;
  // The log doesn't reach back to what happened to them.
  readonly lost: boolean;
  readonly unproven: boolean;
  readonly knownAs: Readonly<Record<string, string>>;
  readonly kept: LeftRows;
}

// What the vendor may know the row by: its key, and any that it had before.
export const keysBehind = (
  { knownAs }: Pick<Behind, "knownAs">,
  key: string,
): string[] => [
  key,
  ...Object.keys(knownAs).filter((before) => knownAs[before] === key),
];

// The keys of rows that were in the bin on a type of the owner's, or purged from
// it, each with a time by which it wasn't yet purged. Marfa shows the key no
// tombstone there, once the kind lands elsewhere.
export class Buried {
  private readonly times = new Map<string, string>();

  constructor(kept: Readonly<Record<string, string>> | undefined) {
    for (const [time, keys] of Object.entries(kept ?? {}))
      for (const key of unpacked(keys) ?? []) this.times.set(key, time);
  }

  note(type: string, key: string, time: string): void {
    const hash = keyHash(type, key);
    this.times.delete(hash);
    this.times.set(hash, time);
  }

  since(type: string, keys: readonly string[]): string | undefined {
    return keys
      .map((key) => this.times.get(keyHash(type, key)))
      .find((time) => time !== undefined);
  }

  kept(): Record<string, string> | undefined {
    const byTime = new Map<string, string[]>();
    for (const [key, time] of [...this.times].slice(-mostBuried))
      byTime.set(time, [...(byTime.get(time) ?? []), key]);
    return byTime.size === 0
      ? undefined
      : Object.fromEntries(
          [...byTime].map(([time, keys]) => [time, packed(keys)]),
        );
  }
}
