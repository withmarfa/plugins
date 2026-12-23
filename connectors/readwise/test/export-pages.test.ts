import { describe, expect, it } from "vitest";
import type { Entry } from "@withmarfa/connector";
import { upsertPage, waitingText } from "../src/page.js";
import { highlightType, library, type Run } from "./returned-library.js";

const asked = (marfa: Run["marfa"]) => ({
  lookups: marfa.requestsTo("POST", "/items/lookup").length,
  writes: marfa.requestsTo("POST", "/items/bulk").length,
  rows: marfa.requests.filter(
    ({ method, path }) => method === "GET" && /^\/items\/[^/]+$/.test(path),
  ).length,
});

describe("a page of the export", () => {
  it("costs the same reads and creates however many rows it holds", async () => {
    const read = async (sources: number, each: number) => {
      const run = await library({ sources, each });
      await run.once();
      const first = asked(run.marfa);
      expect(run.rows(highlightType)).toHaveLength(sources * each);
      await run.once();
      return { first, second: asked(run.marfa) };
    };
    const few = await read(2, 3);
    expect(few.first).toMatchObject({ writes: 2, rows: 0 });
    expect(await read(12, 20)).toEqual(few);
  });

  it("sets one source aside alone where Marfa holds two rows for it, says so, and reads it again", async () => {
    const run = await library({ sources: 3, each: 2 });
    const { marfa } = run;
    marfa.insert(
      "other",
      { title: "By its link", canonical_key: "primary:source:101" },
      "readwise.source",
    );
    marfa.insert(
      "primary:source:101",
      { title: "By its key" },
      "readwise.source",
    );
    await run.once();
    expect(run.rows(highlightType)).toHaveLength(6);
    expect(marfa.row("primary:source:100").properties["title"]).toBe(
      "Episode 0",
    );
    expect(marfa.row("other").properties["title"]).toBe("By its link");
    expect(run.progress()?.["pendingSources"]).toEqual([101]);
    const summary = () => marfa.runs.at(-1)?.summary;
    expect(summary()).toContain("Readwise identity conflict");
    expect(summary()).toContain(
      "1 Readwise source waits for the next scheduled run, which reads it again: 101",
    );
    marfa.purge("other");
    marfa.tombstones.clear();
    await run.once();
    expect(marfa.row("primary:source:101").properties["title"]).toBe(
      "Episode 1",
    );
    expect(run.progress()?.["pendingSources"]).toEqual([]);
    expect(summary()).not.toContain("waits for the next scheduled run");
  });

  it("writes both of two highlights that share a natural key, in the order Readwise gave them", async () => {
    const written: string[][] = [];
    const entry = (source_id: string, text: string): Entry => ({
      source_id,
      properties: { text },
    });
    await upsertPage(
      {
        upsert: (_type, entries) => {
          written.push(
            entries.map(({ properties }) => String(properties["text"])),
          );
          return Promise.resolve();
        },
      },
      highlightType,
      [entry("a", "1"), entry("b", "2"), entry("a", "3"), entry("c", "4")],
    );
    expect(written).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("names the first few of what waits", () => {
    expect(waitingText("Readwise source", [1, 2, 3, 4, 5])).toBe(
      "5 Readwise sources wait for the next scheduled run, which reads them again: 1, 2, 3 and 2 more",
    );
  });
});
