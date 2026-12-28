import {
  fieldsUnsettled,
  laterThan,
  unsettled,
  type Agreement,
} from "./agreement.js";
import { keyHash, packed, unpacked } from "./holds.js";
import type { Item } from "./define.js";
import { conflictedCopyTag, Refusal, type Marfa } from "./marfa.js";
import type { Plan, Rewrite } from "./mapping.js";
import type { RewriteWaits } from "./rewrite-waits.js";
import { Watch, type LogRead, type Seen } from "./watch.js";

// How a kind's rows stand on a type of the owner's. Marfa closes the type to the
// key once the kind lands elsewhere with no rewrite asked for, so only this says
// it then.
export interface LeftRows {
  // Where the log is next read for them, once the cursor doesn't follow the type.
  readonly from?: string;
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

// The links of a kind's rows on a type that have another than their natural keys
// were made from.
export class Renamed {
  private readonly held: Set<string>;

  constructor(kept: LeftRows | undefined) {
    this.held = unpacked(kept?.renamed) ?? new Set();
  }

  has(link: string): boolean {
    return this.held.has(keyHash("link", link));
  }

  set(link: string, holds: boolean): void {
    const hash = keyHash("link", link);
    this.held.delete(hash);
    if (holds) this.held.add(hash);
  }

  keepOnly(links: readonly string[]): void {
    const wanted = new Set(links.map((link) => keyHash("link", link)));
    for (const hash of this.held) if (!wanted.has(hash)) this.held.delete(hash);
  }

