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
}

export interface Updated {
  readonly edgeType: string;
  readonly row: string;
  readonly other: string;
  readonly at: string;
}

export interface LogRead {
  readonly rows: Map<string, Seen>;
  readonly connected: Map<string, string>;
  readonly updated: Updated[];
  readonly tagged: Map<string, string>;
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

interface Part {
  readonly rows: Map<string, Seen>;
  readonly connected: Map<string, string>;
  readonly updated: Updated[];
  readonly tagged: Map<string, string>;
  readonly last: string | undefined;
  readonly live: string | undefined;
  readonly resync: boolean;
  readonly incomplete: string | undefined;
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
        rows: new Map(),
        connected: new Map(),
        updated: [],
        tagged: new Map(),
        cursor: this.cursor,
        resync: false,
        incomplete: undefined,
      };
    }
    const rows = new Map<string, Seen>();
    const connected = new Map<string, string>();
    const updated: Updated[] = [];
    const tagged = new Map<string, string>();
    let resync = this.cursor === undefined;
    let incomplete: string | undefined;
    let cursor: string | undefined;
    let allLive = true;

    // With no cursor kept, the rows are compared whole: a replay from the
    // log's start would carry again what it still holds, purges included.
    if (!resync) {
      // Edge events come whatever the filter says, so one group reads them.
      const groups = this.groups();
      for (const [at, types] of groups.entries()) {
        const part = await this.stream(types, at === 0);
        for (const [id, seen] of part.rows) {
          rows.delete(id);
          rows.set(id, seen);
        }
        for (const [id, when] of part.connected) {
          if (!connected.has(id)) connected.set(id, when);
        }
        updated.push(...part.updated);
        for (const [id, type] of part.tagged) tagged.set(id, type);
        if (part.resync) resync = true;
        incomplete ??= part.incomplete;
        if (part.live === undefined) allLive = false;
        const reached = furthest(part.live, part.last, this.cursor);
        // A group read earlier may be behind the others, so the next read
        // starts from the least advanced, and repeats what it already saw.
        if (
          reached !== undefined &&
          (cursor === undefined || BigInt(reached) < BigInt(cursor))
        )
          cursor = reached;
      }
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
        rows: listed,
        connected: every,
        updated: [],
        tagged: new Map(),
        cursor: head,
        resync: true,
        incomplete:
          incomplete ??
          (head === undefined
            ? "the watch head was not acknowledged"
            : undefined),
      };
    }
    // The furthest of the marker's position, the last frame read and
    // where the read began, so a reset log's marker repeats nothing.
    return {
      rows,
      connected,
      updated,
      tagged,
      cursor: furthest(cursor, this.cursor),
      resync: false,
      incomplete:
        incomplete ??
        (allLive ? undefined : "the watch completion marker was not received"),
    };
  }

  private groups(): string[][] {
    const types = this.marfa.eventTypes([...this.types]);
    const groups: string[][] = [];
    for (let at = 0; at < types.length; at += 10)
      groups.push(types.slice(at, at + 10));
    return groups;
  }

  private async stream(
    types: readonly string[],
    first: boolean,
  ): Promise<Part> {
    const edges = first && this.connections.size > 0;
    const rows = new Map<string, Seen>();
    const connected = new Map<string, string>();
    const updated: Updated[] = [];
    const tagged = new Map<string, string>();
    let last: string | undefined;
    let live: string | undefined;
    let resync = false;
    let incomplete: string | undefined;
    // Ended by this read once it has what it came for, so the request and
    // its body are released rather than left open.
    const closing = new AbortController();
    const signal = AbortSignal.any([this.signal, closing.signal]);
    try {
      const body = await this.marfa.events(types, this.cursor, signal, edges);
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
          break;
        }
        if (frame.event === "stream_incomplete") {
          const reason = parse(frame.data)["reason"];
          incomplete = `the server ended the stream: ${typeof reason === "string" ? reason : "stream_incomplete"}`;
          break;
        }
        if (frame.id !== undefined) last = frame.id;
        if (edgeEvents.has(frame.event)) {
          const data = parse(frame.data);
          const edge = data["edge"] as Edge | undefined;
          const end =
            edge === undefined
              ? undefined
              : this.connections.get(edge.edge_type);
          if (
            edge === undefined ||
            end === undefined ||
            data["purged_with"] !== undefined
          )
            continue;
          const [row, other] =
            end === "to"
              ? [edge.to_id, edge.from_id]
              : [edge.from_id, edge.to_id];
          if (!connected.has(row)) connected.set(row, edge.updated_at);
          if (frame.event === "edge.updated") {
            updated.push({
              edgeType: edge.edge_type,
              row,
              other,
              at: edge.updated_at,
            });
          }
          continue;
        }
        if (frame.event === "metadata.changed") {
          const read = parse(frame.data)["item"] as Item | undefined;
          const item = read === undefined ? undefined : this.marfa.seen(read);
          if (item !== undefined && this.types.has(item.type))
            tagged.set(item.id, item.type);
          continue;
        }
        if (!itemEvents.has(frame.event)) continue;
        const read = parse(frame.data)["item"] as Item | undefined;
        const item = read === undefined ? undefined : this.marfa.seen(read);
        // The filter admits each type's subtree; a row of a subtype is not
        // this connector's.
        if (item === undefined || !this.types.has(item.type)) continue;
        const seen = rows.get(item.id) ?? { frames: [], purged: false };
        seen.frames.push({ item, event: frame.event });
        rows.delete(item.id);
        rows.set(item.id, {
          frames: seen.frames,
          purged: frame.event === "item.purged",
        });
      }
    } catch (error) {
      if (!endedEarly(error) || closing.signal.aborted) throw error;
      incomplete = this.signal.aborted
        ? "the read was stopped"
        : "the read timed out";
    } finally {
      closing.abort();
    }
    return { rows, connected, updated, tagged, last, live, resync, incomplete };
  }

  private async head(): Promise<string | undefined> {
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
