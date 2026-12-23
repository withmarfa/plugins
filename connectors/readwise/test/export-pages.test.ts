import { describe, expect, it } from "vitest";
import type { Entry } from "@withmarfa/connector";
import { upsertPage, waitingText } from "../src/page.js";
import {
  excerpt,
  highlightType,
  library,
  linkedId,
  type Run,
} from "./returned-library.js";
import { readerOn } from "./support.js";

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

  it("sends no more requests for a first sync of a larger library, connections, tags and favorites included", async () => {
    const first = async (sources: number, each: number) => {
      const run = await library({ sources, each });
      const { marfa, vendor } = run;
      for (const source of vendor.sources) {
        source.book_tags = [{ id: 1, name: "shelf" }];
        for (const one of source.highlights) {
          one.tags = [{ id: 2, name: `tag-${String(one.id % 7)}` }];
          one.is_favorite = one.id % 3 === 0;
        }
      }
      await run.once();
      const rows = run.rows(highlightType);
      expect(rows).toHaveLength(sources * each);
      for (const row of rows) {
        const id = linkedId(row.properties);
        expect(marfa.targetsOf(row.id, excerpt)).toHaveLength(1);
        expect(marfa.tags.get(row.id)).toEqual([
          `tag-${String(id % 7)}`,
          ...(id % 3 === 0 ? ["favorite"] : []),
        ]);
      }
      return { rows: rows.length + sources, asked: marfa.requests.length };
    };
    const few = await first(2, 10);
    const many = await first(12, 40);
    expect(many.asked - few.asked).toBeLessThan((many.rows - few.rows) / 20);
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
    expect(summary()).toContain(
      "Waits for the next scheduled run: Readwise identity conflict",
    );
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

  it("says one cause that sets 40 sources aside once", async () => {
    const run = await library({ sources: 40, each: 1 });
    const { marfa } = run;
    for (let id = 100; id < 140; id++) {
      const key = `primary:source:${String(id)}`;
      marfa.insert(
        `other-${String(id)}`,
        { title: "By its link", canonical_key: key },
        "readwise.source",
      );
      marfa.insert(key, { title: "By its key" }, "readwise.source");
    }
    await run.once();
    const summary = marfa.runs.at(-1)?.summary ?? "";
    expect(summary.match(/Readwise identity conflict/g)).toHaveLength(1);
    expect(summary).toContain("(40 conditions)");
    expect(summary).toContain("40 Readwise sources wait");
    expect(summary).not.toContain("more conditions are in");
  });

  it("no longer waits for a source Readwise stopped returning", async () => {
    const run = await library({ sources: 3, each: 2 });
    const { marfa, vendor } = run;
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
    const waits = () =>
      marfa.problems.get("readwise")?.["readwise:sources-waiting"];
    expect(waits()).toContain("101");
    vendor.sources.splice(1, 1);
    await run.once();
    expect(run.progress()?.["pendingSources"]).toEqual([]);
    expect(waits()).toBeUndefined();
  });

  it.each([
    ["a control character", "a\u0001b"],
    ["600 characters", "a".repeat(600)],
    ["half a surrogate pair", "a\ud800b"],
  ])(
    "sets a source and a highlight whose Reader ID holds %s aside alone",
    async (_what, bad) => {
      for (const settings of [{}, readerOn]) {
        const run = await library({ sources: 4, each: 3, settings });
        const { marfa, vendor } = run;
        const [, whole, part] = vendor.sources.slice(-4);
        if (whole === undefined || part?.highlights[0] === undefined)
          throw new Error("no sources");
        for (const source of [whole, part]) source.source = "reader";
        whole.external_id = bad;
        part.highlights[0].external_id = bad;
        await run.once();
        const held = (type: string) =>
          run
            .rows(type)
            .map((row) => row.source_id)
            .filter((id) => /:1\d\d+$/.test(id ?? ""));
        expect(held("readwise.source")).toEqual(
          [100, 102, 103].map((id) => `primary:source:${String(id)}`),
        );
        expect(held(highlightType)).toEqual(
          [1000, 1001, 1002, 1007, 1008, 1009, 1010, 1011].map(
            (id) => `primary:highlight:${String(id)}`,
          ),
        );
        expect(run.progress()).toMatchObject({ pendingSources: [101, 102] });
        expect(run.progress()?.["completed"]).toBeDefined();
        const problems = marfa.problems.get("readwise");
        expect(problems?.["readwise:coexistence:101"]).toContain(
          "The Reader ID of the source is",
        );
        expect(problems?.["readwise:coexistence:102"]).toContain(
          "highlight 1006",
        );
        delete whole.external_id;
        delete part.highlights[0].external_id;
        await run.once();
        expect(held(highlightType)).toHaveLength(12);
        expect(run.progress()).toMatchObject({ pendingSources: [] });
      }
    },
  );

  it("archives what Readwise deleted whatever its Reader ID is", async () => {
    const run = await library({ sources: 2, each: 2 });
    await run.once();
    const [source, other] = run.vendor.sources;
    if (source === undefined || other?.highlights[0] === undefined)
      throw new Error("no sources");
    for (const one of [source, other]) one.source = "reader";
    Object.assign(source, { external_id: "a\u0001b", is_deleted: true });
    for (const one of [...source.highlights, other.highlights[0]])
      Object.assign(one, { external_id: "a\u0001b", is_deleted: true });
    run.nextDay();
    await run.once();
    expect(run.marfa.row("primary:source:100").state).toBe("archived");
    expect(run.row(1000).state).toBe("archived");
    expect(run.row(1002).state).toBe("archived");
    expect(run.row(1003).state).toBe("active");
    expect(run.progress()).toMatchObject({ pendingSources: [] });
  });

  it("lands the rest of a page two of whose sources Marfa refuses alike", async () => {
    const run = await library({ sources: 4, each: 3 });
    const { marfa, vendor } = run;
    await run.once();
    for (const at of [0, 1]) {
      const source = vendor.sources[at];
      if (source === undefined) throw new Error("no source");
      source.title = "Refused";
      marfa.refuseNext(
        `PATCH /items/${marfa.row(`primary:source:${String(100 + at)}`).id}`,
        400,
        "validation_error",
      );
    }
    vendor.sources[2]?.highlights.push({ id: 5_000, text: "New" });
    run.nextDay();
    // What was refused is read again, so the walk is not saved past it.
    await expect(run.once()).rejects.toThrow("row-refused");
    expect(run.row(5_000).properties["text"]).toBe("New");
    await run.once();
    expect(marfa.row("primary:source:101").properties["title"]).toBe("Refused");
  });

  it("lands the highlights of a first sync whose sources Marfa refuses alike, and fails with its reason", async () => {
    const run = await library({ sources: 4, each: 3 });
    for (let id = 100; id < 104; id++)
      run.marfa.entryRefusals.set(`primary:source:${String(id)}`, {
        status: 400,
        code: "validation_error",
        message: "no source is taken",
      });
    for (let at = 0; at < 2; at++) {
      await expect(run.once()).rejects.toThrow("exit 1");
      expect(run.rows(highlightType)).toHaveLength(12);
      const error = run.marfa.runs.at(-1)?.error;
      expect(error).toContain("Readwise export progress was not saved");
      expect(error).toContain(
        "every one of the 4 rows written was refused: no source is taken",
      );
      expect(run.progress()?.["completed"]).toBeUndefined();
    }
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