  kept(): Pick<LeftRows, "renamed"> {
    return this.held.size === 0
      ? {}
      : { renamed: packed([...this.held].slice(-mostRenamed)) };
  }
}

export function renamedAmong(
  all: readonly LeftRows[],
): (links: readonly string[]) => boolean {
  const held = all.map((left) => new Renamed(left));
  const known = new Set(
    all.flatMap((left) => Object.values(left.knownAs ?? {})),
  );
  return (links) =>
    links.some((link) => known.has(link) || held.some((one) => one.has(link)));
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
// since it was last read.
export class RowsBehind {
  private left = new Map<string, Item>();

  private constructor(
    private readonly log: LogRead,
    private readonly before: LeftRows,
    private readonly from: string | undefined,
  ) {}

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
    return new RowsBehind(log, kept ?? {}, from);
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

  read(
    source: string,
    view: (item: Item) => Item,
    linkField: string | undefined,
    agreementOf: (id: string) => Agreement | undefined = () => undefined,
  ): Omit<Behind, "own" | "type"> {
    const { knownAs = {} } = this.before;
    const linkIn = ({ properties }: Item): string | undefined => {
      const held = linkField === undefined ? undefined : properties[linkField];
      return typeof held === "string" ? held : undefined;
    };
    const under = (item: Item, link: string | undefined): Item =>
      linkField === undefined || link === undefined
        ? item
        : { ...item, properties: { ...item.properties, [linkField]: link } };
    const framed = (
      { changed, frames }: Seen,
      link: (item: Item) => string | undefined,
    ): Omit<Seen, "purged" | "position"> => ({
      ...(changed !== undefined && { changed }),
      frames: frames.map(({ item, ...frame }) => {
        const shown = view(item);
        return { ...frame, item: under(shown, link(shown)) };
      }),
    });
    const purged = new Map<string, Seen>();
    const purgedCopies: string[] = [];
    for (const [id, seen] of this.log.rows) {
      const last = seen.frames.at(-1)?.item;
      if (!seen.purged || last?.source !== source) continue;
      // Marfa gives a copy no natural key, and it holds its original's link.
      if (last.source_id === undefined) {
        const tags = this.log.tags.get(id)?.flatMap((shown) => shown.tags);
        if (tags?.includes(conflictedCopyTag) !== true) purgedCopies.push(id);
        continue;
      }
      // Its agreement went with it.
      purged.set(id, {
        purged: true,
        ...framed(seen, (item) => knownAs[linkIn(item) ?? ""]),
      });
    }
    const left = [...this.left.values()].map((row): LeftRow => {
      const item = view(row);
      const link = linkIn(item);
      const seen = this.log.rows.get(row.id);
      const agreement = agreementOf(row.id);
      const as = agreement?.link;
      return {
        item: under(item, as),
        link,
        agreed: as,
        isUnsettled:
          agreement?.settled === unsettled ||
          (agreement?.settled === fieldsUnsettled && row.state !== "trashed"),
        seen: {
          purged: false,
          ...(seen === undefined ? { frames: [] } : framed(seen, () => as)),
        },
      };
    });
    const links = new Set(left.flatMap(({ link }) => link ?? []));
    const agreedLinks = new Set(left.flatMap((row) => row.agreed ?? []));
    const known = Object.entries(knownAs).filter(
      ([from, to]) => links.has(from) || agreedLinks.has(to),
    );
    const renamed = new Renamed(this.before);
    renamed.keepOnly([...links]);
    return {
      rows: left.filter(({ item }) => item.source_id !== undefined),
      purged,
      purgedCopies,
      lost: this.log.resync && this.from !== undefined,
      unproven: this.before.unproven === true,
      knownAs,
      log: {
        ...this.log,
        rows: new Map(left.map(({ item, seen }) => [item.id, seen])),
      },
      kept: {
        ...(this.log.cursor !== undefined && { from: this.log.cursor }),
        ...renamed.kept(),
        ...(known.length > 0 && { knownAs: Object.fromEntries(known) }),
      },
    };
  }
}

export interface LeftRow {
  // By the kind's names, under the link that it is agreed under.
  readonly item: Item;
  // The one that it holds, which the key can't change there.
  readonly link: string | undefined;
  readonly agreed: string | undefined;
  // Before this run settles it.
  readonly isUnsettled: boolean;
  // What the log shows of it since it was last read.
  readonly seen: Seen;
}

export interface Behind {
  readonly own: string;
  readonly type: string;
  // The mapping of that time, where a run kept it.
  readonly plan?: Plan | undefined;
  // Those still there but for copies, in the bin or not.
  readonly rows: readonly LeftRow[];
  // Without where the log holds each, since a later read of the type may not.
  readonly purged: ReadonlyMap<string, Seen>;
  readonly purgedCopies: readonly string[];
  // The log doesn't reach back to what happened to them.
  readonly lost: boolean;
  readonly unproven: boolean;
  readonly knownAs: Readonly<Record<string, string>>;
  // What it shows of `rows`.
  readonly log: LogRead;
  readonly kept: LeftRows;
}

// A rewrite that isn't done, with what each row in the bin waits for.
export interface Waiting {
  readonly rewrite: Rewrite;
  readonly unfinished: RewriteWaits;
  // The rows in the bin whose trash the vendor hadn't taken as the run began.
  readonly binned: readonly { readonly id: string; readonly type: string }[];
}

// What the vendor may know a row by: these, and any that it had before.
export const keysBehind = (
  { knownAs }: Pick<Behind, "knownAs">,
  keys: readonly (string | undefined)[],
): string[] => {
  const now = new Set(keys.filter((key) => key !== undefined));
  return [
    ...now,
    ...Object.keys(knownAs).filter((before) => now.has(knownAs[before] ?? "")),
  ];
};

// The keys of rows that were in the bin on a type of the owner's, or purged from
// it, each with a time by which it wasn't yet purged. Marfa shows the key no
// tombstone there but while a rewrite waits.
export class Buried {
  private readonly times = new Map<string, string>();

  constructor(kept: Readonly<Record<string, string>> | undefined) {
    for (const [time, keys] of Object.entries(kept ?? {}))
      for (const key of unpacked(keys) ?? []) this.times.set(key, time);
  }

  note(type: string, key: string, time: string): void {
    const hash = keyHash(type, key);
    const before = this.times.get(hash);
    this.times.delete(hash);
    this.times.set(
      hash,
      before !== undefined && laterThan(before, time) ? before : time,
    );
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
