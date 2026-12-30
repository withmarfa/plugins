import { describe, expect, it } from "vitest";
import type { Item } from "../src/define.js";
import type { Marfa } from "../src/marfa.js";
import { Watch } from "../src/watch.js";

interface Event {
  readonly id: number;
  readonly event: string;
  readonly type: string;
  readonly row: string;
}

interface Asked {
  readonly types: readonly string[];
  readonly cursor: string | undefined;
  readonly edges: boolean;
}

function stream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

// A log as the server serves it: the events past the cursor that the filter
// admits, then the marker naming the head as it stands when the read is asked.
class Log {
  readonly events: Event[] = [];
  readonly asked: Asked[] = [];
  // Runs as each read is asked, before it is answered, so a test can commit
  // a change between two group reads.
  onAsked: ((at: number) => void) | undefined;
  // The reads, by their count, whose stream ends after this many frames and
  // before the marker, as a timed-out read does.
  readonly cut = new Map<number, number>();

  add(event: string, type: string, row: string): void {
    const id = (this.events.at(-1)?.id ?? 0) + 1;
    this.events.push({ id, event, type, row });
  }

  get head(): string {
    return String(this.events.at(-1)?.id ?? 0);
  }

  marfa(): Marfa {
    return {
      eventTypes: (named: readonly string[]) => [...named],
      seen: (raw: Item) => raw,
      viewed: (raw: Item) => raw,
      events: (
        types: readonly string[],
        cursor: string | undefined,
        _signal: unknown,
        edges: boolean,
      ) => {
        this.asked.push({ types, cursor, edges });
        this.onAsked?.(this.asked.length);
        const after = Number(cursor ?? "0");
        const cut = this.cut.get(this.asked.length);
        const frames = this.events
          .filter((one) => one.id > after && types.includes(one.type))
          .slice(0, cut)
          .map(
            (one) =>
              `id: ${String(one.id)}\nevent: ${one.event}\ndata: ${JSON.stringify({ item: { id: one.row, type: one.type } })}\n\n`,
          )
          .join("");
        return Promise.resolve(
          stream(
            cut === undefined
              ? `${frames}event: stream_live\ndata: ${JSON.stringify({ cursor: this.head })}\n\n`
              : frames,
          ),
        );
      },
    } as unknown as Marfa;
  }

  read(types: readonly string[], cursor: string) {
    return new Watch(
      this.marfa(),
      types,
      cursor,
      new AbortController().signal,
      new Map([["edge", "from" as const]]),
    ).read();
  }
}

const many = Array.from({ length: 23 }, (_, at) => `x.type${String(at)}`);

function events(read: Awaited<ReturnType<Log["read"]>>): string[] {
  return [...read.rows].flatMap(([row, seen]) =>
    seen.frames.map((frame) => `${row} ${frame.event ?? ""}`),
  );
}

