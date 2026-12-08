import { describe, expect, it } from "vitest";
import type { Item } from "../src/define.js";
import type { Marfa } from "../src/marfa.js";
import { Watch } from "../src/watch.js";

const types = Array.from({ length: 23 }, (_, at) => `x.type${String(at)}`);

function stream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function item(id: string, type: string): Item {
  return { id, type } as unknown as Item;
}

describe("a log read of many types", () => {
  it("asks for at most ten at a time, starts the next read from the least advanced group and keeps every row", async () => {
    const asked: { types: readonly string[]; edges: boolean }[] = [];
    const marfa = {
      eventTypes: (named: readonly string[]) => [...named],
      seen: (raw: Item) => raw,
      events: (
        named: readonly string[],
        _cursor: unknown,
        _s: unknown,
        edges: boolean,
      ) => {
        asked.push({ types: named, edges });
        const at = asked.length;
        const frame = `id: ${String(10 * at)}\nevent: item.updated\ndata: ${JSON.stringify({ item: item(`row${String(at)}`, named[0] ?? "") })}\n\n`;
        return Promise.resolve(
          stream(
            `${frame}event: stream_live\ndata: ${JSON.stringify({ cursor: String(10 * at + 5) })}\n\n`,
          ),
        );
      },
    } as unknown as Marfa;
    const read = await new Watch(
      marfa,
      types,
      "1",
      new AbortController().signal,
      new Map([["edge", "from" as const]]),
    ).read();
    expect(asked.map((one) => one.types.length)).toEqual([10, 10, 3]);
    expect(asked.map((one) => one.edges)).toEqual([true, false, false]);
    expect([...read.rows.keys()].sort()).toEqual(["row1", "row2", "row3"]);
    expect(read.cursor).toBe("15");
    expect(read.incomplete).toBeUndefined();
    expect(read.resync).toBe(false);
  });
});
