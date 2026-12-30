import type { Item } from "./define.js";
import { MarfaUnreachable, type Edge, type Marfa } from "./marfa.js";
import { frames } from "./sse.js";

export interface Frame {
  readonly item: Item;
  readonly event?: string;
}

export interface Seen {
  readonly frames: Frame[];
  readonly purged: boolean;
  // Where the log holds the last frame.
  readonly position?: number;
  // Where it holds the change to carry: for a row in the bin or purged, the
  // frame that put it in the bin. Absent where a purge is all it shows.
  readonly changed?: number;
}

export interface Updated {
  readonly edgeType: string;
  readonly row: string;
  readonly other: string;
  readonly at: string;
}

// An edge of a row as a frame of the log at this position shows it.
export interface EdgeSeen {
  readonly edge: Edge;
  readonly made?: true;
  readonly gone: boolean;
  readonly at: string;
}

// What the log holds of a row after a position.
export interface Around {
  // The row as its last frame by then shows it, where any came after it.
  readonly before?: { readonly item: Item } & Tagged;
  readonly frames: readonly Frame[];
  readonly tags: readonly Tagged[];
  readonly edges: readonly EdgeSeen[];
}

interface Tagged {
  readonly raw: Item;
  readonly tags: string[];
}

export interface LogRead {
  readonly rows: Map<string, Seen>;
  readonly connected: Map<string, string>;
  readonly edges: Map<string, EdgeSeen[]>;
  readonly updated: Updated[];
  readonly tagged: Map<string, string>;
  // Each row as every frame of it shows its tags.
  readonly tags: Map<string, Tagged[]>;
  readonly cursor: string | undefined;
  readonly resync: boolean;
  readonly incomplete: string | undefined;
}

