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
  // Each row and status word that the vendor isn't told of, packed.
  readonly apart?: string;
  // `apart` lacks none.
  readonly whole?: true;
  // The link of each row that has another than its natural key was made from,
  // packed. Marfa refuses a second row under the key alone.
  readonly renamed?: string;
}

export function withoutPlace(left: LeftRows): LeftRows {
  const next = { ...left };
  Reflect.deleteProperty(next, "from");
  return next;
}

const mostRows = 5_000;
const mostBuried = 2_000;

const keysIn = (list: string | undefined): Set<string> =>
  unpacked(list) ?? new Set();

const linkKey = (link: string): string => keyHash("link", link);

export function renamedAmong(
  all: readonly LeftRows[],
): (links: readonly string[]) => boolean {
  const held = new Set(all.flatMap(({ renamed }) => [...keysIn(renamed)]));
  return (links) => links.some((link) => held.has(linkKey(link)));
}

const wordKey = (id: string, word: string | null): string =>
  keyHash(id, word ?? "");

export class Standing {
  private readonly untold: Set<string>;
  private readonly apart: Set<string>;
  private readonly renamed: Set<string>;

  // Whether no word is missing, so that any other is one both sides agreed.
  readonly whole: boolean;

  constructor(
    kept: LeftRows | undefined,
    { doubted = false, anew = false }: { doubted?: boolean; anew?: boolean },
  ) {
    this.untold = keysIn(anew ? undefined : kept?.untold);
    this.apart = keysIn(anew ? undefined : kept?.apart);
    this.renamed = keysIn(kept?.renamed);
    this.whole = anew || (kept?.whole === true && !doubted);
  }

  noteWord(id: string, word: string | null, isApart: boolean): void {
    const key = wordKey(id, word);
    this.apart.delete(key);
    if (isApart) this.apart.add(key);
  }

  isApart(id: string, word: string | null): boolean {
    return this.apart.has(wordKey(id, word));
  }

  noteTrash(id: string, isUntold: boolean): void {
    const key = keyHash("", id);
    this.untold.delete(key);
    if (isUntold) this.untold.add(key);
  }

  isUntold(id: string): boolean {
    return this.untold.has(keyHash("", id));
  }

  noteRenamed(link: string): void {
    this.forgetRenamed(link);
    this.renamed.add(linkKey(link));
  }

  forgetRenamed(link: string): void {
    this.renamed.delete(linkKey(link));
  }

  keepRenamed(links: readonly string[]): void {
    const held = new Set(links.map(linkKey));
    for (const key of this.renamed)
      if (!held.has(key)) this.renamed.delete(key);
  }

  kept(from?: string): LeftRows {
    const list = (all: ReadonlySet<string>, most = mostRows): string =>
      packed([...all].slice(-most));
    return {
      ...(from !== undefined && { from }),
      ...(this.untold.size > 0 && { untold: list(this.untold) }),
      ...(this.apart.size > 0 && { apart: list(this.apart) }),
      ...(this.whole &&
        this.apart.size <= mostRows && { whole: true as const }),
      ...(this.renamed.size > 0 && {
        renamed: list(this.renamed, mostBuried),
      }),
    };
  }
}

export function withRenamed(left: LeftRows, links: Iterable<string>): LeftRows {
  const standing = new Standing(left, {});
  for (const link of links) standing.noteRenamed(link);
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
    readonly own: string,
    readonly type: string,
    private readonly log: LogRead,
    kept: LeftRows | undefined,
    private readonly sends: boolean,
    private readonly from: string | undefined,
  ) {
    this.standing = new Standing(kept, { doubted: log.resync });
  }

  static async read(
    marfa: Marfa,
    { own, type, sends }: { own: string; type: string; sends: boolean },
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
    return new RowsBehind(own, type, log, kept, sends, from);
  }

  get lost(): boolean {
    return this.log.resync;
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

  untold(): string[] {
    if (!this.sends) return [];
    const isLost = this.lost && this.from !== undefined;
    return [...this.left.values()].flatMap((row) => {
      const { id } = row;
      const seen = this.log.rows.get(id);
      if (row.state !== "trashed") this.standing.noteTrash(id, false);
      else if (
        chosenTrash(row) &&
        (isLost ||
          seen?.frames.some(({ event }) => event === "item.trashed") === true)
      )
        this.standing.noteTrash(id, true);
      return this.standing.isUntold(id) ? [id] : [];
    });
  }

  isApart(id: string, word: string): boolean {
    return this.standing.isApart(id, word);
  }

  knows(id: string, history: readonly Version[]): void {
    this.histories.set(id, history);
  }

  // Whether the row's word is the one that the vendor's lands as there.
  agrees(row: Item, field: string): boolean {
    const word = row.properties[field];
    return (
      typeof word === "string" &&
      this.standing.whole &&
      !this.standing.isApart(row.id, word) &&
      this.stood(row, field)
    );
  }

  // Whether nobody has changed the field since the log was last read.
  private stood(row: Item, field: string): boolean {
    if (this.lost) return false;
    const bumps = (this.log.rows.get(row.id)?.frames ?? []).filter(
      ({ event }) => event === "item.updated" || event === "item.created",
    );
    const [first] = bumps;
    if (first === undefined) return true;
    const before = this.histories
      .get(row.id)
      ?.find(({ version }) => version === first.item.version - 1);
    return (
      before !== undefined &&
      [...bumps.map(({ item }) => item), row].every(
        ({ properties }) => properties[field] === before.properties[field],
      )
    );
  }

  read({
    view,
    link,
    status,
    lands,
  }: {
    view: (item: Item) => Item;
    link?: string | undefined;
    // Where the type holds the kind's status, and each of the kind's words.
    status?: string | undefined;
    lands?: ((word: string) => string | undefined) | undefined;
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
    // The next read of the log starts past what changed one.
    if (status !== undefined)
      for (const row of left) {
        const word = row.properties[status];
        if (!this.stood(row, status))
          this.standing.noteWord(
            row.id,
            typeof word === "string" ? word : null,
            true,
          );
      }
    if (link !== undefined)
      this.standing.keepRenamed(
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
          : left.filter((row) => this.stood(row, link)).map(({ id }) => id),
      ),
      lost: this.lost && this.from !== undefined,
      kept: this.standing.kept(this.log.cursor),
      heard: (id, word) => {
        const held = this.left.get(id)?.properties[status ?? ""];
        if (typeof held !== "string" || lands?.(word) !== held)
          return undefined;
        this.standing.noteWord(id, held, false);
        return this.standing.kept(this.log.cursor);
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
  // The rows whose link nobody has changed since.
  readonly linked: ReadonlySet<string>;
  // The log no longer holds what happened to them.
  readonly lost: boolean;
  readonly kept: LeftRows;
  // What to keep once the vendor is known to hold the word, where it's the row's.
  readonly heard: (id: string, word: string) => LeftRows | undefined;
}

// The keys of rows that were in the bin on a type of the owner's, or purged from
// it, each with a time by which it wasn't yet purged. Marfa shows the key no
// tombstone there, once the kind lands elsewhere.
export class Buried {
  private readonly times = new Map<string, string>();

  constructor(kept: Readonly<Record<string, string>> | undefined) {
    for (const [time, keys] of Object.entries(kept ?? {}))
      for (const key of keysIn(keys)) this.times.set(key, time);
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
