import { keyHash, packed, unpacked } from "./holds.js";
import type { Item } from "./define.js";
import {
  conflictedCopyTag,
  Refusal,
  type Marfa,
  type Version,
} from "./marfa.js";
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
}

export function withoutPlace(left: LeftRows): LeftRows {
  const next = { ...left };
  Reflect.deleteProperty(next, "from");
  return next;
}

const mostUntold = 5_000;
const mostRenamed = 2_000;
const mostBuried = 2_000;

// Hashed keys, the newest last.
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
  // By row.
  readonly untold: Hashes;
  // By link.
  readonly renamed: Hashes;

  constructor(kept: LeftRows | undefined) {
    this.untold = new Hashes("", mostUntold, kept?.untold);
    this.renamed = new Hashes("link", mostRenamed, kept?.renamed);
  }

  kept(from?: string): LeftRows {
    const untold = this.untold.packed();
    const renamed = this.renamed.packed();
    return {
      ...(from !== undefined && { from }),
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

export function withRenamed(left: LeftRows, links: Iterable<string>): LeftRows {
  const standing = new Standing(left);
  for (const link of links) standing.renamed.set(link, true);
  return standing.kept(left.from);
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

// The rows of a kind on a type that it has left, and what the log shows of them
// since it was last read. Nothing else tells what a person did to one there.
export class RowsBehind {
  private readonly standing: Standing;
  private readonly histories = new Map<string, readonly Version[]>();
  private left = new Map<string, Item>();

  private constructor(
    private readonly log: LogRead,
    kept: LeftRows | undefined,
    private readonly from: string | undefined,
  ) {
    this.standing = new Standing(kept);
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

  // The log no longer holds what happened since it was last read.
  private get lost(): boolean {
    return this.log.resync && this.from !== undefined;
  }

  // These as the log last shows them, without any purged since.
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

  // The rows in the bin whose trash the vendor may not have taken.
  untold(): string[] {
    const { untold } = this.standing;
    for (const row of this.left.values()) {
      const isBinned =
        this.log.rows
          .get(row.id)
          ?.frames.some(({ event }) => event === "item.trashed") === true;
      if (row.state !== "trashed") untold.set(row.id, false);
      else if (chosenTrash(row) && (this.lost || isBinned))
        untold.set(row.id, true);
    }
    // A conflicted copy has no natural key, and the vendor never had it.
    return [...this.left.values()].flatMap(({ id, source_id: key }) =>
      key !== undefined && untold.has(id) ? [id] : [],
    );
  }

  knows(id: string, history: readonly Version[]): void {
    this.histories.set(id, history);
  }

  // Whether the row still holds the link that it held when the log was last
  // read or, where the log doesn't say, that the kit made it with.
  private keeps(
    row: Item,
    link: string,
    isKitsKey: (id: string) => boolean,
  ): boolean {
    const history = this.histories.get(row.id) ?? [];
    const isSame = ({ properties }: Pick<Item, "properties">): boolean =>
      properties[link] === row.properties[link];
    if (this.log.resync) {
      const [first] = history;
      return (
        first?.version === 1 &&
        first.writer?.kind === "key" &&
        isKitsKey(first.writer.id) &&
        history.length === row.version - 1 &&
        history.every(isSame)
      );
    }
    const changes = (this.log.rows.get(row.id)?.frames ?? []).flatMap(
      ({ event, item }) =>
        event === "item.updated" || event === "item.created" ? [item] : [],
    );
    const [first] = changes;
    if (first === undefined) return true;
    const before = history.find(({ version }) => version === first.version - 1);
    return before !== undefined && isSame(before) && changes.every(isSame);
  }

  read({
    view,
    link,
    isKitsKey = () => false,
  }: {
    view: (item: Item) => Item;
    // Where the type holds the link.
    link?: string | undefined;
    isKitsKey?: (id: string) => boolean;
  }): Omit<Behind, "own" | "type"> {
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
          item: view(item),
        })),
      });
    }
    const left = [...this.left.values()];
    this.standing.untold.keepOnly(left.map(({ id }) => id));
    if (link !== undefined)
      this.standing.renamed.keepOnly(
        left.flatMap(({ properties }) => {
          const held = properties[link];
          return typeof held === "string" ? [held] : [];
        }),
      );
    return {
      rows: left.filter((row) => row.source_id !== undefined).map(view),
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
      kept: this.standing.kept(this.log.cursor),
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
  // The log no longer holds what happened to them.
  readonly lost: boolean;
  readonly kept: LeftRows;
}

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

  drop(type: string, key: string): void {
    this.times.delete(keyHash(type, key));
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