describe("a log read of many types", () => {
  it("asks for at most ten types at a time and the edges once, and keeps every row", async () => {
    const log = new Log();
    log.add("item.updated", "x.type0", "row1");
    log.add("item.updated", "x.type12", "row2");
    log.add("item.updated", "x.type22", "row3");
    const read = await log.read(many, "0");
    expect(log.asked.map((one) => one.types.length)).toEqual([10, 10, 3]);
    expect(log.asked.map((one) => one.edges)).toEqual([true, false, false]);
    expect([...read.rows.keys()]).toEqual(["row1", "row2", "row3"]);
    expect(read.cursor).toBe("3");
    expect(read.incomplete).toBeUndefined();
    expect(read.resync).toBe(false);
  });

  it("reads a change committed between two group reads once, on the next run", async () => {
    const log = new Log();
    log.add("item.updated", "x.type0", "row1");
    log.onAsked = (at) => {
      if (at === 2) log.add("item.updated", "x.type12", "late");
    };
    const first = await log.read(many, "0");
    log.onAsked = undefined;
    expect(events(first)).toEqual(["row1 item.updated"]);
    expect(first.cursor).toBe("1");
    const second = await log.read(many, first.cursor ?? "");
    expect(events(second)).toEqual(["late item.updated"]);
    const third = await log.read(many, second.cursor ?? "");
    expect(events(third)).toEqual([]);
  });

  it("does not offer a cascade trash and restore again once read", async () => {
    const log = new Log();
    log.add("item.updated", "x.type0", "parent");
    log.onAsked = (at) => {
      if (at === 3) {
        log.add("item.trashed", "x.type0", "parent");
        log.add("item.trashed", "x.type22", "child");
        log.add("item.restored", "x.type0", "parent");
        log.add("item.restored", "x.type22", "child");
      }
    };
    const first = await log.read(many, "0");
    log.onAsked = undefined;
    expect(events(first)).toEqual(["parent item.updated"]);
    const second = await log.read(many, first.cursor ?? "");
    expect(events(second)).toEqual([
      "parent item.trashed",
      "parent item.restored",
      "child item.trashed",
      "child item.restored",
    ]);
    expect(second.cursor).toBe("5");
    const third = await log.read(many, second.cursor ?? "");
    expect(events(third)).toEqual([]);
    expect(third.cursor).toBe("5");
  });

  it("takes nothing past where a later group's read ended early, and reads it once next run", async () => {
    const log = new Log();
    log.add("item.updated", "x.type12", "a");
    log.add("item.updated", "x.type0", "b");
    log.add("item.updated", "x.type12", "c");
    log.cut.set(2, 1);
    const first = await log.read(many, "0");
    log.cut.clear();
    expect(events(first)).toEqual(["a item.updated"]);
    expect(first.cursor).toBe("1");
    expect(first.incomplete).toBe(
      "the watch completion marker was not received",
    );
    const second = await log.read(many, first.cursor ?? "");
    expect(events(second)).toEqual(["b item.updated", "c item.updated"]);
    expect(second.incomplete).toBeUndefined();
  });

  it("keeps the log's order for a row seen in two groups", async () => {
    const log = new Log();
    log.add("item.updated", "x.type12", "moved");
    log.add("item.updated", "x.type0", "moved");
    const read = await log.read(many, "0");
    expect(events(read)).toEqual(["moved item.updated", "moved item.updated"]);
    expect(read.rows.get("moved")?.frames.map((one) => one.item.type)).toEqual([
      "x.type12",
      "x.type0",
    ]);
  });

  it("reads ten or fewer types in one read, to the marker, as one group", async () => {
    const log = new Log();
    const few = many.slice(0, 10);
    log.add("item.updated", "x.type0", "row1");
    log.add("item.trashed", "x.type9", "row2");
    log.onAsked = () => {
      log.add("item.updated", "x.type1", "meanwhile");
    };
    const read = await log.read(few, "0");
    expect(log.asked).toEqual([{ types: few, cursor: "0", edges: true }]);
    expect(events(read)).toEqual([
      "row1 item.updated",
      "row2 item.trashed",
      "meanwhile item.updated",
    ]);
    expect(read.cursor).toBe("3");
    expect(read.incomplete).toBeUndefined();
  });
});

describe("what the log holds of a row around a position", () => {
  const around = (log: Log) =>
    new Watch(
      log.marfa(),
      ["x.type0"],
      undefined,
      new AbortController().signal,
    ).around("4", new Set(["row"]));

  it("goes on from where a request ended before the log did", async () => {
    const log = new Log();
    for (let at = 0; at < 7; at += 1) log.add("item.updated", "x.type0", "row");
    log.cut.set(1, 1).set(3, 2).set(4, 1);
    const row = (await around(log))?.get("row");
    expect(log.asked.map(({ cursor }) => cursor)).toEqual([
      ...["4", "5"],
      ...["0", "2", "3"],
    ]);
    expect(row?.frames).toHaveLength(3);
    expect(row?.before?.item.id).toBe("row");
  });

  it("fails where a request gets no further", async () => {
    const log = new Log();
    for (let at = 0; at < 7; at += 1) log.add("item.updated", "x.type0", "row");
    log.cut.set(1, 1).set(2, 0);
    await expect(around(log)).rejects.toThrow(
      "the watch completion marker was not received",
    );
  });
});