function parse(data: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function tagsOf(data: Record<string, unknown>): string[] {
  const metadata = data["metadata"] as { tags?: unknown } | undefined;
  return Array.isArray(metadata?.tags) ? (metadata.tags as string[]) : [];
}

const edgeEvents = new Set(["edge.created", "edge.updated", "edge.deleted"]);

const itemEvents = new Set([
  "item.created",
  "item.updated",
  "item.trashed",
  "item.restored",
  "item.purged",
  "item.state_changed",
]);

function endedEarly(error: unknown): boolean {
  return (
    (error instanceof DOMException &&
      (error.name === "AbortError" || error.name === "TimeoutError")) ||
    (error instanceof MarfaUnreachable && error.timedOut) ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function furthest(...cursors: (string | undefined)[]): string | undefined {
  let best: string | undefined;
  for (const cursor of cursors) {
    if (cursor === undefined || !/^\d+$/.test(cursor)) continue;
    if (best === undefined || BigInt(cursor) > BigInt(best)) best = cursor;
  }
  return best;
}

function above(position: string, bound: string): boolean {
  return BigInt(position) > BigInt(bound);
}

export const isAfter = (
  position: string,
  cursor: string | undefined,
): boolean => cursor === undefined || above(position, cursor);

function order(a: string, b: string): number {
  return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
}

// One frame of a group's read, with the log position it was read at: its own
// id, or the last id before it.
interface Read {
  readonly at: string;
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

interface Part {
  readonly frames: Read[];
  // Where this group's read is whole to: every frame of its types up to here
  // is in `frames`.
  readonly reached: string;
  readonly resync: boolean;
  // The oldest event the log still holds, where it no longer reaches the
  // cursor.
  readonly retained: number | undefined;
  readonly incomplete: string | undefined;
}

type Shown = Pick<
  LogRead,
  "rows" | "connected" | "edges" | "updated" | "tagged" | "tags"
>;

const shownNothing = (): Shown => ({
  rows: new Map(),
  connected: new Map(),
  edges: new Map(),
  updated: [],
  tagged: new Map(),
  tags: new Map(),
});

// A type in two groups' subtrees shows its frames in both.
function inOrder(parts: readonly Part[]): Read[] {
  const seen = new Set<string>();
  return parts
    .flatMap(({ frames }) => frames)
    .filter(({ id }) => {
      if (id === undefined) return true;
      const isNew = !seen.has(id);
      seen.add(id);
      return isNew;
    })
    .sort((a, b) => order(a.at, b.at));
}

export class Watch {
  private readonly types: ReadonlySet<string>;

  constructor(
    private readonly marfa: Marfa,
    types: readonly string[],
    private readonly cursor: string | undefined,
    private readonly signal: AbortSignal,
    private readonly connections: ReadonlyMap<
      string,
      "from" | "to"
    > = new Map(),
  ) {
    this.types = new Set(types);
  }

  async read(): Promise<LogRead> {
    if (this.types.size === 0) {
      return {
        ...shownNothing(),
        cursor: this.cursor,
        resync: false,
        incomplete: undefined,
      };
    }
    const shown = shownNothing();
    let resync = this.cursor === undefined;
    let incomplete: string | undefined;
    let cursor: string | undefined;

    // With no cursor kept, the rows are compared whole: a replay from the
    // log's start would carry again what it still holds, purges included.
    if (!resync) {
      // The first group's read sets the bound every later group reads to, so
      // the next read starts where all of them are whole and none repeats.
      // Edge events come whatever the filter says, so only the first asks.
      const [first = [], ...rest] = this.groups();
      const parts = [await this.stream(first, this.connections.size > 0)];
      const bound = parts[0]?.reached;
      if (bound !== undefined && parts[0]?.resync === false)
        for (const types of rest) {
          const part = await this.stream(types, false, bound);
          parts.push(part);
          if (part.resync) break;
        }
      for (const part of parts) {
        if (part.resync) resync = true;
        incomplete ??= part.incomplete;
        if (cursor === undefined || above(cursor, part.reached))
          cursor = part.reached;
      }
      for (const frame of inOrder(parts))
        if (cursor !== undefined && !above(frame.at, cursor))
          this.take(frame, shown);
    }

    if (resync) {
      // The head first, then the rows: a change landing between the two is
      // then past the cursor rather than behind it.
      const head = await this.head();
      const listed = new Map<string, Seen>();
      const every = new Map<string, string>();
      for (const type of this.types) {
        for (const item of await this.marfa.ownRows(type)) {
          if (item.type !== type) continue;
          listed.set(item.id, { frames: [{ item }], purged: false });
          if (this.connections.size > 0) every.set(item.id, item.updated_at);
        }
      }
      return {
        ...shownNothing(),
        rows: listed,
        connected: every,
        cursor: head,
        resync: true,
        incomplete:
          incomplete ??
          (head === undefined
            ? "the watch head was not acknowledged"
            : undefined),
      };
    }
    // Never behind where the read began, so a reset log's marker repeats
    // nothing.
    return {
      ...shown,
      cursor: furthest(cursor, this.cursor),
      resync: false,
      incomplete,
    };
  }

  // The rows purged at these positions, in order, of the log, and the position
  // the log holds every event after, where it still reaches any. One it holds
  // and leaves out is of a type this watch does not read.
  async purgesAt(
    positions: readonly number[],
  ): Promise<{ items: Map<number, Item>; after?: number }> {
    const items = new Map<number, Item>();
    const wanted = new Set(positions);
    const bound = String(positions.at(-1) ?? 0);
    const types = this.marfa.eventTypes([...this.types]);
    for (let after = (positions[0] ?? 1) - 1; ;) {
      const part = await this.stream(types, false, bound, String(after));
      if (part.incomplete !== undefined)
        throw new Error(
          `the purges that wait could not be read again from the log: ${part.incomplete}`,
        );
      if (part.resync) {
        if (part.retained === undefined || part.retained - 1 <= after)
          return { items };
        after = part.retained - 1;
        continue;
      }
      for (const { id, event, data } of part.frames) {
        if (event !== "item.purged" || !wanted.has(Number(id))) continue;
        const frame = parse(data);
        const read = frame["item"] as Item | undefined;
        const item =
          read === undefined ? undefined : this.marfa.seen(read, tagsOf(frame));
        if (item !== undefined && this.types.has(item.type))
          items.set(Number(id), item);
      }
      return { items, after };
    }
  }

  // What the log holds of each of these rows after `position`, up to `bound` where
  // given, or nothing where it no longer holds every event since.
  async around(
    position: string,
    ids: ReadonlySet<string>,
    bound?: string,
  ): Promise<Map<string, Around> | undefined> {
    const since = await this.framesOf(ids, position, bound);
    if (since === undefined) return undefined;
    const after = shownNothing();
    for (const frame of since)
      this.take(frame, after, (raw) => this.marfa.viewed(raw));
    // Read on its own: it holds all that a restore wrote, which few runs need.
    const older = new Set(
      [...after.tags.keys()].filter((id) => {
        const seen = after.rows.get(id);
        return (
          seen?.purged !== true && seen?.frames[0]?.event !== "item.created"
        );
      }),
    );
    const before = new Map<string, Around["before"]>();
    if (older.size > 0) {
      const brought = await this.framesOf(older, undefined, position);
      if (brought === undefined) return undefined;
      for (const frame of brought) {
        const data = parse(frame.data);
        const raw = data["item"] as Item | undefined;
        if (raw !== undefined)
          before.set(raw.id, {
            item: this.marfa.viewed(raw),
            raw,
            tags: tagsOf(data),
          });
      }
    }
    return new Map(
      [...ids].map((id) => {
        const then = before.get(id);
        return [
          id,
          {
            ...(then !== undefined && { before: then }),
            frames: after.rows.get(id)?.frames ?? [],
            tags: after.tags.get(id) ?? [],
            edges: after.edges.get(id) ?? [],
          },
        ];
      }),
    );
  }

  // The frames of these rows after `from`, or nothing where the log no longer holds
  // them all. Without it, all that the log holds. A request can end before a long log
  // does, so the read goes on from there.
  private async framesOf(
    ids: ReadonlySet<string>,
    from: string | undefined,
    bound: string | undefined,
  ): Promise<Read[] | undefined> {
    const isOf = ({ data }: Pick<Read, "data">): boolean => {
      const { item, edge } = parse(data) as { item?: Item; edge?: Edge };
      return [item?.id, edge?.from_id, edge?.to_id].some(
        (id) => id !== undefined && ids.has(id),
      );
    };
    const parts: Part[] = [];
    for (const [group, types] of this.groups().entries()) {
      const edges = group === 0 && this.connections.size > 0;
      for (let at = from ?? "0"; ;) {
        const part = await this.stream(types, edges, bound, at, isOf);
        parts.push(part);
        if (part.resync) {
          const oldest = String((part.retained ?? 0) - 1);
          // An event that Marfa can't read ends it with an oldest behind this.
          if (from !== undefined || !above(oldest, at)) return undefined;
          at = oldest;
        } else if (part.incomplete === undefined) break;
        else if (above(part.reached, at)) at = part.reached;
        else throw new Error(part.incomplete);
      }
    }
    return inOrder(parts);
  }

  private groups(): string[][] {
    const types = this.marfa.eventTypes([...this.types]);
    const groups: string[][] = [];
    for (let at = 0; at < types.length; at += 10)
      groups.push(types.slice(at, at + 10));
    return groups;
  }

  // Reads one group from a cursor to the marker, or, given a bound, to the
  // first frame past it.
  private async stream(
    types: readonly string[],
    edges: boolean,
    bound?: string,
    from = this.cursor,
    keeps: (frame: Read) => boolean = () => true,
  ): Promise<Part> {
    const taken: Read[] = [];
    let last = from ?? "0";
    let retained: number | undefined;
    let live: string | undefined;
    let passed = false;
    let resync = false;
    let incomplete: string | undefined;
    // Ended by this read once it has what it came for, so the request and
    // its body are released rather than left open.
    const closing = new AbortController();
    const signal = AbortSignal.any([this.signal, closing.signal]);
    try {
      const body = await this.marfa.events(types, from, signal, edges);
      for await (const frame of frames(body)) {
        if (frame.event === "stream_cursor") continue;
        if (frame.event === "stream_live") {
          const cursor = parse(frame.data)["cursor"];
          live = typeof cursor === "string" ? cursor : undefined;
          break;
        }
        if (
          frame.event === "catchup_too_old" ||
          frame.event === "cursor_ahead"
        ) {
          resync = true;
          const oldest = parse(frame.data)["min_retained_id"];
          if (typeof oldest === "string" && /^\d+$/.test(oldest))
            retained = Number(oldest);
          break;
        }
        if (frame.event === "stream_incomplete") {
          const reason = parse(frame.data)["reason"];
          incomplete = `the server ended the stream: ${typeof reason === "string" ? reason : "stream_incomplete"}`;
          break;
        }
        if (frame.id !== undefined) {
          if (bound !== undefined && above(frame.id, bound)) {
            passed = true;
            break;
          }
          last = frame.id;
        }
        const read = {
          at: last,
          id: frame.id,
          event: frame.event,
          data: frame.data,
        };
        if (keeps(read)) taken.push(read);
      }
    } catch (error) {
      if (!endedEarly(error) || closing.signal.aborted) throw error;
      incomplete = this.signal.aborted
        ? "the read was stopped"
        : "the read timed out";
    } finally {
      closing.abort();
    }
    const whole = live !== undefined || passed;
    if (!whole && !resync)
      incomplete ??= "the watch completion marker was not received";
    let reached = last;
    if (bound === undefined) reached = furthest(live, last) ?? last;
    else if (passed || (live !== undefined && !above(bound, live)))
      reached = bound;
    else if (live !== undefined) reached = live;
    return { frames: taken, reached, resync, retained, incomplete };
  }

  private take(
    frame: Read,
    into: Shown,
    view = (raw: Item, tags: string[], isNew: boolean): Item =>
      this.marfa.seen(raw, tags, isNew),
  ): void {
    const { rows, connected, edges, updated, tagged, tags } = into;
    if (edgeEvents.has(frame.event)) {
      const data = parse(frame.data);
      const edge = data["edge"] as Edge | undefined;
      const end =
        edge === undefined ? undefined : this.connections.get(edge.edge_type);
      if (
        edge === undefined ||
        end === undefined ||
        data["purged_with"] !== undefined
      )
        return;
      const [row, other] =
        end === "to" ? [edge.to_id, edge.from_id] : [edge.from_id, edge.to_id];
      if (!connected.has(row)) connected.set(row, edge.updated_at);
      const shown = edges.get(row) ?? [];
      shown.push({
        edge,
        ...(frame.event === "edge.created" && { made: true }),
        gone: frame.event === "edge.deleted",
        at: frame.at,
      });
      edges.set(row, shown);
      if (frame.event === "edge.updated") {
        updated.push({
          edgeType: edge.edge_type,
          row,
          other,
          at: edge.updated_at,
        });
      }
      return;
    }
    const data = parse(frame.data);
    const read = data["item"] as Item | undefined;
    const item =
      read === undefined
        ? undefined
        : view(read, tagsOf(data), frame.event === "item.created");
    if (read !== undefined) {
      const shown = tags.get(read.id) ?? [];
      shown.push({ raw: read, tags: tagsOf(data) });
      tags.set(read.id, shown);
    }
    if (frame.event === "metadata.changed") {
      if (item !== undefined && this.types.has(item.type))
        tagged.set(item.id, item.type);
      return;
    }
    if (!itemEvents.has(frame.event)) return;
    // The filter admits each type's subtree; a row of a subtype is not
    // this connector's.
    if (item === undefined || !this.types.has(item.type)) return;
    const seen: Seen = rows.get(item.id) ?? { frames: [], purged: false };
    const position = Number(frame.id);
    const purged = frame.event === "item.purged";
    const changed =
      purged ||
      (item.state === "trashed" && seen.frames.at(-1)?.item.state === "trashed")
        ? seen.changed
        : position;
    seen.frames.push({ item, event: frame.event });
    rows.delete(item.id);
    rows.set(item.id, {
      frames: seen.frames,
      purged,
      ...(Number.isSafeInteger(position) && { position }),
      ...(Number.isSafeInteger(changed) && { changed }),
    });
  }

  async head(): Promise<string | undefined> {
    let least: string | undefined;
    for (const types of this.groups()) {
      const closing = new AbortController();
      const signal = AbortSignal.any([this.signal, closing.signal]);
      let cursor: string | undefined;
      try {
        const body = await this.marfa.events(types, undefined, signal, false);
        for await (const frame of frames(body)) {
          if (frame.event !== "stream_cursor") continue;
          const read = parse(frame.data)["cursor"];
          cursor = typeof read === "string" ? read : undefined;
          break;
        }
      } finally {
        closing.abort();
      }
      if (cursor === undefined) return undefined;
      if (least === undefined || BigInt(cursor) < BigInt(least)) least = cursor;
    }
    return least;
  }
}
